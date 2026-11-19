// Import Leads massal dari Excel/CSV (tab Leads & Prospek → "Import Excel").
//
// Modul murni (tanpa Supabase) supaya bisa dipakai bersama oleh server action
// `lib/actions/lead-import.ts`, template client-side, dan QC
// `scripts/qc_lead_import.mjs`. Alur:
//   1. Browser mengunggah file LANGSUNG ke Storage (bucket `lead-imports`,
//      migrasi 0388) lewat signed upload URL — tidak lewat body server action
//      yang dibatasi 2 MB (next.config.mjs).
//   2. Server membaca file (readLeadImportWorkbook), memvalidasi tiap baris
//      (validateLeadImport) terhadap lead yang sudah ada + isi file itu sendiri,
//      lalu mengembalikan PREVIEW.
//   3. User konfirmasi → server membaca & memvalidasi ULANG file yang sama
//      (hasil preview dari client tidak dipercaya), lalu insert baris valid
//      dengan client ber-RLS milik user — aturan RLS & trigger leads_validate
//      sama persis dengan "Daftar Lead" manual.

import * as XLSX from "xlsx";
import {
  BRAND_CATEGORIES,
  INTAKE_SOURCES,
  WILAYAH,
  normalizePhone62,
  type BrandCategory,
} from "./intake";

export const LEAD_IMPORT_BUCKET = "lead-imports";
// Batas file di aplikasi; bucket (0388) memakai batas yang sama.
export const LEAD_IMPORT_MAX_BYTES = 10 * 1024 * 1024;
export const LEAD_IMPORT_MAX_ROWS = 2000;
export const LEAD_IMPORT_SHEET = "Data";

// Kolom template. `key` = field internal; `header` = teks header di file.
// Urutan ini juga urutan kolom template.
export const LEAD_IMPORT_COLUMNS = [
  { key: "brand_name", header: "Brand / Merchant / POI", required: true },
  { key: "bd_name", header: "Nama BD", required: true },
  { key: "jenis_usaha", header: "Jenis Usaha", required: true },
  { key: "business_type", header: "Detail Jenis Usaha", required: false },
  { key: "wilayah", header: "Wilayah", required: false },
  { key: "source", header: "Source", required: false },
  { key: "pic_name_position", header: "PIC (Nama & Jabatan)", required: false },
  { key: "pic_phone", header: "No. WhatsApp PIC", required: false },
  { key: "web_socmed_link", header: "Link Web / Sosmed", required: false },
] as const;

export type LeadImportKey = (typeof LEAD_IMPORT_COLUMNS)[number]["key"];
export type RawLeadRow = { rowNumber: number } & Record<LeadImportKey, string>;

// Label singkat filter "Jenis Usaha" di Pool Lead (PR #70) → nilai brand_category.
export const JENIS_USAHA_LABELS: Record<BrandCategory, string> = {
  Accomodation: "ACC",
  TTD: "TTD",
  Dining: "Dining",
};

const JENIS_USAHA_ALIASES: Record<string, BrandCategory> = {
  acc: "Accomodation",
  accomodation: "Accomodation",
  accommodation: "Accomodation",
  akomodasi: "Accomodation",
  ttd: "TTD",
  "things to do": "TTD",
  dining: "Dining",
};

/** "ACC" / "acc" / "Accommodation" → "Accomodation"; nilai lain → null. */
export function parseJenisUsaha(raw: string): BrandCategory | null {
  const key = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (!key) return null;
  if (JENIS_USAHA_ALIASES[key]) return JENIS_USAHA_ALIASES[key];
  const exact = BRAND_CATEGORIES.find((c) => c.toLowerCase() === key);
  return exact ?? null;
}

