// Filter `.in(kolom, ids)` yang dipecah per potongan.
//
// Bug 2026-12-01 (lapor Rizal, CM Lead): sejak 25 Nov upload Creator Analysis Mingguan
// gagal di kedua kategori — Live "Gagal membersihkan data kategori Live: Bad Request",
// Content "Gagal membersihkan summary". Penyebab: PostgREST membawa filter `.in()` di
// URL. Sejak #71 (master dibaca per halaman, tidak lagi terpotong 1.000) SEMUA kreator
// file ter-resolve, jadi daftar id yang dibersihkan memuat ribuan UUID (±37 karakter
// per id) dalam satu URL DELETE. URL melewati batas panjang gateway → 400 "Bad Request"
// (badan respons bukan JSON → pesan error hanya status text, atau kosong).
//
// Perbaikan: id dipecah per potongan kecil (pola yang sama dengan jalur GMV Video,
// lib/actions/video-ingest.ts). Daftar kosong = tidak ada query sama sekali (jangan
// pernah mengirim `in.()` kosong).
//
// Tanpa import Next/Supabase supaya bisa dites dengan klien palsu
// (scripts/qc_creator_analysis_cleanup.mjs).

// 100 UUID ≈ 3,7 KB URL — jauh di bawah batas gateway.
export const IN_FILTER_CHUNK = 100;

type DbError = { message?: string | null; code?: string | null } | null;

export function chunkArray<T>(arr: readonly T[], size: number = IN_FILTER_CHUNK): T[][] {
  const n = Math.max(1, Math.floor(size));
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Pesan error yang tidak pernah kosong (respons non-JSON dari gateway bisa tanpa pesan).
export function dbErrorText(err: DbError): string {
  if (!err) return "";
  return (err.message ?? "").trim() || (err.code ? `kode ${err.code}` : "") || "respons server tanpa pesan";
}

// Jalankan `run` per potongan id; berhenti di error pertama. null = semua sukses.
export async function runInChunks(
  ids: readonly string[],
  run: (part: string[]) => PromiseLike<{ error: DbError }>,
  size: number = IN_FILTER_CHUNK
): Promise<string | null> {
  for (const part of chunkArray(ids, size)) {
    const { error } = await run(part);
    if (error) return dbErrorText(error);
  }
  return null;
}

// Select per potongan id, hasil digabung. Potongan dibuat kecil oleh pemanggil bila
// tiap id bisa punya banyak baris (batas max-rows 1.000 per request).
export async function selectInChunks<T>(
  ids: readonly string[],
  run: (part: string[]) => PromiseLike<{ data: T[] | null; error: DbError }>,
  size: number = IN_FILTER_CHUNK
): Promise<{ data: T[]; error: string | null }> {
  const data: T[] = [];
  for (const part of chunkArray(ids, size)) {
    const res = await run(part);
    if (res.error) return { data, error: dbErrorText(res.error) };
    data.push(...(res.data ?? []));
  }
  return { data, error: null };
}
