// QC Import Leads massal (lib/leads/import.ts + lib/leads/import-template.ts).
//
// Menguji: template ↔ parser, kolom wajib, jenis usaha ACC/TTD/Dining, Nama BD,
// duplikat nomor/brand terhadap Pool Lead & di dalam file, CSV, batas baris,
// dan file > 2 MB (harus DITERIMA — jalurnya Storage, bukan body server action
// 2 MB) serta file > 10 MB (ditolak).
//
// Pakai: node scripts/qc_lead_import.mjs

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";

const ROOT = new URL("..", import.meta.url).pathname;
const require = createRequire(import.meta.url);
let pass = 0, fail = 0;
const failures = [];
const check = (name, cond, detail) => (cond ? pass++ : (fail++, failures.push(detail ? `${name} — ${detail}` : name)));
const eq = (name, a, e) => check(name, JSON.stringify(a) === JSON.stringify(e), `harap ${JSON.stringify(e)}, dapat ${JSON.stringify(a)}`);

// Di dalam node_modules/.cache supaya `require("xlsx")` dari JS hasil kompilasi ter-resolve.
mkdirSync(join(ROOT, "node_modules/.cache"), { recursive: true });
const outDir = mkdtempSync(join(ROOT, "node_modules/.cache/qc-lead-import-"));
try {
  execFileSync("npx", ["tsc", ...["import", "import-template", "intake"].map((f) => join(ROOT, `lib/leads/${f}.ts`)),
    "--outDir", outDir, "--module", "commonjs", "--target", "es2022", "--moduleResolution", "node", "--skipLibCheck", "--esModuleInterop"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
} catch (e) {
  console.error("Gagal transpile lib/leads:", e.stdout?.toString() || e.message);
  process.exit(1);
}
const XLSX = require("xlsx");
const L = require(join(outDir, "import.js"));
const { buildLeadImportTemplate } = require(join(outDir, "import-template.js"));

const HEADERS = L.LEAD_IMPORT_COLUMNS.map((c) => c.header);
const BD = [
  { id: "bd-1", full_name: "Sembo Lead" },
  { id: "bd-2", full_name: "Rina BD" },
];
const EXISTING = [
  { code: "LEAD-202611-0001", brand_name: "Hotel Mawar", lead_name: "Hotel Mawar", pic_phone: "6281111111111", phone_normalized: null },
  // lead lama (impor M1) — nomor hanya di phone_normalized format +62
  { code: "LEAD-202601-0007", brand_name: null, lead_name: "Toko Lama", pic_phone: null, phone_normalized: "+6282222222222" },
];
const xlsxBuf = (aoa, sheet = "Data") => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), sheet);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};
const run = (aoa, name = "x.xlsx") => {
  const r = L.readLeadImportWorkbook(xlsxBuf(aoa), name);
  if (!r.ok) return r;
  return { ok: true, ...L.validateLeadImport(r.rows, { bdOptions: BD, existing: EXISTING }) };
};
const row = (o) => HEADERS.map((h) => o[h] ?? "");

// ---- 1. Jenis usaha --------------------------------------------------------------
eq("ACC → Accomodation", L.parseJenisUsaha("acc"), "Accomodation");
eq("Accommodation (2m) → Accomodation", L.parseJenisUsaha(" Accommodation "), "Accomodation");
eq("TTD", L.parseJenisUsaha("TTD"), "TTD");
eq("dining", L.parseJenisUsaha("dining"), "Dining");
eq("Retail ditolak", L.parseJenisUsaha("Retail"), null);

