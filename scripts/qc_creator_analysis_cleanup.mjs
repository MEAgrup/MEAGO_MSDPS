// QC bug 2026-12-01 (lapor Rizal, CM Lead): upload Creator Analysis Mingguan gagal sejak
// 25 Nov — Live "Gagal membersihkan data kategori Live: Bad Request", Content "Gagal
// membersihkan summary".
//
// Akar masalah: langkah bersihkan minggu lama memakai SATU `.delete().in("mcn_creator_id",
// ids)`. PostgREST membawa filter itu di URL; dengan ribuan kreator (sejak #71 semua
// kreator file ter-resolve) URL melewati batas gateway → 400 Bad Request.
//
// Test ini memakai klien Supabase PALSU yang meniru batas panjang URL (filter `in.(...)`
// > 8 KB → error "Bad Request", seperti gateway) dan batas max-rows 1.000 per select.
//   1. Cara LAMA (satu .in() berisi 2.500 id) HARUS gagal Bad Request → test benar-benar
//      mereproduksi bug.
//   2. runInChunks (dipakai ingest sekarang) HARUS lolos dan hanya menghapus minggu itu.
//   3. Upload ulang minggu yang sama (delete-then-insert) idempoten: jumlah baris tetap,
//      nilai terbaru menang, minggu lain tidak tersentuh.
//   4. Daftar id kosong → tidak ada query (tidak pernah kirim `in.()` kosong).
//   5. Pesan error tidak pernah kosong.
//   6. Static guard: mcn-ingest.ts tidak lagi memakai `.in(..., ids)` utuh.
//
// Pakai: node scripts/qc_creator_analysis_cleanup.mjs

import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const ROOT = new URL("..", import.meta.url).pathname;
const require = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
const failures = [];
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) pass++;
  else {
    fail++;
    failures.push(`${name} — harap ${e}, dapat ${a}`);
  }
}

