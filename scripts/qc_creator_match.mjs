// QC bug 2026-11-13 (lapor Rizal): upload Creator Analysis (kategori Live) gagal
// "duplicate key value violates unique constraint mcn_creators_platform_username_uniq".
//
// Akar masalah: master kreator dibaca dengan satu select tanpa paging; Supabase memotong
// di 1000 baris, jadi kreator lama di luar 1000 baris pertama dianggap baru → insert →
// tabrakan unique index (platform, lower(username)) migrasi 0309.
//
// Test ini memakai klien Supabase PALSU yang meniru dua perilaku server yang relevan:
//   · setiap select dipotong maksimal 1000 baris (max-rows PostgREST), dan
//   · unique index (platform, lower(username)) → error 23505 saat insert.
// Lalu: >1000 kreator lama + upload berisi kreator yang sudah ada di master.
//   1. Algoritma LAMA (disalin dari mcn-ingest.ts sebelum fix) HARUS gagal 23505 →
//      membuktikan test benar-benar mereproduksi bug.
//   2. resolveCreatorsByUsername (yang dipakai ingest sekarang) HARUS lolos tanpa
//      membuat duplikat.
// Ditambah: parser header Content & Live, dan pilihan kategori upload (Content/Live).
//
// Pakai: node scripts/qc_creator_match.mjs

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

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

const outDir = mkdtempSync(join(tmpdir(), "qc-creator-match-"));
try {
  execFileSync(
    "npx",
    [
      "tsc",
      join(ROOT, "lib/mcn/creator-match.ts"),
      join(ROOT, "lib/mcn/creator-analysis.ts"),
      join(ROOT, "lib/mcn/gmv-category.ts"),
      "--outDir", outDir, "--rootDir", join(ROOT, "lib"),
      "--module", "commonjs", "--target", "es2022", "--moduleResolution", "node", "--skipLibCheck", "--strict",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("Gagal transpile:", e.stdout?.toString() || e.message);
  process.exit(1);
}
const match = require(join(outDir, "mcn/creator-match.js"));
const ca = require(join(outDir, "mcn/creator-analysis.js"));
const cat = require(join(outDir, "mcn/gmv-category.js"));

// ---- Klien Supabase palsu ---------------------------------------------------------
const MAX_ROWS = 1000;
function makeFakeDb(seed = []) {
  const table = seed.map((r) => ({ ...r }));
  let nextId = table.length + 1;
  const stats = { inserts: 0, selects: 0 };
  let beforeInsert = null; // hook utk simulasi upload bersamaan

  const uniqKey = (r) => (r.username == null ? null : `${r.platform}|${r.username.toLowerCase()}`);

  function selectBuilder(cols) {
    const filters = [];
    let orderCol = null;
    let range = null;
    const run = () => {
      stats.selects++;
      let rows = table.filter((r) => filters.every(([c, v]) => r[c] === v));
      if (orderCol) rows = [...rows].sort((a, b) => (a[orderCol] < b[orderCol] ? -1 : a[orderCol] > b[orderCol] ? 1 : 0));
      if (range) rows = rows.slice(range[0], range[1] + 1);
      rows = rows.slice(0, MAX_ROWS); // max-rows server
      const keys = cols.split(",").map((c) => c.trim());
      return { data: rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k] ?? null]))), error: null };
    };
    const b = {
      eq(c, v) { filters.push([c, v]); return b; },
      order(c) { orderCol = c; return b; },
      range(f, t) { range = [f, t]; return b; },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    return b;
  }

  const client = {
    from() {
      return {
        select: (cols) => selectBuilder(cols),
        insert(rows) {
          return {
            select() {
              return {
                then(res, rej) {
                  if (beforeInsert) { const h = beforeInsert; beforeInsert = null; h(); }
                  const existing = new Set(table.map(uniqKey).filter(Boolean));
                  const seen = new Set();
                  for (const r of rows) {
                    const k = uniqKey(r);
                    if (k && (existing.has(k) || seen.has(k))) {
                      return Promise.resolve({
                        data: null,
                        error: {
                          code: "23505",
                          message: 'duplicate key value violates unique constraint "mcn_creators_platform_username_uniq"',
                        },
                      }).then(res, rej);
                    }
                    if (k) seen.add(k);
                  }
                  const created = rows.map((r) => {
                    const row = { id: `c${String(nextId++).padStart(6, "0")}`, ...r };
                    table.push(row);
                    stats.inserts++;
                    return { id: row.id, username: row.username };
                  });
                  return Promise.resolve({ data: created, error: null }).then(res, rej);
                },
              };
            },
          };
        },
        update(patch) {
          return {
            eq(_c, id) {
              const row = table.find((r) => r.id === id);
              if (row) Object.assign(row, patch);
              return Promise.resolve({ error: null });
            },
          };
        },
      };
    },
  };
  return { client, table, stats, setBeforeInsert: (f) => { beforeInsert = f; } };
}

