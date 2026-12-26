"use client";

import { useActionState, useEffect, useMemo, useState } from "react";
import { num, rupiah, tanggal } from "@/lib/format";
import {
  updateDealTransaction,
  deleteDealTransaction,
  deleteDealTransactionsBulk,
  approveDealChangeRequest,
  rejectDealChangeRequest,
  cancelDealChangeRequest,
  createPoiFinance,
  setDealContractUrl,
  type ActionResult,
} from "@/lib/actions/deals";
import { saveCdpsPlan } from "@/lib/actions/bridge";
import { CdpsPlanFields, type CdpsPlanValue } from "./cdps-plan-fields";
import { DealIntakeFields } from "./intake-fields";
import { DealsToolbar } from "./forms";
import type { BdOption } from "../leads/intake-fields";
import type { PoolLead } from "../leads/pool";
import type { BrandCategory } from "@/lib/leads/intake";
import type { BentukKerjasama } from "@/lib/deals/intake";
import { exportRowsToExcel } from "@/lib/xlsx-export";

export type Deal = {
  id: string;
  code: string | null;
  unique_id: string | null;
  brand_name: string;
  lead_id: string | null;
  bd_id: string | null;
  ops_name: string | null;
  kategori_poi: string | null;
  pic_name: string | null;
  pic_whatsapp: string | null;
  tanggal_mulai_kontrak: string | null;
  tanggal_akhir_kontrak: string | null;
  bentuk_kerjasama: string | null;
  nominal_harga: number;
  benefit: string | null;
  visit_start_date: string | null;
  visit_start_time: string | null;
  visit_end_date: string | null;
  visit_end_time: string | null;
  kreator_needed: number | null;
  konten_needed: number | null;
  total_jam_live: number | null;
  brief_link: string | null;
  // Migrasi 0379 — Baseline & Target GMV diisi BD.
  merchant_gmv_baseline: number | null;
  merchant_target_gmv: number | null;
  link_akun_merchant: string | null;
  kategori_merchant: string | null;
  // Migrasi 0385 — link kontrak SPK/MoU yang diisi BD (page.tsx menimpanya
  // dengan link di transaksi Finance bila ada).
  contract_url: string | null;
  // B0 (bridge MSDPS→CDPS Fase 1) — null selama nol transaksi Finance dibuat
  // untuk deal ini; begitu terisi, "Buat Transaksi Finance" tidak lagi tampil
  // (create_poi_finance() sendiri menolak dobel: [transaksi untuk deal ini
  // sudah dibuat]).
  transaction_id: string | null;
  created_at: string;
};

// Satu baris antrian approval Director (tabel deal_change_requests, migrasi
// 0349) — BD/CM mengajukan Edit/Lengkapi Data/Hapus, Director yang menerapkan.
export type DealChangeRequest = {
  id: string;
  deal_id: string | null;
  deal_code: string | null;
  deal_brand_name: string;
  action: "update" | "delete";
  payload: Record<string, string> | null;
  status: "pending" | "approved" | "rejected";
  requested_by: string;
  requested_at: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
};

// Baris hasil Import Master Deal tidak pernah mengisi kategori_poi (lihat
// importMasterDeal) — trigger brand_deals_validate mewajibkan seluruh
// field POI begitu kategori_poi terisi, jadi kategori_poi kosong = pasti
// belum dilengkapi manual. Satu kondisi ini cukup jadi penanda "belum lengkap".
function isIncomplete(d: Deal): boolean {
  return !d.kategori_poi;
}

// Info merchant dari lead terhubung (page.tsx). Deal hasil Import Bulking
// (Kode/Leads ID) belum mengisi kategori_poi — kategorinya dibaca dari lead.
export type LeadInfo = { brand_category: string | null; wilayah: string | null };

function dealKategori(d: Deal, leadInfoById: Record<string, LeadInfo>): string | null {
  return d.kategori_poi ?? (d.lead_id ? leadInfoById[d.lead_id]?.brand_category ?? null : null);
}

// Field yang masih harus diisi lewat "Lengkapi Data" — hanya untuk tooltip
// badge status; penentu "Lengkapi Data" tetap isIncomplete().
function missingDealFields(d: Deal, leadInfoById: Record<string, LeadInfo>): string[] {
  const kategori = dealKategori(d, leadInfoById);
  const out: string[] = [];
  if (!d.lead_id) out.push("POI/Merchant");
  if (!d.bd_id) out.push("BD");
  if (!d.ops_name) out.push("Nama OPS");
  if (!d.kategori_poi) out.push(kategori ? `Kategori POI (konfirmasi: ${kategori})` : "Kategori POI");
  if (!d.pic_name) out.push("PIC");
  if (!d.pic_whatsapp) out.push("WhatsApp");
  if (!d.benefit) out.push("Benefit");
  if (!d.visit_start_date || !d.visit_end_date) out.push("Visit");
  if ((kategori === "Dining" || d.bentuk_kerjasama === "Berbayar") && (!d.tanggal_mulai_kontrak || !d.tanggal_akhir_kontrak)) {
    out.push("Tanggal kontrak");
  }
  return out;
}

function toDatetimeLocal(date: string | null, time: string | null): string {
  if (!date) return "";
  return `${date}T${(time ?? "00:00").slice(0, 5)}`;
}

function visitLabel(startDate: string | null, startTime: string | null, endDate: string | null, endTime: string | null): string {
  if (!startDate) return "—";
  const start = `${tanggal(startDate)} ${(startTime ?? "").slice(0, 5)}`;
  if (!endDate) return start;
  const end = `${tanggal(endDate)} ${(endTime ?? "").slice(0, 5)}`;
  return `${start} – ${end}`;
}

function Msg({ state }: { state: ActionResult | null }) {
  if (!state) return null;
  return <div className={state.ok ? "ok-msg" : "err"}>{state.message}</div>;
}

