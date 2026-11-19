// Pencocokan kreator ingest "Creator Analysis" ke master mcn_creators (identitas = username).
//
// Bug 2026-11-13 (lapor Rizal, CM Lead): upload kategori Live gagal "duplicate key value
// violates unique constraint mcn_creators_platform_username_uniq". Penyebab: master dibaca
// dengan SATU select tanpa paging — PostgREST/Supabase memotong hasil di 1000 baris (master
// live ±2.262 kreator), jadi kreator lama di luar 1000 baris pertama dianggap "baru" lalu
// di-insert dan menabrak unique index (platform, lower(username)) migrasi 0309.
//
// Perbaikan di sini:
//   1. fetchAllCreators membaca master PER HALAMAN (range) sampai habis.
//   2. normalizeUsername dipakai di kedua sisi (file & master): trim, buang "@" di depan,
//      lowercase — "@Heylend " = "heylend".
//   3. Fallback cocok-by-nama hanya untuk master yang BELUM punya username, dan satu master
//      hanya bisa diklaim satu username (dulu bisa ditimpa username lain dari file yang sama).
//   4. Jaring pengaman: bila insert tetap kena 23505 (mis. dua upload bersamaan), master
//      dibaca ulang dan pencocokan diulang sekali, bukan langsung gagal.
//
// Tanpa import Next/Supabase supaya bisa dites dengan klien palsu (scripts/qc_creator_match.mjs).

export type CreatorMaster = {
  id: string;
  username: string | null;
  name: string | null;
  city: string | null;
  creator_level: string | null;
  binding_status: string | null;
  owner_cpm_id: string | null;
  status: string | null;
};

export const CREATOR_MASTER_COLUMNS =
  "id, username, name, city, creator_level, binding_status, owner_cpm_id, status";

// Ukuran halaman = batas default max-rows Supabase. Offset maju sebanyak baris yang
// BENAR-BENAR diterima dan berhenti hanya pada halaman kosong, jadi tetap benar walau
// server memotong lebih kecil dari yang diminta.
export const CREATOR_PAGE_SIZE = 1000;

// Kunci identitas username: trim, buang "@" di depan, lowercase. Kosong → "".
export function normalizeUsername(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/^@+/, "").trim().toLowerCase();
}

// Username untuk DISIMPAN: trim + buang "@" di depan, huruf besar-kecil dipertahankan.
export function cleanUsername(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/^@+/, "").trim();
}

function normalizeName(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

// ---- Klien minimal (subset supabase-js yang dipakai) ---------------------------------
type DbError = { message: string; code?: string } | null;
type QueryResult<T> = PromiseLike<{ data: T[] | null; error: DbError }>;

export type CreatorMatchClient = {
  from(table: "mcn_creators"): {
    select(cols: string): {
      eq(col: string, v: string): {
        order(col: string, opts: { ascending: boolean }): {
          range(from: number, to: number): QueryResult<CreatorMaster>;
        };
      };
    };
    insert(rows: { name: string; username: string; platform: string; status: string }[]): {
      select(cols: string): QueryResult<{ id: string; username: string | null }>;
    };
    update(patch: { username: string }): {
      eq(col: string, v: string): PromiseLike<{ error: DbError }>;
    };
  };
};

// Baca SELURUH master kreator satu platform, per halaman, urut id (stabil antar halaman).
export async function fetchAllCreators(
  supabase: CreatorMatchClient,
  platform: string,
  pageSize: number = CREATOR_PAGE_SIZE
): Promise<{ ok: true; rows: CreatorMaster[] } | { ok: false; message: string }> {
  const rows: CreatorMaster[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("mcn_creators")
      .select(CREATOR_MASTER_COLUMNS)
      .eq("platform", platform)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) return { ok: false, message: error.message };
    const page = data ?? [];
    if (page.length === 0) break;
    rows.push(...page);
    from += page.length;
  }
  return { ok: true, rows };
}

export type MatchInputRow = { name: string; username: string };