const N = 1500;
function seedCreators(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `c${String(i + 1).padStart(6, "0")}`,
    platform: "tiktok",
    username: `user${i + 1}`,
    name: `User ${i + 1}`,
    city: null,
    creator_level: null,
    binding_status: null,
    owner_cpm_id: null,
    status: "aktif",
  }));
}

// Algoritma LAMA (mcn-ingest.ts sebelum fix): satu select tanpa paging, cocok lower(username).
async function legacyResolve(supabase, platform, rows) {
  const { data } = await supabase
    .from("mcn_creators")
    .select("id, username, name, city, creator_level, binding_status, owner_cpm_id, status")
    .eq("platform", platform);
  const byUsername = new Map();
  for (const c of data ?? []) if (c.username) byUsername.set(c.username.toLowerCase(), c);
  const toInsert = [];
  const seen = new Set();
  for (const r of rows) {
    const k = r.username.toLowerCase();
    if (byUsername.has(k) || seen.has(k)) continue;
    seen.add(k);
    toInsert.push({ name: r.name, username: r.username, platform, status: "aktif" });
  }
  if (toInsert.length === 0) return { ok: true };
  const { error } = await supabase.from("mcn_creators").insert(toInsert).select("id, username");
  return error ? { ok: false, message: error.message } : { ok: true };
}

// Upload Live berisi kreator lama (termasuk di luar 1000 baris pertama) + 2 kreator baru.
const upload = [
  { name: "User 5", username: "user5" },
  { name: "User 1001", username: "user1001" },
  { name: "User 1200", username: "@User1200 " }, // variasi "@", kapital, spasi
  { name: "User 1499", username: "USER1499" },
  { name: "Baru Satu", username: "baru_satu" },
  { name: "Baru Dua", username: "@baru_dua" },
  { name: "Baru Dua", username: "Baru_Dua" }, // duplikat dalam file
];

// ---- 1. Reproduksi bug dengan algoritma lama -------------------------------------
{
  const db = makeFakeDb(seedCreators(N));
  const { data } = await db.client.from("mcn_creators").select("id").eq("platform", "tiktok");
  eq("fake: select tanpa paging terpotong 1000", data.length, 1000);
  const r = await legacyResolve(db.client, "tiktok", upload);
  eq("LAMA: upload kreator lama di luar 1000 baris → gagal", r.ok, false);
  eq("LAMA: pesan = unique username", /mcn_creators_platform_username_uniq/.test(r.message ?? ""), true);
}

// ---- 2. Resolver baru ---------------------------------------------------------------
{
  const db = makeFakeDb(seedCreators(N));
  const r = await match.resolveCreatorsByUsername(db.client, "tiktok", upload);
  eq("BARU: resolve ok", r.ok, true);
  eq("BARU: hanya 2 kreator baru dibuat", db.stats.inserts, 2);
  eq("BARU: total master", db.table.length, N + 2);
  eq("BARU: autoCreated", r.autoCreated, ["baru_satu", "baru_dua"]);
  eq("BARU: user1200 → master lama", r.byUsername?.get(match.normalizeUsername("@User1200 "))?.id, "c001200");
  eq("BARU: user1499 → master lama", r.byUsername?.get("user1499")?.id, "c001499");
  eq("BARU: user5 → master lama", r.byUsername?.get("user5")?.id, "c000005");
  eq("BARU: username disimpan tanpa @", db.table.at(-1).username, "baru_dua");
  eq("BARU: paging membaca >1 halaman", db.stats.selects >= 2, true);

  // Re-upload file yang sama → tidak ada insert lagi.
  const before = db.stats.inserts;
  const r2 = await match.resolveCreatorsByUsername(db.client, "tiktok", upload);
  eq("Re-upload: ok", r2.ok, true);
  eq("Re-upload: 0 insert", db.stats.inserts - before, 0);
}

// ---- 3. Master besar tepat kelipatan halaman (2000) & master dgn "@" lama -------------
{
  const seed = seedCreators(2000);
  seed[1899].username = "@Legacy_At"; // data lama tersimpan dgn "@"
  const db = makeFakeDb(seed);
  const r = await match.resolveCreatorsByUsername(db.client, "tiktok", [
    { name: "x", username: "user2000" },
    { name: "y", username: "legacy_at" },
  ]);
  eq("2000 baris: ok", r.ok, true);
  eq("2000 baris: 0 insert", db.stats.inserts, 0);
  eq("master '@Legacy_At' cocok dgn 'legacy_at'", r.byUsername?.get("legacy_at")?.id, "c001900");
}

