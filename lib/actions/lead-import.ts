"use server";

// Import Leads massal (tab Leads & Prospek → "Import Excel"). Lihat
// lib/leads/import.ts untuk alur lengkap. Ringkasnya:
//   - File TIDAK lewat body server action (batas 2 MB): browser mengunggah ke
//     bucket privat `lead-imports` (migrasi 0388) via signed upload URL.
//   - Service-role dipakai HANYA untuk Storage (bucket tanpa policy, sama seperti
//     merchant-report-uploads). Baca lead lama & INSERT lead baru memakai client
//     ber-RLS milik user, jadi RLS leads_insert + trigger leads_validate berlaku
//     sama persis dengan "Daftar Lead" manual.
//   - Path file selalu `<user_id>/…` — user tidak bisa memproses file orang lain.

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient, hasAdminEnv, ADMIN_ENV_MESSAGE } from "@/lib/supabase/admin";
import {
  LEAD_IMPORT_BUCKET,
  checkLeadImportFile,
  readLeadImportWorkbook,
  validateLeadImport,
  type ExistingLead,
  type PreviewRow,
  type ValidationResult,
} from "@/lib/leads/import";

export type LeadImportPreview =
  | { ok: true; rows: PreviewRow[]; validCount: number; errorCount: number; sheet: string }
  | { ok: false; message: string };
export type LeadImportResult = { ok: boolean; message: string; inserted?: number };

const STALE_UPLOAD_MS = 60 * 60 * 1000;

// Sama dengan canManage di lib/actions/leads.ts dan RLS leads_insert (0101):
// BizDev (staf & BD Lead), Marketing, Director. Divisi lain ditolak di sini
// SEBELUM file diunggah; RLS tetap jadi otoritas final saat insert.
async function importCtx() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, allowed: false };
  const { data: me } = await supabase
    .from("employees")
    .select("division, is_director")
    .eq("id", user.id)
    .maybeSingle();
  const allowed = !!me && (me.division === "BizDev" || me.division === "Marketing" || !!me.is_director);
  return { supabase, user, allowed };
}

function ownPath(userId: string, path: string): boolean {
  return path.startsWith(`${userId}/`) && !path.includes("..");
}

export async function createLeadImportUploadUrl(
  fileName: string,
  size: number
): Promise<{ ok: true; path: string; token: string } | { ok: false; message: string }> {
  const { user, allowed } = await importCtx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };
  if (!allowed) return { ok: false, message: "Tidak berwenang mengimpor lead." };
  const fileErr = checkLeadImportFile(fileName, size);
  if (fileErr) return { ok: false, message: fileErr };
  if (!hasAdminEnv()) return { ok: false, message: ADMIN_ENV_MESSAGE };

  const admin = createAdminClient();
  // Bersihkan upload lama user ini yang ditinggal tanpa konfirmasi/batal.
  const { data: old } = await admin.storage.from(LEAD_IMPORT_BUCKET).list(user.id, { limit: 100 });
  const stale = (old ?? [])
    .filter((o) => o.created_at && Date.now() - Date.parse(o.created_at) > STALE_UPLOAD_MS)
    .map((o) => `${user.id}/${o.name}`);
  if (stale.length) await admin.storage.from(LEAD_IMPORT_BUCKET).remove(stale);

  const ext = fileName.split(".").pop()!.toLowerCase();
  const path = `${user.id}/${Date.now()}.${ext}`;
  const { data, error } = await admin.storage.from(LEAD_IMPORT_BUCKET).createSignedUploadUrl(path);
  if (error || !data) return { ok: false, message: `Gagal menyiapkan upload: ${error?.message ?? "tanpa respons"}` };
  return { ok: true, path: data.path, token: data.token };
}

// Semua lead (RLS: importir boleh SELECT seluruh pool). PostgREST membatasi
// 1000 baris per request, jadi dibaca per halaman.
async function loadExisting(supabase: Awaited<ReturnType<typeof createClient>>): Promise<ExistingLead[] | string> {
  const out: ExistingLead[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("leads")
      .select("code, brand_name, lead_name, pic_phone, phone_normalized")
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) return `Gagal membaca lead yang ada: ${error.message}`;
    out.push(...((data ?? []) as ExistingLead[]));
    if (!data || data.length < PAGE) return out;
  }
}

