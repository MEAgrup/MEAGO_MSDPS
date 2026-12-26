import { redirect } from "next/navigation";
import { getCachedClient, getSessionUser, getEmployee } from "@/lib/supabase/server";
import {
  DealsBoard,
  type Deal,
  type DealChangeRequest,
  type CdpsPlanInfo,
  type LeadInfo,
  type PaymentInfo,
} from "./table";
import { paidPercent } from "@/lib/bridge/payload";
import type { PoolLead } from "../leads/pool";

const DEAL_COLUMNS =
  "id, code, unique_id, brand_name, lead_id, bd_id, ops_name, kategori_poi, pic_name, pic_whatsapp, " +
  "tanggal_mulai_kontrak, tanggal_akhir_kontrak, bentuk_kerjasama, nominal_harga, benefit, " +
  "visit_start_date, visit_start_time, visit_end_date, visit_end_time, kreator_needed, konten_needed, " +
  "total_jam_live, brief_link, merchant_gmv_baseline, merchant_target_gmv, link_akun_merchant, kategori_merchant, " +
  "contract_url, transaction_id, created_at";

const CHANGE_REQUEST_COLUMNS =
  "id, deal_id, deal_code, deal_brand_name, action, payload, status, requested_by, requested_at, " +
  "reviewed_by, reviewed_at, review_note";

const POOL_LEAD_COLUMNS =
  "id, code, lead_name, brand_name, bd_employee_id, brand_category, business_type, wilayah, " +
  "source, pic_name_position, pic_phone, web_socmed_link, phone_normalized, status, stale, " +
  "crm_status, benefit_dealing, nominal_bayar, tanggal_mulai_kontrak, tanggal_akhir_kontrak, created_at";

