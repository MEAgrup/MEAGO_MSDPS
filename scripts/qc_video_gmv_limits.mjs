// QC bug 2026-12-01 (lapor Rizal, CM Lead): Upload GMV Video Mingguan lewat Template Baku
// gagal "numeric field overflow".
//
// Akar masalah: (1) parsePlainNumber membuang SEMUA koma, jadi angka format Indonesia
// "306336120,270811" (koma desimal, nilai Sales value TikTok 6 desimal) terbaca
// 306.336.120.270.811 — melewati sales_value numeric(15,2); (2) tidak ada cek batas
// kolom, jadi SATU sel seperti itu menggagalkan seluruh upload tanpa tahu baris mana.
//
// Dikunci di sini:
//   · parsePlainNumber mengenali koma desimal & titik ribuan ID; format EN lama tetap.
//   · checkVideoRowLimits melewati & melaporkan baris di luar kapasitas kolom
//     (GMV ≥ 10 triliun, conversion ≥ 1000, orders > int4), baris lain tetap masuk.
//   · File banyak baris (30.000 baris Template Baku) terparse utuh, termasuk angka
//     besar yang masih sah (9.999.999.999.999,99).
//   · Pecahan export yang dijumlah lalu melewati batas juga tertangkap.
//
// Pakai: node scripts/qc_video_gmv_limits.mjs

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

const outDir = mkdtempSync(join(tmpdir(), "qc-vg-limits-"));
try {
  execFileSync(
    "npx",
    [
      "tsc",
      join(ROOT, "lib/mcn/video-ingest.ts"),
      "--outDir", outDir,
      "--module", "commonjs", "--target", "es2022", "--moduleResolution", "node", "--skipLibCheck", "--strict",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("Gagal transpile lib:", e.stdout?.toString() || e.message);
  process.exit(1);
}
const vi = require(join(outDir, "video-ingest.js"));

// ---- 1. parsePlainNumber ----------------------------------------------------------
const P = vi.parsePlainNumber;
eq("EN desimal 6 digit", P("306336120.270811"), 306336120.270811);
eq("EN ribuan koma", P("1,234.56"), 1234.56);
eq("EN ribuan koma tanpa desimal", P("1,500"), 1500);
eq("titik tunggal tetap desimal (perilaku lama)", P("1.500"), 1.5);
eq("ID koma desimal 6 digit (penyebab overflow)", P("306336120,270811"), 306336120.270811);
eq("ID koma desimal 2 digit", P("1500000,50"), 1500000.5);
eq("ID titik ribuan berulang", P("1.500.000"), 1500000);
eq("ID titik ribuan + koma desimal", P("1.500.000,75"), 1500000.75);
eq("ID satu grup ribuan + koma desimal", P("2.500,5"), 2500.5);
eq("nol", P("0.000000"), 0);
eq("kosong", P(""), null);
eq("bukan angka", P("Rp abc"), null);

// ---- 2. checkVideoRowLimits ---------------------------------------------------------
const base = {
  username: "kreator_a", name: "Kreator A", videoTitle: null, views: 10, likes: 1, comments: 0, shares: 0,
  orders: 1, conversionRate: 0.5, locationId: null, locationName: null, category: null,
};
const L = vi.VIDEO_GMV_LIMITS;
const lim = vi.checkVideoRowLimits([
  { ...base, videoId: "ok-max", salesValue: L.salesValue },
  { ...base, videoId: "ovf-gmv", salesValue: 306336120270811 },
  { ...base, videoId: "ovf-conv", salesValue: 1, conversionRate: 1000 },
  { ...base, videoId: "ovf-orders", salesValue: 1, orders: 3_000_000_000 },
  { ...base, videoId: "ok-null", salesValue: null },
]);
eq("baris sah tetap (termasuk GMV maks numeric(15,2))", lim.rows.map((r) => r.videoId), ["ok-max", "ok-null"]);
eq("3 baris di luar batas dilaporkan", lim.skipped.length, 3);
eq("pesan menyebut video & nilai GMV", lim.skipped[0].reason.includes("ovf-gmv") && lim.skipped[0].reason.includes("306336120270811"), true);
eq("pesan conversion", lim.skipped[1].reason.includes("Conversion Rate 1000"), true);
eq("pesan orders", lim.skipped[2].reason.includes("Video Orders 3000000000"), true);

// ---- 3. Template Baku banyak baris (30.000) dengan format angka campuran ------------
const N = 30000;
const header = [...vi.VIDEO_GMV_TEMPLATE_HEADERS];
const data = [header];
for (let i = 0; i < N; i++) {
  // Variasi: EN polos, ID koma desimal, ID titik ribuan, angka besar sah.
  const gmv = i % 4 === 0 ? "306336120.270811" : i % 4 === 1 ? "306336120,270811" : i % 4 === 2 ? "1.500.000" : "9999999999999.99";
  data.push([`kreator_${i % 1500}`, `Kreator ${i % 1500}`, `74300000${i}`, "Judul", "1200", "80", "5", "3", gmv, "4", "0.33", "", ""]);
}
// Satu sel rusak: kolom GMV berisi Video ID (19 digit) → harus dilewati, bukan gagal semua.
data.push(["kreator_x", "Kreator X", "vid-rusak", "Judul", "1", "1", "1", "1", "7430000000000000001", "1", "1", "", ""]);
const sheets = [
  { name: "Filter", cells: [["Start date", "End date"], ["20261122", "20261128"]] },
  { name: "Data", cells: data },
];
const t0 = Date.now();
const parsed = vi.parseVideoGmvAny(sheets);
eq("template 30.001 baris terparse", parsed.ok && parsed.rows.length, N + 1);
const agg = vi.aggregateVideoRows(parsed.rows, parsed.additiveFragments);
const checked = vi.checkVideoRowLimits(agg.rows);
eq("30.000 baris lolos cek batas", checked.rows.length, N);
eq("1 baris rusak dilewati & dilaporkan", checked.skipped.map((s) => s.reason.startsWith("Video vid-rusak")), [true]);
eq("tak ada GMV di atas numeric(15,2) yang lolos", checked.rows.every((r) => (r.salesValue ?? 0) <= L.salesValue), true);
eq("koma desimal ID terbaca benar", checked.rows[1].salesValue, 306336120.270811);
eq("titik ribuan ID terbaca benar", checked.rows[2].salesValue, 1500000);
eq("parse + cek 30.000 baris < 5 dtk", Date.now() - t0 < 5000, true);

// ---- 4. Pecahan export yang dijumlah melewati batas tertangkap --------------------
const frag = { ...base, videoId: "p1", salesValue: 6e12, locationId: "L1" };
const summed = vi.aggregateVideoRows([frag, { ...frag }], true);
eq("pecahan dijumlah → 1 baris", summed.rows.length, 1);
eq("jumlah 12 triliun dilewati", vi.checkVideoRowLimits(summed.rows).rows.length, 0);

rmSync(outDir, { recursive: true, force: true });
console.log(`QC video-gmv-limits (numeric overflow, angka besar, file banyak baris): ${pass} lolos, ${fail} gagal`);
if (fail > 0) {
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}