async function readAndValidate(
  supabase: Awaited<ReturnType<typeof createClient>>,
  path: string,
  fileName: string
): Promise<({ ok: true; sheet: string } & ValidationResult) | { ok: false; message: string }> {
  const { data: blob, error } = await createAdminClient().storage.from(LEAD_IMPORT_BUCKET).download(path);
  if (error || !blob) return { ok: false, message: `File upload tidak ditemukan (mungkin sudah diproses/dibatalkan): ${error?.message ?? ""}` };
  const read = readLeadImportWorkbook(Buffer.from(await blob.arrayBuffer()), fileName);
  if (!read.ok) return read;

  const [{ data: emps, error: empErr }, existing] = await Promise.all([
    supabase.from("employees").select("id, full_name, division, active"),
    loadExisting(supabase),
  ]);
  if (empErr) return { ok: false, message: `Gagal membaca daftar BD: ${empErr.message}` };
  if (typeof existing === "string") return { ok: false, message: existing };
  // Pemilik lead = BD aktif, sama dengan dropdown "Nama BD" di form manual.
  const bdOptions = (emps ?? [])
    .filter((e) => e.division === "BizDev" && e.active !== false)
    .map((e) => ({ id: e.id as string, full_name: e.full_name as string }));
  return { ok: true, sheet: read.sheet, ...validateLeadImport(read.rows, { bdOptions, existing }) };
}

export async function previewLeadImport(path: string, fileName: string): Promise<LeadImportPreview> {
  const { supabase, user, allowed } = await importCtx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };
  if (!allowed) return { ok: false, message: "Tidak berwenang mengimpor lead." };
  if (!ownPath(user.id, path)) return { ok: false, message: "File upload tidak valid." };
  if (!hasAdminEnv()) return { ok: false, message: ADMIN_ENV_MESSAGE };

  const res = await readAndValidate(supabase, path, fileName);
  if (!res.ok) {
    await createAdminClient().storage.from(LEAD_IMPORT_BUCKET).remove([path]);
    return res;
  }
  return { ok: true, rows: res.rows, validCount: res.validCount, errorCount: res.errorCount, sheet: res.sheet };
}

export async function confirmLeadImport(path: string, fileName: string): Promise<LeadImportResult> {
  const { supabase, user, allowed } = await importCtx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };
  if (!allowed) return { ok: false, message: "Tidak berwenang mengimpor lead." };
  if (!ownPath(user.id, path)) return { ok: false, message: "File upload tidak valid." };
  if (!hasAdminEnv()) return { ok: false, message: ADMIN_ENV_MESSAGE };

  // Validasi ULANG di server: lead bisa saja bertambah sejak preview.
  const res = await readAndValidate(supabase, path, fileName);
  if (!res.ok) return res;
  if (res.inserts.length === 0) {
    return { ok: false, message: "Tidak ada baris valid untuk diimpor. Perbaiki file lalu upload ulang." };
  }

  // Satu INSERT = satu transaksi: semua baris valid masuk, atau tidak sama sekali.
  // lead_name, code, crm_status ('Leads') diisi trigger leads_validate.
  const { data, error } = await supabase.from("leads").insert(res.inserts).select("id");
  if (error) return { ok: false, message: `Gagal menyimpan lead (tidak ada yang tersimpan): ${error.message}` };

  await createAdminClient().storage.from(LEAD_IMPORT_BUCKET).remove([path]);
  revalidatePath("/leads");
  const inserted = data?.length ?? res.inserts.length;
  const skipped = res.errorCount ? ` ${res.errorCount} baris error dilewati.` : "";
  return { ok: true, inserted, message: `${inserted} lead berhasil diimpor ke Pool Lead.${skipped}` };
}

export async function cancelLeadImport(path: string): Promise<void> {
  const { user } = await importCtx();
  if (!user || !ownPath(user.id, path) || !hasAdminEnv()) return;
  await createAdminClient().storage.from(LEAD_IMPORT_BUCKET).remove([path]);
}