export default async function DealsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const me = await getEmployee();

  const div = me?.division ?? "";
  const mgmt = !!(me?.is_od || me?.is_director);
  const canView = mgmt || ["BizDev", "CreatorManagement", "Account"].includes(div);
  if (!canView) redirect("/dashboard");

  const canRegister = mgmt || div === "BizDev" || div === "CreatorManagement";
  // Import Bulking dibatasi ke mgmt/BizDev — sama seperti canImportDeals di
  // lib/actions/deals.ts.
  const canImport = mgmt || div === "BizDev";
  // Edit & Hapus transaksi deal LANGSUNG dibatasi ke role "leader dan atasnya"
  // — untuk saat ini is_director() saja (migrasi 0341/lib/actions/deals.ts).
  const canEditDelete = !!me?.is_director;
  // BD/CM tetap punya tombol Edit/Lengkapi Data & Hapus, tapi hasilnya masuk
  // antrian approval Director (migrasi 0349 · deal_change_requests).
  const canRequestChange = canRegister && !canEditDelete;

  const supabase = await getCachedClient();

  const [
    { data: dealsRaw },
    { data: dealingLeadsRaw },
    { data: emps },
    { data: benefits },
    { data: changeReqRaw },
    { data: outboxRaw },
    { data: plansRaw },
  ] =
    await Promise.all([
      supabase.from("brand_deals").select(DEAL_COLUMNS).order("created_at", { ascending: false }),
      supabase
        .from("leads")
        .select(POOL_LEAD_COLUMNS)
        .in("crm_status", ["Dealing", "Renewal"])
        .order("created_at", { ascending: false }),
      supabase.from("employees").select("id, full_name, division, active"),
      supabase.from("lead_benefit_options").select("label").order("label"),
      // RLS deal_change_requests: Director/OD lihat semua, pemohon lihat
      // miliknya sendiri — tidak perlu filter tambahan di sini.
      supabase
        .from("deal_change_requests")
        .select(CHANGE_REQUEST_COLUMNS)
        .order("requested_at", { ascending: false })
        .limit(100),
      // Bridge MSDPS→CDPS Fase 1 (B4) — status pengiriman per deal, satu baris
      // per deal (cdps_outbox_deal_id_uniq, migrasi 0360).
      supabase.from("cdps_outbox").select("deal_id, status, ord_code, last_error"),
      // Bridge otomatis (migrasi 0377) — rencana layanan CDPS per deal.
      supabase.from("deal_cdps_plans").select("deal_id, tidak_perlu, lines, last_error"),
    ]);

  const deals = (dealsRaw as Deal[] | null) ?? [];

  // Bridge MSDPS→CDPS Fase 1 (B4) — gerbang pembayaran butuh tahu apakah
  // transaction_id SUDAH terverifikasi Finance (released_to_account_at), bukan
  // cuma ada — brand_deals sendiri tidak menyimpan itu. Query terpisah karena
  // embed PostgREST 1:1 lewat FK butuh nama constraint eksplisit yang belum
  // ada konvensinya di repo ini untuk kolom ini.
  const trxIds = [...new Set(deals.map((d) => d.transaction_id).filter((id): id is string => !!id))];
  const { data: trxRaw } =
    trxIds.length > 0
      ? await supabase
          .from("transactions")
          .select("id, released_to_account_at, amount_verified, total_agreed_value, contract_url")
          .in("id", trxIds)
      : { data: [] };
  type TrxRow = {
    id: string;
    released_to_account_at: string | null;
    amount_verified: number | null;
    total_agreed_value: number;
    contract_url: string | null;
  };
  const verifiedByTrxId: Record<string, boolean> = {};
  const paymentByTrxId: Record<string, PaymentInfo> = {};
  const trxContractById: Record<string, string> = {};
  for (const t of (trxRaw as TrxRow[] | null) ?? []) {
    verifiedByTrxId[t.id] = !!t.released_to_account_at;
    if (t.contract_url) trxContractById[t.id] = t.contract_url;
    paymentByTrxId[t.id] = {
      paid_percent: paidPercent({ amount_verified: t.amount_verified ?? 0, total_agreed_value: t.total_agreed_value }),
    };
  }
  // Link kontrak SPK/MoU (0385): yang dicek Finance adalah link di transaksi —
  // tampilkan itu bila ada (mis. diganti Finance, atau transaksi lama yang
  // linknya diisi Finance sebelum 0385), selain itu link yang diisi BD.
  for (const d of deals) {
    if (d.transaction_id && trxContractById[d.transaction_id]) d.contract_url = trxContractById[d.transaction_id];
  }

  const cdpsPlanByDeal: Record<string, CdpsPlanInfo> = {};
  for (const p of (plansRaw as ({ deal_id: string } & CdpsPlanInfo)[] | null) ?? []) {
    cdpsPlanByDeal[p.deal_id] = { tidak_perlu: p.tidak_perlu, lines: p.lines ?? [], last_error: p.last_error };
  }

  const bridgeByDeal: Record<string, { status: string; ord_code: string | null; last_error: string | null }> = {};
  for (const o of (outboxRaw as { deal_id: string | null; status: string; ord_code: string | null; last_error: string | null }[] | null) ?? []) {
    if (o.deal_id) bridgeByDeal[o.deal_id] = { status: o.status, ord_code: o.ord_code, last_error: o.last_error };
  }
  const dealingLeads = (dealingLeadsRaw as PoolLead[] | null) ?? [];

  // Info merchant dari lead terhubung (Kategori & Kota) — dipakai tabel sebagai
  // fallback untuk deal hasil Import Bulking yang kategori_poi-nya belum diisi
  // (lihat importMasterDealBulk). Lead Dealing/Renewal sudah ada di
  // dealingLeads; sisanya (lead yang statusnya sudah berubah) diambil per 200.
  const leadInfoById: Record<string, LeadInfo> = {};
  for (const l of dealingLeads) leadInfoById[l.id] = { brand_category: l.brand_category, wilayah: l.wilayah };
  const missingLeadIds = [
    ...new Set(deals.map((d) => d.lead_id).filter((id): id is string => !!id && !leadInfoById[id])),
  ];
  for (let i = 0; i < missingLeadIds.length; i += 200) {
    const { data } = await supabase
      .from("leads")
      .select("id, brand_category, wilayah")
      .in("id", missingLeadIds.slice(i, i + 200));
    for (const l of (data as ({ id: string } & LeadInfo)[] | null) ?? []) {
      leadInfoById[l.id] = { brand_category: l.brand_category, wilayah: l.wilayah };
    }
  }
  const employees = (emps as { id: string; full_name: string; division: string; active: boolean | null }[] | null) ?? [];
  const benefitOptions = (benefits ?? []).map((b) => b.label);

  const changeRequests = (changeReqRaw as DealChangeRequest[] | null) ?? [];

  const bdNameById: Record<string, string> = Object.fromEntries(employees.map((e) => [e.id, e.full_name]));
  const empNameById: Record<string, string> = bdNameById;

  // Riwayat nominal per lead — saran "Nominal Deals" hanya dari POI/Merchant
  // yang sedang dipilih, bukan seluruh nominal di pipeline.
  const nominalHistoryByLead: Record<string, number[]> = {};
  for (const d of deals) {
    if (!d.lead_id || !d.nominal_harga) continue;
    (nominalHistoryByLead[d.lead_id] ??= []).push(d.nominal_harga);
  }
  const bdOptions = employees
    .filter((e) => e.division === "BizDev" && e.active !== false)
    .map((e) => ({ id: e.id, full_name: e.full_name }))
    .sort((a, b) => a.full_name.localeCompare(b.full_name));

  return (
    <>
      <h1>Merchant Deals</h1>
      <p className="page-sub">
        Pendataan transaksi kerja sama POI/merchant hasil pipeline BD (Leads &amp; Prospek → Dealing /
        Renewal).
      </p>

      <DealsBoard
        deals={deals}
        dealingLeads={dealingLeads}
        bdOptions={bdOptions}
        bdNameById={bdNameById}
        benefitOptions={benefitOptions}
        nominalHistoryByLead={nominalHistoryByLead}
        changeRequests={changeRequests}
        empNameById={empNameById}
        canRegister={canRegister}
        canEditDelete={canEditDelete}
        canRequestChange={canRequestChange}
        canImport={canImport}
        verifiedByTrxId={verifiedByTrxId}
        bridgeByDeal={bridgeByDeal}
        paymentByTrxId={paymentByTrxId}
        cdpsPlanByDeal={cdpsPlanByDeal}
        leadInfoById={leadInfoById}
      />
    </>
  );
}
