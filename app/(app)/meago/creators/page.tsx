import Link from "next/link";
import { redirect } from "next/navigation";
import { getSessionUser, getEmployee, getCachedClient } from "@/lib/supabase/server";
import { tanggal } from "@/lib/format";
import { formatYMD } from "@/lib/mcn/weeks";
import { usernameIlikePattern } from "@/lib/mcn/gmv-category";
import { AssignOwnerRow, BudgetCapRow, PortalAccountRow, ProfileRow, RosterToggleRow } from "./forms";
import { UploadReportForm, DeleteReportButton } from "./report-forms";
import { createAdminClient } from "@/lib/supabase/admin";
import { MasterCreatorsTable, type MasterCreatorRow } from "./master-creators-table";

type Creator = {
  id: string;
  code: string | null;
  name: string;
  platform: string | null;
  username: string | null;
  city: string | null;
  niche: string | null;
  jenis_creator: string | null;
  creator_level: string | null;
  binding_status: string | null;
  status: string;
  status_kontrak: string | null;
  gmv: number | null;
  gmv_live: number | null;
  gmv_video: number | null;
  commission_share: number | null;
  owner_cpm_id: string | null;
  live_roster: boolean;
  ads_budget_cap: number | null;
  notes: string | null;
  top_niches: unknown;
  auth_user_id: string | null;
  created_at: string | null;
  status_changed_by: string | null;
  status_changed_at: string | null;
};

const BINDING_BADGE: Record<string, { cls: string; label: string }> = {
  "Bound creators": { cls: "green", label: "Bounded" },
  "Previously bound creators": { cls: "red", label: "Prev. Bounded" },
};

// creator_period_summary — kolom yang dipakai utk rata-rata bulanan 3 bulan terakhir.
type SummaryRow = {
  mcn_creator_id: string;
  period_start: string; // YMD
  created_at: string;
  affiliate_gmv: number | null;
  redemption_amount: number | null;
  new_posts: number | null;
  posts_with_sales: number | null;
  live_streams: number | null;
  valid_live_streams: number | null;
};

const METRIC_KEYS = [
  "affiliate_gmv",
  "redemption_amount",
  "new_posts",
  "posts_with_sales",
  "live_streams",
  "valid_live_streams",
] as const;
type MetricKey = (typeof METRIC_KEYS)[number];

type MonthlyMetricAverages = {
  avgPayGmv: number | null; // dari affiliate_gmv
  redeemedGmv: number | null; // dari redemption_amount
  totalPost: number | null; // dari new_posts
  postsWithSales: number | null;
  liveStream: number | null; // dari live_streams
  validLiveStream: number | null; // dari valid_live_streams
};

const EMPTY_AVERAGES: MonthlyMetricAverages = {
  avgPayGmv: null,
  redeemedGmv: null,
  totalPost: null,
  postsWithSales: null,
  liveStream: null,
  validLiveStream: null,
};