// EditDealModal — tombol "Edit" (atau "Lengkapi Data" untuk baris hasil Import
// Master Deal) per baris. Memakai DealIntakeFields yang sama dengan
// RegisterDealModal supaya field tidak pernah menyimpang.
function DeleteDealButton({
  dealId,
  label,
  needsApproval,
  blocked,
}: {
  dealId: string;
  label: string;
  needsApproval: boolean;
  blocked: boolean;
}) {
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(deleteDealTransaction, null);
  return (
    <form
      action={action}
      className="inline-form"
      onSubmit={(e) => {
        const msg = needsApproval
          ? `Ajukan penghapusan deal "${label}" ke Director? Deal baru terhapus setelah di-accept.`
          : `Hapus deal "${label}"? Tindakan ini tidak dapat dibatalkan.`;
        if (!confirm(msg)) e.preventDefault();
      }}
    >
      <input type="hidden" name="deal_id" value={dealId} />
      <button
        className="sm dangerbtn"
        disabled={pending || blocked}
        title={
          blocked
            ? "Masih ada permintaan yang menunggu approval Director untuk deal ini"
            : needsApproval
              ? "Butuh approval Director sebelum deal benar-benar dihapus"
              : undefined
        }
      >
        {pending ? "…" : needsApproval ? "Ajukan Hapus" : "Hapus"}
      </button>
      {state && !state.ok && (
        <span className="badge red" title={state.message}>
          gagal
        </span>
      )}
    </form>
  );
}

// CreatePoiFinanceButton — JALAN CADANGAN sejak migrasi 0377. Transaksi
// Finance kini dibuat otomatis saat deal Berbayar didaftarkan/dilengkapi
// (ensurePoiFinance, lib/actions/deals.ts); tombol ini hanya tampil bila itu
// gagal atau untuk deal lama yang belum punya transaction_id. Sesudahnya
// Finance mengambil alih lewat /finance (verify_payment()).
function CreatePoiFinanceButton({ dealId, label }: { dealId: string; label: string }) {
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(createPoiFinance, null);
  return (
    <form
      action={action}
      className="inline-form"
      onSubmit={(e) => {
        if (!confirm(`Buat transaksi Finance untuk "${label}"? Nilainya = nominal harga deal.`)) e.preventDefault();
      }}
    >
      <input type="hidden" name="deal_id" value={dealId} />
      <select name="payment_intent" defaultValue="Lunas" className="sm">
        <option value="Lunas">Lunas</option>
        <option value="Bayar Sebagian">Bayar Sebagian</option>
        <option value="Termin">Termin</option>
        <option value="Bayar di Belakang">Bayar di Belakang</option>
      </select>
      <button className="sm" disabled={pending}>
        {pending ? "…" : "Buat Transaksi Finance"}
      </button>
      {state && !state.ok && (
        <span className="badge red" title={state.message}>
          gagal
        </span>
      )}
    </form>
  );
}

// Link kontrak SPK/MoU (migrasi 0385) — BD yang mengisi, Finance yang
// mengecek & meng-ACC di /finance. BD bisa mengisi/mengganti langsung (tanpa
// approval Director) selama pembayaran belum diverifikasi; sesudahnya link
// terkunci dan perubahan lewat Finance.
function DealContractCell({ deal, verified }: { deal: Deal; verified: boolean }) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(setDealContractUrl, null);

  useEffect(() => {
    if (state?.ok) setOpen(false);
  }, [state]);

  if (verified) {
    return deal.contract_url ? (
      <a className="badge green" href={deal.contract_url} target="_blank" rel="noopener noreferrer" title="Sudah di-ACC Finance">
        SPK ✓
      </a>
    ) : null;
  }
  if (!open) {
    return (
      <>
        {deal.contract_url && (
          <a className="badge indigo" href={deal.contract_url} target="_blank" rel="noopener noreferrer" title="Menunggu dicek Finance">
            SPK ↗
          </a>
        )}
        <button
          type="button"
          className={deal.contract_url ? "sm ghost2" : "sm warnbtn"}
          onClick={() => setOpen(true)}
          title="Link kontrak SPK/MoU yang akan dicek Finance"
        >
          {deal.contract_url ? "Ganti SPK" : "Isi Link SPK"}
        </button>
        {state?.ok && <span className="badge green">ok</span>}
      </>
    );
  }
  return (
    <form action={action} className="inline-form">
      <input type="hidden" name="deal_id" value={deal.id} />
      <input
        name="contract_url"
        type="url"
        pattern="https?://.+"
        placeholder="Link kontrak SPK/MoU"
        defaultValue={deal.contract_url ?? ""}
        required
        autoFocus
        style={{ width: 200 }}
      />
      <button className="sm" disabled={pending}>
        {pending ? "…" : "Simpan"}
      </button>
      <button type="button" className="sm ghost2" onClick={() => setOpen(false)} disabled={pending}>
        Batal
      </button>
      {state && !state.ok && (
        <span className="badge red" title={state.message}>
          {state.message}
        </span>
      )}
    </form>
  );
}

// Bridge MSDPS→CDPS otomatis (migrasi 0377) — kolom "Layanan CDPS" per deal.
// Tidak ada lagi tombol "Teruskan ke CDPS": BD hanya mengatur RENCANA
// (layanan atau "Tidak perlu CDPS"), lalu begitu Finance memverifikasi
// pembayaran (DP pun cukup) deal diantre otomatis. Satu order per deal
// seumur Fase 1 — begitu bridgeInfo ada, rencana terkunci dan yang tampil
// hanya status pengiriman.
export type CdpsPlanInfo = CdpsPlanValue & { last_error: string | null };
export type PaymentInfo = { paid_percent: number | null };

function paidLabel(p?: PaymentInfo): string | null {
  if (!p || p.paid_percent === null) return null;
  if (p.paid_percent >= 100) return "Lunas";
  return `DP ${p.paid_percent.toLocaleString("id-ID")}%`;
}

