// QC bug 2026-12-21 (lapor Ajeng, Bizdev Staff): Dashboard CRM (/leads/dashboard) —
// filter bulan berjalan menampilkan 0 lead ("Tidak ada lead yang cocok dengan filter.")
// dan tanpa filter Total Leads berhenti di 1.000 persis.
//
// Akar masalah: leads / brand_deals / lead_status_history dibaca dengan satu select tanpa
// paging, urut menaik; Supabase memotong di 1000 baris, jadi baris TERBARU tidak pernah
// sampai ke client dan filter di client bekerja di atas data terpotong.
//
// Test ini memakai klien Supabase PALSU yang meniru perilaku server yang relevan:
//   · setiap select dipotong maksimal 1000 baris (max-rows PostgREST), dan
//   · baris dengan nilai urut yang sama (seri) TIDAK dijamin urutannya antar request
//     kecuali urutannya ditentukan penuh (mis. ditambah `id`).
// Lalu: >1000 lead terurut menaik, sebagian dibuat Desember 2026.
//   1. Pembacaan LAMA (disalin dari page.tsx sebelum fix) HARUS terpotong 1000 dan filter
//      Desember HARUS kosong → membuktikan test benar-benar mereproduksi bug.
//   2. fetchAllRows + filterDashLeads (yang dipakai dashboard sekarang) HARUS mengembalikan
//      semua baris dan lead Desember-nya.
// Ditambah: tanggal kalender WIB (00.30 WIB tanggal 1 masuk filter tanggal 1).
//
// Pakai: node scripts/qc_crm_dashboard.mjs

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const ROOT = new URL("..", import.meta.url).pathname;
const require = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
const failures = [];
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) pass++;
  else {
    fail++;
    failures.push(`${name} — harap ${e}, dapat ${a}`);
  }
}

const outDir = mkdtempSync(join(tmpdir(), "qc-crm-dashboard-"));
try {
  execFileSync(
    "npx",
    [
      "tsc",
      join(ROOT, "lib/leads/crm-dashboard-data.ts"),
      "--outDir", outDir, "--rootDir", join(ROOT, "lib"),
      "--module", "commonjs", "--target", "es2022", "--moduleResolution", "node", "--skipLibCheck", "--strict",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("Gagal transpile:", e.stdout?.toString() || e.message);
  process.exit(1);
}
const dash = require(join(outDir, "leads/crm-dashboard-data.js"));

// ---- Klien Supabase palsu ---------------------------------------------------------
function makeFakeDb(tables, { maxRows = 1000, failOnSelect = 0 } = {}) {
  const stats = { selects: 0 };
  function selectBuilder(table, cols) {
    const orderCols = [];
    let range = null;
    const run = () => {
      stats.selects++;
      if (failOnSelect && stats.selects === failOnSelect) {
        return { data: null, error: { message: "canceling statement due to statement timeout" } };
      }
      const cmp = (a, b) => {
        for (const c of orderCols) {
          if (a[c] < b[c]) return -1;
          if (a[c] > b[c]) return 1;
        }
        return 0;
      };
      // Seri yang tidak dipecah urutan = urutan fisik yang berubah antar request
      // (Postgres tidak menjamin apa pun): request genap dibalik sebelum diurutkan.
      const base = stats.selects % 2 === 0 ? [...tables[table]].reverse() : [...tables[table]];
      let rows = base.sort(cmp);
      if (range) rows = rows.slice(range[0], range[1] + 1);
      rows = rows.slice(0, maxRows); // max-rows server
      const keys = cols.split(",").map((c) => c.trim());
      return { data: rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k] ?? null]))), error: null };
    };
    const b = {
      order(c) { orderCols.push(c); return b; },
      range(f, t) { range = [f, t]; return b; },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    return b;
  }
  return { client: { from: (table) => ({ select: (cols) => selectBuilder(table, cols) }) }, stats };
}

// ---- Data: 1.200 lead Jan–Nov 2026 + 300 lead Desember 2026 ------------------------
const LEAD_COLUMNS =
  "id, code, brand_name, lead_name, bd_employee_id, brand_category, wilayah, source, crm_status, " +
  "approach_via, benefit_dealing, nominal_bayar, created_at";
const BD_TESTING = "bd-testing";
const BD_LAIN = "bd-lain";
const STATUSES = ["Leads", "Approaching", "Follow Up", "Dealing", "Rejected", "Renewal"];

function lead(i, createdAt, bd) {
  return {
    id: `lead-${String(i).padStart(5, "0")}`,
    code: `LEAD-${i}`,
    brand_name: `Brand ${i}`,
    lead_name: `Brand ${i}`,
    bd_employee_id: bd,
    brand_category: "Dining",
    wilayah: "Bandung",
    source: "Scouting",
    crm_status: STATUSES[i % STATUSES.length],
    approach_via: null,
    benefit_dealing: null,
    nominal_bayar: 0,
    created_at: createdAt,
  };
}

