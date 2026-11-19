// Brand yang DIKECUALIKAN dari perhitungan GMV Video (permintaan Rizal, 14 Nov 2026).
// Daftar brandnya disimpan di DB (tabel gmv_video_excluded_brands, migrasi 0387) dan
// diedit di /meago/gmv-video — TIDAK di-hard-code di sini. Modul ini hanya aturan
// pencocokannya, dipakai halaman GMV Video & Report Kreator Bulanan (pure, tanpa DB/React).
//
// Diterapkan saat laporan DIBACA, bukan saat ingest: baris videonya tetap tersimpan, jadi
// menambah/menghapus brand langsung berlaku juga untuk minggu-minggu yang sudah diunggah.
//
// Cocok bila nama lokasi (Location name export TikTok GO, mis. "Sushi Yay! - Gatsu")
// MEMUAT nama brand setelah dinormalisasi (huruf kecil, hanya a–z0–9) — satu brand
// mencakup semua outletnya. Baris tanpa nama lokasi (data lama / Template Baku tanpa
// kolom lokasi) tidak bisa dicocokkan sehingga tetap dihitung.

export const MIN_BRAND_KEY_LENGTH = 3;

/** Normalisasi untuk mencocokkan: huruf kecil, hanya a–z0–9 (sama dgn lib/merchant-report normKey). */
export function brandKey(s: string | null | undefined): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Nama tampilan: rapikan spasi. */
export function normalizeBrandName(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

/** null = valid; selain itu pesan error (Bahasa Indonesia). */
export function validateBrandName(s: string): string | null {
  const name = normalizeBrandName(s);
  if (name === "") return "Nama brand wajib diisi.";
  if (name.length > 100) return "Nama brand maksimal 100 karakter.";
  if (brandKey(name).length < MIN_BRAND_KEY_LENGTH) {
    return `Nama brand minimal ${MIN_BRAND_KEY_LENGTH} huruf/angka supaya tidak salah mengecualikan brand lain.`;
  }
  return null;
}

/** Brand pertama di daftar yang cocok dengan nama lokasi, atau null. */
export function matchExcludedBrand(locationName: string | null | undefined, brands: string[]): string | null {
  const loc = brandKey(locationName);
  if (loc === "") return null;
  for (const b of brands) {
    const k = brandKey(b);
    if (k.length >= MIN_BRAND_KEY_LENGTH && loc.includes(k)) return b;
  }
  return null;
}

export function splitExcludedBrands<T extends { locationName?: string | null; location_name?: string | null }>(
  rows: T[],
  brands: string[]
): { kept: T[]; excluded: T[]; byBrand: Map<string, number> } {
  const kept: T[] = [];
  const excluded: T[] = [];
  const byBrand = new Map<string, number>();
  for (const r of rows) {
    const hit = matchExcludedBrand(r.locationName ?? r.location_name ?? null, brands);
    if (hit === null) {
      kept.push(r);
    } else {
      excluded.push(r);
      byBrand.set(hit, (byBrand.get(hit) ?? 0) + 1);
    }
  }
  return { kept, excluded, byBrand };
}
