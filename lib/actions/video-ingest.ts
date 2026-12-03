"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient, hasAdminEnv, ADMIN_ENV_MESSAGE } from "@/lib/supabase/admin";
import { fileHashFull, buildBatchId, readWorkbookSheetsFromBuffer } from "@/lib/mcn/file-read";
import {
  parseVideoGmvAny,
  pastedTextToSheets,
  applyUploadCategory,
  aggregateVideoRows,
  checkVideoRowLimits,
  parseVideoUploadCategory,
  videoCategoryLabel,
  type WorkbookSheet,
} from "@/lib/mcn/video-ingest";
import { normalizeBrandName, validateBrandName } from "@/lib/mcn/gmv-video-exclusion";

export type ActionResult = { ok: boolean; message: string };

const ARCHIVE_BUCKET = "weekly-archives";
// File mentah upload GMV Video (migrasi 0387). Browser mengunggah LANGSUNG ke sini lewat
// signed upload URL supaya export besar tidak kena batas body server action (2 MB,
// next.config.mjs) — pola Laporan Merchant (lib/actions/merchant-report.ts). Server
// membaca lalu menghapusnya (drop-raw).
const UPLOAD_BUCKET = "gmv-video-uploads";
// Batas chunk untuk query .in() / insert besar (URL PostgREST & ukuran request).
const CHUNK = 500;
const DEFAULT_RETENTION_MONTHS = 6;

// Label source_type khusus jalur video di upload_batches — memisahkan batch video dari
// batch "Upload Data Mingguan" (source_type 'tiktok') yang mengisi creator_period_summary,
// supaya guard duplikat/overlap & sweep retensi tiap jalur tidak saling mengganggu.
const VIDEO_SOURCE_TYPE = "tiktok_video";
// Platform master kreator (mcn_creators.platform) — MEAGO TikTok-only.
const CREATOR_PLATFORM = "tiktok";

async function ctx() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, me: null };
  const { data: me } = await supabase
    .from("employees")
    .select("id, division, rank, is_od, is_director")
    .eq("id", user.id)
    .maybeSingle();
  return { supabase, user, me };
}

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

type CreatorMaster = {
  id: string;
  username: string | null;
  name: string | null;
  owner_cpm_id: string | null;
  status: string | null;
};

// Guard duplikat: file dgn hash penuh identik sudah pernah diproses (status 'processed').
async function checkDuplicateGuard(
  supabase: SupabaseClient,
  hashFull: string,
  force: boolean
): Promise<ActionResult | null> {
  if (force) return null;
  const { data: dup, error } = await supabase
    .from("upload_batches")
    .select("batch_id, period_start, period_end, uploaded_at")
    .eq("file_hash_full", hashFull)
    .eq("source_type", VIDEO_SOURCE_TYPE)
    .eq("status", "processed")
    .limit(1)
    .maybeSingle();
  if (error) return { ok: false, message: `Gagal cek duplikat file: ${error.message}` };
  if (dup) {
    return {
      ok: false,
      message:
        `File identik sudah diproses sebelumnya untuk periode ${dup.period_start}..${dup.period_end} ` +
        `(batch ${dup.batch_id}, diunggah ${dup.uploaded_at}). Centang "Proses ulang jika file duplikat" ` +
        `pada form bila memang ingin memproses ulang (menimpa data periode tersebut).`,
    };
  }
  return null;
}

// Guard overlap periode: batch processed lain dgn period_start beda tapi rentang overlap.
async function checkOverlapGuard(
  supabase: SupabaseClient,
  periodStart: string,
  periodEnd: string
): Promise<ActionResult | null> {
  const { data: overlaps, error: ovErr } = await supabase
    .from("upload_batches")
    .select("batch_id, period_start, period_end")
    .eq("source_type", VIDEO_SOURCE_TYPE)
    .eq("status", "processed")
    .neq("period_start", periodStart)
    .lte("period_start", periodEnd)
    .gte("period_end", periodStart);
  if (ovErr) return { ok: false, message: `Gagal cek overlap batch: ${ovErr.message}` };
  if (overlaps && overlaps.length > 0) {
    const list = overlaps.map((o) => `${o.period_start}..${o.period_end}`).join(", ");
    return {
      ok: false,
      message: `Periode ${periodStart}..${periodEnd} tumpang tindih dengan batch processed lain (${list}) — ditolak.`,
    };
  }
  return null;
}