const outDir = mkdtempSync(join(tmpdir(), "qc-ca-cleanup-"));
try {
  execFileSync(
    "npx",
    [
      "tsc",
      join(ROOT, "lib/mcn/chunked-in.ts"),
      "--outDir", outDir, "--rootDir", join(ROOT, "lib"),
      "--module", "commonjs", "--target", "es2022", "--moduleResolution", "node", "--skipLibCheck", "--strict",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("Gagal transpile:", e.stdout?.toString() || e.message);
  process.exit(1);
}
const ci = require(join(outDir, "mcn/chunked-in.js"));

// ---- Klien Supabase palsu ---------------------------------------------------------
const MAX_URL_FILTER = 8000; // byte filter in.(...) yang masih diterima gateway
const MAX_ROWS = 1000;
function makeFakeDb(rows) {
  const table = rows.map((r) => ({ ...r }));
  const stats = { requests: 0, maxUrl: 0 };
  function builder(kind) {
    const filters = [];
    let inLen = 0;
    const b = {
      in(col, vals) {
        inLen += vals.reduce((n, v) => n + String(v).length + 1, 0) + col.length + 6;
        filters.push((r) => vals.includes(r[col]));
        return b;
      },
      eq(col, v) {
        filters.push((r) => r[col] === v);
        return b;
      },
      then(resolve, reject) {
        stats.requests++;
        stats.maxUrl = Math.max(stats.maxUrl, inLen);
        let res;
        if (inLen > MAX_URL_FILTER) res = { data: null, error: { message: "Bad Request" } };
        else if (kind === "delete") {
          for (let i = table.length - 1; i >= 0; i--) if (filters.every((f) => f(table[i]))) table.splice(i, 1);
          res = { data: null, error: null };
        } else {
          res = { data: table.filter((r) => filters.every((f) => f(r))).slice(0, MAX_ROWS), error: null };
        }
        return Promise.resolve(res).then(resolve, reject);
      },
    };
    return b;
  }
  return {
    table,
    stats,
    from() {
      return {
        delete: () => builder("delete"),
        select: () => builder("select"),
        insert: (rs) => {
          table.push(...rs.map((r) => ({ ...r })));
          return Promise.resolve({ error: null });
        },
      };
    },
  };
}

// 2.500 kreator (master MEAGO ±2.262 live + content), 2 minggu data lama.
const ids = Array.from({ length: 2500 }, () => randomUUID());
const W_OLD = "2026-11-15";
const W = "2026-11-22";
function seed() {
  const rows = [];
  for (const id of ids) {
    rows.push({ mcn_creator_id: id, period_start: W_OLD, category: "live", affiliate_gmv: 1 });
    rows.push({ mcn_creator_id: id, period_start: W, category: "live", affiliate_gmv: 2 });
  }
  return rows;
}

// 1. Cara lama: satu .in() → Bad Request.
{
  const db = makeFakeDb(seed());
  const { error } = await db.from("x").delete().in("mcn_creator_id", ids).eq("category", "live").eq("period_start", W);
  eq("cara lama (2.500 id dalam 1 URL) → Bad Request", error?.message, "Bad Request");
  eq("cara lama tidak menghapus apa pun", db.table.length, 5000);
}

// Ingest kategori (pola finishCategoryIngest): bersihkan minggu lalu insert.
async function ingestWeek(db, creatorIds, gmv) {
  const err = await ci.runInChunks(creatorIds, (part) =>
    db.from("creator_period_category_summary").delete().in("mcn_creator_id", part).eq("category", "live").eq("period_start", W)
  );
  if (err) return err;
  await db.from("creator_period_category_summary").insert(
    creatorIds.map((id) => ({ mcn_creator_id: id, period_start: W, category: "live", affiliate_gmv: gmv }))
  );
  return null;
}

// 2 + 3. Chunked + upload ulang minggu yang sama.
{
  const db = makeFakeDb(seed());
  eq("runInChunks 2.500 id → sukses", await ingestWeek(db, ids, 10), null);
  eq("URL tiap request di bawah batas", db.stats.maxUrl <= MAX_URL_FILTER, true);
  eq("jumlah request = 25 potongan delete", db.stats.requests, Math.ceil(ids.length / ci.IN_FILTER_CHUNK));
  eq("jumlah baris tetap 5.000 setelah upload pertama", db.table.length, 5000);
  eq("upload ulang minggu sama → sukses", await ingestWeek(db, ids, 20), null);
  eq("upload ulang: jumlah baris tetap (idempoten)", db.table.length, 5000);
  const wk = db.table.filter((r) => r.period_start === W);
  eq("upload ulang: satu baris per kreator di minggu itu", new Set(wk.map((r) => r.mcn_creator_id)).size, wk.length);
  eq("upload ulang: nilai terbaru menang", [...new Set(wk.map((r) => r.affiliate_gmv))], [20]);
  eq("minggu lain tidak tersentuh", db.table.filter((r) => r.period_start === W_OLD).length, 2500);
}

// 4. id kosong → tanpa query.
{
  let called = 0;
  const err = await ci.runInChunks([], () => {
    called++;
    return Promise.resolve({ error: null });
  });
  eq("id kosong → tidak ada query", called, 0);
  eq("id kosong → sukses", err, null);
}

// 5. Pesan error tak pernah kosong; error di potongan ke-2 menghentikan proses.
{
  eq("dbErrorText pesan kosong", ci.dbErrorText({ message: "" }), "respons server tanpa pesan");
  eq("dbErrorText pakai kode", ci.dbErrorText({ message: "", code: "PGRST100" }), "kode PGRST100");
  eq("dbErrorText pesan asli", ci.dbErrorText({ message: "Bad Request" }), "Bad Request");
  let n = 0;
  const err = await ci.runInChunks(ids, () => {
    n++;
    return Promise.resolve({ error: n === 2 ? { message: "" } : null });
  });
  eq("berhenti di error pertama", n, 2);
  eq("error pertama dilaporkan", err, "respons server tanpa pesan");
}

// selectInChunks: gabung hasil & tiap potongan di bawah max-rows.
{
  const db = makeFakeDb(seed());
  const { data, error } = await ci.selectInChunks(
    ids,
    (part) => db.from("creator_period_summary").select("*").in("mcn_creator_id", part),
    25
  );
  eq("selectInChunks tanpa error", error, null);
  eq("selectInChunks membaca semua baris (tak terpotong 1.000)", data.length, 5000);
  eq("chunkArray sisa", ci.chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
}

// 6. Static guard: tidak ada .in() dengan daftar id utuh di jalur ingest.
{
  const src = readFileSync(join(ROOT, "lib/actions/mcn-ingest.ts"), "utf-8");
  const bad = src.match(/\.in\(\s*"(mcn_creator_id|id)"\s*,\s*(a\.)?ids\s*\)/g) ?? [];
  eq("mcn-ingest.ts tanpa .in(…, ids) utuh", bad, []);
}

rmSync(outDir, { recursive: true, force: true });
console.log(`QC creator-analysis cleanup (Bad Request .in() besar): ${pass} lolos, ${fail} gagal`);
if (fail > 0) {
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}
