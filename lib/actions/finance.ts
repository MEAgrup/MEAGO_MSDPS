"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { tryEnqueueForTransaction, describeEnqueue } from "@/lib/bridge/server";

export type ActionResult = { ok: boolean; message: string };

export async function verifyPayment(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };

  const p_transaction_id = String(formData.get("transaction_id") || "");
  const p_amount = Number(formData.get("amount") || 0);
  const p_proof = String(formData.get("proof") || "").trim() || null;
  // Link kontrak SPK/MoU (0378): wajib di verifikasi pertama, divalidasi RPC.
  const p_contract_url = String(formData.get("contract_url") || "").trim() || null;
  if (!p_transaction_id || !(p_amount > 0)) {
    return { ok: false, message: "Jumlah verifikasi harus lebih dari 0." };
  }
  // 0385: link SPK/MoU diisi BD; di verifikasi pertama Finance wajib
  // menyatakan sudah mengecek link itu (verify_payment mencatat siapa & kapan).
  if (formData.get("contract_check_required") === "1" && formData.get("contract_ok") !== "on") {
    return { ok: false, message: "Centang dulu: link SPK/MoU dari BD sudah dicek & benar." };
  }

  const { data, error } = await supabase.rpc("verify_payment", {
    p_transaction_id,
    p_amount,
    p_proof,
    p_contract_url,
  });
  if (error) return { ok: false, message: `Verifikasi gagal: ${error.message}` };

  // Bridge otomatis (migrasi 0377): pembayaran terverifikasi (DP pun cukup) ⇒
  // deal Berbayar yang punya rencana layanan CDPS langsung diantre. Best-effort
  // — gagal di sini TIDAK menggagalkan verifikasi Finance; sweep cron
  // (app/api/internal/bridge/deliver) tetap mengambilnya.
  let bridgeNote = "";
  for (const out of await tryEnqueueForTransaction(p_transaction_id)) {
    if (out.status === "enqueued" || out.status === "incomplete") bridgeNote += describeEnqueue(out);
  }

  revalidatePath("/finance");
  revalidatePath("/merchants");
  revalidatePath("/deals");
  return { ok: true, message: `Pembayaran diverifikasi. Status transaksi: ${data}.${bridgeNote}` };
}

// Ganti link kontrak SPK/MoU sebuah transaksi tanpa memverifikasi pembayaran
// (0378). Validasi URL + gerbang Finance/Director ada di RPC.
export async function setContractUrl(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };

  const p_transaction_id = String(formData.get("transaction_id") || "");
  const p_contract_url = String(formData.get("contract_url") || "").trim();
  if (!p_transaction_id) return { ok: false, message: "Data transaksi tidak lengkap." };

  const { error } = await supabase.rpc("set_transaction_contract_url", {
    p_transaction_id,
    p_contract_url,
  });
  if (error) return { ok: false, message: `Gagal menyimpan link kontrak: ${error.message}` };

  revalidatePath("/finance");
  revalidatePath("/merchants");
  return { ok: true, message: "Link kontrak disimpan." };
}

// Disbursement payout kreator (M5 out-leg): Finance transfer manual mingguan,
// atau batalkan (lead) dengan alasan wajib.
export async function setPayoutStatus(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };

  const id = String(formData.get("id") || "");
  const to_status = String(formData.get("to_status") || "");
  const transfer_proof = String(formData.get("transfer_proof") || "").trim();
  const cancellation_reason = String(formData.get("cancellation_reason") || "").trim();
  if (!id || !to_status) return { ok: false, message: "Data transisi tidak lengkap." };

  const patch: Record<string, unknown> = { status: to_status };
  if (transfer_proof) patch.transfer_proof = transfer_proof;
  if (cancellation_reason) patch.cancellation_reason = cancellation_reason;

  const { error } = await supabase.from("creator_payouts").update(patch).eq("id", id);
  if (error) return { ok: false, message: `Transisi ditolak: ${error.message}` };

  revalidatePath("/finance");
  // /kol pensiun 2026-09-12 (nisan statis) — nol gunanya di-revalidate.
  return { ok: true, message: `Status payout diubah ke ${to_status}.` };
}

export async function setTransactionFlag(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };

  const id = String(formData.get("transaction_id") || "");
  const field = String(formData.get("field") || "");
  const value = String(formData.get("value") || "") === "true";
  if (!id || (field !== "flag_jatuh_tempo" && field !== "flag_bermasalah")) {
    return { ok: false, message: "Data flag tidak valid." };
  }

  const { error } = await supabase.from("transactions").update({ [field]: value }).eq("id", id);
  if (error) return { ok: false, message: `Gagal memperbarui flag: ${error.message}` };

  revalidatePath("/finance");
  return {
    ok: true,
    message: `${field === "flag_jatuh_tempo" ? "Flag jatuh tempo" : "Flag bermasalah"} ${
      value ? "dinyalakan" : "dimatikan"
    }.`,
  };
}