// Upsert upload_batches ke staging (idempoten via batch_id; dup 23505 → reset ke staging).
async function upsertStagingBatch(
  supabase: SupabaseClient,
  args: {
    batch_id: string;
    source_type: string;
    periodStart: string;
    periodEnd: string;
    hash8: string;
    hashFull: string;
  }
): Promise<{ ok: true; batchRowId: string } | { ok: false; message: string }> {
  const { batch_id, source_type, periodStart, periodEnd, hash8, hashFull } = args;
  const { data: ins, error: insErr } = await supabase
    .from("upload_batches")
    .insert({
      batch_id,
      source_type,
      period_start: periodStart,
      period_end: periodEnd,
      file_hash: hash8,
      file_hash_full: hashFull,
      status: "staging",
    })
    .select("id")
    .maybeSingle();
  if (insErr) {
    if (insErr.code === "23505") {
      const { data: upd, error: uErr } = await supabase
        .from("upload_batches")
        .update({
          status: "staging",
          error: null,
          source_type,
          period_end: periodEnd,
          file_hash: hash8,
          file_hash_full: hashFull,
        })
        .eq("batch_id", batch_id)
        .select("id")
        .maybeSingle();
      if (uErr || !upd) {
        return { ok: false, message: `Gagal menyiapkan batch: ${uErr?.message ?? "row tidak ditemukan"}` };
      }
      return { ok: true, batchRowId: upd.id };
    }
    return { ok: false, message: `Gagal membuat batch: ${insErr.message}` };
  }
  if (!ins) return { ok: false, message: "Gagal membuat batch (tidak ada id kembali)." };
  return { ok: true, batchRowId: ins.id };
}

// Tandai batch failed lalu kembalikan ActionResult error.
function makeFailBatch(supabase: SupabaseClient, batchRowId: string) {
  return async (msg: string): Promise<ActionResult> => {
    await supabase.from("upload_batches").update({ status: "failed", error: msg }).eq("id", batchRowId);
    return { ok: false, message: msg };
  };
}

