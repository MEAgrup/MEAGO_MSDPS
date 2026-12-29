// Data Dashboard CRM (/leads/dashboard): pembacaan tabel per halaman + filter periode.
//
// Bug 2026-12-21 (lapor Ajeng, Bizdev Staff): filter bulan berjalan menampilkan 0 lead dan
// tanpa filter Total Leads berhenti di 1.000 persis. Penyebab: `leads`, `brand_deals`, dan
// `lead_status_history` dibaca dengan SATU select tanpa paging, urut menaik — PostgREST/
// Supabase memotong hasil di 1000 baris, jadi baris TERBARU (bulan berjalan) tidak pernah
// sampai ke client, lalu filter di client bekerja di atas data yang sudah terpotong.
//
// Perbaikan di sini (pola sama dengan fetchAllCreators di lib/mcn/creator-match.ts):
//   1. fetchAllRows membaca tabel PER HALAMAN (range) sampai habis, urut kolom waktu lalu
//      `id` — `id` wajib sebagai pemecah seri: Import Excel menyimpan ribuan lead dalam satu
//      INSERT (created_at identik), tanpa pemecah seri baris bisa dobel/terlewat antar halaman.
//   2. Tanggal filter & tampilan = tanggal kalender WIB, bukan potongan string UTC (lead
//      yang dibuat 00.00–06.59 WIB dulu jatuh ke tanggal sebelumnya).
//
// Definisi metrik dan hak akses (RLS) tidak berubah. Tanpa import Next/Supabase/path alias
// supaya bisa dites dengan klien palsu (scripts/qc_crm_dashboard.mjs).

import { wibYMD } from "../mcn/acquisition-stats";

// Ukuran halaman = batas default max-rows Supabase. Offset maju sebanyak baris yang
// BENAR-BENAR diterima dan berhenti hanya pada halaman kosong, jadi tetap benar walau
// server memotong lebih kecil dari yang diminta.
export const CRM_DASH_PAGE_SIZE = 1000;

// ---- Klien minimal (subset supabase-js yang dipakai) ---------------------------------
type DbError = { message: string } | null;
type Ordered = {
  order(col: string, opts: { ascending: boolean }): Ordered;
  range(from: number, to: number): PromiseLike<{ data: unknown[] | null; error: DbError }>;
};

export type PagedReadClient = {
  from(table: string): { select(cols: string): Ordered };
};

// Baca SELURUH baris tabel yang boleh dibaca user (RLS tetap berlaku), urut menaik
// `orderCol` lalu `id` (stabil antar halaman).
export async function fetchAllRows<T>(
  supabase: PagedReadClient,
  table: string,
  columns: string,
  orderCol: string,
  pageSize: number = CRM_DASH_PAGE_SIZE
): Promise<{ ok: true; rows: T[] } | { ok: false; message: string }> {
  const rows: T[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .order(orderCol, { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) return { ok: false, message: error.message };
    const page = (data ?? []) as T[];
    if (page.length === 0) break;
    rows.push(...page);
    from += page.length;
  }
  return { ok: true, rows };
}

// ---- Filter periode (tanggal kalender WIB) -------------------------------------------

// timestamptz → "YYYY-MM-DD" kalender WIB (Asia/Jakarta).
export function dateOnly(iso: string): string {
  return wibYMD(iso);
}

// Batas awal & akhir inklusif; string kosong = tanpa batas.
export function inRange(iso: string, start: string, end: string): boolean {
  const d = dateOnly(iso);
  if (start && d < start) return false;
  if (end && d > end) return false;
  return true;
}

export type DashLeadFilter = {
  startDate: string;
  endDate: string;
  bdFilter: string;
  statusFilter: string;
};

// Bagian "leads" Dashboard CRM: periode berdasar leads.created_at, lalu BD & status.
export function filterDashLeads<
  T extends { created_at: string; bd_employee_id: string | null; crm_status: string }
>(leads: T[], f: DashLeadFilter): T[] {
  return leads.filter(
    (l) =>
      inRange(l.created_at, f.startDate, f.endDate) &&
      (!f.bdFilter || l.bd_employee_id === f.bdFilter) &&
      (!f.statusFilter || l.crm_status === f.statusFilter)
  );
}
