// Template + parser client-side untuk "Import Bulking" (tab Merchant Deals).
// SheetJS (`xlsx`) sudah dependency project (lihat lib/xlsx-export.ts) —
// dipakai di sini untuk (a) membuat file template .xlsx berisi kolom yang
// wajib diisi + contoh baris + sheet "Panduan Pengisian", dan (b) membaca file
// .xlsx/.csv yang diupload user jadi baris siap dikirim ke server action
// importMasterDealBulk.

import * as XLSX from "xlsx";
import { EXAMPLE_ROWS, IMPORT_TEMPLATE_HEADERS, rowsFromAoa, type ImportDealRow } from "@/lib/deals/import-rows";

export { IMPORT_TEMPLATE_HEADERS };

const GUIDE_ROWS: (string | number)[][] = [
  ["Panduan Pengisian Template Import Bulking — Merchant Deals"],
  [""],
  [
    "Cara pakai: isi kolom di sheet \"Data\" (baris 1 = header, JANGAN diubah/dihapus), satu baris = satu transaksi. " +
      "Setelah selesai, upload file ini lewat tombol \"Import Bulking\" di tab Merchant Deals.",
  ],
  [""],
  [
    "Kode/Leads ID diambil dari menu Bizdev & Admin Ops → Leads & Prospek → section Pool Lead → kolom \"Kode\" " +
      "(mis. LEAD-202612-0078). Lead harus berstatus Dealing atau Renewal. Data merchant (Nama POI/Merchant, BD, " +
      "Kategori POI, PIC, WhatsApp) otomatis ditarik dari lead tersebut — tidak perlu diketik ulang.",
  ],
  [
    "Kode lead hanya referensi: Deal ID dibuat otomatis (DEAL-…), dan satu lead boleh diimpor lebih dari sekali " +
      "(renewal / transaksi berikutnya).",
  ],
  [
    "Setelah import, lengkapi lewat tombol \"Lengkapi Data\": Nama OPS, konfirmasi Kategori POI, tanggal awal & akhir " +
      "kerjasama (wajib untuk Dining & Berbayar), serta data yang masih kosong di lead (BD/PIC/WhatsApp) bila ada.",
  ],
  [""],
  ["Kolom", "Wajib?", "Format / Nilai yang diterima", "Contoh", "Kesalahan umum"],
  [
    "Kode_Leads_ID",
    "Wajib",
    "Kode lead dari Pool Lead (kolom Kode), format LEAD-YYYYMM-NNNN. Huruf besar/kecil & spasi di awal/akhir diabaikan.",
    "LEAD-202612-0078",
    "Dikosongkan, salah ketik (\"tidak ditemukan\"), atau lead belum berstatus Dealing/Renewal — baris dilewati",
  ],
  [
    "Bentuk_Kerjasama",
    "Wajib",
    "Hanya \"Berbayar\" atau \"Free/Barter\" (boleh tulis \"Free\" atau \"Barter\" saja)",
    "Berbayar",
    "Salah ketik (mis. \"Bayar\", \"Barter Free\") — baris akan dilewati",
  ],
  [
    "Nominal",
    "Wajib jika Berbayar",
    "Angka saja, tanpa \"Rp\" (boleh pakai titik/koma ribuan, mis. 1.500.000). Kosongkan/abaikan untuk Free/Barter.",
    "1500000",
    "Diisi teks (\"1,5 juta\") atau kosong padahal Bentuk Kerjasama = Berbayar",
  ],
  ["Benefit_Diberikan", "Opsional", "Teks bebas — benefit/kompensasi yang diberikan ke merchant/POI", "Free Meals + Diskon 20%", "—"],
  [
    "Visit_Mulai",
    "Opsional",
    "Format YYYY-MM-DD, jam opsional (YYYY-MM-DD HH:mm). Kolom Excel diformat sebagai teks/tanggal sama-sama diterima.",
    "2026-12-20 10:00",
    "Format tanggal lokal (31/12/2026) — baris akan dilewati",
  ],
  ["Visit_Berakhir", "Opsional", "Sama seperti Visit_Mulai", "2026-12-20 14:00", "Sama seperti Visit_Mulai"],
  [
    "Jumlah_Kreator",
    "Wajib",
    "Angka bulat > 0 — jumlah kreator yang dibutuhkan",
    "3",
    "Diisi 0, desimal, atau teks — baris akan dilewati",
  ],
  ["Jumlah_Konten", "Opsional", "Angka bulat ≥ 0 — jumlah konten yang ditargetkan", "5", "—"],
  ["Link_Brief", "Opsional", "URL brief/SOW (Google Drive, dsb)", "https://drive.google.com/...", "—"],
  [""],
  ["Batas: maksimal 500 baris per file/import — pecah jadi beberapa file kalau datanya lebih banyak."],
];

export function downloadDealImportTemplate() {
  const wb = XLSX.utils.book_new();

  const dataWs = XLSX.utils.aoa_to_sheet([[...IMPORT_TEMPLATE_HEADERS], ...EXAMPLE_ROWS]);
  dataWs["!cols"] = IMPORT_TEMPLATE_HEADERS.map((h) => ({ wch: Math.max(16, h.length + 2) }));
  XLSX.utils.book_append_sheet(wb, dataWs, "Data");

  const guideWs = XLSX.utils.aoa_to_sheet(GUIDE_ROWS);
  guideWs["!cols"] = [{ wch: 20 }, { wch: 14 }, { wch: 50 }, { wch: 24 }, { wch: 40 }];
  XLSX.utils.book_append_sheet(wb, guideWs, "Panduan");

  XLSX.writeFile(wb, "template-import-merchant-deals.xlsx");
}

// parseDealImportFile — baca file .xlsx/.xls/.csv yang diupload user, ambil
// sheet pertama, baris pertama dianggap header (dicocokkan longgar lewat alias
// di lib/deals/import-rows.ts — termasuk header lama "Unique_ID"), sisanya jadi baris ImportDealRow siap
// dikirim ke server action. Tidak melakukan validasi nilai di sini — itu
// tugas importMasterDealBulk (server), supaya satu-satunya tempat aturan
// validasi hidup adalah server action.
export async function parseDealImportFile(file: File): Promise<ImportDealRow[]> {
  const buf = await file.arrayBuffer();
  // cellDates: true — kolom Excel berformat tanggal datang sebagai Date, bukan
  // serial number Excel; ditangani di rowsFromAoa.
  const wb = XLSX.read(buf, { type: "array", cellDates: true });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) return [];
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: false });
  return rowsFromAoa(aoa);
}