const OLD = 1200;
const DEC = 300;
const leads = [];
// Lama: 9 Jan 2026 dst., satu lead per 6 jam (selesai awal Nov 2026). Lead ke-1100
// sengaja dipaksa 15 Nov 2026 milik BDtesting — kasus "filter November tampil 1".
const jan9 = Date.parse("2026-01-09T03:00:00Z");
for (let i = 1; i <= OLD; i++) {
  const at = i === 1100 ? "2026-11-15T03:00:00+00:00" : new Date(jan9 + (i - 1) * 6 * 3600 * 1000).toISOString();
  leads.push(lead(i, at, i === 1100 ? BD_TESTING : BD_LAIN));
}
// Desember: 200 lead hasil satu Import Excel (created_at IDENTIK) + 100 lead input manual.
for (let i = 1; i <= 200; i++) leads.push(lead(OLD + i, "2026-12-05T02:00:00+00:00", i % 4 === 0 ? BD_TESTING : BD_LAIN));
const dec10 = Date.parse("2026-12-10T02:00:00Z");
for (let i = 201; i <= DEC; i++) {
  leads.push(lead(OLD + i, new Date(dec10 + i * 3600 * 1000).toISOString(), i % 4 === 0 ? BD_TESTING : BD_LAIN));
}
const TOTAL = leads.length; // 1500
const decBdTesting = leads.filter((l) => l.created_at >= "2026-12" && l.bd_employee_id === BD_TESTING).length; // 75

const DESEMBER = { startDate: "2026-12-01", endDate: "2026-12-31", bdFilter: "", statusFilter: "" };
const NOVEMBER = { startDate: "2026-11-01", endDate: "2026-11-30", bdFilter: BD_TESTING, statusFilter: "" };
const SEMUA = { startDate: "", endDate: "", bdFilter: "", statusFilter: "" };

// ---- 1. Reproduksi bug dengan pembacaan lama ---------------------------------------
{
  const db = makeFakeDb({ leads });
  // page.tsx sebelum fix: satu select, urut created_at menaik, tanpa range.
  const { data } = await db.client.from("leads").select(LEAD_COLUMNS).order("created_at", { ascending: true });
  eq("lama: Total Leads terpotong 1.000 persis", data.length, 1000);
  eq("lama: baris pertama Jan 2026", data[0].created_at.slice(0, 10), "2026-01-09");
  eq("lama: filter Desember kosong (bug)", dash.filterDashLeads(data, DESEMBER).length, 0);
}

// ---- 2. fetchAllRows: semua baris, termasuk yang terbaru ---------------------------
{
  const db = makeFakeDb({ leads });
  const r = await dash.fetchAllRows(db.client, "leads", LEAD_COLUMNS, "created_at");
  eq("baru: ok", r.ok, true);
  const rows = r.rows ?? [];
  eq("baru: tanpa filter = jumlah lead sebenarnya", dash.filterDashLeads(rows, SEMUA).length, TOTAL);
  eq("baru: tidak ada baris dobel/terlewat", new Set(rows.map((l) => l.id)).size, TOTAL);
  eq("baru: urut created_at menaik", rows.every((l, i) => i === 0 || rows[i - 1].created_at <= l.created_at), true);
  eq("baru: lead terbaru ikut", rows[rows.length - 1].id, leads[TOTAL - 1].id);
  eq("baru: filter Desember = lead Desember", dash.filterDashLeads(rows, DESEMBER).length, DEC);
  eq(
    "baru: filter Desember + BDtesting",
    dash.filterDashLeads(rows, { ...DESEMBER, bdFilter: BD_TESTING }).length,
    decBdTesting,
  );
  eq(
    "baru: filter Desember + BD + status",
    dash.filterDashLeads(rows, { ...DESEMBER, bdFilter: BD_TESTING, statusFilter: "Dealing" }).length,
    leads.filter((l) => l.created_at >= "2026-12" && l.bd_employee_id === BD_TESTING && l.crm_status === "Dealing").length,
  );
  eq("baru: filter November + BDtesting tetap 1", dash.filterDashLeads(rows, NOVEMBER).map((l) => l.id), ["lead-01100"]);
  eq("baru: kolom sesuai select", Object.keys(rows[0]).join(", "), LEAD_COLUMNS);
  eq("baru: 2 halaman + 1 halaman kosong", db.stats.selects, 3);
}