// ---- 2. Template ↔ parser --------------------------------------------------------
{
  const wb = buildLeadImportTemplate({
    bdNames: BD.map((b) => b.full_name),
    businessTypeOptions: { Accomodation: ["ACC - Hotel"], Dining: ["Cafe"], TTD: [] },
  });
  eq("template: sheet", wb.SheetNames, ["Data", "Panduan", "Daftar BD", "Detail Jenis Usaha", "Pilihan"]);
  const hdr = XLSX.utils.sheet_to_json(wb.Sheets.Data, { header: 1 })[0];
  eq("template: header = LEAD_IMPORT_COLUMNS", hdr, HEADERS);
  check("template: memuat Nama BD", XLSX.utils.sheet_to_csv(wb.Sheets["Daftar BD"]).includes("Rina BD"));
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const r = L.readLeadImportWorkbook(buf, "template-import-leads.xlsx");
  const v = L.validateLeadImport(r.rows, { bdOptions: BD, existing: [] });
  eq("template: 2 baris contoh valid", [v.validCount, v.errorCount], [2, 0]);
  eq("template: contoh 1 jadi insert", v.inserts[0], {
    bd_employee_id: "bd-1",
    brand_name: "Hotel Contoh Bandung",
    brand_category: "Accomodation",
    business_type: "ACC - Hotel",
    wilayah: "Jawa Barat",
    source: "Outbound/Scouting Mandiri",
    pic_name_position: "Budi - Marketing Manager",
    pic_phone: "6281234567890",
    web_socmed_link: "https://instagram.com/hotelcontoh",
  });
}

// ---- 3. Header ---------------------------------------------------------------------
{
  const r = run([["Brand / Merchant / POI", "Nama BD"], ["A", "Rina BD"]]);
  check("header wajib hilang ditolak", !r.ok && /Jenis Usaha/.test(r.message), JSON.stringify(r));
  // urutan kolom bebas, tanda * & huruf besar/kecil ditoleransi
  const r2 = run([["jenis usaha *", "NAMA BD*", "Brand / Merchant / POI *"], ["ttd", "rina bd", "Waterpark X"]]);
  eq("header urutan bebas", r2.ok && r2.inserts[0], {
    bd_employee_id: "bd-2", brand_name: "Waterpark X", brand_category: "TTD", business_type: null,
    wilayah: null, source: null, pic_name_position: null, pic_phone: null, web_socmed_link: null,
  });
  const r3 = run([HEADERS]);
  check("tanpa baris data ditolak", !r3.ok);
}

// ---- 4. Error per baris -------------------------------------------------------------
{
  const r = run([
    HEADERS,
    row({ "Brand / Merchant / POI": "Resto Satu", "Nama BD": "Rina BD", "Jenis Usaha": "Dining", "No. WhatsApp PIC": "0812 3333 3333" }), // 2 valid
    row({ "Nama BD": "Rina BD", "Jenis Usaha": "Dining" }), // 3 brand kosong
    row({ "Brand / Merchant / POI": "Resto Dua", "Jenis Usaha": "Dining" }), // 4 BD kosong
    row({ "Brand / Merchant / POI": "Resto Tiga", "Nama BD": "Rina BD" }), // 5 jenis usaha kosong
    row({ "Brand / Merchant / POI": "Toko Empat", "Nama BD": "Rina BD", "Jenis Usaha": "Retail" }), // 6 jenis usaha invalid
    row({ "Brand / Merchant / POI": "Resto Lima", "Nama BD": "Orang Asing", "Jenis Usaha": "Dining" }), // 7 BD tak dikenal
    row({ "Brand / Merchant / POI": "Resto Enam", "Nama BD": "Rina BD", "Jenis Usaha": "Dining", Wilayah: "Jabar", Source: "Iklan" }), // 8
    row({ "Brand / Merchant / POI": "Resto Tujuh", "Nama BD": "Rina BD", "Jenis Usaha": "Dining", "No. WhatsApp PIC": "12" }), // 9 nomor invalid
    row({ "Brand / Merchant / POI": "Resto Delapan", "Nama BD": "Rina BD", "Jenis Usaha": "Dining", Wilayah: "jawa barat", Source: "event" }), // 10 valid (case-insens)
  ]);
  check("baca ok", r.ok, JSON.stringify(r));
  const errs = Object.fromEntries(r.rows.map((x) => [x.rowNumber, x.errors.join(" | ")]));
  eq("baris 2 valid", errs[2], "");
  check("baris 3 brand wajib", /Brand .* wajib/.test(errs[3]), errs[3]);
  check("baris 4 BD wajib", /Nama BD wajib/.test(errs[4]), errs[4]);
  check("baris 5 jenis usaha wajib", /Jenis Usaha wajib/.test(errs[5]), errs[5]);
  check("baris 6 jenis usaha invalid", /Jenis Usaha "Retail" tidak valid/.test(errs[6]), errs[6]);
  check("baris 7 BD tak dikenal", /tidak dikenal/.test(errs[7]), errs[7]);
  check("baris 8 wilayah & source invalid", /Wilayah/.test(errs[8]) && /Source/.test(errs[8]), errs[8]);
  check("baris 9 nomor invalid", /No. WhatsApp "12" tidak valid/.test(errs[9]), errs[9]);
  eq("baris 10 valid", errs[10], "");
  eq("hitungan", [r.validCount, r.errorCount, r.inserts.length], [2, 7, 2]);
  eq("nomor dinormalisasi 62…", r.inserts[0].pic_phone, "6281233333333");
  eq("wilayah/source dikanonisasi", [r.inserts[1].wilayah, r.inserts[1].source], ["Jawa Barat", "Event"]);
}

