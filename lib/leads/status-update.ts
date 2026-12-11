// Aturan "Update Status Leads" (Pool Lead) yang dipakai bersama oleh
// updateLeadStatus (satu lead) dan updateLeadStatusBulk (lead tercentang) di
// lib/actions/leads.ts — murni (tanpa I/O, tanpa path alias) supaya ikut di-QC
// lewat scripts/qc_lead_status_bulk.mjs. DB (leads_validate, migrasi 0331/0370)
// tetap otoritas final; pengecekan di sini hanya supaya pesan errornya ramah.

import {
  isApproachVia,
  isCrmStatus,
  isDealStatus,
  isHasilApproach,
  RENEWAL_REQUIRES_STATUS,
  type CrmStatus,
} from "./intake";

export const BULK_STATUS_MAX = 1000;

export type StatusPatch = {
  crm_status: CrmStatus;
  approach_via: string | null;
  hasil_approach: string | null;
  notes: string | null;
  tanggal_mulai_kontrak: string | null;
  tanggal_akhir_kontrak: string | null;
  benefit_dealing?: string;
  nominal_bayar?: number;
};

// readStatusPatch — validasi field modal (crm_status, approach, notes,
// kontrak; untuk Dealing/Renewal: benefit_dealing & nominal_bayar wajib,
// nominal boleh 0 untuk barter/free).
export function readStatusPatch(get: (key: string) => string): { patch: StatusPatch } | { error: string } {
  const crm_status = get("crm_status").trim();
  if (!crm_status) return { error: "[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]" };
  if (!isCrmStatus(crm_status)) return { error: "[status tidak dikenal]" };

  const approach_via = get("approach_via").trim();
  if (approach_via && !isApproachVia(approach_via)) return { error: "[approach via tidak dikenal]" };
  const hasil_approach = get("hasil_approach").trim();
  if (hasil_approach && !isHasilApproach(hasil_approach)) return { error: "[hasil approach tidak dikenal]" };

  const patch: StatusPatch = {
    crm_status,
    approach_via: approach_via || null,
    hasil_approach: hasil_approach || null,
    notes: get("notes").trim() || null,
    tanggal_mulai_kontrak: get("tanggal_mulai_kontrak").trim() || null,
    tanggal_akhir_kontrak: get("tanggal_akhir_kontrak").trim() || null,
  };

  if (isDealStatus(crm_status)) {
    const benefit_dealing = get("benefit_dealing").trim();
    if (!benefit_dealing) return { error: "[benefit dealing wajib diisi untuk status Dealing/Renewal]" };
    const nominalRaw = get("nominal_bayar").trim();
    if (nominalRaw === "") return { error: "[nominal bayar wajib diisi — tulis 0 jika barter/gratis]" };
    const nominal_bayar = Number(nominalRaw.replace(/[^0-9.-]/g, ""));
    if (!Number.isFinite(nominal_bayar) || nominal_bayar < 0) return { error: "[nominal bayar tidak valid]" };
    patch.benefit_dealing = benefit_dealing;
    patch.nominal_bayar = nominal_bayar;
  }
  return { patch };
}

// Aturan transisi per lead yang dicek sebelum update (Renewal hanya dari
// Dealing). null = boleh.
export function statusSkipReason(currentStatus: string | null | undefined, target: string): string | null {
  if (target === "Renewal" && currentStatus !== RENEWAL_REQUIRES_STATUS) {
    return "[Renewal hanya dapat dipilih dari status Dealing]";
  }
  return null;
}

export type BulkLeadRef = { id: string; code: string | null; brand_name: string | null; lead_name: string; crm_status: string };

// planBulkStatus — pisahkan lead terpilih jadi yang akan diupdate & yang
// dilewati (beserta alasan). Id yang tidak ditemukan (sudah dihapus / tidak
// terlihat lewat RLS) ikut dilewati.
export function planBulkStatus(
  ids: string[],
  leads: BulkLeadRef[],
  target: string
): { eligible: BulkLeadRef[]; skipped: { label: string; reason: string }[] } {
  const byId = new Map(leads.map((l) => [l.id, l]));
  const eligible: BulkLeadRef[] = [];
  const skipped: { label: string; reason: string }[] = [];
  for (const id of ids) {
    const lead = byId.get(id);
    if (!lead) {
      skipped.push({ label: id, reason: "lead tidak ditemukan" });
      continue;
    }
    const reason = statusSkipReason(lead.crm_status, target);
    if (reason) skipped.push({ label: bulkLeadLabel(lead), reason: `${reason} (status sekarang: ${lead.crm_status})` });
    else eligible.push(lead);
  }
  return { eligible, skipped };
}

export function bulkLeadLabel(l: BulkLeadRef): string {
  const name = l.brand_name ?? l.lead_name;
  return l.code ? `${l.code} ${name}` : name;
}

// Patch untuk mode bulk: field opsional yang dikosongkan di modal TIDAK ikut
// dikirim, supaya notes/approach/kontrak lead lain tidak tertimpa null.
export function bulkPatch(patch: StatusPatch): Partial<StatusPatch> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null && v !== undefined)) as Partial<StatusPatch>;
}
