// /meago/gmv-video — pusat upload data mingguan CM:
//   (1) "Upload Creator Analysis Mingguan" — IngestForm (runIngest → creator_period_summary),
//       dipindah ke sini dari CM Workspace & Data Kreator (ACC Yohan 2026-11-06);
//   (2) "Upload GMV Video Mingguan" — per-video → creator_video_gmv,
// + riwayat mingguan per kreator dari creator_video_gmv.
//
// Riwayat TIDAK ditimpa antar minggu: satu baris per (kreator, video, outlet, period_start),
// jadi minggu lama tetap utuh saat minggu baru diunggah. Tabel di bawah menampilkan
// agregat per kreator per minggu (bukan per video) supaya ringkas; kolom "Video"
// adalah jumlah video UNIK pada minggu tersebut.
//
// Filter kategori (?kategori=) dan daftar brand yang dikecualikan (tabel
// gmv_video_excluded_brands, migrasi 0387 — diedit di kartu "Brand Dikecualikan")
// diterapkan saat data dibaca.

import { redirect } from "next/navigation";
import { getSessionUser, getEmployee, getCachedClient } from "@/lib/supabase/server";
import { rupiah, num } from "@/lib/format";
import Link from "next/link";
import { VideoGmvForm } from "./upload-form";
import { IngestForm } from "../ingest-form";
import { ExcludedBrandsCard } from "./excluded-brands";
import { splitExcludedBrands } from "@/lib/mcn/gmv-video-exclusion";
import { VIDEO_UPLOAD_CATEGORIES, parseVideoUploadCategory } from "@/lib/mcn/video-ingest";

type Creator = { id: string; code: string | null; name: string; username: string | null; owner_cpm_id: string | null };

type VideoRow = {
  creator_id: string;
  video_id: string;
  period_start: string;
  period_end: string;
  views: number | null;
  likes: number | null;
  sales_value: number | null;
  orders: number | null;
  category: string | null;
  location_name: string | null;
};

// Agregat per (kreator, minggu) — dipakai baris tabel riwayat.
type WeekAgg = {
  creatorId: string;
  periodStart: string;
  periodEnd: string;
  videos: number;
  views: number;
  likes: number;
  gmv: number;
  orders: number;
};

// Kelompokkan baris per-video menjadi agregat per (kreator, period_start). Nilai null
// dihitung sebagai 0 pada penjumlahan (kolom numerik tabel default 0 di DB), namun
// jumlah video tetap dihitung dari baris yang ada.
function aggregateByCreatorWeek(rows: VideoRow[]): WeekAgg[] {
  const byKey = new Map<string, WeekAgg>();
  const seenVideo = new Set<string>();
  for (const r of rows) {
    const key = `${r.creator_id}|${r.period_start}`;
    let acc = byKey.get(key);
    if (!acc) {
      acc = {
        creatorId: r.creator_id,
        periodStart: r.period_start,
        periodEnd: r.period_end,
        videos: 0,
        views: 0,
        likes: 0,
        gmv: 0,
        orders: 0,
      };
      byKey.set(key, acc);
    }
    // Satu video bisa beberapa baris (per outlet) — dihitung sekali per minggu.
    const vk = `${key}|${r.video_id}`;
    if (!seenVideo.has(vk)) acc.videos += 1;
    seenVideo.add(vk);
    acc.views += Number(r.views ?? 0);
    acc.likes += Number(r.likes ?? 0);
    acc.gmv += Number(r.sales_value ?? 0);
    acc.orders += Number(r.orders ?? 0);
  }
  // Minggu terbaru dulu; dalam minggu yang sama, GMV terbesar dulu.
  return [...byKey.values()].sort((a, b) =>
    a.periodStart === b.periodStart ? b.gmv - a.gmv : b.periodStart < a.periodStart ? -1 : 1
  );
}