// ---- 5. Duplikat -------------------------------------------------------------------
{
  const r = run([
    HEADERS,
    row({ "Brand / Merchant / POI": "HOTEL  MAWAR!", "Nama BD": "Rina BD", "Jenis Usaha": "ACC" }), // 2 brand sudah ada (beda kapital/tanda baca)
    row({ "Brand / Merchant / POI": "Villa Baru", "Nama BD": "Rina BD", "Jenis Usaha": "ACC", "No. WhatsApp PIC": "+62 811-1111-1111" }), // 3 nomor sudah ada (pic_phone)
    row({ "Brand / Merchant / POI": "Villa Lain", "Nama BD": "Rina BD", "Jenis Usaha": "ACC", "No. WhatsApp PIC": "082222222222" }), // 4 nomor sudah ada (phone_normalized +62 lama)
    row({ "Brand / Merchant / POI": "Toko Lama", "Nama BD": "Rina BD", "Jenis Usaha": "TTD" }), // 5 brand = lead_name lama
    row({ "Brand / Merchant / POI": "Cafe Kembar", "Nama BD": "Rina BD", "Jenis Usaha": "Dining", "No. WhatsApp PIC": "081300000001" }), // 6 valid
    row({ "Brand / Merchant / POI": "cafe kembar", "Nama BD": "Sembo Lead", "Jenis Usaha": "Dining" }), // 7 brand dobel di file
    row({ "Brand / Merchant / POI": "Cafe Beda", "Nama BD": "Rina BD", "Jenis Usaha": "Dining", "No. WhatsApp PIC": "6281300000001" }), // 8 nomor dobel di file
    row({ "Brand / Merchant / POI": "Cafe Unik", "Nama BD": "Rina BD", "Jenis Usaha": "Dining", "No. WhatsApp PIC": "081300000002" }), // 9 valid
  ]);
  const errs = Object.fromEntries(r.rows.map((x) => [x.rowNumber, x.errors.join(" | ")]));
  check("dup brand vs pool", /brand sudah ada di Pool Lead \(LEAD-202611-0001\)/.test(errs[2]), errs[2]);
  check("dup nomor vs pic_phone", /No. WhatsApp sudah dipakai lead LEAD-202611-0001/.test(errs[3]), errs[3]);
  check("dup nomor vs phone_normalized lama", /sudah dipakai lead LEAD-202601-0007/.test(errs[4]), errs[4]);
  check("dup brand vs lead_name lama", /Pool Lead \(LEAD-202601-0007\)/.test(errs[5]), errs[5]);
  eq("baris pertama dari pasangan dobel tetap valid", errs[6], "");
  check("dup brand di file", /brand sama dengan baris 6/.test(errs[7]), errs[7]);
  check("dup nomor di file", /No. WhatsApp sama dengan baris 6/.test(errs[8]), errs[8]);
  eq("baris 9 valid", errs[9], "");
  eq("hanya baris valid yang di-insert", r.inserts.map((i) => i.brand_name), ["Cafe Kembar", "Cafe Unik"]);
}