export type MatchPlan = {
  byUsername: Map<string, CreatorMaster>; // normalizeUsername → master
  toInsert: { name: string; username: string; platform: string; status: string }[];
  backfill: { id: string; username: string }[];
};

// Pure: tentukan kreator mana yang cocok (username → fallback nama) dan mana yang baru.
export function planCreatorMatch(
  existing: CreatorMaster[],
  rows: MatchInputRow[],
  platform: string
): MatchPlan {
  const byUsername = new Map<string, CreatorMaster>();
  const byNameNoUsername = new Map<string, CreatorMaster>();
  for (const c of existing) {
    const u = normalizeUsername(c.username);
    if (u !== "") {
      if (!byUsername.has(u)) byUsername.set(u, c);
    } else {
      const n = normalizeName(c.name);
      if (n !== "" && !byNameNoUsername.has(n)) byNameNoUsername.set(n, c);
    }
  }

  const toInsert: MatchPlan["toInsert"] = [];
  const backfill: MatchPlan["backfill"] = [];
  const insertSeen = new Set<string>();

  for (const row of rows) {
    const key = normalizeUsername(row.username);
    if (key === "" || byUsername.has(key) || insertSeen.has(key)) continue;

    const nKey = normalizeName(row.name);
    const nameMatch = nKey !== "" ? byNameNoUsername.get(nKey) : undefined;
    if (nameMatch) {
      // Klaim master tanpa username ini (sekali saja) + backfill username-nya.
      byNameNoUsername.delete(nKey);
      const uname = cleanUsername(row.username);
      nameMatch.username = uname;
      byUsername.set(key, nameMatch);
      backfill.push({ id: nameMatch.id, username: uname });
      continue;
    }

    insertSeen.add(key);
    const uname = cleanUsername(row.username);
    toInsert.push({ name: row.name.trim() || uname, username: uname, platform, status: "aktif" });
  }

  return { byUsername, toInsert, backfill };
}

export type ResolveResult =
  | { ok: true; byUsername: Map<string, CreatorMaster>; autoCreated: string[] }
  | { ok: false; message: string };

// Baca master (paged) → rencanakan → backfill → insert kreator baru. Dipakai
// runCreatorAnalysisIngest. Bila insert kena unique violation (23505), baca ulang master
// dan ulangi SEKALI (kreator dibuat proses lain di sela baca & insert).
export async function resolveCreatorsByUsername(
  supabase: CreatorMatchClient,
  platform: string,
  rows: MatchInputRow[],
  attempt: number = 0
): Promise<ResolveResult> {
  const master = await fetchAllCreators(supabase, platform);
  if (!master.ok) return { ok: false, message: `Gagal membaca master kreator: ${master.message}` };

  const plan = planCreatorMatch(master.rows, rows, platform);

  for (const b of plan.backfill) {
    const { error } = await supabase.from("mcn_creators").update({ username: b.username }).eq("id", b.id);
    if (error) return { ok: false, message: `Gagal backfill username: ${error.message}` };
  }

  const autoCreated: string[] = [];
  if (plan.toInsert.length > 0) {
    const { data: created, error } = await supabase
      .from("mcn_creators")
      .insert(plan.toInsert)
      .select("id, username");
    if (error) {
      const isUnique = error.code === "23505" || /duplicate key/i.test(error.message);
      if (isUnique && attempt === 0) return resolveCreatorsByUsername(supabase, platform, rows, 1);
      return { ok: false, message: `Gagal membuat kreator baru: ${error.message}` };
    }
    const src = new Map(plan.toInsert.map((t) => [normalizeUsername(t.username), t]));
    for (const c of created ?? []) {
      const key = normalizeUsername(c.username);
      const s = src.get(key);
      plan.byUsername.set(key, {
        id: c.id,
        username: c.username ?? s?.username ?? null,
        name: s?.name ?? c.username,
        city: null,
        creator_level: null,
        binding_status: null,
        owner_cpm_id: null,
        status: "aktif",
      });
      autoCreated.push(s?.username ?? c.username ?? key);
    }
  }

  return { ok: true, byUsername: plan.byUsername, autoCreated };
}