// Rata-rata BULANAN 3 bulan kalender terakhir (bulan berjalan + 2 sebelumnya) utk SATU
// creator. Caller sudah memfilter `rows` ke creator + rentang tanggal yang relevan.
// - Dedupe per period_start: created_at terbaru menang.
// - Group by bulan (period_start.slice(0,7)); jumlahkan per bulan per metrik (baris
//   dgn nilai null di-skip dari sum metrik itu; bulan yg SEMUA nilainya null utk metrik
//   itu = bulan tanpa data utk metrik itu).
// - Rata-rata = sum-bulanan dibagi JUMLAH BULAN YANG PUNYA DATA utk metrik tsb. Tidak
//   ada data sama sekali → null (BUKAN 0).
function build3MonthAverages(rows: SummaryRow[]): MonthlyMetricAverages {
  const byPeriod = new Map<string, SummaryRow>();
  for (const r of rows) {
    const existing = byPeriod.get(r.period_start);
    if (!existing || r.created_at > existing.created_at) byPeriod.set(r.period_start, r);
  }

  type MonthAcc = Record<MetricKey, { sum: number; has: boolean }>;
  const monthAcc = new Map<string, MonthAcc>();
  for (const row of byPeriod.values()) {
    const month = row.period_start.slice(0, 7);
    let acc = monthAcc.get(month);
    if (!acc) {
      acc = {
        affiliate_gmv: { sum: 0, has: false },
        redemption_amount: { sum: 0, has: false },
        new_posts: { sum: 0, has: false },
        posts_with_sales: { sum: 0, has: false },
        live_streams: { sum: 0, has: false },
        valid_live_streams: { sum: 0, has: false },
      };
      monthAcc.set(month, acc);
    }
    for (const key of METRIC_KEYS) {
      const v = row[key];
      if (v !== null) {
        acc[key].sum += v;
        acc[key].has = true;
      }
    }
  }

  const average = (key: MetricKey): number | null => {
    let sum = 0;
    let count = 0;
    for (const acc of monthAcc.values()) {
      if (acc[key].has) {
        sum += acc[key].sum;
        count += 1;
      }
    }
    return count > 0 ? sum / count : null;
  };

  return {
    avgPayGmv: average("affiliate_gmv"),
    redeemedGmv: average("redemption_amount"),
    totalPost: average("new_posts"),
    postsWithSales: average("posts_with_sales"),
    liveStream: average("live_streams"),
    validLiveStream: average("valid_live_streams"),
  };
}

// creator_reports (portal F.2) — daftar report terbaru utk kartu "Report Kreator".
type ReportRow = { id: string; mcn_creator_id: string; title: string; created_at: string };

