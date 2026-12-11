// QC "Import Bulking" Merchant Deals (lib/deals/import-rows.ts) — tanpa DB.
//
// Melindungi permintaan Bizdev 6 Des 2026: kolom pertama template = Kode/Leads ID
// (leads.code di Pool Lead), data merchant ditarik otomatis dari lead, dan kode
// lead TIDAK disimpan sebagai Deal ID / unique_id / brand_name.
//   1. Template: header persis + contoh baris format LEAD-YYYYMM-NNNN.
//   2. Parser: header baru, variasi label ("Kode/ Leads ID", "Bentuk Kerja Sama"),
//      dan alias lama "Unique_ID" — termasuk round-trip lewat file .xlsx (SheetJS).
//   3. planDealImport: mapping lead → kolom deal, validasi per baris (Kode kosong,
//      tidak ditemukan, lead bukan Dealing/Renewal, aturan lama tetap), lead yang
//      sama boleh diimpor dua kali, data lead belum lengkap tetap masuk.
//
// Pakai: node scripts/qc_deal_import_leads.mjs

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
function check(name, cond, detail) {
  if (cond) pass++;
  else {
    fail++;
    failures.push(detail ? `${name} — ${detail}` : name);
  }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `harap ${e}, dapat ${a}`);
}

const outDir = mkdtempSync(join(tmpdir(), "qc-deal-import-"));
try {
  execFileSync(
    "npx",
    [
      "tsc",
      join(ROOT, "lib/deals/import-rows.ts"),
      "--outDir",
      outDir,
      "--rootDir",
      join(ROOT, "lib"),
      "--module",
      "commonjs",
      "--target",
      "es2022",
      "--moduleResolution",
      "node",
      "--skipLibCheck",
      "--strict",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("Gagal transpile lib:", e.stdout?.toString() || e.message);
  process.exit(1);
}

try {
  const m = require(join(outDir, "deals/import-rows.js"));
  const { IMPORT_TEMPLATE_HEADERS, EXAMPLE_ROWS, rowsFromAoa, planDealImport, normalizeLeadCode } = m;

  // ===== 1. Template =====================================================
  eq("template: header persis", [...IMPORT_TEMPLATE_HEADERS], [
    "Kode_Leads_ID",
    "Bentuk_Kerjasama",
    "Nominal",
    "Benefit_Diberikan",
    "Visit_Mulai",
    "Visit_Berakhir",
    "Jumlah_Kreator",
    "Jumlah_Konten",
    "Link_Brief",
  ]);
  check("template: Unique_ID tidak lagi di header", !IMPORT_TEMPLATE_HEADERS.includes("Unique_ID"));
  for (const r of EXAMPLE_ROWS) {
    check(`template: contoh kode ${r[0]} berformat LEAD-YYYYMM-NNNN`, /^LEAD-\d{6}-\d{4}$/.test(String(r[0])));
    eq(`template: contoh ${r[0]} jumlah kolom`, r.length, IMPORT_TEMPLATE_HEADERS.length);
  }

  // ===== 2. Parser ========================================================
  const base = ["Berbayar", "1.500.000", "Free Meals", "2026-12-20 10:00", "2026-12-20 14:00", 3, 5, "https://x"];
  const rowNew = rowsFromAoa([[...IMPORT_TEMPLATE_HEADERS], [" lead-202612-0078 ", ...base]]);
  eq("parser: header baru → lead_code", rowNew[0]?.lead_code, "lead-202612-0078");
  eq("parser: header baru → nominal", rowNew[0]?.nominal, "1.500.000");
  eq("parser: header baru → jumlah_kreator", rowNew[0]?.jumlah_kreator, "3");

  const labelHeaders = [
    "Kode/ Leads ID",
    "Bentuk Kerja Sama",
    "Nominal",
    "Benefit Diberikan",
    "Visit Mulai",
    "Visit Berakhir",
    "Jumlah Kreator",
    "Jumlah Konten",
    "Link Brief",
  ];
  const rowLabel = rowsFromAoa([labelHeaders, ["LEAD-202612-0001", ...base]]);
  eq("parser: label berspasi/garis miring → lead_code", rowLabel[0]?.lead_code, "LEAD-202612-0001");
  eq("parser: 'Bentuk Kerja Sama' → bentuk_kerjasama", rowLabel[0]?.bentuk_kerjasama, "Berbayar");
  eq("parser: 'Link Brief' → link_brief", rowLabel[0]?.link_brief, "https://x");

  const oldHeaders = ["Unique_ID", ...IMPORT_TEMPLATE_HEADERS.slice(1)];
  const rowOld = rowsFromAoa([oldHeaders, ["LEAD-202610-0006", ...base]]);
  eq("parser: alias lama Unique_ID → lead_code", rowOld[0]?.lead_code, "LEAD-202610-0006");

  const reordered = rowsFromAoa([
    ["Jumlah_Kreator", "Kode_Leads_ID", "Bentuk_Kerjasama"],
    [2, "LEAD-202612-0002", "Free"],
    ["", "", ""],
  ]);
  eq("parser: urutan kolom bebas + baris kosong dibuang", reordered, [
    {
      lead_code: "LEAD-202612-0002",
      bentuk_kerjasama: "Free",
      nominal: "",
      benefit: "",
      visit_mulai: "",
      visit_berakhir: "",
      jumlah_kreator: "2",
      jumlah_konten: "",
      link_brief: "",
    },
  ]);

  // Round-trip .xlsx (sama seperti downloadDealImportTemplate → parseDealImportFile).
  const XLSX = require(join(ROOT, "node_modules/xlsx"));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[...IMPORT_TEMPLATE_HEADERS], ...EXAMPLE_ROWS]), "Data");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const wb2 = XLSX.read(buf, { type: "buffer", cellDates: true });
  const aoa = XLSX.utils.sheet_to_json(wb2.Sheets[wb2.SheetNames[0]], { header: 1, blankrows: false });
  const rt = rowsFromAoa(aoa);
  eq("round-trip xlsx: jumlah baris", rt.length, EXAMPLE_ROWS.length);
  eq("round-trip xlsx: kode baris 1", rt[0]?.lead_code, String(EXAMPLE_ROWS[0][0]));
  eq("round-trip xlsx: visit baris 1", rt[0]?.visit_mulai, "2026-12-20 10:00");

  // ===== 3. planDealImport ================================================
  const lead = (over) => ({
    id: "uuid-1",
    code: "LEAD-202612-0078",
    brand_name: "Happy coffe 123",
    lead_name: "happy coffe 123",
    crm_status: "Dealing",
    bd_employee_id: "bd-1",
    brand_category: "Dining",
    pic_name_position: "Sari",
    pic_phone: "08123456789",
    ...over,
  });
  const leads = [
    lead({}),
    lead({ id: "uuid-2", code: "LEAD-202612-0079", brand_name: null, lead_name: "Hotel Lama", crm_status: "Renewal" }),
    lead({ id: "uuid-3", code: "LEAD-202612-0080", crm_status: "Follow Up" }),
    lead({ id: "uuid-4", code: "LEAD-202612-0081", bd_employee_id: null, pic_name_position: null, pic_phone: null, brand_category: null }),
  ];
  const byCode = new Map(leads.map((l) => [normalizeLeadCode(l.code), l]));
  const r = (code, over = {}) => ({
    lead_code: code,
    bentuk_kerjasama: "Berbayar",
    nominal: "1.500.000",
    benefit: "Free Meals",
    visit_mulai: "2026-12-20 10:00",
    visit_berakhir: "2026-12-20 14:00",
    jumlah_kreator: "3",
    jumlah_konten: "5",
    link_brief: "",
    ...over,
  });
  const plan = planDealImport(
    [
      r(" lead-202612-0078 "), // 2 ok (case/spasi)
      r("LEAD-202612-0078"), // 3 ok — lead sama diimpor lagi (renewal)
      r(""), // 4 kosong
      r("LEAD-209901-9999"), // 5 tidak ditemukan
      r("LEAD-202612-0080"), // 6 bukan Dealing/Renewal
      r("LEAD-202612-0079", { bentuk_kerjasama: "Barter", nominal: "" }), // 7 ok, Renewal, Free/Barter
      r("LEAD-202612-0081"), // 8 ok, data lead belum lengkap
      r("LEAD-202612-0078", { nominal: "" }), // 9 Berbayar tanpa nominal
      r("LEAD-202612-0078", { jumlah_kreator: "0" }), // 10 kreator 0
      r("LEAD-202612-0078", { visit_mulai: "31/12/2026" }), // 11 format tanggal
      r("LEAD-202612-0078", { bentuk_kerjasama: "Bayar" }), // 12 bentuk tidak dikenal
    ],
    byCode,
  );

  eq("plan: baris masuk", plan.inserts.map((p) => p.row), [2, 3, 7, 8]);
  eq("plan: baris dilewati", plan.skipped.map((s) => s.row), [4, 5, 6, 9, 10, 11, 12]);
  const reason = (row) => plan.skipped.find((s) => s.row === row)?.reason;
  eq("plan: alasan kode kosong", reason(4), "Kode/Leads ID kosong");
  eq("plan: alasan tidak ditemukan", reason(5), "Kode/Leads ID tidak ditemukan: LEAD-209901-9999");
  eq("plan: alasan status lead", reason(6), "[POI/Merchant harus berstatus Dealing atau Renewal] — LEAD-202612-0080");

  const p2 = plan.inserts.find((p) => p.row === 2).payload;
  eq("plan: lead_id dari lead", p2.lead_id, "uuid-1");
  eq("plan: brand_name = leads.brand_name (bukan kode)", p2.brand_name, "Happy coffe 123");
  eq("plan: bd_id = leads.bd_employee_id", p2.bd_id, "bd-1");
  eq("plan: pic_name = leads.pic_name_position", p2.pic_name, "Sari");
  eq("plan: pic_whatsapp dinormalisasi 62", p2.pic_whatsapp, "628123456789");
  eq("plan: nominal diparse", p2.nominal_harga, 1500000);
  eq("plan: visit", [p2.visit_start_date, p2.visit_start_time], ["2026-12-20", "10:00"]);
  check("plan: kode lead tidak disimpan sebagai unique_id", !("unique_id" in p2));
  check("plan: kategori_poi tidak diisi (trigger brand_deals_validate)", !("kategori_poi" in p2));
  check(
    "plan: kode lead tidak muncul di payload mana pun",
    plan.inserts.every((p) => !Object.values(p.payload).includes(p.code)),
  );
  const p7 = plan.inserts.find((p) => p.row === 7).payload;
  eq("plan: brand_name fallback lead_name", p7.brand_name, "Hotel Lama");
  eq("plan: Barter → Free/Barter nominal 0", [p7.bentuk_kerjasama, p7.nominal_harga], ["Free/Barter", 0]);
  const i8 = plan.inserts.find((p) => p.row === 8);
  eq("plan: lead belum lengkap tetap masuk + ditandai", i8.leadMissing, ["BD", "Kategori", "PIC", "WhatsApp"]);
  eq("plan: lead lengkap tidak ditandai", plan.inserts.find((p) => p.row === 2).leadMissing, []);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

console.log(`QC deal import (Kode/Leads ID): ${pass} lulus, ${fail} gagal`);
if (fail) {
  for (const f of failures) console.error("  ✗ " + f);
  process.exit(1);
}
