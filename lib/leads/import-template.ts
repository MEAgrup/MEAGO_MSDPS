// Template .xlsx untuk "Import Excel" di tab Leads & Prospek. Dibuat di browser
// (SheetJS) supaya daftar Nama BD & Jenis Usaha selalu sesuai data terkini.
// Header diambil dari LEAD_IMPORT_COLUMNS — template & parser tidak bisa menyimpang.

import * as XLSX from "xlsx";
import { BRAND_CATEGORIES, INTAKE_SOURCES, WILAYAH, type BrandCategory } from "./intake";
import {
  JENIS_USAHA_LABELS,
  LEAD_IMPORT_COLUMNS,
  LEAD_IMPORT_MAX_BYTES,
  LEAD_IMPORT_MAX_ROWS,
  LEAD_IMPORT_SHEET,
} from "./import";

export function buildLeadImportTemplate(opts: {
  bdNames: string[];
  businessTypeOptions: Record<BrandCategory, string[]>;
}): XLSX.WorkBook {
  const exampleBd = opts.bdNames[0] ?? "Nama BD";
  const data: (string | number)[][] = [
    LEAD_IMPORT_COLUMNS.map((c) => c.header),
    ["Hotel Contoh Bandung", exampleBd, "ACC", "ACC - Hotel", "Jawa Barat", "Outbound/Scouting Mandiri", "Budi - Marketing Manager", "081234567890", "https://instagram.com/hotelcontoh"],
    ["Kopi Contoh", exampleBd, "Dining", "Cafe", "Bali", "Event", "Sari - Owner", "6281298765432", ""],
  ];
  const guide: string[][] = [
    ["Panduan Import Leads"],
    [""],
    [`Isi sheet "${LEAD_IMPORT_SHEET}" (baris 1 = header, JANGAN diubah). Satu baris = satu lead. Hapus 2 baris contoh sebelum upload.`],
    [`Maksimal ${LEAD_IMPORT_MAX_ROWS} baris dan ${LEAD_IMPORT_MAX_BYTES / 1024 / 1024} MB per file. Format: .xlsx / .xls / .csv.`],
    ["Setelah upload, sistem menampilkan PREVIEW: baris valid + error per baris. Hanya baris valid yang disimpan saat Anda klik Konfirmasi."],
    ["Lead hasil import selalu berstatus \"Leads\" dan mengikuti aturan yang sama dengan \"Daftar Lead\" manual."],
    [""],
    ["Kolom", "Wajib?", "Nilai yang diterima"],
    ["Brand / Merchant / POI", "Wajib", "Teks bebas. Tidak boleh sama dengan brand yang sudah ada di Pool Lead atau baris lain di file."],
    ["Nama BD", "Wajib", "Nama lengkap BD aktif persis seperti di sheet \"Daftar BD\" (huruf besar/kecil bebas)."],
    ["Jenis Usaha", "Wajib", "ACC, TTD, atau Dining."],
    ["Detail Jenis Usaha", "Opsional", "Teks bebas, mis. pilihan di sheet \"Detail Jenis Usaha\". Nilai baru otomatis jadi pilihan."],
    ["Wilayah", "Opsional", "Nama provinsi persis seperti di sheet \"Pilihan\"."],
    ["Source", "Opsional", "Salah satu dari sheet \"Pilihan\"."],
    ["PIC (Nama & Jabatan)", "Opsional", "Teks bebas."],
    ["No. WhatsApp PIC", "Opsional", "0812…, +62 812…, atau 62812…. Tidak boleh sama dengan nomor lead lain / baris lain di file. Format kolom sebagai Teks agar angka 0 di depan tidak hilang."],
    ["Link Web / Sosmed", "Opsional", "URL."],
  ];
  const bdSheet = [["Nama BD"], ...opts.bdNames.map((n) => [n])];
  const typeRows: string[][] = [["Jenis Usaha", "Detail Jenis Usaha"]];
  for (const cat of BRAND_CATEGORIES) {
    for (const label of opts.businessTypeOptions[cat] ?? []) typeRows.push([JENIS_USAHA_LABELS[cat], label]);
  }
  const maxLen = Math.max(INTAKE_SOURCES.length, WILAYAH.length, BRAND_CATEGORIES.length);
  const choices: string[][] = [["Jenis Usaha", "Source", "Wilayah"]];
  for (let i = 0; i < maxLen; i++) {
    const cat = BRAND_CATEGORIES[i];
    choices.push([cat ? JENIS_USAHA_LABELS[cat] : "", INTAKE_SOURCES[i] ?? "", WILAYAH[i] ?? ""]);
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(data);
  ws["!cols"] = LEAD_IMPORT_COLUMNS.map(() => ({ wch: 26 }));
  XLSX.utils.book_append_sheet(wb, ws, LEAD_IMPORT_SHEET);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(guide), "Panduan");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(bdSheet), "Daftar BD");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(typeRows), "Detail Jenis Usaha");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(choices), "Pilihan");
  return wb;
}

export function downloadLeadImportTemplate(opts: Parameters<typeof buildLeadImportTemplate>[0]) {
  XLSX.writeFile(buildLeadImportTemplate(opts), "template-import-leads.xlsx");
}