export default async function McnCreatorsPage({
  searchParams,
}: {
  searchParams: Promise<{ akun?: string; q?: string }>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const me = await getEmployee();

  const sp = await searchParams;

  const div = me?.division ?? "";
  const mgmt = !!(me?.is_od || me?.is_director);
  const canView = mgmt || ["CreatorManagement", "BizDev", "Acquisition", "KOL"].includes(div);
  if (!canView) redirect("/dashboard");

  // Lead Creator Growth = lead divisi CreatorManagement. Management (OD/Director) selalu boleh.
  const canAssignOwner = mgmt || (div === "CreatorManagement" && me?.rank === "lead");

  // Gate card "Budget Cap Ads & Roster Live" — mengikuti policy RLS mcn_creators_update.
  // BizDev & KOL tidak melihat card ini.
  const canManageOps = mgmt || div === "Acquisition" || div === "CreatorManagement";

  const supabase = await getCachedClient();

  // Kartu "Report Kreator" (portal F.2): gate mengikuti RLS insert creator_reports
  // (0312) — hanya CreatorManagement + mgmt (Acquisition/BizDev/KOL tidak insert).
  const isLeadCM = div === "CreatorManagement" && me?.rank === "lead";
  const canReportCreator = mgmt || div === "CreatorManagement";

  // Daftar CM aktif (divisi CreatorManagement) — dipakai di dropdown assign owner.
  // Hanya di-fetch bila section-nya bakal dirender (canAssignOwner).
  const cmEmployeesQuery =
    canAssignOwner || canManageOps
      ? supabase
          .from("employees")
          .select("id, full_name, rank")
          .eq("division", "CreatorManagement")
          .eq("active", true)
          .order("full_name", { ascending: true })
      : Promise.resolve({ data: [] as { id: string; full_name: string; rank: string }[] });

  // Kartu report hanya di-fetch bila bakal dirender (canReportCreator).
  const reportsQuery = canReportCreator
    ? supabase
        .from("creator_reports")
        .select("id, mcn_creator_id, title, created_at")
        .order("created_at", { ascending: false })
        .limit(30)
    : Promise.resolve({ data: [] as ReportRow[] });

  const CREATOR_COLUMNS =
    "id, code, name, platform, username, city, niche, jenis_creator, creator_level, binding_status, status, status_kontrak, gmv, gmv_live, gmv_video, commission_share, owner_cpm_id, live_roster, ads_budget_cap, notes, top_niches, auth_user_id, created_at, status_changed_by, status_changed_at";

  // Search username tabel Master Kreator (?q=) — difilter di DATABASE (ILIKE, tidak
  // case-sensitive) lewat client user yang sama, jadi RLS mcn_creators tetap berlaku.
  // Hanya tabel Master Kreator yang tersaring; card lain tetap memakai roster penuh.
  const q = (sp.q ?? "").trim().slice(0, 100);
  const usernamePattern = usernameIlikePattern(q);
  const masterSearchQuery = usernamePattern
    ? supabase
        .from("mcn_creators")
        .select(CREATOR_COLUMNS)
        .ilike("username", usernamePattern)
        .order("name", { ascending: true })
    : Promise.resolve({ data: null });

  // Stage 1: query yang saling independen di-fetch paralel (satu round-trip).
  const [
    { data: creatorsRaw },
    { data: emps },
    { data: cmEmpsRaw },
    { data: reportsRaw },
    { data: masterSearchRaw },
  ] = await Promise.all([
    supabase.from("mcn_creators").select(CREATOR_COLUMNS).order("name", { ascending: true }),
    supabase.from("employees").select("id, full_name"),
    cmEmployeesQuery,
    reportsQuery,
    masterSearchQuery,
  ]);

  const creators = (creatorsRaw as Creator[] | null) ?? [];
  const masterCreators = usernamePattern
    ? ((masterSearchRaw as Creator[] | null) ?? [])
    : creators;
  // Rata-rata 3 bulan hanya dipakai tabel Master Kreator → cukup utk baris yang tampil.
  const creatorIds = masterCreators.map((c) => c.id);

  // Card "Akun Portal Kreator" TIDAK boleh merender seluruh roster. Sejak impor
  // 2026-09-03 production punya 2.250 kreator, dan tiap baris tanpa akun merender
  // satu <PortalAccountRow> — yaitu satu form email+password. Merender semuanya =
  // 2.250 form dalam satu halaman, plus satu panggilan admin.getUserById per
  // kreator yang sudah tertaut. Jadi: yang sudah punya akun selalu tampil
  // (jumlahnya kecil dan memang perlu terlihat), sisanya hanya lewat pencarian.
  const PORTAL_SEARCH_LIMIT = 50;
  const akunQuery = (sp.akun ?? "").trim();
  const akunNeedle = akunQuery.toLowerCase();
  const portalLinked = creators.filter((c) => c.auth_user_id);
  const portalMatches = akunNeedle
    ? creators.filter(
        (c) =>
          !c.auth_user_id &&
          [c.name, c.username, c.code].some((f) => (f ?? "").toLowerCase().includes(akunNeedle))
      )
    : [];
  const portalTruncated = portalMatches.length > PORTAL_SEARCH_LIMIT;
  const portalCreators = [...portalLinked, ...portalMatches.slice(0, PORTAL_SEARCH_LIMIT)];

  // Baris yang ditampilkan di card ops: lead CM/Acquisition/management lihat semua;
  // CM staff hanya lihat kreator miliknya sendiri (mencegah kegagalan RLS yang
  // membingungkan saat mereka mencoba mengubah kreator milik CM lain).
  const canManageAllOps =
    mgmt || div === "Acquisition" || (div === "CreatorManagement" && me?.rank === "lead");
  const opsCreators = canManageAllOps
    ? creators
    : creators.filter((c) => c.owner_cpm_id === me?.id);

  const empName = new Map(
    ((emps as { id: string; full_name: string }[] | null) ?? []).map((e) => [e.id, e.full_name])
  );

  const cmEmployees = (cmEmpsRaw as { id: string; full_name: string; rank: string }[] | null) ?? [];

  // Dropdown kreator: staff CM hanya kreator miliknya (RLS insert scope owner), Lead
  // CM & mgmt lintas kreator.
  const reportCreators = mgmt || isLeadCM ? creators : creators.filter((c) => c.owner_cpm_id === me?.id);
  const creatorNameById = new Map(
    creators.map((c) => [c.id, `${c.code ?? "(draft)"} · ${c.name}`])
  );
  const reports = (reportsRaw as ReportRow[] | null) ?? [];
  const reportMonthDefault = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  })();

  // Boundary bulan berjalan + 2 sebelumnya (hari-1 bulan M-2). Pakai `new Date()` tanpa
  // argumen (wall-clock sekarang) — BUKAN new Date(isoString), jadi aman dari pergeseran
  // timezone yang dilarang untuk date-only math (lihat lib/mcn/weeks.ts).
  const now = new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;
  let boundaryYear = curYear;
  let boundaryMonth = curMonth - 2;
  if (boundaryMonth <= 0) {
    boundaryMonth += 12;
    boundaryYear -= 1;
  }
  const boundaryStart = formatYMD(boundaryYear, boundaryMonth, 1);

  // Stage 2: query turunan yang bergantung pada daftar kreator — summary (creatorIds)
  // & email akun portal (creators) saling independen → paralel.
  const summaryPromise =
    creatorIds.length > 0
      ? supabase
          .from("creator_period_summary")
          .select(
            "mcn_creator_id, period_start, created_at, affiliate_gmv, redemption_amount, new_posts, posts_with_sales, live_streams, valid_live_streams"
          )
          .in("mcn_creator_id", creatorIds)
          .gte("period_start", boundaryStart)
      : Promise.resolve({ data: null as SummaryRow[] | null });

  // Email akun portal untuk kreator yang sudah punya auth_user_id (service-role,
  // server-only). Hanya di-fetch bila card "Akun Portal Kreator" bakal dirender.
  const accountEmail = new Map<string, string>();
  const emailPromise = canAssignOwner
    ? (async () => {
        // Jangan biarkan lookup email menjatuhkan render (mis. service key belum diset
        // di environment) — kolom email cukup tampil "—".
        try {
          const admin = createAdminClient();
          await Promise.all(
            portalLinked.map(async (c) => {
              const { data } = await admin.auth.admin.getUserById(c.auth_user_id as string);
              if (data?.user?.email) accountEmail.set(c.id, data.user.email);
            })
          );
        } catch (err) {
          console.error("[creators] lookup email akun portal gagal:", err);
        }
      })()
    : Promise.resolve();

  const [summaryRes] = await Promise.all([summaryPromise, emailPromise]);

  const averagesByCreator = new Map<string, MonthlyMetricAverages>();
  if (creatorIds.length > 0) {
    const rows = (summaryRes.data as SummaryRow[] | null) ?? [];
    const byCreator = new Map<string, SummaryRow[]>();
    for (const r of rows) {
      const arr = byCreator.get(r.mcn_creator_id) ?? [];
      arr.push(r);
      byCreator.set(r.mcn_creator_id, arr);
    }
    for (const c of masterCreators) {
      averagesByCreator.set(c.id, build3MonthAverages(byCreator.get(c.id) ?? []));
    }
  }

  const masterRows: MasterCreatorRow[] = masterCreators.map((c) => {
    const avg = averagesByCreator.get(c.id) ?? EMPTY_AVERAGES;
    const binding = c.binding_status ? BINDING_BADGE[c.binding_status] : null;
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      username: c.username,
      cmName: empName.get(c.owner_cpm_id ?? "") ?? null,
      bindingLabel: c.binding_status ? (binding?.label ?? c.binding_status) : null,
      bindingCls: binding?.cls ?? "gray",
      niche: c.niche,
      jenis_creator: c.jenis_creator,
      creator_level: c.creator_level,
      avgPayGmv: avg.avgPayGmv,
      redeemedGmv: avg.redeemedGmv,
      commission_share: c.commission_share,
      totalPost: avg.totalPost,
      postsWithSales: avg.postsWithSales,
      liveStream: avg.liveStream,
      validLiveStream: avg.validLiveStream,
      live_roster: c.live_roster,
      status_kontrak: c.status_kontrak,
      raw: c,
    };
  });

  return (
    <>
      <h1>Data Kreator Meago</h1>
      <p className="page-sub">
        Master kreator affiliate TikTok — terpisah dari master KOL (M9). Kolom GMV & aktivitas
        adalah rata-rata bulanan 3 bulan kalender terakhir (bulan berjalan + 2 sebelumnya).
      </p>

      <div className="card">
        <h2>Master Kreator ({creators.length})</h2>
        <form
          method="get"
          action="/meago/creators"
          style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", margin: "0 0 12px" }}
        >
          {akunQuery && <input type="hidden" name="akun" value={akunQuery} />}
          <input
            type="search"
            name="q"
            defaultValue={q}
            placeholder="Cari username kreator…"
            aria-label="Cari username kreator di Master Kreator"
            style={{ maxWidth: 320 }}
          />
          <button type="submit" className="sm">
            Cari
          </button>
          {q && (
            <Link
              className="sm"
              href={akunQuery ? `/meago/creators?akun=${encodeURIComponent(akunQuery)}` : "/meago/creators"}
            >
              Reset
            </Link>
          )}
          {usernamePattern && (
            <span className="muted">{masterCreators.length.toLocaleString("id-ID")} kreator cocok</span>
          )}
        </form>
        <MasterCreatorsTable
          rows={masterRows}
          cmEmployees={cmEmployees}
          canManageOps={canManageOps}
          searchQuery={usernamePattern ? q : ""}
        />
      </div>

      {canAssignOwner && (
        <div className="card">
          <h2>Assign CM / CPM</h2>
          <p className="section-sub">
            Tetapkan atau lepas CM/CPM penanggung jawab per kreator. Hanya Lead Creator Growth
            dan management yang bisa mengubah.
          </p>
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Kode</th>
                  <th>Nama</th>
                  <th>Username</th>
                  <th>CM Saat Ini</th>
                  <th>Aksi</th>
                </tr>
              </thead>
              <tbody>
                {creators.map((c) => (
                  <tr key={c.id}>
                    <td className="mono">{c.code ?? "—"}</td>
                    <td>{c.name}</td>
                    <td className="mono">{c.username ?? "—"}</td>
                    <td>{empName.get(c.owner_cpm_id ?? "") ?? <span className="muted">—</span>}</td>
                    <td>
                      <AssignOwnerRow
                        creatorId={c.id}
                        currentOwnerId={c.owner_cpm_id}
                        cmOptions={cmEmployees}
                      />
                    </td>
                  </tr>
                ))}
                {creators.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      Belum ada kreator terdaftar.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {canAssignOwner && (
        <div className="card">
          <h2>Akun Portal Kreator</h2>
          <p className="section-sub">
            Buat akun login portal /kreator untuk kreator (tidak ada pendaftaran mandiri).
            Hanya CM Lead / OD / Director. Kreator memakai email &amp; password ini untuk masuk.
            Roster {creators.length.toLocaleString("id-ID")} kreator terlalu besar untuk
            ditampilkan utuh — <strong>cari kreatornya dulu</strong>. Kreator yang sudah
            punya akun selalu tampil di bawah.
          </p>
          <form method="get" style={{ display: "flex", gap: 8, margin: "0 0 12px" }}>
            {q && <input type="hidden" name="q" value={q} />}
            <input
              type="search"
              name="akun"
              defaultValue={akunQuery}
              placeholder="Cari nama, username, atau kode kreator…"
              aria-label="Cari kreator untuk dibuatkan akun portal"
              style={{ flex: 1, minWidth: 0 }}
            />
            <button type="submit">Cari</button>
          </form>
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Kode</th>
                  <th>Nama</th>
                  <th>Username</th>
                  <th>Akun Portal</th>
                </tr>
              </thead>
              <tbody>
                {portalCreators.map((c) => (
                  <tr key={c.id}>
                    <td className="mono">{c.code ?? "—"}</td>
                    <td>{c.name}</td>
                    <td className="mono muted">{c.username ?? "—"}</td>
                    <td>
                      {c.auth_user_id ? (
                        <span>
                          <span className="badge green">Akun portal aktif</span>{" "}
                          <span className="mono muted">{accountEmail.get(c.id) ?? "—"}</span>
                        </span>
                      ) : (
                        <PortalAccountRow creatorId={c.id} />
                      )}
                    </td>
                  </tr>
                ))}
                {portalCreators.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      {creators.length === 0
                        ? "Belum ada kreator terdaftar."
                        : akunQuery
                          ? `Tidak ada kreator cocok dengan "${akunQuery}".`
                          : "Ketik nama, username, atau kode kreator di kotak pencarian di atas."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {portalTruncated && (
            <p className="section-sub muted">
              Menampilkan {PORTAL_SEARCH_LIMIT} dari {portalMatches.length.toLocaleString("id-ID")}{" "}
              kreator yang cocok — persempit pencariannya.
            </p>
          )}
        </div>
      )}

      {canManageOps && (
        <div className="card">
          <h2>Kelola Kreator — Profil, Budget Cap Ads & Roster Live</h2>
          <p className="section-sub">
            Atur batas budget ads per kreator (dipakai gate approval request ads) dan
            keanggotaan roster live. CM staff hanya bisa mengubah kreator miliknya. Jenis &amp;
            Industry diisi manual di sini — fase auto-fill dari export konten video dibatalkan.
          </p>
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Kode</th>
                  <th>Nama</th>
                  <th>Jenis & Industry</th>
                  <th>Budget Cap Ads</th>
                  <th>Roster Live</th>
                  <th>Status Roster</th>
                </tr>
              </thead>
              <tbody>
                {opsCreators.map((c) => (
                  <tr key={c.id}>
                    <td className="mono">{c.code ?? "—"}</td>
                    <td>{c.name}</td>
                    <td>
                      <ProfileRow
                        creatorId={c.id}
                        currentJenis={c.jenis_creator}
                        currentNiche={c.niche}
                      />
                    </td>
                    <td>
                      <BudgetCapRow creatorId={c.id} currentCap={c.ads_budget_cap} />
                    </td>
                    <td>
                      <RosterToggleRow creatorId={c.id} inRoster={c.live_roster} />
                    </td>
                    <td>
                      {c.live_roster ? (
                        <span className="badge green">Roster</span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
                {opsCreators.length === 0 && (
                  <tr>
                    <td colSpan={6} className="muted">
                      Tidak ada kreator yang bisa Anda kelola.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {canReportCreator && (
        <div className="card">
          <h2>Report Kreator</h2>
          <p className="section-sub">
            Unggah file report untuk kreator (dibaca kreator ybs di portal /kreator/report).
            Staff CM hanya bisa mengunggah untuk kreator miliknya; Lead CM &amp; management
            lintas kreator.
          </p>
          <div className="subcard" style={{ marginBottom: 16 }}>
            <h3>Report Bulanan Otomatis</h3>
            <p className="muted" style={{ fontSize: 12, margin: "0 0 8px" }}>
              Detail W1-W5, GMV per kategori, dan GMV Video disusun otomatis dari data yang sudah
              diunggah. Bisa dicetak/PDF atau diunduh Excel, lalu diunggah di bawah bila perlu
              dibaca kreator di portal.
            </p>
            <form method="get" action="/meago/creators/report" className="row">
              <div>
                <label>Kreator *</label>
                <select name="creator" defaultValue="" required>
                  <option value="" disabled>
                    Pilih kreator…
                  </option>
                  {reportCreators.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.code ?? "(draft)"} · {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label>Bulan *</label>
                <input type="month" name="month" defaultValue={reportMonthDefault} required />
              </div>
              <div style={{ alignSelf: "end" }}>
                <button type="submit">Lihat Report</button>
              </div>
            </form>
          </div>
          <UploadReportForm creators={reportCreators} />
          <div style={{ overflowX: "auto", marginTop: 16 }}>
            <table>
              <thead>
                <tr>
                  <th>Kreator</th>
                  <th>Judul</th>
                  <th>Tanggal</th>
                  <th>Aksi</th>
                </tr>
              </thead>
              <tbody>
                {reports.map((r) => (
                  <tr key={r.id}>
                    <td>{creatorNameById.get(r.mcn_creator_id) ?? "—"}</td>
                    <td>{r.title}</td>
                    <td className="muted">{tanggal(r.created_at)}</td>
                    <td>
                      <DeleteReportButton reportId={r.id} />
                    </td>
                  </tr>
                ))}
                {reports.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      Belum ada report diunggah.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
