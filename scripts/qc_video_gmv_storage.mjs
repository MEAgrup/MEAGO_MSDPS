// QC lanjutan GMV Video Mingguan (laporan Rizal 14 Nov 2026, sesudah PR #62):
//   1. File export TikTok GO NYATA (34 kolom, > 2 MB) gagal "unexpected response from
//      server" karena file dikirim lewat server action (batas body 2 MB di
//      next.config.mjs). Sekarang file diunggah ke Supabase Storage (signed upload URL,
//      pola Laporan Merchant) dan server mem-parse dari Storage. Diuji di sini:
//        - workbook sintetis 34 kolom > 2 MB terbaca utuh oleh jalur buffer server;
//        - guard sumber: form tidak lagi mengirim file/teks lewat body server action.
//   2. Kategori upload All / Dining / Accommodation / TTD.
//   3. Daftar brand yang DIKECUALIKAN dari perhitungan GMV Video (dibaca dari DB, bukan
//      hard-code) — diterapkan saat laporan dibaca.
//   + export v2 (header "Industry" / "Current status") dikenali, baris pecahan
//     post × outlet DIJUMLAH (bukan "terakhir menang"), post Invalid tidak dihitung.
//
// Pakai: node scripts/qc_video_gmv_storage.mjs

import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const ROOT = new URL("..", import.meta.url).pathname;
const require = createRequire(import.meta.url);
const XLSX = require("xlsx");

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) pass++;
  else {
    fail++;
    failures.push(detail ? `${name} — ${detail}` : name);
  }
}
function eq(name, actual, expected) {
  check(name, Object.is(actual, expected), `harap ${JSON.stringify(expected)}, dapat ${JSON.stringify(actual)}`);
}