// Baca semua halaman (PostgREST membatasi ±1.000 baris per request). `cap` mencegah
// halaman membengkak; bila tercapai, halaman memberi tahu (tidak diam-diam terpotong).
async function fetchPaged<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
  cap: number
): Promise<{ rows: T[]; capped: boolean; error: string | null }> {
  const rows: T[] = [];
  const PAGE = 1000;
  for (let from = 0; from < cap; from += PAGE) {
    const { data, error } = await page(from, Math.min(from + PAGE, cap) - 1);
    if (error) return { rows, capped: false, error: error.message };
    const got = (data as T[] | null) ?? [];
    rows.push(...got);
    if (got.length < PAGE) return { rows, capped: false, error: null };
  }
  return { rows, capped: true, error: null };
}

const VIDEO_ROW_CAP = 60000;

export default async function GmvVideoPage({
  searchParams,
}: {
  searchParams: Promise<{ kategori?: string }>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const me = await getEmployee();

  const div = me?.division ?? "";
  const mgmt = !!(me?.is_od || me?.is_director);
  // Gate sama dengan /meago/creators (halaman ini bagian dari alur CM Kreator).
  const canView = mgmt || ["CreatorManagement", "BizDev", "Acquisition", "KOL"].includes(div);
  if (!canView) redirect("/dashboard");
  // Ubah daftar brand dikecualikan = policy RLS gveb_insert/gveb_delete (0387).
  const canManageExclusions = mgmt || (div === "CreatorManagement" && me?.rank === "lead");
  const canUploadVideo = mgmt || div === "CreatorManagement";

  const sp = await searchParams;
  const kategori = parseVideoUploadCategory(sp.kategori) ?? "all";

  const supabase = await getCachedClient();

  const [creatorsRes, { data: empsRaw }, videoRes, { data: brandsRaw }] = await Promise.all([
    fetchPaged<Creator>(
      (from, to) =>
        supabase
          .from("mcn_creators")
          .select("id, code, name, username, owner_cpm_id")
          .order("id", { ascending: true })
          .range(from, to),
      100000
    ),
    supabase.from("employees").select("id, full_name"),
    fetchPaged<VideoRow>((from, to) => {
      let q = supabase
        .from("creator_video_gmv")
        .select("creator_id, video_id, period_start, period_end, views, likes, sales_value, orders, category, location_name")
        .order("period_start", { ascending: false })
        .order("id", { ascending: true });
      if (kategori !== "all") q = q.eq("category", kategori);
      return q.range(from, to);
    }, VIDEO_ROW_CAP),
    supabase
      .from("gmv_video_excluded_brands")
      .select("id, brand_name, note, created_at")
      .order("brand_name", { ascending: true }),
  ]);

  const creators = creatorsRes.rows;
  const creatorById = new Map(creators.map((c) => [c.id, c]));
  // Nama CM (owner_cpm_id → employees.full_name) — inilah "auto-lookup CM" pada tampilan;
  // ingest tidak menyalin nama CM ke baris video, cukup ikut master kreator.
  const empName = new Map(
    ((empsRaw as { id: string; full_name: string }[] | null) ?? []).map((e) => [e.id, e.full_name])
  );
  const brands = (brandsRaw as { id: string; brand_name: string; note: string | null; created_at: string }[] | null) ?? [];
  const brandNames = brands.map((b) => b.brand_name);
  const split = splitExcludedBrands(videoRes.rows, brandNames);
  const rows = split.kept;
  const weeks = aggregateByCreatorWeek(rows);
  const excludedGmv = split.excluded.reduce((a, r) => a + Number(r.sales_value ?? 0), 0);

  // Daftar minggu unik (untuk ringkasan di atas tabel).
  const distinctWeeks = [...new Set(weeks.map((w) => w.periodStart))].sort().reverse();

  return (
    <>
      <h1>GMV Video Mingguan</h1>
      <p className="page-sub">
        Pelacakan GMV per video per minggu. Nama CM diambil otomatis dari master kreator
        (pencocokan lewat username/Creator ID) — kreator yang belum ada di master dibuat
        otomatis dan dilaporkan di ringkasan upload.
      </p>

      <div className="card">
        <h2>1. Upload Creator Analysis Mingguan</h2>
        <p className="section-sub">
          File: export TikTok <strong>Creator Analysis</strong> (1 baris = 1 kreator per
          minggu). Mengisi performa mingguan kreator untuk Growth W1–W5 di CM Workspace dan
          rata-rata di Data Kreator. Window periode dicek otomatis dari kolom tanggal file.
        </p>
        <IngestForm />
      </div>

      <div className="card">
        <h2>2. Upload GMV Video Mingguan</h2>
        <p className="section-sub">
          File: export TikTok GO <strong>Content Analysis › Video List</strong>
          (ContentAnalysis_VideoList_*.xlsx) atau <strong>Template Baku MSDPS</strong> (1 baris
          = 1 video). Mengisi tabel riwayat di bawah. Periode harus tepat satu window W1–W5
          (tidak boleh lintas bulan). Jika export TikTok berubah format, pakai Template Baku
          lewat Unggah atau Tempel dari Excel.
        </p>
        {canUploadVideo ? (
          <VideoGmvForm />
        ) : (
          <p className="muted">Upload GMV Video khusus tim Creator Management.</p>
        )}
      </div>

      <ExcludedBrandsCard
        brands={brands}
        matchCount={Object.fromEntries(split.byBrand)}
        canManage={canManageExclusions}
      />

      <div className="card">
        <h2>
          Riwayat Mingguan ({weeks.length} baris · {distinctWeeks.length} minggu)
        </h2>
        <p className="section-sub">
          Satu baris per kreator per minggu. Minggu sebelumnya tidak ditimpa saat minggu
          baru diunggah.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
          {VIDEO_UPLOAD_CATEGORIES.map((c) => (
            <Link
              key={c.key}
              className={c.key === kategori ? "btn sm" : "btn-ghost sm"}
              href={c.key === "all" ? "/meago/gmv-video" : `/meago/gmv-video?kategori=${c.key}`}
            >
              {c.key === "all" ? "All" : c.label}
            </Link>
          ))}
        </div>
        {split.excluded.length > 0 && (
          <p className="muted">
            Tidak dihitung: {num(split.excluded.length)} baris video dari {split.byBrand.size} brand dikecualikan
            (GMV {rupiah(excludedGmv)}).
          </p>
        )}
        {videoRes.capped && (
          <p className="err">
            Data lebih dari {num(VIDEO_ROW_CAP)} baris — hanya minggu terbaru yang ditampilkan.
          </p>
        )}
        {(videoRes.error || creatorsRes.error) && (
          <p className="err">Gagal membaca data: {videoRes.error ?? creatorsRes.error}</p>
        )}
        {weeks.length === 0 ? (
          <p className="muted">Belum ada data GMV video. Unggah file mingguan di atas.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Periode</th>
                  <th>Kreator</th>
                  <th>Username</th>
                  <th>CM</th>
                  <th className="right">Video</th>
                  <th className="right">Views</th>
                  <th className="right">Likes</th>
                  <th className="right">GMV</th>
                  <th className="right">Orders</th>
                </tr>
              </thead>
              <tbody>
                {weeks.map((w) => {
                  const c = creatorById.get(w.creatorId);
                  return (
                    <tr key={`${w.creatorId}|${w.periodStart}`}>
                      <td className="mono">
                        {w.periodStart} → {w.periodEnd}
                      </td>
                      <td>{c ? c.name : "(kreator tidak dikenal)"}</td>
                      <td className="mono">{c?.username ?? "—"}</td>
                      <td>{c?.owner_cpm_id ? (empName.get(c.owner_cpm_id) ?? "—") : "—"}</td>
                      <td className="right">{num(w.videos)}</td>
                      <td className="right">{num(w.views)}</td>
                      <td className="right">{num(w.likes)}</td>
                      <td className="right">{rupiah(w.gmv)}</td>
                      <td className="right">{num(w.orders)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