/** Kunci pembanding nama brand: huruf kecil, tanpa aksen/tanda baca, spasi tunggal. */
export function brandKey(raw: string | null | undefined): string {
  return (raw ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Kunci pembanding nomor: format 62… (pic_phone) maupun +62… (phone_normalized lama) jadi sama. */
export function phoneKey(raw: string | null | undefined): string | null {
  return raw ? normalizePhone62(raw) : null;
}

/** Cek nama & ukuran file sebelum upload (client) dan sebelum membuat signed URL (server). */
export function checkLeadImportFile(fileName: string, size: number): string | null {
  if (!/\.(xlsx|xls|csv)$/i.test(fileName)) return "File harus .xlsx / .xls / .csv.";
  if (!Number.isFinite(size) || size <= 0) return "File kosong.";
  if (size > LEAD_IMPORT_MAX_BYTES) {
    return `Ukuran file ${(size / 1024 / 1024).toFixed(1)} MB melebihi batas ${LEAD_IMPORT_MAX_BYTES / 1024 / 1024} MB.`;
  }
  return null;
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  return String(v).trim();
}

function headerKey(h: string): string {
  return h.replace(/\*/g, "").trim().toLowerCase().replace(/\s+/g, " ");
}

export type ReadResult = { ok: true; rows: RawLeadRow[]; sheet: string } | { ok: false; message: string };

/**
 * Baca workbook → baris mentah. Sheet "Data" bila ada, selain itu sheet pertama.
 * Kolom dicocokkan lewat teks header (bukan posisi), jadi urutan kolom boleh
 * berubah; header wajib yang hilang ditolak.
 */
export function readLeadImportWorkbook(buf: Buffer | Uint8Array, fileName: string): ReadResult {
  let wb: XLSX.WorkBook;
  try {
    wb = fileName.toLowerCase().endsWith(".csv")
      ? XLSX.read(Buffer.from(buf).toString("utf-8"), { type: "string", raw: true })
      : XLSX.read(buf, { type: "buffer" });
  } catch (e) {
    return { ok: false, message: `File tidak bisa dibaca: ${e instanceof Error ? e.message : String(e)}` };
  }
  const sheet = wb.SheetNames.find((n) => n.trim().toLowerCase() === LEAD_IMPORT_SHEET.toLowerCase()) ?? wb.SheetNames[0];
  if (!sheet) return { ok: false, message: "File tidak berisi sheet." };
  // raw:false → nomor HP yang tersimpan sebagai angka tetap terbaca sebagai teks apa adanya.
  const grid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheet], { header: 1, raw: false, defval: "", blankrows: true });

  const headerIdx = grid.findIndex((r) => Array.isArray(r) && r.some((c) => cellText(c) !== ""));
  if (headerIdx < 0) return { ok: false, message: `Sheet "${sheet}" kosong.` };
  const header = (grid[headerIdx] as unknown[]).map((c) => headerKey(cellText(c)));

  const colIndex = {} as Record<LeadImportKey, number>;
  const missing: string[] = [];
  for (const col of LEAD_IMPORT_COLUMNS) {
    const idx = header.indexOf(headerKey(col.header));
    colIndex[col.key] = idx;
    if (idx < 0 && col.required) missing.push(col.header);
  }
  if (missing.length) {
    return {
      ok: false,
      message: `Header wajib tidak ditemukan di sheet "${sheet}": ${missing.join(", ")}. Pakai template terbaru.`,
    };
  }

  const rows: RawLeadRow[] = [];
  for (let i = headerIdx + 1; i < grid.length; i++) {
    const r = (grid[i] as unknown[]) ?? [];
    const row = { rowNumber: i + 1 } as RawLeadRow;
    let any = false;
    for (const col of LEAD_IMPORT_COLUMNS) {
      const v = colIndex[col.key] >= 0 ? cellText(r[colIndex[col.key]]) : "";
      row[col.key] = v;
      if (v) any = true;
    }
    if (any) rows.push(row);
  }
  if (rows.length === 0) return { ok: false, message: "Tidak ada baris data di bawah header." };
  if (rows.length > LEAD_IMPORT_MAX_ROWS) {
    return { ok: false, message: `File berisi ${rows.length} baris; maksimal ${LEAD_IMPORT_MAX_ROWS} baris per import. Pecah jadi beberapa file.` };
  }
  return { ok: true, rows, sheet };
}

export type BdRef = { id: string; full_name: string };
export type ExistingLead = {
  code: string | null;
  brand_name: string | null;
  lead_name: string | null;
  pic_phone: string | null;
  phone_normalized: string | null;
};

export type LeadInsert = {
  bd_employee_id: string;
  brand_name: string;
  brand_category: BrandCategory;
  business_type: string | null;
  wilayah: string | null;
  source: string | null;
  pic_name_position: string | null;
  pic_phone: string | null;
  web_socmed_link: string | null;
};

export type PreviewRow = {
  rowNumber: number;
  brand_name: string;
  bd_name: string;
  jenis_usaha: string;
  business_type: string;
  wilayah: string;
  pic_phone: string;
  errors: string[];
};

export type ValidationResult = {
  rows: PreviewRow[];
  inserts: LeadInsert[]; // hanya baris valid, urut sesuai file
  validCount: number;
  errorCount: number;
};

function matchCI<T extends string>(list: readonly T[], raw: string): T | null {
  const k = raw.trim().toLowerCase();
  return list.find((v) => v.toLowerCase() === k) ?? null;
}

/**
 * Validasi semua baris. Error per baris:
 *  - kolom wajib kosong (Brand, Nama BD, Jenis Usaha)
 *  - Nama BD tidak dikenal (harus BizDev aktif — sama dengan dropdown form)
 *  - Jenis Usaha bukan ACC/TTD/Dining
 *  - Wilayah / Source di luar daftar form
 *  - nomor WhatsApp tidak valid
 *  - duplikat nomor / nama brand dengan lead yang sudah ada
 *  - duplikat nomor / nama brand dengan baris sebelumnya di file yang sama
 */
