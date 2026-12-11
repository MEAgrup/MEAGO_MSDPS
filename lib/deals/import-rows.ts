// Logika murni (tanpa I/O, tanpa path alias) untuk "Import Bulking" Merchant
// Deals — dipakai bersama oleh:
//   - lib/deals/import-template.ts (client: template .xlsx + parse file upload)
//   - lib/actions/deals.ts importMasterDealBulk (server: validasi + mapping)
//   - scripts/qc_deal_import_leads.mjs (QC tanpa DB)
//
// Sejak permintaan Bizdev 6 Des 2026: kolom pertama template adalah
// "Kode/Leads ID" = leads.code di Pool Lead (mis. LEAD-202612-0078). Kode itu
// hanya REFERENSI untuk menarik data merchant dari lead (POI, BD, kategori,
// PIC, WhatsApp) — BUKAN identitas transaksi: Deal ID tetap next_code('DEAL')
// dari trigger, unique_id dibiarkan null, sehingga satu lead boleh diimpor
// berkali-kali (renewal / transaksi berikutnya).

import { isDealStatus, normalizePhone62 } from "../leads/intake";
import { parseIntTolerant, parseRupiah } from "../mcn/parsers";

export type ImportDealRow = {
  lead_code: string;
  bentuk_kerjasama: string;
  nominal: string;
  benefit: string;
  visit_mulai: string;
  visit_berakhir: string;
  jumlah_kreator: string;
  jumlah_konten: string;
  link_brief: string;
};

// Header kolom sheet "Data" (urutan = urutan template).
export const IMPORT_TEMPLATE_HEADERS = [
  "Kode_Leads_ID",
  "Bentuk_Kerjasama",
  "Nominal",
  "Benefit_Diberikan",
  "Visit_Mulai",
  "Visit_Berakhir",
  "Jumlah_Kreator",
  "Jumlah_Konten",
  "Link_Brief",
] as const;

// Nama header yang diterima per field (dicocokkan setelah normalizeHeader).
// "Unique_ID" tetap diterima sebagai alias kolom Kode supaya template lama
// yang terlanjur diunduh tidak langsung gagal.
const HEADER_ALIASES: Record<keyof ImportDealRow, string[]> = {
  lead_code: ["Kode_Leads_ID", "Kode/Leads ID", "Kode Lead ID", "Kode", "Leads ID", "Lead ID", "Unique_ID"],
  bentuk_kerjasama: ["Bentuk_Kerjasama", "Bentuk Kerja Sama"],
  nominal: ["Nominal"],
  benefit: ["Benefit_Diberikan", "Benefit"],
  visit_mulai: ["Visit_Mulai"],
  visit_berakhir: ["Visit_Berakhir"],
  jumlah_kreator: ["Jumlah_Kreator"],
  jumlah_konten: ["Jumlah_Konten"],
  link_brief: ["Link_Brief"],
};

// Huruf kecil, abaikan spasi/underscore/garis miring/titik/strip.
export function normalizeHeader(s: unknown): string {
  return String(s ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_/\\.\-]+/g, "");
}

export function normalizeLeadCode(s: unknown): string {
  return String(s ?? "").trim().toUpperCase();
}

export const EXAMPLE_ROWS: (string | number)[][] = [
  [
    "LEAD-202612-0078",
    "Berbayar",
    1500000,
    "Free Meals + Diskon 20%",
    "2026-12-20 10:00",
    "2026-12-20 14:00",
    3,
    5,
    "https://drive.google.com/contoh-brief",
  ],
  ["LEAD-202612-0079", "Free/Barter", "", "Free Stay 1 malam", "2026-12-22", "2026-12-23", 2, "", ""],
];