// Baca app_config 'mcn.retention_months' (default 6 bulan).
async function getRetentionMonths(supabase: SupabaseClient): Promise<number> {
  const { data } = await supabase
    .from("app_config")
    .select("value")
    .eq("key", "mcn.retention_months")
    .maybeSingle();
  const n = data?.value != null ? Number(data.value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RETENTION_MONTHS;
}

// Tanggal cutoff retensi = hari ini dikurangi N bulan.
function retentionCutoffDate(months: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return d.toISOString().slice(0, 10);
}

// Arsip RENDER (hasil agregat per-video) ke bucket privat weekly-archives.
async function archiveVideoGmvRender(
  supabase: SupabaseClient,
  args: {
    batchRowId: string;
    batch_id: string;
    source_type: string;
    periodStart: string;
    periodEnd: string;
    hash8: string;
    rowCountRaw: number;
    creatorsCount: number;
    videoRows: unknown[];
  }
): Promise<string> {
  const payload = {
    batch_id: args.batch_id,
    source_type: args.source_type,
    period_start: args.periodStart,
    period_end: args.periodEnd,
    generated_at: new Date().toISOString(),
    row_count_raw: args.rowCountRaw,
    creators_count: args.creatorsCount,
    videos: args.videoRows,
  };
  // Prefix "video-" memisahkan arsip jalur ini dari arsip jalur summary yang memakai
  // bucket & skema path yang sama (`<period_start>/<hash8>.json`).
  const archive_path = `${args.periodStart}/video-${args.hash8}.json`;

  const admin = createAdminClient();
  const { error: upErr } = await admin.storage
    .from(ARCHIVE_BUCKET)
    .upload(archive_path, Buffer.from(JSON.stringify(payload)), {
      contentType: "application/json",
      upsert: true,
    });
  if (upErr) throw new Error(upErr.message);

  const { error: patchErr } = await supabase
    .from("upload_batches")
    .update({ archive_path, archive_deleted_at: null })
    .eq("id", args.batchRowId);
  if (patchErr) throw new Error(patchErr.message);

  return archive_path;
}

// Sweep retensi: hapus baris agregat DB + arsip Storage kedaluwarsa.
async function sweepExpiredWeeklyData(supabase: SupabaseClient): Promise<void> {
  const months = await getRetentionMonths(supabase);
  const cutoff = retentionCutoffDate(months);

  // Hapus baris agregat video kedaluwarsa. Tabel summary/subcat/top_products TIDAK
  // disentuh di sini — itu tanggung jawab sweep jalur summary (mcn-ingest.ts).
  await supabase.from("creator_video_gmv").delete().lt("period_start", cutoff);

  // Hapus arsip Storage kedaluwarsa MILIK JALUR VIDEO saja. Tanpa filter source_type,
  // sweep ini akan menghapus arsip batch summary padahal baris agregatnya tidak ikut
  // dipangkas di sini (audit trail jalur lain jadi hilang tanpa sebab).
  const { data: expiredRaw } = await supabase
    .from("upload_batches")
    .select("id, archive_path")
    .eq("source_type", VIDEO_SOURCE_TYPE)
    .not("archive_path", "is", null)
    .lt("period_start", cutoff);
  const expired = (expiredRaw ?? []) as { id: string; archive_path: string | null }[];
  const paths = expired.map((e) => e.archive_path).filter((p): p is string => !!p);
  if (paths.length === 0) return;

  const admin = createAdminClient();
  const { error: rmErr } = await admin.storage.from(ARCHIVE_BUCKET).remove(paths);
  if (rmErr) throw new Error(rmErr.message);

  await supabase
    .from("upload_batches")
    .update({ archive_path: null, archive_deleted_at: new Date().toISOString() })
    .in(
      "id",
      expired.map((e) => e.id)
    );
}

// Baca flag checkbox force_reprocess dari form.
function readForceReprocess(formData: FormData): boolean {
  const raw = formData.get("force_reprocess");
  if (raw === null) return false;
  const v = String(raw).trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

function chunks<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Master kreator bisa > 1.000 baris (batas default select PostgREST) — baca per halaman,
// kalau tidak kreator yang sudah ada dianggap baru dan insert menabrak unique username.
async function fetchAllCreators(
  supabase: SupabaseClient,
  platform: string
): Promise<{ ok: true; rows: CreatorMaster[] } | { ok: false; message: string }> {
  const rows: CreatorMaster[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("mcn_creators")
      .select("id, username, name, owner_cpm_id, status")
      .eq("platform", platform)
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return { ok: false, message: `Gagal membaca master kreator: ${error.message}` };
    rows.push(...((data ?? []) as CreatorMaster[]));
    if (!data || data.length < PAGE) return { ok: true, rows };
  }
}

// Wewenang upload = policy INSERT creator_video_gmv (0317): CreatorManagement + management.
function canUploadVideo(me: { division: string | null; is_od: boolean | null; is_director: boolean | null } | null) {
  return !!me && (!!me.is_od || !!me.is_director || me.division === "CreatorManagement");
}

/** Signed upload URL — file/teks tempelan dikirim browser langsung ke Storage. */
export async function createVideoGmvUploadUrl(
  fileName: string
): Promise<{ ok: true; path: string; token: string } | { ok: false; message: string }> {
  const { user, me } = await ctx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };
  if (!canUploadVideo(me)) return { ok: false, message: "Tidak berwenang mengunggah GMV Video (khusus Creator Management)." };
  if (!/\.(xlsx|xls|csv|tsv)$/i.test(fileName)) return { ok: false, message: "File harus .xlsx / .xls / .csv." };
  if (!hasAdminEnv()) return { ok: false, message: ADMIN_ENV_MESSAGE };
  const ext = fileName.split(".").pop()!.toLowerCase();
  const path = `${user.id}/${Date.now()}.${ext}`;
  const { data, error } = await createAdminClient().storage.from(UPLOAD_BUCKET).createSignedUploadUrl(path);
  if (error || !data) return { ok: false, message: `Gagal menyiapkan upload: ${error?.message ?? "tanpa respons"}` };
  return { ok: true, path: data.path, token: data.token };
}

// Main server action: GMV Video Weekly Tracking ingest.
// Jalur: Baca file dari Storage (unggah / tempel) → Parse (Content Analysis / Template
// Baku) → Kategori → Agregasi per (video, outlet) → Resolve kreator by username
// (auto-create) → delete-then-insert → Archive JSON → Sweep retensi.
// Body form HANYA berisi path Storage + pilihan kecil — tidak pernah file/teks mentah.
export async function runVideoGmvIngest(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };
  if (!canUploadVideo(me)) return { ok: false, message: "Tidak berwenang mengunggah GMV Video (khusus Creator Management)." };

  // source_type = LABEL batch (membedakan jalur video dari jalur summary di
  // upload_batches). platform = kolom master kreator, TETAP 'tiktok' — jangan
  // disamakan dengan source_type, kalau tidak lookup kreator tak akan pernah cocok
  // dan semua kreator ter-auto-create sebagai duplikat.
  const source_type = VIDEO_SOURCE_TYPE;
  const platform = CREATOR_PLATFORM;
  const force = readForceReprocess(formData);
  const category = parseVideoUploadCategory(String(formData.get("category") ?? ""));
  if (category === null) return { ok: false, message: "Kategori upload tidak dikenal." };

  const path = String(formData.get("upload_path") ?? "");
  const fileName = String(formData.get("file_name") ?? "");
  const mode = String(formData.get("mode") ?? "file");
  if (!path.startsWith(`${user.id}/`)) return { ok: false, message: "File upload tidak ditemukan — unggah ulang." };
  if (!hasAdminEnv()) return { ok: false, message: ADMIN_ENV_MESSAGE };

  // 1. Unduh dari Storage → sheets + hash. File mentah SELALU dihapus sesudah dibaca.
  let sheets: WorkbookSheet[];
  let hash8: string;
  let hashFull: string;
  const admin = createAdminClient();
  try {
    const { data: blob, error } = await admin.storage.from(UPLOAD_BUCKET).download(path);
    if (error || !blob) return { ok: false, message: `File upload tidak ditemukan: ${error?.message ?? ""}` };
    const buf = Buffer.from(await blob.arrayBuffer());
    if (mode === "paste") {
      const ps = String(formData.get("period_start") ?? "");
      const pe = String(formData.get("period_end") ?? "");
      const text = buf.toString("utf-8");
      const built = pastedTextToSheets(text, ps, pe);
      if (!built.ok) return { ok: false, message: built.error };
      sheets = built.sheets;
      hashFull = fileHashFull(Buffer.from(`${ps}|${pe}|${text}`, "utf-8"));
    } else {
      sheets = readWorkbookSheetsFromBuffer(buf, fileName);
      hashFull = fileHashFull(buf);
    }
    hash8 = hashFull.slice(0, 8);
  } catch (e) {
    return { ok: false, message: `Gagal membaca file: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    await admin.storage.from(UPLOAD_BUCKET).remove([path]);
  }

  // 2. Parse (router format: export TikTok GO Content Analysis / Template Baku MSDPS),
  // terapkan kategori upload, lalu agregasi pecahan per (kreator, video, outlet).
  const parsed = parseVideoGmvAny(sheets);
  if (!parsed.ok) return { ok: false, message: parsed.error };
  const { periodStart, periodEnd } = parsed;
  const cat = applyUploadCategory(parsed, category);
  if (!cat.ok) return { ok: false, message: cat.error };
  const rawRowCount = cat.rows.length;
  const { rows: aggRows, merged: mergedCount } = aggregateVideoRows(cat.rows, parsed.additiveFragments);
  // Nilai di luar kapasitas kolom (sesudah pecahan dijumlah) dilewati & dilaporkan,
  // bukan menggagalkan seluruh upload dengan "numeric field overflow".
  const limited = checkVideoRowLimits(aggRows);
  const rows = limited.rows;
  const skipped = [...limited.skipped, ...cat.skipped];
  if (rows.length === 0) {
    return { ok: false, message: `Tidak ada baris video yang bisa diproses. ${skipped.length} baris dilewati.` };
  }

  // 2b. Guard duplikat.
  const dupErr = await checkDuplicateGuard(supabase, hashFull, force);
  if (dupErr) return dupErr;

  // 3. Guard overlap periode.
  const overlapErr = await checkOverlapGuard(supabase, periodStart, periodEnd);
  if (overlapErr) return overlapErr;

  // 4. batch_id idempoten.
  const batch_id = buildBatchId(periodStart, hash8);

  // 5. Resolve kreator BY USERNAME (fallback name; else insert baru).
  const fetched = await fetchAllCreators(supabase, platform);
  if (!fetched.ok) return { ok: false, message: fetched.message };
  const existing = fetched.rows;

  const byUsername = new Map<string, CreatorMaster>();
  const byName = new Map<string, CreatorMaster>();
  for (const c of existing) {
    if (c.username) byUsername.set(c.username.toLowerCase(), c);
    if (c.name) byName.set(c.name.toLowerCase(), c);
  }

  const autoCreated: string[] = [];
  const toInsert: { name: string; username: string; platform: string; status: string }[] = [];
  const insertSeen = new Set<string>();
  const backfillIds: { id: string; username: string }[] = [];

  for (const row of rows) {
    const uKey = row.username.toLowerCase();
    if (byUsername.has(uKey)) continue; // already matched by username

    const nameMatch = byName.get(row.name.toLowerCase());
    if (nameMatch) {
      // Fallback name: use this master + backfill username.
      nameMatch.username = row.username;
      byUsername.set(uKey, nameMatch);
      backfillIds.push({ id: nameMatch.id, username: row.username });
      continue;
    }

    if (!insertSeen.has(uKey)) {
      insertSeen.add(uKey);
      toInsert.push({ name: row.name, username: row.username, platform, status: "aktif" });
      autoCreated.push(row.username);
    }
  }

  // Backfill username (best-effort).
  for (const b of backfillIds) {
    const { error } = await supabase.from("mcn_creators").update({ username: b.username }).eq("id", b.id);
    if (error) return { ok: false, message: `Gagal backfill username: ${error.message}` };
  }

  // Insert kreator baru (batch) → daftarkan ke byUsername.
  for (const part of chunks(toInsert, CHUNK)) {
    const { data: created, error: cErr } = await supabase
      .from("mcn_creators")
      .insert(part)
      .select("id, username");
    if (cErr) return { ok: false, message: `Gagal membuat kreator baru: ${cErr.message}` };
    const insertData = new Map(part.map((t) => [t.username.toLowerCase(), t]));
    for (const c of created ?? []) {
      const uname = (c.username as string | null) ?? "";
      const src = insertData.get(uname.toLowerCase());
      byUsername.set(uname.toLowerCase(), {
        id: c.id as string,
        username: uname,
        name: src?.name ?? uname,
        owner_cpm_id: null,
        status: "aktif",
      });
    }
  }

  // 6. Upsert upload_batches (staging) + failBatch.
  const staging = await upsertStagingBatch(supabase, {
    batch_id,
    source_type,
    periodStart,
    periodEnd,
    hash8,
    hashFull,
  });
  if (!staging.ok) return { ok: false, message: staging.message };
  const failBatch = makeFailBatch(supabase, staging.batchRowId);
  if (category !== "all") {
    await supabase.from("upload_batches").update({ category }).eq("id", staging.batchRowId);
  }

  // 7. Baris insert (sudah unik per kreator × video × outlet dari aggregateVideoRows;
  // dua username beda-kapital yang menunjuk master sama digabung dengan "terakhir menang").
  const byKey = new Map<string, Record<string, unknown>>();
  const creatorIds = new Set<string>();
  let unmatchedCount = 0;
  for (const row of rows) {
    const master = byUsername.get(row.username.toLowerCase());
    if (!master) {
      unmatchedCount++;
      continue; // seharusnya tidak terjadi setelah resolve
    }
    creatorIds.add(master.id);
    byKey.set(`${master.id}|${row.videoId}|${row.locationId ?? ""}`, {
      creator_id: master.id,
      batch_id,
      video_id: row.videoId,
      video_title: row.videoTitle,
      period_start: periodStart,
      period_end: periodEnd,
      views: row.views ?? 0,
      likes: row.likes ?? 0,
      comments: row.comments ?? 0,
      shares: row.shares ?? 0,
      sales_value: row.salesValue ?? 0,
      orders: row.orders ?? 0,
      conversion_rate: row.conversionRate ?? 0,
      category: row.category,
      location_id: row.locationId,
      location_name: row.locationName,
    });
  }

  const videoRowsToInsert = [...byKey.values()];
  if (videoRowsToInsert.length === 0) {
    return failBatch(`Tidak ada video ter-resolve dari file (${unmatchedCount} unmatched kreator).`);
  }

  // Delete-then-insert per kreator + periode. Upload "All" mengganti semua kategori
  // kreator itu di minggu tsb; upload kategori hanya mengganti kategori itu (+ baris
  // tanpa kategori, yang tak bisa dibedakan). Dipecah per chunk supaya URL .in() aman.
  for (const ids of chunks(Array.from(creatorIds), 100)) {
    let q = supabase.from("creator_video_gmv").delete().in("creator_id", ids).eq("period_start", periodStart);
    if (category !== "all") q = q.or(`category.eq.${category},category.is.null`);
    const { error: dErr } = await q;
    if (dErr) return failBatch(`Gagal membersihkan video GMV: ${dErr.message}`);
  }

  for (const part of chunks(videoRowsToInsert, CHUNK)) {
    const { error } = await supabase.from("creator_video_gmv").insert(part);
    if (error) return failBatch(`Gagal menulis video GMV: ${error.message}`);
  }

  // 8. Tandai processed + batch stats.
  const { error: pErr } = await supabase
    .from("upload_batches")
    .update({
      status: "processed",
      row_count_raw: rawRowCount,
      creators_count: creatorIds.size,
      processed_at: new Date().toISOString(),
    })
    .eq("id", staging.batchRowId);
  if (pErr) return failBatch(`Gagal menandai processed: ${pErr.message}`);

  // 9. Arsip RENDER ke Storage privat (best-effort).
  let archiveMsg = "";
  try {
    const retentionMonths = await getRetentionMonths(supabase);
    const archivePath = await archiveVideoGmvRender(supabase, {
      batchRowId: staging.batchRowId,
      batch_id,
      source_type,
      periodStart,
      periodEnd,
      hash8,
      rowCountRaw: rawRowCount,
      creatorsCount: creatorIds.size,
      videoRows: videoRowsToInsert,
    });
    archiveMsg = ` Arsip tersimpan: ${ARCHIVE_BUCKET}/${archivePath} (retensi ${retentionMonths} bulan).`;
  } catch (e) {
    archiveMsg = ` (Arsip gagal disimpan: ${e instanceof Error ? e.message : String(e)})`;
  }

  // 10. Sweep retensi (best-effort).
  try {
    await sweepExpiredWeeklyData(supabase);
  } catch {
    // sengaja diabaikan; sweep hanya safety net tambahan.
  }

  revalidatePath("/meago/workspace");
  revalidatePath("/meago/gmv-video");
  revalidatePath("/meago/creators/report");

  // Ringkasan WAJIB menyebut semua yang tidak masuk apa adanya — kreator baru yang
  // dibuat otomatis, baris yang di-skip parser, pecahan yang digabung, dan baris tanpa
  // kreator ter-resolve. Tidak ada yang dibuang diam-diam.
  const autoMsg = autoCreated.length
    ? ` Kreator baru dibuat otomatis (${autoCreated.length}, CM belum di-assign): ${autoCreated.slice(0, 10).join(", ")}${autoCreated.length > 10 ? ` (+${autoCreated.length - 10} lagi)` : ""}.`
    : "";
  const skippedPreview = skipped
    .slice(0, 10)
    .map((s) => (s.rowIndex > 0 ? `baris ${s.rowIndex}: ${s.reason}` : s.reason))
    .join("; ");
  const skipMsg = skipped.length
    ? ` Dilewati ${skipped.length}: ${skippedPreview}${skipped.length > 10 ? ` (+${skipped.length - 10})` : ""}.`
    : "";
  const mergeMsg =
    mergedCount > 0
      ? parsed.additiveFragments
        ? ` ${mergedCount} baris pecahan (video × outlet sama) dijumlahkan.`
        : ` ${mergedCount} baris video duplikat digabung (nilai terakhir dipakai).`
      : "";
  const unmatchedMsg = unmatchedCount > 0 ? ` Unmatched: ${unmatchedCount} baris tanpa kreator ter-resolve.` : "";
  const catMsg = category === "all" ? "" : ` Kategori: ${videoCategoryLabel(category)}.`;

  return {
    ok: true,
    message: `Ingest Video GMV ${periodStart}..${periodEnd} selesai: ${rawRowCount} baris, ${creatorIds.size} kreator, ${videoRowsToInsert.length} baris video×outlet.${catMsg}${autoMsg}${mergeMsg}${unmatchedMsg}${skipMsg}${archiveMsg}`,
  };
}

// ---- Daftar brand yang dikecualikan (migrasi 0387) ---------------------------------
// Wewenang ditegakkan RLS (Lead CM + management); cek di sini hanya untuk pesan jelas.
function canManageExclusions(me: { division: string | null; rank: string | null; is_od: boolean | null; is_director: boolean | null } | null) {
  return !!me && (!!me.is_od || !!me.is_director || (me.division === "CreatorManagement" && me.rank === "lead"));
}

export async function addExcludedBrands(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };
  if (!canManageExclusions(me)) return { ok: false, message: "Hanya Lead Creator Management / management yang bisa mengubah daftar brand." };
  // Satu brand per baris (bisa tempel 27 brand sekaligus dari Excel).
  const names = [...new Set(String(formData.get("brands") ?? "").split(/\r?\n/).map(normalizeBrandName).filter(Boolean))];
  if (names.length === 0) return { ok: false, message: "Isi minimal satu nama brand (satu per baris)." };
  const bad = names.map((n) => [n, validateBrandName(n)] as const).filter(([, e]) => e !== null);
  if (bad.length > 0) return { ok: false, message: bad.map(([n, e]) => `"${n}": ${e}`).join("\n") };
  const note = String(formData.get("note") ?? "").trim() || null;
  const { data, error } = await supabase
    .from("gmv_video_excluded_brands")
    .upsert(
      names.map((brand_name) => ({ brand_name, note, created_by: user.id })),
      { onConflict: "brand_key", ignoreDuplicates: true }
    )
    .select("id");
  if (error) return { ok: false, message: `Gagal menyimpan: ${error.message}` };
  revalidatePath("/meago/gmv-video");
  revalidatePath("/meago/creators/report");
  const added = data?.length ?? 0;
  const dup = names.length - added;
  return { ok: true, message: `${added} brand ditambahkan ke daftar pengecualian.${dup > 0 ? ` ${dup} sudah ada sebelumnya.` : ""}` };
}

export async function removeExcludedBrand(_prev: ActionResult | null, formData: FormData): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };
  if (!canManageExclusions(me)) return { ok: false, message: "Hanya Lead Creator Management / management yang bisa mengubah daftar brand." };
  const id = String(formData.get("id") ?? "");
  const { error, count } = await supabase.from("gmv_video_excluded_brands").delete({ count: "exact" }).eq("id", id);
  if (error) return { ok: false, message: `Gagal menghapus: ${error.message}` };
  if (!count) return { ok: false, message: "Brand tidak ditemukan atau tidak berwenang." };
  revalidatePath("/meago/gmv-video");
  revalidatePath("/meago/creators/report");
  return { ok: true, message: "Brand dihapus dari daftar pengecualian." };
}