// Di dalam node_modules/.cache supaya `require("xlsx")` dari JS hasil kompilasi ter-resolve.
mkdirSync(join(ROOT, "node_modules/.cache"), { recursive: true });
const outDir = mkdtempSync(join(ROOT, "node_modules/.cache/qc-vgs-"));
try {
  execFileSync(
    "npx",
    [
      "tsc",
      join(ROOT, "lib/mcn/video-ingest.ts"),
      join(ROOT, "lib/mcn/gmv-video-exclusion.ts"),
      join(ROOT, "lib/mcn/file-read.ts"),
      join(ROOT, "lib/mcn/creator-monthly-report.ts"),
      "--outDir", outDir, "--module", "commonjs", "--target", "es2022",
      "--moduleResolution", "node", "--skipLibCheck", "--strict", "--esModuleInterop",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("Gagal transpile lib:", e.stdout?.toString() || e.message);
  process.exit(1);
}

const vi = require(join(outDir, "video-ingest.js"));
const ex = require(join(outDir, "gmv-video-exclusion.js"));
const fr = require(join(outDir, "file-read.js"));
const mr = require(join(outDir, "creator-monthly-report.js"));

// ---- Fixture: export TikTok GO "Content Analysis › Video List" v2, 34 kolom ---------
const V2_34 = [
  "Industry", "Current status", "Creator type", "Post ID", "Post link", "Post title", "Post date", "Duration",
  "Task type", "Product ID", "Location ID", "Location name", "Location city", "Location region", "Merchant",
  "Creator name", "Creator ID", "Creator link status", "Creator city", "Creator province", "Creator level",
  "Sales value", "Orders", "Redemption amount", "Redeemed orders", "Video views", "CTR", "CVR", "AOV",
  "Video completion rate", "Like rate", "Comment rate", "Share rate", "Product name",
];
eq("fixture: 34 kolom", V2_34.length, 34);

function v2Row(o) {
  const base = {
    Industry: "Dining", "Current status": "Valid posts", "Creator type": "Managed creators",
    "Post ID": "7600000000000000001", "Post link": "https://www.tiktok.com/@x/video/7600000000000000001",
    "Post title": "AYCE cuma 99rb buruan klik tag lokasi #kuliner #bandung", "Post date": "20261103",
    Duration: "22", "Task type": "Collaboration package", "Product ID": "1729000000000000001",
    "Location ID": "4220001", "Location name": "Sushi Yay! - Gatsu", "Location city": "Jakarta Selatan",
    "Location region": "DKI Jakarta", Merchant: "GoFood by Gojek", "Creator name": "Ika Novi",
    "Creator ID": "ikanovi2", "Creator link status": "Linked creators", "Creator city": "Bandung",
    "Creator province": "Jawa Barat", "Creator level": "Lv.2", "Sales value": "1500.5", Orders: "3",
    "Redemption amount": "0", "Redeemed orders": "0", "Video views": "101", CTR: "0.0094", CVR: "0.01",
    AOV: "500.16", "Video completion rate": "0.4", "Like rate": "0.0396", "Comment rate": "0",
    "Share rate": "0", "Product name": "Paket AYCE Premium 2 orang",
  };
  const r = { ...base, ...o };
  return V2_34.map((h) => r[h] ?? "");
}
const book = (filter, rows) => [
  { name: "Filter", cells: [["Start date", "End date", "Industry", "Post date(Selected date range)"], filter] },
  { name: "Data", cells: [V2_34, ...rows] },
];
const W1 = ["20261101", "20261107", "Dining", "Within selected date range"];

// ===== 1. Export v2: Industry / Current status dikenali ===============================
{
  const r = vi.parseVideoGmvAny(book(W1, [
    v2Row({}),
    // pecahan: post yang sama, outlet yang sama, baris kedua -> DIJUMLAH
    v2Row({ "Sales value": "499.5", Orders: "1", "Video views": "0" }),
    // post yang sama, outlet LAIN (brand lain) -> baris terpisah
    v2Row({ "Location ID": "4229999", "Location name": "Kopi Kenangan - Dago", "Sales value": "100", Orders: "1" }),
    // post invalid -> tidak dihitung
    v2Row({ "Post ID": "7600000000000000002", "Current status": "Invalid posts", "Sales value": "9999" }),
    // kategori lain (Accommodation)
    v2Row({ "Post ID": "7600000000000000003", Industry: "Accommodations", "Location ID": "5550001",
      "Location name": "Hotel Santika - Bandung", "Sales value": "2000000", Orders: "1" }),
  ]));
  check("v2: export 34 kolom diterima", r.ok, r.ok ? "" : r.error);
  if (r.ok) {
    eq("v2: kategori file dari sheet Filter", r.fileCategory, "dining");
    const agg = vi.aggregateVideoRows(r.rows, r.additiveFragments);
    eq("v2: pecahan dijumlah, beda outlet terpisah, invalid dibuang -> 3 baris", agg.rows.length, 3);
    const gatsu = agg.rows.find((x) => x.locationId === "4220001");
    eq("v2: GMV pecahan dijumlah (1500.5 + 499.5)", gatsu?.salesValue, 2000);
    eq("v2: orders pecahan dijumlah", gatsu?.orders, 4);
    eq("v2: kategori baris dari kolom Industry", gatsu?.category, "dining");
    eq("v2: nama lokasi tersimpan (untuk pengecualian brand)", gatsu?.locationName, "Sushi Yay! - Gatsu");
    eq("v2: 'Accommodations' -> accommodation",
      agg.rows.find((x) => x.locationId === "5550001")?.category, "accommodation");
    eq("v2: 1 pecahan tercatat digabung", agg.merged, 1);
    check("v2: post invalid dilaporkan di skipped (tidak diam-diam)",
      r.skipped.some((s) => /invalid/i.test(s.reason)));
  }
}

// ===== 2. Kategori upload All / Dining / Accommodation / TTD ==========================
{
  eq("kategori: daftar pilihan upload", JSON.stringify(vi.VIDEO_UPLOAD_CATEGORIES.map((c) => c.key)),
    JSON.stringify(["all", "dining", "accommodation", "ttd"]));
  const r = vi.parseVideoGmvAny(book(["20261101", "20261107", "", "x"], [
    v2Row({}),
    v2Row({ "Post ID": "7600000000000000003", Industry: "Accommodation", "Location ID": "5550001" }),
    v2Row({ "Post ID": "7600000000000000004", Industry: "", "Location ID": "6660001" }),
  ]));
  check("kategori: parse ok", r.ok, r.ok ? "" : r.error);
  if (r.ok) {
    const all = vi.applyUploadCategory(r, "all");
    check("kategori All: semua baris masuk", all.ok && all.rows.length === 3);
    if (all.ok) eq("kategori All: industri kosong -> null (tidak ditebak)", all.rows[2].category, null);
    const din = vi.applyUploadCategory(r, "dining");
    check("kategori Dining: baris Accommodation disaring", din.ok && din.rows.length === 2);
    if (din.ok) {
      check("kategori Dining: penyaringan dilaporkan", din.skipped.some((s) => s.reason.includes("Accommodation")));
      eq("kategori Dining: industri kosong ikut pilihan", din.rows.find((x) => x.locationId === "6660001")?.category, "dining");
    }
    const bad = vi.applyUploadCategory(r, "live");
    check("kategori: nilai asing ditolak", !bad.ok);
  }
  // File export Dining diunggah sebagai TTD -> tolak (salah pilih kategori).
  const rd = vi.parseVideoGmvAny(book(W1, [v2Row({})]));
  const mis = rd.ok ? vi.applyUploadCategory(rd, "ttd") : rd;
  check("kategori: Filter Dining tapi dipilih TTD -> ditolak", !mis.ok && /Dining/.test(mis.error ?? ""));
}

// ===== 3. Brand dikecualikan ===========================================================
{
  const rows = [
    { creatorId: "a", locationName: "Sushi Yay! - Gatsu", gmv: 100 },
    { creatorId: "a", locationName: "SUSHI YAY - Dago", gmv: 50 },
    { creatorId: "b", locationName: "Kopi Kenangan - Dago", gmv: 70 },
    { creatorId: "b", locationName: null, gmv: 30 },
  ];
  const s = ex.splitExcludedBrands(rows, ["Sushi Yay", "  "]);
  eq("exclude: 2 baris Sushi Yay dibuang (beda kapital/tanda baca tetap cocok)", s.excluded.length, 2);
  eq("exclude: sisanya dihitung", s.kept.length, 2);
  eq("exclude: hitungan per brand", s.byBrand.get("Sushi Yay"), 2);
  check("exclude: tanpa nama lokasi tidak dikecualikan", s.kept.some((r) => r.locationName === null));
  eq("exclude: daftar kosong -> tidak ada yang dibuang", ex.splitExcludedBrands(rows, []).kept.length, 4);
  eq("exclude: normalisasi nama brand", ex.normalizeBrandName("  Sushi   Yay!  "), "Sushi Yay!");
  check("exclude: nama brand terlalu pendek ditolak (cegah salah cocok massal)", ex.validateBrandName("ab") !== null);
  check("exclude: nama brand wajar diterima", ex.validateBrandName("Sushi Yay") === null);

  // 27 brand (jumlah Rizal) — semua terbaca, tidak dibatasi.
  const many = Array.from({ length: 27 }, (_, i) => `Brand Uji ${i + 1}`);
  const rows27 = many.map((b, i) => ({ locationName: `${b} - Outlet`, gmv: i }));
  eq("exclude: 27 brand diterapkan semua", ex.splitExcludedBrands(rows27, many).excluded.length, 27);
}

// ===== 4. Report Kreator Bulanan: beberapa baris per video (beda outlet) dijumlah ======
{
  const rep = mr.buildCreatorMonthlyReport({
    year: 2026, month: 11, summary: [], categories: [],
    videos: [
      { video_id: "v1", video_title: "t", period_start: "2026-11-01", views: 100, likes: 0, sales_value: 1000, orders: 1 },
      { video_id: "v1", video_title: "t", period_start: "2026-11-01", views: 0, likes: 0, sales_value: 500, orders: 1 },
    ],
  });
  eq("report: GMV video lintas outlet dijumlah", rep.totals.video?.gmv, 1500);
  eq("report: jumlah video dihitung unik", rep.totals.video?.videos, 1);
}

// ===== 5. File > 2 MB lewat jalur buffer server (Storage) =============================
{
  const limitSrc = readFileSync(join(ROOT, "next.config.mjs"), "utf-8");
  const m = /bodySizeLimit:\s*"(\d+)mb"/.exec(limitSrc);
  const limitBytes = m ? Number(m[1]) * 1024 * 1024 : 1024 * 1024;

  const rows = [];
  for (let i = 0; i < 9000; i++) {
    rows.push(v2Row({
      "Post ID": String(7600000000000000000n + BigInt(i)),
      "Post link": `https://www.tiktok.com/@kreator${i % 400}/video/${7600000000000000000n + BigInt(i)}`,
      "Creator ID": `kreator${i % 400}`, "Creator name": `Kreator ${i % 400}`,
      "Location ID": String(4220000 + (i % 150)), "Location name": `Brand ${i % 30} - Outlet ${i % 150}`,
      "Sales value": String((i % 13) * 49000.5), Orders: String(i % 13),
    }));
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Start date", "End date", "Industry"], ["20261101", "20261107", "Dining"]]), "Filter");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([V2_34, ...rows]), "Data");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  check(`besar: file sintetis > batas server action (${buf.length} B > ${limitBytes} B)`, buf.length > limitBytes);
  check("besar: file sintetis > 2 MB", buf.length > 2 * 1024 * 1024);

  const sheets = fr.readWorkbookSheetsFromBuffer(buf, "ContentAnalysis_VideoList_20261101_20261107.xlsx");
  const r = vi.parseVideoGmvAny(sheets);
  check("besar: file > 2 MB terbaca & ter-parse", r.ok, r.ok ? "" : r.error);
  if (r.ok) {
    eq("besar: semua baris terbaca", r.rows.length, 9000);
    const agg = vi.aggregateVideoRows(r.rows, r.additiveFragments);
    eq("besar: agregat per video×outlet", agg.rows.length, 9000);
    const ids = new Set(agg.rows.map((x) => x.videoId));
    eq("besar: Post ID 19 digit utuh (tidak dibulatkan)", ids.has("7600000000000008999"), true);
  }
  // CSV juga lewat buffer.
  const csv = Buffer.from([V2_34, rows[0]].map((r) => r.map((c) => `"${c}"`).join(",")).join("\n"), "utf-8");
  const csvSheets = fr.readWorkbookSheetsFromBuffer(csv, "x.csv");
  check("buffer CSV: 1 sheet Data", csvSheets.length === 1 && csvSheets[0].name === "Data");
}

// ===== 6. Guard sumber: file/teks tidak lagi lewat body server action =================
{
  const form = readFileSync(join(ROOT, "app/(app)/meago/gmv-video/upload-form.tsx"), "utf-8");
  const action = readFileSync(join(ROOT, "lib/actions/video-ingest.ts"), "utf-8");
  check("guard: form mengunggah ke Storage (uploadToSignedUrl)", form.includes("uploadToSignedUrl"));
  check("guard: form tidak memakai useActionState dengan input file", !/useActionState/.test(form));
  check("guard: server action tidak membaca formData file", !/formData\.get\(["']file["']\)/.test(action));
  check("guard: server action tidak membaca teks tempelan dari body", !/formData\.get\(["']paste["']\)/.test(action));
  check("guard: server action mengunduh dari Storage", /\.download\(/.test(action));
}

rmSync(outDir, { recursive: true, force: true });
for (const f of failures) console.log("  ✗ " + f);
console.log(`\nQC video-gmv-storage: ${pass} lolos, ${fail} gagal`);
process.exit(fail > 0 ? 1 : 0);
