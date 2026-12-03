// Parser untuk export TikTok Creator Analytics "Video Performance" (per-video GMV mingguan).
// Format: 2-sheet XLSX (Filter & Data) sama seperti Creator Analysis.
// Strict header validation — format tak dikenali atau kolom kurang → null, bukan guessing.
// Pure function: no DB, no React, testable & reusable across layers.

import { formatYMD, isValidCalendarDate, parseYMD, validateW1W5Period } from "./weeks";
import { parseContentAnalysisWorkbook, isContentAnalysisWorkbook } from "./content-analysis";
import { normalizeIndustry, type Industry } from "./industry-normalize";

// ---- parsePlainNumber ----
// "306336120.270811", "0.000000", "1,234.56" (EN-style thousands) → number.
// Desimal-titik polos, bukan format Rupiah (lib/mcn/parsers.ts:parseRupiah berbeda).
// Format Indonesia dari Excel lokal ID juga dikenali (bug 2026-12-01 "numeric field
// overflow"): koma desimal "306336120,270811" dulu dibaca 306.336.120.270.811 (koma
// dibuang) → melewati numeric(15,2). Aturan: satu koma diikuti BUKAN tepat 3 digit =
// desimal; titik ribuan berulang ("1.500.000") atau titik ribuan + koma desimal
// ("1.500.000,50") = format ID. "1,500" & "1.500" tetap dibaca seperti dulu (EN).
export function parsePlainNumber(s: string): number | null {
  const trimmed = s.trim();
  if (trimmed === "") return null;
  const idLocale =
    /^-?\d+,(\d{1,2}|\d{4,})$/.test(trimmed) ||
    /^-?\d{1,3}(\.\d{3}){2,}(,\d+)?$/.test(trimmed) ||
    /^-?\d{1,3}(\.\d{3})+,\d+$/.test(trimmed);
  const cleaned = idLocale ? trimmed.replace(/\./g, "").replace(",", ".") : trimmed.replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

// ---- parseIntTolerant ----
// Integer dengan toleransi: ".0", ",000" → 123; bukan angka → null.
export function parseIntTolerant(s: string): number | null {
  const trimmed = s.trim();
  if (trimmed === "") return null;
  const cleaned = trimmed.replace(/,/g, "").split(".")[0];
  if (!/^\d+$/.test(cleaned)) return null;
  const n = parseInt(cleaned, 10);
  return !isNaN(n) ? n : null;
}

// ---- parseYmdCompact ----
// "YYYYMMDD" → "YYYY-MM-DD". Validasi kalender via weeks.ts.
export function parseYmdCompact(s: string): string | null {
  const trimmed = s.trim();
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const y = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  const d = parseInt(match[3], 10);
  if (!isValidCalendarDate(y, m, d)) return null;
  return formatYMD(y, m, d);
}

// ---- parseDecimalPct ----
// Persen desimal: "45.67", "0.5" → 45.67, 0.5 (bukan 4567, 50).
// Validation: [0, 100] untuk conversion_rate. Jika luar range → null.
export function parseDecimalPct(s: string, minVal = 0, maxVal = 100): number | null {
  const trimmed = s.trim();
  if (trimmed === "") return null;
  const n = parseFloat(trimmed);
  if (!Number.isFinite(n) || n < minVal || n > maxVal) return null;
  return n;
}

// ---- Type Definitions ----
export type VideoGmvRow = {
  username: string;
  name: string;
  videoId: string;
  videoTitle: string | null;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  salesValue: number | null;
  orders: number | null;
  conversionRate: number | null;
  // Outlet/POI TikTok GO (kolom Location ID/name export Content Analysis; opsional di
  // Template Baku). Dipakai untuk memisahkan baris pecahan post × outlet dan untuk
  // pengecualian brand (lib/mcn/gmv-video-exclusion.ts).
  locationId: string | null;
  locationName: string | null;
  // Kategori dari kolom Industry/Location industry; null = tidak diketahui (tidak ditebak).
  category: VideoCategory | null;
};

export type VideoCategory = "dining" | "accommodation" | "ttd";

export type VideoGmvSkip = { rowIndex: number; reason: string };

export type ParseVideoGmvResult =
  | {
      ok: true;
      periodStart: string;
      periodEnd: string;
      rows: VideoGmvRow[];
      skipped: VideoGmvSkip[];
      // Kategori file menurut sheet Filter (kolom Industry), bila ada.
      fileCategory: VideoCategory | null;
      // true = baris berulang untuk (video, outlet) yang sama adalah PECAHAN yang harus
      // dijumlah (export Content Analysis); false = pengulangan data yang sama, baris
      // terakhir menang (format lama / Template Baku).
      additiveFragments: boolean;
    }
  | { ok: false; error: string };

export type WorkbookSheet = { name: string; cells: string[][] };

// ---- Helper: normalize header keys ----
function normalizeHeaderKey(raw: string): string {
  return raw.toLowerCase().trim().replace(/\s+/g, " ");
}

// ---- Column mapping (strict exact-match) ----
// TikTok Creator Analytics export: exact column names per spesifikasi.
// Jika format berubah → validation fail (better error message than silent mismatch).
const DATA_FIELD_MAP: Record<string, keyof VideoGmvRow> = {
  "creator id": "username",
  "creator name": "name",
  "video id": "videoId",
  "video title": "videoTitle",
  "video views": "views",
  "video likes": "likes",
  "video comments": "comments",
  "video shares": "shares",
  "video gmv": "salesValue",
  "video orders": "orders",
  "conversion rate (%)": "conversionRate",
  // Opsional — supaya data Template Baku juga bisa terkena pengecualian brand.
  "location id": "locationId",
  "location name": "locationName",
};

const NUMERIC_FIELDS = new Set<keyof VideoGmvRow>([
  "views",
  "likes",
  "comments",
  "shares",
  "salesValue",
  "orders",
  "conversionRate",
]);

// ---- Helper: find column index by contains (Filter sheet) ----
function findColumnIndexContaining(headerRow: string[], needle: string): number {
  return headerRow.findIndex((h) => normalizeHeaderKey(h).includes(needle));
}

// ---- Helper: find sheet by name ----
function findSheet(sheets: WorkbookSheet[], name: string): WorkbookSheet | null {
  return sheets.find((s) => s.name.trim().toLowerCase() === name) ?? null;
}

// ---- Main parser ----
export function parseVideoGmvWorkbook(sheets: WorkbookSheet[]): ParseVideoGmvResult {
  const filterSheet = findSheet(sheets, "filter");
  const dataSheet = findSheet(sheets, "data");
  if (!filterSheet || !dataSheet) {
    const missing = [!filterSheet ? "Filter" : null, !dataSheet ? "Data" : null].filter(Boolean).join(" dan ");
    return { ok: false, error: `Workbook tidak lengkap: sheet ${missing} tidak ditemukan.` };
  }

  // ---- Sheet Filter: periode ----
  const filterHeader = filterSheet.cells[0];
  const filterValues = filterSheet.cells[1];
  if (!filterHeader || !filterValues) {
    return { ok: false, error: "Sheet Filter tidak punya baris header/nilai." };
  }

  const startCol = findColumnIndexContaining(filterHeader, "start date");
  const endCol = findColumnIndexContaining(filterHeader, "end date");
  if (startCol === -1 || endCol === -1) {
    return { ok: false, error: "Sheet Filter tidak punya kolom Start date / End date." };
  }

  const periodStart = parseYmdCompact(filterValues[startCol] ?? "");
  const periodEnd = parseYmdCompact(filterValues[endCol] ?? "");
  if (periodStart === null || periodEnd === null) {
    return {
      ok: false,
      error: `Tanggal periode di sheet Filter tidak valid (format YYYYMMDD): "${filterValues[startCol] ?? ""}" s/d "${filterValues[endCol] ?? ""}".`,
    };
  }

  const w1w5 = validateW1W5Period(periodStart, periodEnd);
  if (!w1w5.ok) {
    return { ok: false, error: w1w5.message };
  }

  // ---- Sheet Data: baris per video ----
  const dataHeader = dataSheet.cells[0] ?? [];
  const fieldByColumn: (keyof VideoGmvRow | null)[] = dataHeader.map(
    (h) => DATA_FIELD_MAP[normalizeHeaderKey(h)] ?? null,
  );

  // Validasi header ketat: kolom wajib harus ada
  const requiredFields: (keyof VideoGmvRow)[] = ["username", "videoId"];
  for (const req of requiredFields) {
    if (!fieldByColumn.includes(req)) {
      const missingCol = Object.entries(DATA_FIELD_MAP).find(([_, v]) => v === req)?.[0];
      return {
        ok: false,
        error: `Sheet Data tidak punya kolom wajib: "${missingCol}".`,
      };
    }
  }

  const rows: VideoGmvRow[] = [];
  const skipped: VideoGmvSkip[] = [];

  for (let r = 1; r < dataSheet.cells.length; r++) {
    const rowCells = dataSheet.cells[r];
    const rowIndex = r + 1; // nomor baris file asli (1-based)

    if (rowCells.every((c) => (c ?? "").trim() === "")) {
      continue; // baris kosong total — diabaikan tanpa catat
    }

    const values: Partial<Record<keyof VideoGmvRow, string>> = {};
    for (let c = 0; c < rowCells.length; c++) {
      const field = fieldByColumn[c];
      if (!field) continue;
      const v = (rowCells[c] ?? "").trim();
      if (v !== "") values[field] = v;
    }

    const username = values.username ?? "";
    const videoId = values.videoId ?? "";

    if (username === "") {
      skipped.push({ rowIndex, reason: "Baris tanpa Creator ID" });
      continue;
    }
    if (videoId === "") {
      skipped.push({ rowIndex, reason: "Baris tanpa Video ID" });
      continue;
    }

    const row: VideoGmvRow = {
      username,
      name: values.name?.trim() ?? username,
      videoId,
      videoTitle: values.videoTitle ?? null,
      views: null,
      likes: null,
      comments: null,
      shares: null,
      salesValue: null,
      orders: null,
      conversionRate: null,
      locationId: values.locationId ?? null,
      locationName: values.locationName ?? null,
      category: null,
    };

    // Parse numeric fields
    for (const field of NUMERIC_FIELDS) {
      const raw = values[field];
      if (raw !== undefined) {
        if (field === "conversionRate") {
          (row[field] as number | null) = parseDecimalPct(raw);
        } else if (field === "orders") {
          (row[field] as number | null) = parseIntTolerant(raw);
        } else if (field === "salesValue") {
          (row[field] as number | null) = parsePlainNumber(raw);
        } else {
          (row[field] as number | null) = parseIntTolerant(raw);
        }
      }
    }

    rows.push(row);
  }

  return { ok: true, periodStart, periodEnd, rows, skipped, fileCategory: null, additiveFragments: false };
}

// ---- Lightweight format detection (untuk router ingest) ----
export function isVideoGmvWorkbook(sheets: WorkbookSheet[]): boolean {
  return sheets.some((s) => {
    const header = (s.cells[0] ?? []).map(normalizeHeaderKey);
    return header.includes("creator id") && header.includes("video id") && header.includes("video gmv");
  });
}

// ---- Router format GMV Video Mingguan -------------------------------------------------
// Tiga cara input di /meago/gmv-video (Unggah, Tempel, Template baku) berakhir di sini —
// TIDAK ada parser/ingest kedua. Format yang diterima:
//   1. Format baku MSDPS (= template unduhan) = format lama "Video Performance"
//      (Creator ID / Video ID / Video GMV) — parseVideoGmvWorkbook di atas.
//   2. Export TikTok GO terkini "Content Analysis › Video List" (Post ID / Sales value) —
//      parser content-analysis.ts DIPAKAI ULANG, lalu dipetakan ke VideoGmvRow.
//      Export ini tidak punya likes/comments/shares absolut (hanya rate) -> null, TIDAK
//      ditebak dari rate. Window wajib W1–W5 karena tabel ini data mingguan.
export function parseVideoGmvAny(sheets: WorkbookSheet[]): ParseVideoGmvResult {
  if (isVideoGmvWorkbook(sheets)) return parseVideoGmvWorkbook(sheets);
  if (isContentAnalysisWorkbook(sheets)) {
    const ca = parseContentAnalysisWorkbook(sheets);
    if (!ca.ok) return { ok: false, error: ca.error };
    const w1w5 = validateW1W5Period(ca.windowStart, ca.windowEnd);
    if (!w1w5.ok) return { ok: false, error: w1w5.message };
    // Hanya post "Valid posts" yang dihitung (konvensi Laporan Merchant 0381 /
    // compute_metrics.py); post Invalid dilaporkan di skipped, tidak diam-diam dibuang.
    // Status kosong (export tanpa kolom status) tetap dihitung.
    const skipped: VideoGmvSkip[] = [...ca.skipped];
    const rows: VideoGmvRow[] = [];
    for (const r of ca.rows) {
      if (r.status === "invalid") {
        skipped.push({ rowIndex: 0, reason: `Post ${r.postId}: status "${r.statusRaw ?? "Invalid"}" (invalid) — tidak dihitung` });
        continue;
      }
      rows.push({
        username: r.creatorUsername,
        name: r.creatorName ?? r.creatorUsername,
        videoId: r.postId,
        videoTitle: r.postTitle,
        views: r.videoViews,
        likes: null,
        comments: null,
        shares: null,
        salesValue: r.salesValue,
        orders: r.orders,
        conversionRate: null,
        locationId: r.locationId,
        locationName: r.locationName,
        category: industryToCategory(r.locationIndustry),
      });
    }
    return {
      ok: true,
      periodStart: ca.windowStart,
      periodEnd: ca.windowEnd,
      rows,
      skipped,
      fileCategory: industryToCategory(ca.industry),
      additiveFragments: true,
    };
  }
  return {
    ok: false,
    error:
      "Format file tidak dikenali. Gunakan export TikTok GO \"Content Analysis › Video List\" " +
      "(kolom Post ID, Location ID, Creator ID) atau Template Baku MSDPS " +
      "(kolom Creator ID, Video ID, Video GMV — unduh lewat tombol \"Unduh Template\").",
  };
}

// ---- Template Baku MSDPS -----------------------------------------------------------
// Header diambil dari DATA_FIELD_MAP (kapitalisasi tampilan) supaya template & parser
// tidak pernah menyimpang.
export const VIDEO_GMV_TEMPLATE_HEADERS = [
  "Creator ID",
  "Creator Name",
  "Video ID",
  "Video Title",
  "Video Views",
  "Video Likes",
  "Video Comments",
  "Video Shares",
  "Video GMV",
  "Video Orders",
  "Conversion Rate (%)",
  "Location ID",
  "Location Name",
] as const;

// Isi workbook template (pure — penulisan file .xlsx dilakukan komponen client).
export function buildVideoGmvTemplateSheets(): { name: string; cells: (string | number)[][] }[] {
  return [
    {
      name: "Filter",
      cells: [
        ["Start date", "End date"],
        ["20261101", "20261107"],
      ],
    },
    {
      name: "Data",
      cells: [
        [...VIDEO_GMV_TEMPLATE_HEADERS],
        ["username_kreator", "Nama Kreator", "7430000000000000001", "Judul video", 1200, 80, 5, 3, 1500000, 4, 0.33, "4220001", "Nama Brand - Outlet"],
      ],
    },
    {
      name: "Panduan",
      cells: [
        ["Panduan Template Baku GMV Video Mingguan (MSDPS)"],
        [""],
        ["Sheet Filter: isi Start date & End date format YYYYMMDD, harus tepat satu window W1–W5 (1–7, 8–14, 15–21, 22–28, 29–akhir bulan)."],
        ["Sheet Data: satu baris per video. Wajib: Creator ID (username TikTok) dan Video ID. Video GMV = angka polos tanpa Rp/titik ribuan."],
        ["Kolom lain boleh dikosongkan. Location ID/Name diisi bila ada — dipakai untuk mengecualikan brand dari GMV Video."],
        ["Kategori dipilih di form upload (All/Dining/Accommodation/TTD). Jangan ubah nama kolom maupun nama sheet."],
        ["Hapus baris contoh sebelum diunggah."],
      ],
    },
  ];
}

// ---- Tempel dari Excel -------------------------------------------------------------
// Teks salinan Excel (TSV, baris pertama = header) + periode dari form -> sheet
// Filter + Data, supaya diproses parseVideoGmvAny yang sama dengan jalur unggah.
export function pastedTextToSheets(
  text: string,
  periodStart: string,
  periodEnd: string
): { ok: true; sheets: WorkbookSheet[] } | { ok: false; error: string } {
  const lines = text
    .replace(/\r/g, "")
    .split("\n")
    .filter((l) => l.trim() !== "");
  if (lines.length < 2) {
    return { ok: false, error: "Tempelkan data dari Excel termasuk baris header (minimal header + 1 baris)." };
  }
  const toCompact = (ymd: string): string | null => {
    const p = parseYMD(ymd.trim());
    return p ? formatYMD(p.y, p.m, p.d).replace(/-/g, "") : null;
  };
  const start = toCompact(periodStart);
  const end = toCompact(periodEnd);
  if (!start || !end) {
    return { ok: false, error: "Isi Periode Mulai dan Periode Selesai (tanggal) untuk data yang ditempel." };
  }
  return {
    ok: true,
    sheets: [
      { name: "Filter", cells: [["Start date", "End date"], [start, end]] },
      { name: "Data", cells: lines.map((l) => l.split("\t")) },
    ],
  };
}

// ---- Kategori upload ---------------------------------------------------------------
// Pilihan dropdown upload. "all" = file berisi semua kategori; kategori tiap baris
// diambil dari kolom Industry. Kunci sama dengan lib/mcn/gmv-category.ts (tanpa LIVE —
// export Video List tidak berisi LIVE).
export const VIDEO_UPLOAD_CATEGORIES = [
  { key: "all", label: "All (semua kategori)" },
  { key: "dining", label: "Dining" },
  { key: "accommodation", label: "Accommodation" },
  { key: "ttd", label: "Things to Do (TTD)" },
] as const;
export type VideoUploadCategory = (typeof VIDEO_UPLOAD_CATEGORIES)[number]["key"];

const CATEGORY_LABEL: Record<VideoCategory, string> = {
  dining: "Dining",
  accommodation: "Accommodation",
  ttd: "Things to Do (TTD)",
};

export function videoCategoryLabel(c: VideoCategory | null): string {
  return c ? CATEGORY_LABEL[c] : "Tanpa kategori";
}

export function industryToCategory(i: Industry | string | null | undefined): VideoCategory | null {
  const canon = typeof i === "string" ? normalizeIndustry(i) : null;
  if (canon === "Dining") return "dining";
  if (canon === "Accommodation") return "accommodation";
  if (canon === "Things to Do") return "ttd";
  return null;
}

export function parseVideoUploadCategory(raw: string | null | undefined): VideoUploadCategory | null {
  const v = (raw ?? "").trim().toLowerCase() || "all";
  return VIDEO_UPLOAD_CATEGORIES.some((c) => c.key === v) ? (v as VideoUploadCategory) : null;
}

// Terapkan pilihan kategori upload. Kategori spesifik: baris yang industrinya kategori
// LAIN disaring (dilaporkan), baris tanpa industri mengikuti pilihan. File yang menurut
// sheet Filter-nya kategori lain ditolak (salah pilih / salah file).
export function applyUploadCategory(
  parsed: { rows: VideoGmvRow[]; skipped: VideoGmvSkip[]; fileCategory: VideoCategory | null },
  choice: string
): { ok: true; rows: VideoGmvRow[]; skipped: VideoGmvSkip[] } | { ok: false; error: string } {
  const cat = parseVideoUploadCategory(choice);
  if (cat === null) return { ok: false, error: `Kategori upload tidak dikenal: "${choice}".` };
  if (cat === "all") return { ok: true, rows: parsed.rows, skipped: parsed.skipped };
  if (parsed.fileCategory !== null && parsed.fileCategory !== cat) {
    return {
      ok: false,
      error:
        `File ini export kategori ${videoCategoryLabel(parsed.fileCategory)} (sheet Filter), ` +
        `tapi yang dipilih ${videoCategoryLabel(cat)}. Pilih kategori yang sesuai atau "All".`,
    };
  }
  const rows: VideoGmvRow[] = [];
  const skipped = [...parsed.skipped];
  let other = 0;
  const otherLabels = new Set<string>();
  for (const r of parsed.rows) {
    if (r.category !== null && r.category !== cat) {
      other++;
      otherLabels.add(videoCategoryLabel(r.category));
      continue;
    }
    rows.push({ ...r, category: cat });
  }
  if (other > 0) {
    skipped.push({
      rowIndex: 0,
      reason: `${other} baris kategori ${[...otherLabels].join("/")} disaring (upload dipilih ${videoCategoryLabel(cat)})`,
    });
  }
  return { ok: true, rows, skipped };
}

// ---- Agregasi baris per (kreator, video, outlet) -----------------------------------
// Export Content Analysis memecah satu post menjadi beberapa baris (per outlet, kadang
// berulang untuk outlet yang sama). Baris (kreator, video, outlet) yang sama DIJUMLAH bila
// `additive` (konvensi Laporan Merchant); untuk format lama baris terakhir menang.
// Beda outlet tetap baris terpisah supaya kategori & pengecualian brand per outlet benar.
export function aggregateVideoRows(rows: VideoGmvRow[], additive: boolean): { rows: VideoGmvRow[]; merged: number } {
  const byKey = new Map<string, VideoGmvRow>();
  let merged = 0;
  const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  for (const r of rows) {
    const key = `${r.username.toLowerCase()}|${r.videoId}|${r.locationId ?? ""}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...r });
      continue;
    }
    merged++;
    if (!additive) {
      byKey.set(key, { ...r });
      continue;
    }
    prev.views = add(prev.views, r.views);
    prev.likes = add(prev.likes, r.likes);
    prev.comments = add(prev.comments, r.comments);
    prev.shares = add(prev.shares, r.shares);
    prev.salesValue = add(prev.salesValue, r.salesValue);
    prev.orders = add(prev.orders, r.orders);
    if (!prev.videoTitle && r.videoTitle) prev.videoTitle = r.videoTitle;
    if (!prev.locationName && r.locationName) prev.locationName = r.locationName;
  }
  return { rows: [...byKey.values()], merged };
}

// ---- Batas kolom creator_video_gmv ------------------------------------------------
// Bug 2026-12-01 (Rizal): satu sel di luar kapasitas kolom (mis. GMV ≥ 10 triliun karena
// format angka/kolom tertukar) membuat SELURUH upload gagal "numeric field overflow"
// tanpa tahu baris mana. Kini dicek sebelum insert: baris itu dilewati & dilaporkan
// (video, kreator, nilai), baris lain tetap masuk.
//   sales_value numeric(15,2) · conversion_rate numeric(5,2) · orders integer · views/likes/comments/shares bigint
export const VIDEO_GMV_LIMITS = {
  salesValue: 9_999_999_999_999.99,
  conversionRate: 999.99,
  orders: 2_147_483_647,
  count: Number.MAX_SAFE_INTEGER,
} as const;

export function checkVideoRowLimits(rows: VideoGmvRow[]): { rows: VideoGmvRow[]; skipped: VideoGmvSkip[] } {
  const kept: VideoGmvRow[] = [];
  const skipped: VideoGmvSkip[] = [];
  const over = (v: number | null, max: number) => v !== null && (!Number.isFinite(v) || Math.abs(v) > max);
  for (const r of rows) {
    const bad: string[] = [];
    if (over(r.salesValue, VIDEO_GMV_LIMITS.salesValue)) bad.push(`Video GMV ${r.salesValue}`);
    if (over(r.conversionRate, VIDEO_GMV_LIMITS.conversionRate)) bad.push(`Conversion Rate ${r.conversionRate}`);
    if (over(r.orders, VIDEO_GMV_LIMITS.orders)) bad.push(`Video Orders ${r.orders}`);
    for (const k of ["views", "likes", "comments", "shares"] as const) {
      if (over(r[k], VIDEO_GMV_LIMITS.count)) bad.push(`${k} ${r[k]}`);
    }
    if (bad.length === 0) {
      kept.push(r);
      continue;
    }
    skipped.push({
      rowIndex: 0,
      reason: `Video ${r.videoId} (${r.username}): ${bad.join(", ")} di luar batas — cek format angka / kolom tertukar`,
    });
  }
  return { rows: kept, skipped };
}

// Server membaca file dari Storage sebagai buffer — lihat lib/mcn/file-read.ts
// readWorkbookSheetsFromBuffer dan lib/actions/video-ingest.ts.
