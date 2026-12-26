// QC bulk "Update Status Leads" di Pool Lead (lib/leads/status-update.ts) — tanpa DB.
//
// Melindungi permintaan Bizdev 10 Des 2026: lead yang dicentang diubah statusnya
// dalam satu aksi, aturan per lead tetap berlaku.
//   1. readStatusPatch: validasi sama dengan modal tunggal (status dikenal,
//      Dealing/Renewal wajib benefit & nominal — 0 boleh untuk barter).
//   2. planBulkStatus: Renewal dari non-Dealing DILEWATI dengan alasan, sisanya
//      tetap diupdate; id tak dikenal dilewati.
//   3. bulkPatch: field opsional kosong tidak menimpa data lead lain.
//
// Pakai: node scripts/qc_lead_status_bulk.mjs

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
function check(name, cond, detail) {
  if (cond) pass++;
  else {
    fail++;
    failures.push(detail ? `${name} — ${detail}` : name);
  }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `harap ${e}, dapat ${a}`);
}

const outDir = mkdtempSync(join(tmpdir(), "qc-lead-status-"));
try {
  execFileSync(
    "npx",
    [
      "tsc",
      join(ROOT, "lib/leads/status-update.ts"),
      "--outDir",
      outDir,
      "--rootDir",
      join(ROOT, "lib"),
      "--module",
      "commonjs",
      "--target",
      "es2022",
      "--moduleResolution",
      "node",
      "--skipLibCheck",
      "--strict",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
} catch (e) {
  console.error("Gagal transpile lib:", e.stdout?.toString() || e.message);
  process.exit(1);
}

try {
  const m = require(join(outDir, "leads/status-update.js"));
  const { readStatusPatch, planBulkStatus, bulkPatch, statusSkipReason, BULK_STATUS_MAX } = m;
  const form = (o) => (k) => String(o[k] ?? "");

  // ===== 1. readStatusPatch ==============================================
  eq("patch: status kosong", readStatusPatch(form({})), {
    error: "[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]",
  });
  eq("patch: status tak dikenal", readStatusPatch(form({ crm_status: "Closing" })), { error: "[status tidak dikenal]" });
  eq("patch: approach tak dikenal", readStatusPatch(form({ crm_status: "Approaching", approach_via: "Fax" })), {
    error: "[approach via tidak dikenal]",
  });
  eq("patch: Dealing tanpa benefit", readStatusPatch(form({ crm_status: "Dealing", nominal_bayar: "0" })), {
    error: "[benefit dealing wajib diisi untuk status Dealing/Renewal]",
  });
  eq("patch: Dealing tanpa nominal", readStatusPatch(form({ crm_status: "Dealing", benefit_dealing: "Free Meals" })), {
    error: "[nominal bayar wajib diisi — tulis 0 jika barter/gratis]",
  });
  const dealing = readStatusPatch(form({ crm_status: "Dealing", benefit_dealing: "Free Meals", nominal_bayar: "0" }));
  eq("patch: Dealing nominal 0 (barter) diterima", dealing.patch?.nominal_bayar, 0);
  const fu = readStatusPatch(form({ crm_status: "Follow Up", notes: "  " }));
  eq("patch: Follow Up tanpa field deal", [fu.patch?.crm_status, "benefit_dealing" in (fu.patch ?? {})], ["Follow Up", false]);

  // ===== 2. planBulkStatus ===============================================
  const leads = [
    { id: "a", code: "LEAD-202612-0001", brand_name: "Kopi A", lead_name: "kopi a", crm_status: "Dealing" },
    { id: "b", code: "LEAD-202612-0002", brand_name: null, lead_name: "Hotel B", crm_status: "Follow Up" },
    { id: "c", code: "LEAD-202612-0003", brand_name: "Resto C", lead_name: "resto c", crm_status: "Renewal" },
    { id: "d", code: null, brand_name: "Spa D", lead_name: "spa d", crm_status: "Dealing" },
  ];
  const ren = planBulkStatus(["a", "b", "c", "d", "zz"], leads, "Renewal");
  eq("bulk Renewal: hanya lead Dealing yang diupdate", ren.eligible.map((l) => l.id), ["a", "d"]);
  eq("bulk Renewal: non-Dealing & id tak dikenal dilewati", ren.skipped.map((s) => s.label), [
    "LEAD-202612-0002 Hotel B",
    "LEAD-202612-0003 Resto C",
    "zz",
  ]);
  check(
    "bulk Renewal: alasan menyebut aturan Dealing",
    ren.skipped[0]?.reason.startsWith("[Renewal hanya dapat dipilih dari status Dealing]"),
    ren.skipped[0]?.reason,
  );
  const fol = planBulkStatus(["a", "b", "c"], leads, "Follow Up");
  eq("bulk Follow Up: semua lolos", fol.eligible.map((l) => l.id), ["a", "b", "c"]);
  eq("bulk Follow Up: tidak ada yang dilewati", fol.skipped, []);
  eq("statusSkipReason: Dealing → Renewal boleh", statusSkipReason("Dealing", "Renewal"), null);
  check("statusSkipReason: Renewal → Renewal ditolak (sama seperti modal tunggal)", !!statusSkipReason("Renewal", "Renewal"));
  check("batas batch wajar", BULK_STATUS_MAX === 1000);

  // ===== 3. bulkPatch ====================================================
  eq("bulkPatch: field opsional kosong tidak dikirim", bulkPatch(dealing.patch), {
    crm_status: "Dealing",
    benefit_dealing: "Free Meals",
    nominal_bayar: 0,
  });
} finally {
  rmSync(outDir, { recursive: true, force: true });
}

console.log(`QC bulk update status leads: ${pass} lulus, ${fail} gagal`);
if (fail) {
  for (const f of failures) console.error("  ✗ " + f);
  process.exit(1);
}