function BridgeStatusBadge({ info }: { info: { status: string; ord_code: string | null; last_error: string | null } }) {
  if (info.status === "sent") {
    return (
      <span className="badge green mono" title="Diterima antrian CDPS">
        {info.ord_code ?? "ORD-…"}
      </span>
    );
  }
  if (info.status === "dead") {
    return (
      <span className="badge red" title={info.last_error ?? "Gagal permanen — hubungi engineering"}>
        Gagal permanen
      </span>
    );
  }
  if (info.status === "failed") {
    return (
      <span className="badge amber" title={info.last_error ?? "Akan dicoba lagi otomatis"}>
        Gagal, dicoba lagi
      </span>
    );
  }
  return (
    <span className="badge indigo" title="Menunggu siklus pengiriman berikutnya (≤ 10 menit)">
      Menunggu kirim
    </span>
  );
}

function CdpsPlanCell({
  deal,
  verified,
  payment,
  plan,
  bridgeInfo,
}: {
  deal: Deal;
  verified: boolean;
  payment?: PaymentInfo;
  plan?: CdpsPlanInfo;
  bridgeInfo?: { status: string; ord_code: string | null; last_error: string | null };
}) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(saveCdpsPlan, null);

  useEffect(() => {
    if (state?.ok) setOpen(false);
  }, [state]);

  const paid = paidLabel(payment);

  // Sudah diantre/terkirim — terkunci, tampilkan status + info bayar saat itu.
  if (bridgeInfo) {
    return (
      <span className="actions-row" style={{ alignItems: "center" }}>
        <BridgeStatusBadge info={bridgeInfo} />
        {paid && <span className="badge gray">{paid}</span>}
      </span>
    );
  }

  let badge: { cls: string; text: string; title: string };
  if (!plan) {
    badge = { cls: "amber", text: "Layanan CDPS belum diatur", title: "Pilih layanan CDPS atau tandai Tidak perlu CDPS" };
  } else if (plan.tidak_perlu) {
    badge = { cls: "gray", text: "Tidak perlu CDPS", title: "Deal ini tidak diteruskan ke CDPS" };
  } else if (plan.last_error) {
    badge = { cls: "red", text: "Perlu dilengkapi", title: plan.last_error };
  } else if (!verified) {
    badge = {
      cls: "indigo",
      text: "Menunggu verifikasi Finance",
      title: "Otomatis diteruskan ke CDPS begitu Finance memverifikasi pembayaran (DP pun cukup)",
    };
  } else {
    badge = { cls: "indigo", text: "Antre otomatis", title: "Diteruskan ke CDPS di siklus berikutnya (≤ 10 menit)" };
  }

  return (
    <>
      <span className="actions-row" style={{ alignItems: "center" }}>
        <span className={`badge ${badge.cls}`} title={badge.title}>
          {badge.text}
        </span>
        {verified && paid && plan && !plan.tidak_perlu && <span className="badge gray">{paid}</span>}
        <button
          type="button"
          className={plan ? "sm ghost2" : "sm"}
          onClick={() => setOpen(true)}
          title="Atur layanan yang dikerjakan MEA Agency lewat CDPS"
        >
          Layanan CDPS
        </button>
      </span>
      {open && (
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Layanan CDPS{deal.code ? ` · ${deal.code}` : ""}</h3>
              <button type="button" className="sm ghost2" onClick={() => setOpen(false)}>
                ✕
              </button>
            </div>
            <form action={action}>
              <div className="modal-body">
                {state && !state.ok && <div className="err">{state.message}</div>}
                {plan?.last_error && <div className="err">{plan.last_error}</div>}
                {verified && paid && (
                  <p className="hint">
                    Pembayaran klien sudah terverifikasi Finance: <b>{paid}</b>. Menyimpan layanan di bawah akan
                    langsung mengantre deal ini ke CDPS.
                  </p>
                )}
                <input type="hidden" name="deal_id" value={deal.id} />
                <CdpsPlanFields initial={plan ?? null} />
              </div>
              <div className="modal-foot">
                <button type="button" onClick={() => setOpen(false)}>
                  Batal
                </button>
                <button disabled={pending}>{pending ? "Menyimpan…" : "Simpan"}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}

function BulkDeleteBar({ ids, needsApproval }: { ids: string[]; needsApproval: boolean }) {
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(
    deleteDealTransactionsBulk,
    null
  );
  return (
    <form
      action={action}
      className="inline-form"
      onSubmit={(e) => {
        const msg = needsApproval
          ? `Ajukan penghapusan ${ids.length} deal terpilih ke Director?`
          : `Hapus ${ids.length} deal terpilih? Tindakan ini tidak dapat dibatalkan.`;
        if (!confirm(msg)) e.preventDefault();
      }}
    >
      {ids.map((id) => (
        <input key={id} type="hidden" name="deal_ids" value={id} />
      ))}
      <button className="sm dangerbtn" disabled={pending || ids.length === 0}>
        {pending
          ? needsApproval
            ? "Mengirim…"
            : "Menghapus…"
          : needsApproval
            ? `Ajukan Hapus ${ids.length} Terpilih`
            : `Hapus ${ids.length} Terpilih`}
      </button>
      {state && <Msg state={state} />}
    </form>
  );
}

function EditDealModal({
  deal,
  leadKategori,
  dealingLeads,
  bdOptions,
  benefitOptions,
  nominalHistoryByLead,
  needsApproval,
  blocked,
}: {
  deal: Deal;
  // Prefill kategori dari lead untuk deal hasil Import Bulking.
  leadKategori?: string | null;
  dealingLeads: PoolLead[];
  bdOptions: BdOption[];
  benefitOptions: string[];
  nominalHistoryByLead?: Record<string, number[]>;
  needsApproval: boolean;
  blocked: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(
    updateDealTransaction,
    null
  );
  const incomplete = isIncomplete(deal);
  // Jalur approval: modal TIDAK ditutup begitu sukses — yang terjadi bukan
  // "tersimpan" tapi "menunggu di-accept Director", dan itu harus terbaca
  // pemohonnya. Jalur Director tetap menutup modal seperti sebelumnya.
  const sentForApproval = needsApproval && state?.ok === true;

  useEffect(() => {
    if (state?.ok && !needsApproval) setOpen(false);
  }, [state, needsApproval]);

  return (
    <>
      <button
        type="button"
        className={incomplete ? "sm" : "sm ghost2"}
        onClick={() => setOpen(true)}
        disabled={blocked}
        title={
          blocked
            ? "Masih ada permintaan yang menunggu approval Director untuk deal ini"
            : needsApproval
              ? "Perubahan dikirim ke Director untuk disetujui"
              : undefined
        }
      >
        {incomplete ? "Lengkapi Data" : "Edit"}
      </button>
      {open && (
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>{incomplete ? "Lengkapi Data Transaksi" : "Edit Transaksi"}{deal.code ? ` · ${deal.code}` : ""}</h3>
              <button type="button" className="sm ghost2" onClick={() => setOpen(false)}>
                ✕
              </button>
            </div>
            {sentForApproval ? (
              <>
                <div className="modal-body">
                  <div className="ok-msg">{state!.message}</div>
                </div>
                <div className="modal-foot">
                  <button type="button" onClick={() => setOpen(false)}>
                    Tutup
                  </button>
                </div>
              </>
            ) : (
            <form action={action}>
              <div className="modal-body">
                {state && !state.ok && <div className="err">{state.message}</div>}
                {needsApproval && (
                  <p className="hint">
                    Perubahan ini tidak langsung berlaku — dikirim dulu ke Director untuk di-accept.
                  </p>
                )}
                <input type="hidden" name="deal_id" value={deal.id} />
                <DealIntakeFields
                  idPrefix={`edit-${deal.id}`}
                  dealingLeads={dealingLeads}
                  bdOptions={bdOptions}
                  benefitOptions={benefitOptions}
                  nominalHistoryByLead={nominalHistoryByLead}
                  hasFinanceTransaction={!!deal.transaction_id}
                  defaults={{
                    lead_id: deal.lead_id ?? "",
                    bd_id: deal.bd_id ?? "",
                    ops_name: deal.ops_name ?? "",
                    kategori_poi: ((deal.kategori_poi ?? leadKategori) as BrandCategory | null) ?? "",
                    pic_name: deal.pic_name ?? "",
                    pic_whatsapp: deal.pic_whatsapp ?? "",
                    tanggal_mulai_kontrak: deal.tanggal_mulai_kontrak ?? "",
                    tanggal_akhir_kontrak: deal.tanggal_akhir_kontrak ?? "",
                    bentuk_kerjasama: (deal.bentuk_kerjasama as BentukKerjasama | null) ?? "",
                    nominal_harga: deal.nominal_harga,
                    benefit: deal.benefit ?? "",
                    visit_mulai: toDatetimeLocal(deal.visit_start_date, deal.visit_start_time),
                    visit_berakhir: toDatetimeLocal(deal.visit_end_date, deal.visit_end_time),
                    kreator_needed: deal.kreator_needed ?? "",
                    konten_needed: deal.konten_needed ?? "",
                    total_jam_live: deal.total_jam_live ?? "",
                    brief_link: deal.brief_link ?? "",
                    merchant_gmv_baseline: deal.merchant_gmv_baseline ?? "",
                    merchant_target_gmv: deal.merchant_target_gmv ?? "",
                    link_akun_merchant: deal.link_akun_merchant ?? "",
                    kategori_merchant: deal.kategori_merchant ?? "",
                  }}
                />
              </div>
              <div className="modal-foot">
                <button type="button" className="ghost2" onClick={() => setOpen(false)} disabled={pending}>
                  Batal
                </button>
                <button type="submit" disabled={pending}>
                  {pending
                    ? needsApproval
                      ? "Mengirim…"
                      : "Menyimpan…"
                    : needsApproval
                      ? "Kirim untuk Approval"
                      : "Simpan"}
                </button>
              </div>
            </form>
            )}
          </div>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Panel approval Director (deal_change_requests, migrasi 0349)
// ---------------------------------------------------------------------------

const CHANGE_FIELD_LABELS: { key: string; label: string }[] = [
  { key: "bd_id", label: "Nama BD" },
  { key: "ops_name", label: "Nama OPS" },
  { key: "kategori_poi", label: "Kategori POI" },
  { key: "bentuk_kerjasama", label: "Bentuk Kerja Sama" },
  { key: "pic_name", label: "Nama PIC" },
  { key: "pic_whatsapp", label: "WhatsApp" },
  { key: "nominal_harga", label: "Nominal Deals" },
  { key: "benefit", label: "Benefit" },
  { key: "tanggal_mulai_kontrak", label: "Tanggal Awal Kerjasama" },
  { key: "tanggal_akhir_kontrak", label: "Tanggal Akhir Kerjasama" },
  { key: "visit_mulai", label: "Visit Dimulai" },
  { key: "visit_berakhir", label: "Visit Berakhir" },
  { key: "kreator_needed", label: "Jumlah Kreator" },
  { key: "konten_needed", label: "Jumlah Konten" },
  { key: "total_jam_live", label: "Total Jam Live" },
  { key: "brief_link", label: "Link Brief" },
  { key: "merchant_gmv_baseline", label: "GMV Baseline" },
  { key: "merchant_target_gmv", label: "Target GMV" },
  { key: "link_akun_merchant", label: "Link Akun Merchant" },
  { key: "kategori_merchant", label: "Kategori Merchant" },
];

// Nilai deal SAAT INI dalam bentuk yang sama persis dengan payload form,
// supaya perbandingan "sebelum → sesudah" tidak memunculkan perubahan palsu
// gara-gara beda format.
function currentFormValue(deal: Deal, key: string): string {
  switch (key) {
    case "bd_id":
      return deal.bd_id ?? "";
    case "ops_name":
      return deal.ops_name ?? "";
    case "kategori_poi":
      return deal.kategori_poi ?? "";
    case "bentuk_kerjasama":
      return deal.bentuk_kerjasama ?? "";
    case "pic_name":
      return deal.pic_name ?? "";
    case "pic_whatsapp":
      return deal.pic_whatsapp ?? "";
    case "nominal_harga":
      return String(deal.nominal_harga ?? "");
    case "benefit":
      return deal.benefit ?? "";
    case "tanggal_mulai_kontrak":
      return deal.tanggal_mulai_kontrak ?? "";
    case "tanggal_akhir_kontrak":
      return deal.tanggal_akhir_kontrak ?? "";
    case "visit_mulai":
      return toDatetimeLocal(deal.visit_start_date, deal.visit_start_time);
    case "visit_berakhir":
      return toDatetimeLocal(deal.visit_end_date, deal.visit_end_time);
    case "kreator_needed":
      return deal.kreator_needed != null ? String(deal.kreator_needed) : "";
    case "konten_needed":
      return deal.konten_needed != null ? String(deal.konten_needed) : "";
    case "total_jam_live":
      return deal.total_jam_live != null ? String(deal.total_jam_live) : "";
    case "brief_link":
      return deal.brief_link ?? "";
    case "merchant_gmv_baseline":
      return deal.merchant_gmv_baseline != null ? String(deal.merchant_gmv_baseline) : "";
    case "merchant_target_gmv":
      return deal.merchant_target_gmv != null ? String(deal.merchant_target_gmv) : "";
    case "link_akun_merchant":
      return deal.link_akun_merchant ?? "";
    case "kategori_merchant":
      return deal.kategori_merchant ?? "";
    default:
      return "";
  }
}

function displayValue(key: string, raw: string, bdNameById: Record<string, string>): string {
  if (!raw) return "—";
  if (key === "bd_id") return bdNameById[raw] ?? raw;
  if (key === "nominal_harga" || key === "merchant_gmv_baseline" || key === "merchant_target_gmv") return rupiah(Number(raw) || 0);
  return raw;
}

function changeRows(
  req: DealChangeRequest,
  deal: Deal | undefined,
  bdNameById: Record<string, string>
): { label: string; from: string; to: string }[] {
  if (req.action !== "update" || !req.payload) return [];
  const payload = req.payload;
  return CHANGE_FIELD_LABELS.flatMap(({ key, label }) => {
    const to = String(payload[key] ?? "");
    const from = deal ? currentFormValue(deal, key) : "";
    if (to === from) return [];
    return [{ label, from: displayValue(key, from, bdNameById), to: displayValue(key, to, bdNameById) }];
  });
}

function ReviewButtons({ requestId }: { requestId: string }) {
  const [approveState, approve, approvePending] = useActionState<ActionResult | null, FormData>(
    approveDealChangeRequest,
    null
  );
  const [rejectState, reject, rejectPending] = useActionState<ActionResult | null, FormData>(
    rejectDealChangeRequest,
    null
  );
  const state = approveState ?? rejectState;
  return (
    <div>
      <div className="actions-row" style={{ justifyContent: "flex-end" }}>
        <form action={approve} className="inline-form">
          <input type="hidden" name="request_id" value={requestId} />
          <button className="sm" disabled={approvePending || rejectPending}>
            {approvePending ? "…" : "Setujui"}
          </button>
        </form>
        <form
          action={reject}
          className="inline-form"
          onSubmit={(e) => {
            if (!confirm("Tolak permintaan perubahan ini?")) e.preventDefault();
          }}
        >
          <input type="hidden" name="request_id" value={requestId} />
          <button className="sm ghost2" disabled={approvePending || rejectPending}>
            {rejectPending ? "…" : "Tolak"}
          </button>
        </form>
      </div>
      {state && !state.ok && <div className="err">{state.message}</div>}
    </div>
  );
}

function CancelRequestButton({ requestId }: { requestId: string }) {
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(cancelDealChangeRequest, null);
  return (
    <form
      action={action}
      className="inline-form"
      onSubmit={(e) => {
        if (!confirm("Batalkan permintaan ini?")) e.preventDefault();
      }}
    >
      <input type="hidden" name="request_id" value={requestId} />
      <button className="sm ghost2" disabled={pending}>
        {pending ? "…" : "Batalkan"}
      </button>
      {state && !state.ok && (
        <span className="badge red" title={state.message}>
          gagal
        </span>
      )}
    </form>
  );
}

// ChangeRequestsPanel — antrian "Edit/Lengkapi Data & Hapus" yang menunggu
// accept Director. Director melihat semua permintaan + tombol Setujui/Tolak;
// pemohon (BD/CM) hanya melihat permintaannya sendiri (dijaga RLS) dan bisa
// membatalkan selama belum ditinjau.
function ChangeRequestsPanel({
  requests,
  dealById,
  bdNameById,
  empNameById,
  canReview,
}: {
  requests: DealChangeRequest[];
  dealById: Map<string, Deal>;
  bdNameById: Record<string, string>;
  empNameById: Record<string, string>;
  canReview: boolean;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const pendingReqs = requests.filter((r) => r.status === "pending");
  const reviewed = requests.filter((r) => r.status !== "pending").slice(0, 20);

  if (pendingReqs.length === 0 && reviewed.length === 0) return null;

  return (
    <div className="card">
      <div className="table-toolbar">
        <h2>
          Persetujuan Perubahan Deal ({pendingReqs.length} menunggu)
        </h2>
        {reviewed.length > 0 && (
          <button type="button" className="sm ghost2" onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? "Sembunyikan Riwayat" : `Riwayat (${reviewed.length})`}
          </button>
        )}
      </div>
      <p className="hint">
        Edit / Lengkapi Data / Hapus dari BizDev &amp; Creator Management baru berlaku setelah di-accept Director.
      </p>

      {pendingReqs.length === 0 ? (
        <p className="muted">Tidak ada permintaan yang menunggu approval.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Deal</th>
                <th>Jenis</th>
                <th>Diajukan</th>
                <th>Perubahan</th>
                <th className="right">Aksi</th>
              </tr>
            </thead>
            <tbody>
              {pendingReqs.map((r) => {
                const deal = r.deal_id ? dealById.get(r.deal_id) : undefined;
                const rows = changeRows(r, deal, bdNameById);
                return (
                  <tr key={r.id}>
                    <td>
                      {r.deal_brand_name}
                      <div className="mono muted" style={{ fontSize: 11 }}>
                        {r.deal_code ?? "—"}
                      </div>
                    </td>
                    <td>
                      {r.action === "delete" ? (
                        <span className="badge red">Hapus</span>
                      ) : (
                        <span className="badge amber">Edit</span>
                      )}
                    </td>
                    <td className="muted">
                      {empNameById[r.requested_by] ?? "—"}
                      <div style={{ fontSize: 11 }}>{tanggal(r.requested_at)}</div>
                    </td>
                    <td>
                      {r.action === "delete" ? (
                        <span className="muted">Seluruh transaksi dihapus permanen.</span>
                      ) : rows.length === 0 ? (
                        <span className="muted">Tidak ada perbedaan terdeteksi.</span>
                      ) : (
                        <ul style={{ margin: 0, paddingLeft: 16 }}>
                          {rows.map((row) => (
                            <li key={row.label} style={{ fontSize: 12 }}>
                              <strong>{row.label}</strong>: <span className="muted">{row.from}</span> → {row.to}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className="right">
                      {canReview ? <ReviewButtons requestId={r.id} /> : <CancelRequestButton requestId={r.id} />}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {showHistory && reviewed.length > 0 && (
        <div style={{ overflowX: "auto", marginTop: 14 }}>
          <table>
            <thead>
              <tr>
                <th>Deal</th>
                <th>Jenis</th>
                <th>Diajukan</th>
                <th>Ditinjau</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {reviewed.map((r) => (
                <tr key={r.id}>
                  <td>
                    {r.deal_brand_name}
                    <div className="mono muted" style={{ fontSize: 11 }}>
                      {r.deal_code ?? "—"}
                    </div>
                  </td>
                  <td className="muted">{r.action === "delete" ? "Hapus" : "Edit"}</td>
                  <td className="muted">{empNameById[r.requested_by] ?? "—"}</td>
                  <td className="muted">
                    {(r.reviewed_by && empNameById[r.reviewed_by]) ?? "—"}
                    <div style={{ fontSize: 11 }}>{r.reviewed_at ? tanggal(r.reviewed_at) : "—"}</div>
                  </td>
                  <td>
                    {r.status === "approved" ? (
                      <span className="badge green">Disetujui</span>
                    ) : (
                      <span className="badge red">Ditolak</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

type SortKey = "code" | "poi" | "bd" | "kategori" | "bentuk" | "nominal" | "visit" | "status";
type SortDir = "asc" | "desc";
const PAGE_SIZES = [10, 20, 50] as const;

function SortHeader({
  label,
  sortKey,
  active,
  dir,
  onSort,
}: {
  label: string;
  sortKey: SortKey;
  active: SortKey;
  dir: SortDir;
  onSort: (k: SortKey) => void;
}) {
  return (
    <th className="sortable" onClick={() => onSort(sortKey)}>
      {label} {active === sortKey ? (dir === "asc" ? "▲" : "▼") : ""}
    </th>
  );
}

// DealsBoard — scorecard + toolbar "Daftarkan Transaksi" + "Daftar Deal":
// search wildcard (POI/ID merchant/BD/Benefit), filter BD & tanggal visit,
// sort per kolom, paginasi 10/20/50, penanda "Lengkapi Data" untuk baris
// Import Master Deal yang belum dilengkapi. Scorecard dihitung dari hasil
// filter yang sama dengan tabel, supaya angkanya ikut berubah saat filter
// dipakai (bukan cuma baris tabelnya).
export function DealsBoard({
  deals,
  dealingLeads,
  bdOptions,
  bdNameById,
  benefitOptions,
  nominalHistoryByLead,
  changeRequests = [],
  empNameById = {},
  canRegister,
  canEditDelete,
  canRequestChange = false,
  canImport = false,
  verifiedByTrxId = {},
  bridgeByDeal = {},
  paymentByTrxId = {},
  cdpsPlanByDeal = {},
  leadInfoById = {},
}: {
  deals: Deal[];
  dealingLeads: PoolLead[];
  bdOptions: BdOption[];
  bdNameById: Record<string, string>;
  benefitOptions: string[];
  nominalHistoryByLead?: Record<string, number[]>;
  changeRequests?: DealChangeRequest[];
  empNameById?: Record<string, string>;
  canRegister: boolean;
  canEditDelete: boolean;
  canRequestChange?: boolean;
  canImport?: boolean;
  // Bridge MSDPS→CDPS Fase 1 (B4).
  verifiedByTrxId?: Record<string, boolean>;
  bridgeByDeal?: Record<string, { status: string; ord_code: string | null; last_error: string | null }>;
  // Bridge otomatis (migrasi 0377): persentase pembayaran terverifikasi per
  // transaksi + rencana layanan CDPS per deal.
  paymentByTrxId?: Record<string, PaymentInfo>;
  cdpsPlanByDeal?: Record<string, CdpsPlanInfo>;
  leadInfoById?: Record<string, LeadInfo>;
}) {
  const [query, setQuery] = useState("");
  const [bdFilter, setBdFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("visit");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<(typeof PAGE_SIZES)[number]>(10);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // canAct: tombol Edit/Lengkapi Data & Hapus muncul untuk Director (langsung
  // berlaku) maupun BD/CM (masuk antrian approval Director, migrasi 0349).
  const canAct = canEditDelete || canRequestChange;
  const dealById = useMemo(() => new Map(deals.map((d) => [d.id, d])), [deals]);
  const pendingRequestByDeal = useMemo(() => {
    const map = new Map<string, DealChangeRequest>();
    for (const r of changeRequests) {
      if (r.status === "pending" && r.deal_id) map.set(r.deal_id, r);
    }
    return map;
  }, [changeRequests]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return deals.filter((d) => {
      if (bdFilter && d.bd_id !== bdFilter) return false;
      if (dateFrom && (!d.visit_start_date || d.visit_start_date < dateFrom)) return false;
      if (dateTo && (!d.visit_start_date || d.visit_start_date > dateTo)) return false;
      if (q) {
        const bd = (d.bd_id && bdNameById[d.bd_id]) ?? "";
        const hay = `${d.brand_name} ${d.code ?? ""} ${d.unique_id ?? ""} ${bd} ${d.benefit ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [deals, query, bdFilter, dateFrom, dateTo, bdNameById]);

  const filterActive = !!(query.trim() || bdFilter || dateFrom || dateTo);

  const stats = useMemo(() => {
    const totalTransaksi = filtered.length;
    const belumLengkap = filtered.filter(isIncomplete).length;
    const totalNominalDeals = filtered.reduce((sum, d) => sum + (d.nominal_harga ?? 0), 0);
    const berbayarCount = filtered.filter((d) => d.bentuk_kerjasama === "Berbayar").length;
    const freeBarterCount = filtered.filter((d) => d.bentuk_kerjasama === "Free/Barter").length;
    const skemaTotal = berbayarCount + freeBarterCount;
    const berbayarPct = skemaTotal > 0 ? Math.round((berbayarCount / skemaTotal) * 100) : 0;
    const freeBarterPct = skemaTotal > 0 ? 100 - berbayarPct : 0;
    return { totalTransaksi, belumLengkap, totalNominalDeals, berbayarCount, freeBarterCount, berbayarPct, freeBarterPct };
  }, [filtered]);

  const sorted = useMemo(() => {
    const dir = sortDir === "asc" ? 1 : -1;
    const val = (d: Deal): string => {
      switch (sortKey) {
        case "code":
          return d.code ?? "";
        case "poi":
          return d.brand_name;
        case "bd":
          return (d.bd_id && bdNameById[d.bd_id]) ?? "";
        case "kategori":
          return dealKategori(d, leadInfoById) ?? "";
        case "bentuk":
          return d.bentuk_kerjasama ?? "";
        case "nominal":
          return String(d.nominal_harga).padStart(20, "0");
        case "visit":
          return d.visit_start_date ?? "";
        case "status":
          return isIncomplete(d) ? "0" : "1";
      }
    };
    return [...filtered].sort((a, b) => val(a).localeCompare(val(b)) * dir);
  }, [filtered, sortKey, sortDir, bdNameById, leadInfoById]);

  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const clampedPage = Math.min(page, pageCount);
  const paginated = sorted.slice((clampedPage - 1) * pageSize, clampedPage * pageSize);

  function onSort(k: SortKey) {
    if (k === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(k);
      setSortDir("asc");
    }
    setPage(1);
  }

  function toggleOne(id: string) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const pageIds = paginated.map((d) => d.id);
  const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id));

  function toggleAllOnPage() {
    setSelected((s) => {
      const next = new Set(s);
      if (allPageSelected) pageIds.forEach((id) => next.delete(id));
      else pageIds.forEach((id) => next.add(id));
      return next;
    });
  }

  const colCount = 9 + (canAct ? 2 : 0);

  function exportExcel() {
    const rows = sorted.map((d) => ({
      "ID Merchant": d.code ?? "",
      "Unique ID": d.unique_id ?? "",
      "POI / Merchant": d.brand_name,
      BD: (d.bd_id && bdNameById[d.bd_id]) ?? "",
      Kota: (d.lead_id && leadInfoById[d.lead_id]?.wilayah) || "",
      Kategori: dealKategori(d, leadInfoById) ?? "",
      "Bentuk Kerjasama": d.bentuk_kerjasama ?? "",
      Nominal: d.nominal_harga,
      Benefit: d.benefit ?? "",
      "Visit Mulai": d.visit_start_date ?? "",
      "Visit Berakhir": d.visit_end_date ?? "",
      Status: isIncomplete(d) ? "Belum Lengkap" : "Lengkap",
    }));
    exportRowsToExcel("merchant-deals", "Deals", rows);
  }

  return (
    <>
      <div className="stats">
        <div className="stat">
          <div className="k">Total Transaksi{filterActive ? " (terfilter)" : ""}</div>
          <div className="v">{num(stats.totalTransaksi)}</div>
        </div>
        <div className="stat">
          <div className="k">Total Nominal Deals{filterActive ? " (terfilter)" : ""}</div>
          <div className="v small">{rupiah(stats.totalNominalDeals)}</div>
        </div>
        <div className="stat">
          <div className="k">Belum Lengkap</div>
          <div className="v" style={stats.belumLengkap > 0 ? { color: "#dc2626" } : undefined}>
            {num(stats.belumLengkap)}
          </div>
          {stats.belumLengkap > 0 && (
            <div className="muted" style={{ fontSize: 11, fontWeight: 500 }}>
              belum masuk tracker operasional
            </div>
          )}
        </div>
        <div className="stat">
          <div className="k">Skema Berbayar</div>
          <div className="v">
            {num(stats.berbayarCount)}{" "}
            <span className="muted" style={{ fontSize: 13, fontWeight: 500 }}>
              ({stats.berbayarPct}%)
            </span>
          </div>
        </div>
        <div className="stat">
          <div className="k">Skema Free/Barter</div>
          <div className="v">
            {num(stats.freeBarterCount)}{" "}
            <span className="muted" style={{ fontSize: 13, fontWeight: 500 }}>
              ({stats.freeBarterPct}%)
            </span>
          </div>
        </div>
      </div>

      {canRegister && (
        <DealsToolbar
          dealingLeads={dealingLeads}
          bdOptions={bdOptions}
          benefitOptions={benefitOptions}
          nominalHistoryByLead={nominalHistoryByLead}
          canImport={canImport}
        />
      )}

      {canAct && (
        <ChangeRequestsPanel
          requests={changeRequests}
          dealById={dealById}
          bdNameById={bdNameById}
          empNameById={empNameById}
          canReview={canEditDelete}
        />
      )}

      <div className="card">
      <div className="table-toolbar">
        <h2>Daftar Deal ({sorted.length})</h2>
        <button type="button" className="sm ghost2" onClick={exportExcel} disabled={sorted.length === 0}>
          Export Excel
        </button>
      </div>
      <div className="filters-row">
        <div>
          <label>Cari POI, ID Merchant, BD, atau Benefit</label>
          <input
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            placeholder="search..."
          />
        </div>
        <div>
          <label>Nama BD</label>
          <select
            value={bdFilter}
            onChange={(e) => {
              setBdFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">— semua —</option>
            {bdOptions.map((b) => (
              <option key={b.id} value={b.id}>
                {b.full_name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label>Visit Dari Tanggal</label>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
              setPage(1);
            }}
          />
        </div>
        <div>
          <label>Visit Sampai Tanggal</label>
          <input
            type="date"
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>

      {canAct && selected.size > 0 && (
        <div style={{ marginBottom: 12 }}>
          <BulkDeleteBar ids={[...selected]} needsApproval={!canEditDelete} />
        </div>
      )}

      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              {canAct && (
                <th>
                  <input type="checkbox" checked={allPageSelected} onChange={toggleAllOnPage} />
                </th>
              )}
              <SortHeader label="ID Merchant" sortKey="code" active={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="POI / Merchant" sortKey="poi" active={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="BD" sortKey="bd" active={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="Kategori" sortKey="kategori" active={sortKey} dir={sortDir} onSort={onSort} />
              <th>PIC &amp; WhatsApp</th>
              <SortHeader label="Bentuk" sortKey="bentuk" active={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="Nominal / Benefit" sortKey="nominal" active={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="Visit" sortKey="visit" active={sortKey} dir={sortDir} onSort={onSort} />
              <SortHeader label="Status" sortKey="status" active={sortKey} dir={sortDir} onSort={onSort} />
              {canAct && <th className="right">Aksi</th>}
            </tr>
          </thead>
          <tbody>
            {paginated.map((d) => (
              <tr key={d.id}>
                {canAct && (
                  <td>
                    <input
                      type="checkbox"
                      checked={selected.has(d.id)}
                      onChange={() => toggleOne(d.id)}
                    />
                  </td>
                )}
                <td className="mono">
                  {d.code ?? "—"}
                  {d.unique_id && (
                    <div className="muted" style={{ fontSize: 11 }}>
                      {d.unique_id}
                    </div>
                  )}
                </td>
                <td>
                  {d.brand_name}
                  {d.lead_id && leadInfoById[d.lead_id]?.wilayah && (
                    <div className="muted" style={{ fontSize: 11 }}>
                      {leadInfoById[d.lead_id].wilayah}
                    </div>
                  )}
                </td>
                <td>{(d.bd_id && bdNameById[d.bd_id]) ?? "—"}</td>
                <td className="muted">{dealKategori(d, leadInfoById) ?? "—"}</td>
                <td>
                  {d.pic_name ?? "—"}
                  <div className="mono" style={{ fontSize: 11 }}>
                    {d.pic_whatsapp ?? "—"}
                  </div>
                </td>
                <td className="muted">{d.bentuk_kerjasama ?? "—"}</td>
                <td>
                  {rupiah(d.nominal_harga)}
                  <div className="muted" style={{ fontSize: 11 }}>
                    {d.benefit ?? "—"}
                  </div>
                </td>
                <td className="muted">{visitLabel(d.visit_start_date, d.visit_start_time, d.visit_end_date, d.visit_end_time)}</td>
                <td>
                  {isIncomplete(d) ? (
                    <span className="badge amber" title={`Belum diisi: ${missingDealFields(d, leadInfoById).join(", ")}`}>
                      Lengkapi Data
                    </span>
                  ) : (
                    <span className="badge green">Lengkap</span>
                  )}
                  {pendingRequestByDeal.has(d.id) && (
                    <div style={{ marginTop: 4 }}>
                      <span className="badge indigo" title="Menunggu accept Director">
                        {pendingRequestByDeal.get(d.id)!.action === "delete"
                          ? "Menunggu approval hapus"
                          : "Menunggu approval edit"}
                      </span>
                    </div>
                  )}
                </td>
                {canAct && (
                  <td className="right">
                    <div className="actions-row" style={{ justifyContent: "flex-end" }}>
                      <EditDealModal
                        deal={d}
                        leadKategori={dealKategori(d, leadInfoById)}
                        dealingLeads={dealingLeads}
                        bdOptions={bdOptions}
                        benefitOptions={benefitOptions}
                        nominalHistoryByLead={nominalHistoryByLead}
                        needsApproval={!canEditDelete}
                        blocked={!canEditDelete && pendingRequestByDeal.has(d.id)}
                      />
                      <DeleteDealButton
                        dealId={d.id}
                        label={d.brand_name}
                        needsApproval={!canEditDelete}
                        blocked={!canEditDelete && pendingRequestByDeal.has(d.id)}
                      />
                      {d.bentuk_kerjasama === "Berbayar" && (
                        <DealContractCell
                          deal={d}
                          verified={!!(d.transaction_id && verifiedByTrxId[d.transaction_id])}
                        />
                      )}
                      {d.bentuk_kerjasama === "Berbayar" && !d.transaction_id && (
                        <CreatePoiFinanceButton dealId={d.id} label={d.brand_name} />
                      )}
                      {d.bentuk_kerjasama === "Berbayar" && (
                        <CdpsPlanCell
                          deal={d}
                          verified={!!(d.transaction_id && verifiedByTrxId[d.transaction_id])}
                          payment={d.transaction_id ? paymentByTrxId[d.transaction_id] : undefined}
                          plan={cdpsPlanByDeal[d.id]}
                          bridgeInfo={bridgeByDeal[d.id]}
                        />
                      )}
                    </div>
                  </td>
                )}
              </tr>
            ))}
            {paginated.length === 0 && (
              <tr>
                <td colSpan={colCount} className="muted">
                  Belum ada deal terdaftar.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="pagination">
        <div>
          Tampilkan{" "}
          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value) as (typeof PAGE_SIZES)[number]);
              setPage(1);
            }}
            style={{ width: "auto", display: "inline-block", marginBottom: 0 }}
          >
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>{" "}
          baris
        </div>
        <div className="actions-row">
          <button
            type="button"
            className="sm ghost2"
            disabled={clampedPage <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            ‹ Sebelumnya
          </button>
          <span className="muted" style={{ alignSelf: "center" }}>
            Halaman {clampedPage} dari {pageCount}
          </span>
          <button
            type="button"
            className="sm ghost2"
            disabled={clampedPage >= pageCount}
            onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
          >
            Selanjutnya ›
          </button>
        </div>
      </div>
      </div>
    </>
  );
}