// ---- 3. brand_deals & lead_status_history lewat loader yang sama -------------------
{
  const deals = Array.from({ length: 1300 }, (_, i) => ({
    id: `deal-${String(i + 1).padStart(5, "0")}`,
    brand_name: `Brand ${i + 1}`,
    lead_id: null,
    bd_id: BD_LAIN,
    kategori_poi: "Dining",
    bentuk_kerjasama: "Berbayar",
    nominal_harga: 1000,
    created_at: new Date(jan9 + i * 6 * 3600 * 1000).toISOString(),
  }));
  // Riwayat: 2 transisi per lead pada detik yang sama untuk lead hasil import (seri).
  const history = [];
  for (let i = 0; i < 1100; i++) {
    const at = i < 600 ? "2026-12-05T02:00:00+00:00" : new Date(dec10 + i * 60000).toISOString();
    history.push({ id: `h-${String(i).padStart(5, "0")}-a`, lead_id: `lead-${i}`, from_status: null, to_status: "Leads", changed_at: at });
    history.push({ id: `h-${String(i).padStart(5, "0")}-b`, lead_id: `lead-${i}`, from_status: "Leads", to_status: "Approaching", changed_at: at });
  }
  const db = makeFakeDb({ brand_deals: deals, lead_status_history: history });
  const d = await dash.fetchAllRows(db.client, "brand_deals", "id, bd_id, nominal_harga, created_at", "created_at");
  eq("deals: semua baris", d.rows?.length, 1300);
  eq("deals: revenue utuh", d.rows?.reduce((s, x) => s + x.nominal_harga, 0), 1300 * 1000);
  const h = await dash.fetchAllRows(db.client, "lead_status_history", "lead_id, from_status, to_status, changed_at", "changed_at");
  eq("history: semua baris", h.rows?.length, 2200);
  eq(
    "history: tiap lead tepat 1 transisi Approaching",
    new Set(h.rows?.filter((x) => x.to_status === "Approaching").map((x) => x.lead_id)).size,
    1100,
  );
  eq("history: tanpa kolom id di hasil", Object.keys(h.rows?.[0] ?? {}).includes("id"), false);
}

// ---- 4. Tepi paging ----------------------------------------------------------------
{
  // Server memotong lebih kecil dari ukuran halaman yang diminta.
  const db = makeFakeDb({ leads }, { maxRows: 400 });
  const r = await dash.fetchAllRows(db.client, "leads", LEAD_COLUMNS, "created_at");
  eq("max-rows 400: tetap semua baris", new Set(r.rows?.map((l) => l.id)).size, TOTAL);
}
{
  // Jumlah baris kelipatan persis ukuran halaman.
  const db = makeFakeDb({ leads: leads.slice(0, 1000) });
  const r = await dash.fetchAllRows(db.client, "leads", LEAD_COLUMNS, "created_at");
  eq("persis 1000 baris", r.rows?.length, 1000);
}
{
  const db = makeFakeDb({ leads: [] });
  const r = await dash.fetchAllRows(db.client, "leads", LEAD_COLUMNS, "created_at");
  eq("tabel kosong", [r.ok, r.rows?.length], [true, 0]);
}
{
  // Halaman kedua gagal → dilaporkan gagal, BUKAN data setengah yang tampak sah.
  const db = makeFakeDb({ leads }, { failOnSelect: 2 });
  const r = await dash.fetchAllRows(db.client, "leads", LEAD_COLUMNS, "created_at");
  eq("error halaman ke-2 diteruskan", [r.ok, r.message], [false, "canceling statement due to statement timeout"]);
}

// ---- 5. Tanggal kalender WIB -------------------------------------------------------
{
  const t0030 = "2026-11-30T17:30:00+00:00"; // = 2026-12-01T00:30:00+07:00
  eq("00.30 WIB 1 Des (UTC) → 2026-12-01", dash.dateOnly(t0030), "2026-12-01");
  eq("00.30 WIB 1 Des (+07:00) → 2026-12-01", dash.dateOnly("2026-12-01T00:30:00+07:00"), "2026-12-01");
  eq("00.30 WIB 1 Des (Z, mikrodetik) → 2026-12-01", dash.dateOnly("2026-11-30T17:30:00.123456Z"), "2026-12-01");
  eq("masuk filter 01/12–31/12", dash.inRange(t0030, "2026-12-01", "2026-12-31"), true);
  eq("masuk filter tanggal 01/12 saja", dash.inRange(t0030, "2026-12-01", "2026-12-01"), true);
  eq("tidak masuk filter 01/11–30/11", dash.inRange(t0030, "2026-11-01", "2026-11-30"), false);
  eq("23.59 WIB 31 Des masuk (akhir inklusif)", dash.inRange("2026-12-31T16:59:59+00:00", "2026-12-01", "2026-12-31"), true);
  eq("00.00 WIB 1 Jan tidak masuk Desember", dash.inRange("2026-12-31T17:00:00+00:00", "2026-12-01", "2026-12-31"), false);
  eq("siang WIB tidak bergeser", dash.dateOnly("2026-12-15T05:00:00+00:00"), "2026-12-15");
  eq("tanpa batas = semua", dash.inRange(t0030, "", ""), true);
  eq("hanya batas awal", [dash.inRange(t0030, "2026-12-01", ""), dash.inRange(t0030, "2026-12-02", "")], [true, false]);
  eq("hanya batas akhir", [dash.inRange(t0030, "", "2026-12-01"), dash.inRange(t0030, "", "2026-11-30")], [true, false]);
  const l = { ...lead(9999, t0030, BD_TESTING), crm_status: "Leads" };
  eq("lead 00.30 WIB 1 Des ikut filter Desember", dash.filterDashLeads([l], DESEMBER).length, 1);
}

rmSync(outDir, { recursive: true, force: true });
console.log(`QC Dashboard CRM (bug filter bulan berjalan / >1000 baris): ${pass} lolos, ${fail} gagal`);
if (fail > 0) {
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}