// ---- 4. Fallback nama: hanya master tanpa username, diklaim sekali ---------------------
{
  const seed = seedCreators(1200);
  seed.push({ id: "c009999", platform: "tiktok", username: null, name: "Budi Jajan", status: "aktif" });
  const db = makeFakeDb(seed);
  const r = await match.resolveCreatorsByUsername(db.client, "tiktok", [
    { name: "Budi Jajan", username: "budijajan" },
    { name: "budi  jajan", username: "budi_lain" }, // nama sama, username lain → kreator baru
    { name: "User 3", username: "user3_baru" }, // nama sama dgn master yg SUDAH ber-username
  ]);
  eq("fallback: ok", r.ok, true);
  eq("fallback: backfill username", db.table.find((x) => x.id === "c009999").username, "budijajan");
  eq("fallback: nama kembar tidak menimpa", r.byUsername?.get("budi_lain")?.id !== "c009999", true);
  eq("fallback: master ber-username tidak dibajak", db.table.find((x) => x.id === "c000003").username, "user3");
  eq("fallback: 2 insert", db.stats.inserts, 2);
}

// ---- 5. Upload bersamaan: kreator muncul di sela baca & insert → retry sekali ----------
{
  const db = makeFakeDb(seedCreators(1100));
  db.setBeforeInsert(() => db.table.push({ id: "c_race", platform: "tiktok", username: "Race_Creator", name: "Race", status: "aktif" }));
  const r = await match.resolveCreatorsByUsername(db.client, "tiktok", [
    { name: "Race", username: "race_creator" },
    { name: "New", username: "new_one" },
  ]);
  eq("race: ok setelah retry", r.ok, true);
  eq("race: pakai master yg dibuat proses lain", r.byUsername?.get("race_creator")?.id, "c_race");
}

// ---- 6. Parser header Content & Live ------------------------------------------------
const filter = { name: "Filter", cells: [["Start date", "End date", "Creator level"], ["20261101", "20261107", ""]] };
{
  const content = {
    name: "Data",
    cells: [
      ["Creator name", "Creator ID", "Binding status", "Creator city", "Creator level", "Sales value",
        "Orders", "AOV", "Redemption amount", "Redeemed orders", "New posts", "Posts with sales",
        "LIVE streams", "Valid LIVE streams"],
      ["Heylend", "@heylend", "Bound creators", "Bandung", "Lv2", "1500000.5", "10", "150000", "900000", "6", "4", "2", "1", "1"],
    ],
  };
  eq("Content: terdeteksi Creator Analysis", ca.isCreatorAnalysisWorkbook([filter, content]), true);
  const p = ca.parseCreatorAnalysisWorkbook([filter, content]);
  eq("Content: ok", p.ok, true);
  eq("Content: username tanpa @", p.rows?.[0]?.username, "heylend");
  eq("Content: sales", p.rows?.[0]?.salesValue, 1500000.5);
  eq("Content: live vs valid live tidak tertukar", [p.rows?.[0]?.liveStreams, p.rows?.[0]?.validLiveStreams], [1, 1]);
  eq("Content: city/level", [p.rows?.[0]?.city, p.rows?.[0]?.creatorLevel], ["Bandung", "Lv2"]);
}
{
  const live = {
    name: "Data",
    cells: [
      ["Creator name", "Creator username", "Binding status", "City", "Level", "LIVE GMV (Rp)", "LIVE orders",
        "LIVE streams", "Valid LIVE streams"],
      ["Sobat Live", "SobatLive", "Bound creators", "Jakarta", "Lv3", "250000", "3", "5", "4"],
      ["", "", "", "", "", "", "", "", ""],
    ],
  };
  eq("Live: terdeteksi Creator Analysis", ca.isCreatorAnalysisWorkbook([filter, live]), true);
  const p = ca.parseCreatorAnalysisWorkbook([filter, live]);
  eq("Live: ok", p.ok, true);
  eq("Live: 1 baris", p.rows?.length, 1);
  eq("Live: GMV → salesValue", p.rows?.[0]?.salesValue, 250000);
  eq("Live: orders", p.rows?.[0]?.orders, 3);
  eq("Live: streams", [p.rows?.[0]?.liveStreams, p.rows?.[0]?.validLiveStreams], [5, 4]);
}
{
  const videoList = { name: "Data", cells: [["Post ID", "Creator ID", "Sales value"], ["1", "a", "2"]] };
  eq("Video List bukan Creator Analysis", ca.isCreatorAnalysisWorkbook([filter, videoList]), false);
}

// ---- 7. Kategori upload: hanya Content & Live --------------------------------------
eq("upload pilihan", cat.UPLOAD_CATEGORIES.map((c) => c.label), ["Content", "Live"]);
eq("upload keys", cat.UPLOAD_CATEGORIES.map((c) => c.key), ["all", "live"]);
eq("'content' → all", cat.parseGmvCategory("Content"), "all");
eq("dining bukan upload", cat.isUploadCategory("dining"), false);
eq("live upload", cat.isUploadCategory("live"), true);
eq("data lama tetap terbaca (label ttd)", cat.gmvCategoryLabel("ttd"), "Things to Do (TTD)");

rmSync(outDir, { recursive: true, force: true });
console.log(`QC creator-match (bug username_uniq >1000 kreator): ${pass} lolos, ${fail} gagal`);
if (fail > 0) {
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}