// Sel tanggal Excel (cellDates: true) datang sebagai Date via Date.UTC —
// dibaca balik pakai getter UTC supaya tidak bergeser mengikuti timezone.
function dateCellToText(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes()
  )}`;
}

// rowsFromAoa — baris pertama = header (dicocokkan longgar lewat alias),
// sisanya jadi ImportDealRow. Tidak memvalidasi nilai — itu planDealImport.
export function rowsFromAoa(aoa: unknown[][]): ImportDealRow[] {
  if (aoa.length === 0) return [];
  const headerRow = (aoa[0] ?? []).map(normalizeHeader);
  const colIndex = (field: keyof ImportDealRow) => {
    for (const alias of HEADER_ALIASES[field]) {
      const i = headerRow.indexOf(normalizeHeader(alias));
      if (i >= 0) return i;
    }
    return -1;
  };
  const idx = Object.fromEntries(
    (Object.keys(HEADER_ALIASES) as (keyof ImportDealRow)[]).map((k) => [k, colIndex(k)])
  ) as Record<keyof ImportDealRow, number>;

  const cell = (row: unknown[], i: number): string => {
    if (i < 0 || row[i] == null || row[i] === "") return "";
    const v = row[i];
    if (v instanceof Date) return dateCellToText(v);
    return String(v).trim();
  };

  return aoa
    .slice(1)
    .filter((row) => (row ?? []).some((c) => String(c ?? "").trim() !== ""))
    .map((row) => ({
      lead_code: cell(row, idx.lead_code),
      bentuk_kerjasama: cell(row, idx.bentuk_kerjasama),
      nominal: cell(row, idx.nominal),
      benefit: cell(row, idx.benefit),
      visit_mulai: cell(row, idx.visit_mulai),
      visit_berakhir: cell(row, idx.visit_berakhir),
      jumlah_kreator: cell(row, idx.jumlah_kreator),
      jumlah_konten: cell(row, idx.jumlah_konten),
      link_brief: cell(row, idx.link_brief),
    }));
}

export function normalizeBentukKerjasamaCell(raw: string): "Berbayar" | "Free/Barter" | null {
  const v = raw.trim().toLowerCase();
  if (v === "berbayar") return "Berbayar";
  if (v === "free" || v === "barter" || v === "free/barter") return "Free/Barter";
  return null;
}

// Menerima "YYYY-MM-DD", "YYYY-MM-DD HH:mm", atau "YYYY-MM-DDTHH:mm". Jam
// opsional, default 00:00.
export function parseDealDateTimeCell(raw: string): { date: string; time: string } | null {
  const m = raw.trim().match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/);
  if (!m) return null;
  return { date: m[1], time: m[2] ?? "00:00" };
}

// Kolom leads yang dibaca untuk mengisi transaksi.
export const IMPORT_LEAD_COLUMNS =
  "id, code, brand_name, lead_name, crm_status, bd_employee_id, brand_category, pic_name_position, pic_phone";

export type ImportLeadRef = {
  id: string;
  code: string | null;
  brand_name: string | null;
  lead_name: string;
  crm_status: string;
  bd_employee_id: string | null;
  brand_category: string | null;
  pic_name_position: string | null;
  pic_phone: string | null;
};

export type ImportDealInsert = {
  brand_name: string;
  lead_id: string;
  bd_id: string | null;
  pic_name: string | null;
  pic_whatsapp: string | null;
  bentuk_kerjasama: "Berbayar" | "Free/Barter";
  nominal_harga: number;
  benefit: string | null;
  visit_start_date: string | null;
  visit_start_time: string | null;
  visit_end_date: string | null;
  visit_end_time: string | null;
  kreator_needed: number;
  konten_needed: number | null;
  brief_link: string | null;
};

export type ImportPlan = {
  inserts: { row: number; code: string; payload: ImportDealInsert; leadMissing: string[] }[];
  skipped: { row: number; reason: string }[];
};

// planDealImport — validasi per baris + mapping lead → kolom brand_deals.
// Baris gagal dilewati (dengan alasan), baris lain tetap masuk. kategori_poi
// SENGAJA tidak diisi: trigger brand_deals_validate (0355) mewajibkan
// ops_name, tanggal kontrak (Dining), dll. begitu kategori_poi terisi — dan
// template tidak memuat kolom itu. Kategori tetap tampil dari lead (fallback
// di tabel) dan terisi otomatis saat "Lengkapi Data".
export function planDealImport(rows: ImportDealRow[], leadsByCode: Map<string, ImportLeadRef>): ImportPlan {
  const plan: ImportPlan = { inserts: [], skipped: [] };

  rows.forEach((r, i) => {
    const row = i + 2; // +1 header, +1 karena data mulai baris 2 di sheet
    const code = normalizeLeadCode(r.lead_code);
    if (!code) {
      plan.skipped.push({ row, reason: "Kode/Leads ID kosong" });
      return;
    }
    const lead = leadsByCode.get(code);
    if (!lead) {
      plan.skipped.push({ row, reason: `Kode/Leads ID tidak ditemukan: ${code}` });
      return;
    }
    // Sama seperti readDealFields (form manual): hanya lead Dealing/Renewal.
    if (!isDealStatus(lead.crm_status)) {
      plan.skipped.push({ row, reason: `[POI/Merchant harus berstatus Dealing atau Renewal] — ${code}` });
      return;
    }

    const bentuk_kerjasama = normalizeBentukKerjasamaCell(String(r.bentuk_kerjasama ?? ""));
    if (!bentuk_kerjasama) {
      plan.skipped.push({ row, reason: `Bentuk Kerjasama tidak dikenal: "${r.bentuk_kerjasama ?? ""}"` });
      return;
    }
    const nominal_harga = bentuk_kerjasama === "Free/Barter" ? 0 : parseRupiah(String(r.nominal ?? "")) ?? null;
    if (bentuk_kerjasama === "Berbayar" && (nominal_harga === null || nominal_harga <= 0)) {
      plan.skipped.push({ row, reason: "Nominal wajib diisi (angka > 0) untuk Berbayar" });
      return;
    }
    const kreator_needed = parseIntTolerant(String(r.jumlah_kreator ?? ""));
    if (kreator_needed === null || kreator_needed <= 0) {
      plan.skipped.push({ row, reason: "Jumlah Kreator wajib diisi (angka > 0)" });
      return;
    }
    const visitMulai = parseDealDateTimeCell(String(r.visit_mulai ?? ""));
    const visitBerakhir = parseDealDateTimeCell(String(r.visit_berakhir ?? ""));
    if (String(r.visit_mulai ?? "").trim() && !visitMulai) {
      plan.skipped.push({ row, reason: "Format Visit Mulai tidak dikenali (pakai YYYY-MM-DD)" });
      return;
    }
    if (String(r.visit_berakhir ?? "").trim() && !visitBerakhir) {
      plan.skipped.push({ row, reason: "Format Visit Berakhir tidak dikenali (pakai YYYY-MM-DD)" });
      return;
    }

    const pic_whatsapp = lead.pic_phone ? normalizePhone62(lead.pic_phone) : null;
    const leadMissing: string[] = [];
    if (!lead.bd_employee_id) leadMissing.push("BD");
    if (!lead.brand_category) leadMissing.push("Kategori");
    if (!lead.pic_name_position) leadMissing.push("PIC");
    if (!pic_whatsapp) leadMissing.push("WhatsApp");

    plan.inserts.push({
      row,
      code,
      leadMissing,
      payload: {
        brand_name: lead.brand_name ?? lead.lead_name,
        lead_id: lead.id,
        bd_id: lead.bd_employee_id,
        pic_name: lead.pic_name_position,
        pic_whatsapp,
        bentuk_kerjasama,
        nominal_harga: nominal_harga ?? 0,
        benefit: String(r.benefit ?? "").trim() || null,
        visit_start_date: visitMulai?.date ?? null,
        visit_start_time: visitMulai?.time ?? null,
        visit_end_date: visitBerakhir?.date ?? null,
        visit_end_time: visitBerakhir?.time ?? null,
        kreator_needed,
        konten_needed: String(r.jumlah_konten ?? "").trim() ? parseIntTolerant(String(r.jumlah_konten)) : null,
        brief_link: String(r.link_brief ?? "").trim() || null,
      },
    });
  });

  return plan;
}

// Ringkasan "baris N: alasan; …" (maks 10, sisanya dihitung).
export function summarizeRows(items: { row: number; reason: string }[], max = 10): string {
  const preview = items
    .slice(0, max)
    .map((s) => `baris ${s.row}: ${s.reason}`)
    .join("; ");
  return items.length > max ? `${preview} (+${items.length - max} lagi)` : preview;
}