// ---- 6. CSV & sheet "Data" dipilih ------------------------------------------------
{
  const csv = [HEADERS.join(","), `Pantai X,Rina BD,TTD,,Bali,,,"0812-9999-0000",`].join("\n");
  const r = L.readLeadImportWorkbook(Buffer.from(csv, "utf-8"), "leads.csv");
  const v = L.validateLeadImport(r.rows, { bdOptions: BD, existing: EXISTING });
  eq("CSV terbaca & valid", [v.validCount, v.inserts[0]?.pic_phone, v.inserts[0]?.wilayah], [1, "6281299990000", "Bali"]);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Panduan"]]), "Panduan");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, row({ "Brand / Merchant / POI": "Zoo Y", "Nama BD": "Rina BD", "Jenis Usaha": "TTD" })]), "Data");
  const r2 = L.readLeadImportWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), "x.xlsx");
  eq("sheet Data dipilih walau bukan pertama", [r2.ok, r2.sheet, r2.rows?.length], [true, "Data", 1]);
}

// ---- 7. Ukuran & jumlah baris -----------------------------------------------------
{
  // File > 2 MB: data acak (tidak terkompresi) di kolom Link supaya .xlsx benar-benar > 2 MB.
  const N = L.LEAD_IMPORT_MAX_ROWS;
  const aoa = [HEADERS];
  for (let i = 0; i < N; i++) {
    aoa.push(row({
      "Brand / Merchant / POI": `Brand Besar ${i}`,
      "Nama BD": i % 2 ? "Rina BD" : "Sembo Lead",
      "Jenis Usaha": ["ACC", "TTD", "Dining"][i % 3],
      "No. WhatsApp PIC": `0813${String(10000000 + i)}`,
      "Link Web / Sosmed": `https://contoh.id/${randomBytes(900).toString("base64url")}`,
    }));
  }
  const big = xlsxBuf(aoa);
  check("file uji > 2 MB", big.length > 2 * 1024 * 1024, `ukuran ${big.length}`);
  eq("file > 2 MB lolos cek ukuran", L.checkLeadImportFile("besar.xlsx", big.length), null);
  const r = L.readLeadImportWorkbook(big, "besar.xlsx");
  const v = r.ok && L.validateLeadImport(r.rows, { bdOptions: BD, existing: EXISTING });
  eq("file > 2 MB: semua 2000 baris valid", v && [v.validCount, v.errorCount], [N, 0]);

  check("file > 10 MB ditolak", /melebihi batas 10 MB/.test(L.checkLeadImportFile("raksasa.xlsx", 10 * 1024 * 1024 + 1) ?? ""));
  check("ekstensi lain ditolak", /harus .xlsx/.test(L.checkLeadImportFile("leads.pdf", 100) ?? ""));
  check("file kosong ditolak", L.checkLeadImportFile("a.xlsx", 0) === "File kosong.");

  aoa.push(row({ "Brand / Merchant / POI": "Kelebihan", "Nama BD": "Rina BD", "Jenis Usaha": "TTD" }));
  const over = L.readLeadImportWorkbook(xlsxBuf(aoa), "x.xlsx");
  check("> 2000 baris ditolak", !over.ok && /maksimal 2000/.test(over.message), JSON.stringify(over).slice(0, 200));
}

rmSync(outDir, { recursive: true, force: true });
console.log(`${fail ? "❌" : "✅"} qc_lead_import: ${pass} lolos, ${fail} gagal`);
for (const f of failures) console.log("  - " + f);
process.exit(fail ? 1 : 0);