export function validateLeadImport(
  raw: RawLeadRow[],
  ctx: { bdOptions: BdRef[]; existing: ExistingLead[] }
): ValidationResult {
  const bdByName = new Map<string, BdRef[]>();
  for (const b of ctx.bdOptions) {
    const k = brandKey(b.full_name);
    bdByName.set(k, [...(bdByName.get(k) ?? []), b]);
  }

  const existingBrand = new Map<string, string>();
  const existingPhone = new Map<string, string>();
  for (const l of ctx.existing) {
    const label = l.code ?? l.brand_name ?? l.lead_name ?? "lead lama";
    const bk = brandKey(l.brand_name ?? l.lead_name);
    if (bk && !existingBrand.has(bk)) existingBrand.set(bk, label);
    for (const p of [l.pic_phone, l.phone_normalized]) {
      const pk = phoneKey(p);
      if (pk && !existingPhone.has(pk)) existingPhone.set(pk, label);
    }
  }

  const fileBrand = new Map<string, number>();
  const filePhone = new Map<string, number>();
  const rows: PreviewRow[] = [];
  const inserts: LeadInsert[] = [];

  for (const r of raw) {
    const errors: string[] = [];
    const brand_name = r.brand_name.trim();
    const bdName = r.bd_name.trim();

    if (!brand_name) errors.push("Brand / Merchant / POI wajib diisi");
    if (!bdName) errors.push("Nama BD wajib diisi");
    if (!r.jenis_usaha.trim()) errors.push("Jenis Usaha wajib diisi");

    let bd: BdRef | null = null;
    if (bdName) {
      const hits = bdByName.get(brandKey(bdName)) ?? [];
      if (hits.length === 1) bd = hits[0];
      else if (hits.length > 1) errors.push(`Nama BD "${bdName}" ambigu (lebih dari satu karyawan)`);
      else errors.push(`Nama BD "${bdName}" tidak dikenal (harus BD aktif)`);
    }

    let category: BrandCategory | null = null;
    if (r.jenis_usaha.trim()) {
      category = parseJenisUsaha(r.jenis_usaha);
      if (!category) errors.push(`Jenis Usaha "${r.jenis_usaha}" tidak valid (pilih ACC / TTD / Dining)`);
    }

    let wilayah: string | null = null;
    if (r.wilayah.trim()) {
      wilayah = matchCI(WILAYAH, r.wilayah);
      if (!wilayah) errors.push(`Wilayah "${r.wilayah}" tidak dikenal (pakai nama provinsi)`);
    }
    let source: string | null = null;
    if (r.source.trim()) {
      source = matchCI(INTAKE_SOURCES, r.source);
      if (!source) errors.push(`Source "${r.source}" tidak dikenal`);
    }

    let phone: string | null = null;
    if (r.pic_phone.trim()) {
      phone = normalizePhone62(r.pic_phone);
      if (!phone || phone.length < 10 || phone.length > 15) {
        errors.push(`No. WhatsApp "${r.pic_phone}" tidak valid`);
        phone = null;
      }
    }

    const bk = brandKey(brand_name);
    if (bk) {
      const ex = existingBrand.get(bk);
      if (ex) errors.push(`Duplikat: brand sudah ada di Pool Lead (${ex})`);
      const prev = fileBrand.get(bk);
      if (prev !== undefined) errors.push(`Duplikat: brand sama dengan baris ${prev} di file ini`);
      else fileBrand.set(bk, r.rowNumber);
    }
    if (phone) {
      const ex = existingPhone.get(phone);
      if (ex) errors.push(`Duplikat: No. WhatsApp sudah dipakai lead ${ex}`);
      const prev = filePhone.get(phone);
      if (prev !== undefined) errors.push(`Duplikat: No. WhatsApp sama dengan baris ${prev} di file ini`);
      else filePhone.set(phone, r.rowNumber);
    }

    rows.push({
      rowNumber: r.rowNumber,
      brand_name,
      bd_name: bd?.full_name ?? bdName,
      jenis_usaha: category ? JENIS_USAHA_LABELS[category] : r.jenis_usaha,
      business_type: r.business_type.trim(),
      wilayah: wilayah ?? r.wilayah,
      pic_phone: phone ?? r.pic_phone,
      errors,
    });

    if (errors.length === 0 && bd && category) {
      inserts.push({
        bd_employee_id: bd.id,
        brand_name,
        brand_category: category,
        business_type: r.business_type.trim() || null,
        wilayah,
        source,
        pic_name_position: r.pic_name_position.trim() || null,
        pic_phone: phone,
        web_socmed_link: r.web_socmed_link.trim() || null,
      });
    }
  }

  const validCount = inserts.length;
  return { rows, inserts, validCount, errorCount: rows.length - validCount };
}
