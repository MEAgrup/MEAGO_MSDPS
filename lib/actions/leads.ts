"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { isBrandCategory, isIntakeSource, isWilayah, normalizePhone62 } from "@/lib/leads/intake";
import {
  BULK_STATUS_MAX,
  bulkLeadLabel,
  bulkPatch,
  planBulkStatus,
  readStatusPatch,
  statusSkipReason,
  type BulkLeadRef,
} from "@/lib/leads/status-update";

// requiresForce: lead/prospek tidak terhapus karena FK prospect_attempts →
// leads (23503) — UI menampilkan tombol "Hapus + Prospek Terkait" yang
// mengirim ulang aksi yang sama dengan force=1 (lihat deleteLead/deleteLeadsBulk).
export type ActionResult = { ok: boolean; message: string; requiresForce?: boolean };

async function ctx() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null, me: null };
  const { data: me } = await supabase
    .from("employees")
    .select("id, division, rank, is_od, is_director")
    .eq("id", user.id)
    .maybeSingle();
  return { supabase, user, me };
}

// Sama seperti canRegister di page.tsx — akses kelola Pool Lead (edit/hapus/update
// status) dibatasi ke tim yang boleh mendaftarkan lead: BizDev, Marketing, Director.
function canManage(me: { division: string; is_director: boolean } | null): boolean {
  return !!me && (me.division === "BizDev" || me.division === "Marketing" || me.is_director);
}

// Ambil & validasi field intake BD yang dipakai bersama createLead + updateLeadFields.
// Mengembalikan null (dengan message di errOut) kalau ada yang tidak valid.
function readIntakeFields(formData: FormData): { fields: Record<string, unknown> } | { error: string } {
  const brand_name = String(formData.get("brand_name") || "").trim();
  const brand_category = String(formData.get("brand_category") || "");
  const business_type = String(formData.get("business_type") || "").trim();
  const wilayah = String(formData.get("wilayah") || "");
  const source = String(formData.get("source") || "");
  const pic_name_position = String(formData.get("pic_name_position") || "").trim();
  const pic_phone_raw = String(formData.get("pic_phone") || "");
  const web_socmed_link = String(formData.get("web_socmed_link") || "").trim();

  if (!brand_name) {
    return { error: "[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]" };
  }
  if (brand_category && !isBrandCategory(brand_category)) {
    return { error: "[kategori brand tidak dikenal]" };
  }
  if (business_type && !brand_category) {
    return { error: "[kategori brand wajib dipilih sebelum jenis usaha]" };
  }
  if (wilayah && !isWilayah(wilayah)) {
    return { error: "[wilayah tidak dikenal]" };
  }
  if (source && !isIntakeSource(source)) {
    return { error: "[source tidak dikenal]" };
  }

  return {
    fields: {
      brand_name,
      brand_category: brand_category || null,
      business_type: business_type || null,
      wilayah: wilayah || null,
      source: source || null,
      pic_name_position: pic_name_position || null,
      pic_phone: normalizePhone62(pic_phone_raw),
      web_socmed_link: web_socmed_link || null,
    },
  };
}

// Intake lead BD (tab Leads & Prospek → "Daftarkan Lead"). Wajib: Nama BD +
// Brand/Merchant/POI. Sisanya opsional — DB (0330/0331) yang jadi otoritas
// validasi; pengecekan di sini hanya supaya pesan errornya ramah. Status awal
// selalu "Leads" (dipaksa trigger DB, apa pun yang dikirim dari sini).
export async function createLead(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user } = await ctx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };

  const bd_employee_id = String(formData.get("bd_employee_id") || "");
  if (!bd_employee_id) {
    return { ok: false, message: "[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]" };
  }

  const parsed = readIntakeFields(formData);
  if ("error" in parsed) return { ok: false, message: parsed.error };

  // lead_name sengaja tidak dikirim: trigger DB menurunkannya dari brand_name.
  const { error } = await supabase.from("leads").insert({ bd_employee_id, ...parsed.fields });

  if (error) return { ok: false, message: `Gagal menyimpan lead: ${error.message}` };

  revalidatePath("/leads");
  return { ok: true, message: `Lead "${parsed.fields.brand_name}" terdaftar di pool.` };
}

// Edit data intake dari kolom Aksi tabel Pool Lead. Tidak menyentuh crm_status —
// perubahan status hanya lewat tombol "Update Status Leads" (updateLeadStatus).
export async function updateLeadFields(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user || !me) return { ok: false, message: "Tidak terautentikasi." };
  if (!canManage(me)) return { ok: false, message: "Tidak berwenang mengedit lead." };

  const lead_id = String(formData.get("lead_id") || "");
  if (!lead_id) return { ok: false, message: "Lead tidak valid." };

  const bd_employee_id = String(formData.get("bd_employee_id") || "");
  if (!bd_employee_id) {
    return { ok: false, message: "[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]" };
  }

  const parsed = readIntakeFields(formData);
  if ("error" in parsed) return { ok: false, message: parsed.error };

  const { error } = await supabase
    .from("leads")
    .update({ bd_employee_id, ...parsed.fields })
    .eq("id", lead_id);
  if (error) return { ok: false, message: `Gagal menyimpan perubahan: ${error.message}` };

  revalidatePath("/leads");
  return { ok: true, message: "Perubahan lead disimpan." };
}

// Tombol "Update Status Leads". Renewal hanya boleh dari Dealing (ditegakkan
// ulang di DB); Benefit Dealing & Nominal Bayar hanya wajib/terkirim saat status
// Dealing/Renewal. Aturannya di lib/leads/status-update.ts (dipakai bersama
// dengan updateLeadStatusBulk).
export async function updateLeadStatus(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user || !me) return { ok: false, message: "Tidak terautentikasi." };
  if (!canManage(me)) return { ok: false, message: "Tidak berwenang mengubah status lead." };

  const lead_id = String(formData.get("lead_id") || "");
  if (!lead_id) {
    return { ok: false, message: "[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]" };
  }
  const parsed = readStatusPatch((k) => String(formData.get(k) ?? ""));
  if ("error" in parsed) return { ok: false, message: parsed.error };
  const { patch } = parsed;

  if (patch.crm_status === "Renewal") {
    // Pengecekan ramah di sini; DB (leads_validate) tetap otoritas final.
    const { data: current } = await supabase
      .from("leads")
      .select("crm_status")
      .eq("id", lead_id)
      .maybeSingle();
    const reason = statusSkipReason(current?.crm_status, patch.crm_status);
    if (reason) return { ok: false, message: reason };
  }

  const { error } = await supabase.from("leads").update(patch).eq("id", lead_id);
  if (error) return { ok: false, message: `Gagal mengubah status: ${error.message}` };

  revalidatePath("/leads");
  return { ok: true, message: `Status lead diubah ke ${patch.crm_status}.` };
}

// Bulk "Update Status Leads" — lead yang dicentang di Pool Lead (input
// name="lead_ids", satu per centang) diubah ke status yang sama dalam satu
// aksi. Aturan per lead tetap berlaku: yang tidak memenuhi (mis. Renewal dari
// non-Dealing) DILEWATI dengan alasan, sisanya tetap diupdate.
//
// Satu UPDATE ... WHERE id IN (...) untuk semua lead yang lolos — trigger
// per-baris (leads_validate, riwayat status 0338, audit, portal revoke 0372)
// tetap jalan untuk setiap baris, sama seperti update tunggal. Bila DB
// menolak salah satu baris, seluruh statement batal; saat itu diulang per
// lead supaya lead lain tetap tersimpan & penolakan terlapor per lead.
export async function updateLeadStatusBulk(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user || !me) return { ok: false, message: "Tidak terautentikasi." };
  if (!canManage(me)) return { ok: false, message: "Tidak berwenang mengubah status lead." };

  const ids = [...new Set(formData.getAll("lead_ids").map(String).filter(Boolean))];
  if (ids.length === 0) return { ok: false, message: "Pilih minimal satu lead untuk diubah statusnya." };
  if (ids.length > BULK_STATUS_MAX) {
    return { ok: false, message: `Maksimal ${BULK_STATUS_MAX} lead per update — kurangi centang lalu ulangi.` };
  }

  const parsed = readStatusPatch((k) => String(formData.get(k) ?? ""));
  if ("error" in parsed) return { ok: false, message: parsed.error };
  const target = parsed.patch.crm_status;
  const patch = bulkPatch(parsed.patch);

  const current: BulkLeadRef[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await supabase
      .from("leads")
      .select("id, code, brand_name, lead_name, crm_status")
      .in("id", ids.slice(i, i + 200));
    if (error) return { ok: false, message: `Gagal membaca lead terpilih: ${error.message}` };
    current.push(...((data as BulkLeadRef[] | null) ?? []));
  }

  const { eligible, skipped } = planBulkStatus(ids, current, target);
  let updated = 0;
  if (eligible.length > 0) {
    const eligibleIds = eligible.map((l) => l.id);
    for (let i = 0; i < eligibleIds.length; i += 200) {
      const chunk = eligibleIds.slice(i, i + 200);
      const { error } = await supabase.from("leads").update(patch).in("id", chunk);
      if (!error) {
        updated += chunk.length;
        continue;
      }
      for (const id of chunk) {
        const { error: rowErr } = await supabase.from("leads").update(patch).eq("id", id);
        const lead = eligible.find((l) => l.id === id)!;
        if (rowErr) skipped.push({ label: bulkLeadLabel(lead), reason: rowErr.message });
        else updated++;
      }
    }
  }

  if (updated > 0) {
    revalidatePath("/leads");
    revalidatePath("/deals");
  }
  const preview = skipped
    .slice(0, 10)
    .map((s) => `${s.label}: ${s.reason}`)
    .join("; ");
  const more = skipped.length > 10 ? ` (+${skipped.length - 10} lagi)` : "";
  return {
    ok: updated > 0,
    message: `${updated} lead diubah ke ${target}${
      skipped.length ? `, ${skipped.length} dilewati — ${preview}${more}` : ""
    }.`,
  };
}

export async function deleteLead(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user || !me) return { ok: false, message: "Tidak terautentikasi." };
  if (!canManage(me)) return { ok: false, message: "Tidak berwenang menghapus lead." };

  const lead_id = String(formData.get("lead_id") || "");
  if (!lead_id) return { ok: false, message: "Lead tidak valid." };
  const force = String(formData.get("force") || "") === "1";

  // force=1: hapus dulu seluruh prospect_attempts anak lead ini supaya FK
  // prospect_attempts→leads tidak lagi menghalangi delete lead di bawah.
  if (force) {
    const { error: attemptsError } = await supabase
      .from("prospect_attempts")
      .delete()
      .eq("parent_lead_id", lead_id);
    if (attemptsError) {
      const msg =
        attemptsError.code === "23503"
          ? "Tidak bisa dihapus — salah satu prospek terkait sudah menjadi merchant (transaksi berjalan). Tuntaskan/pindahkan merchant tersebut dulu sebelum menghapus lead ini."
          : `Gagal menghapus prospek terkait: ${attemptsError.message}`;
      return { ok: false, message: msg };
    }
  }

  const { error } = await supabase.from("leads").delete().eq("id", lead_id);
  if (error) {
    if (error.code === "23503") {
      return {
        ok: false,
        message:
          'Tidak bisa dihapus — lead ini sudah punya prospek terkait. Klik "Hapus + Prospek Terkait" untuk menghapus lead beserta seluruh prospeknya sekaligus.',
        requiresForce: true,
      };
    }
    return { ok: false, message: `Gagal menghapus lead: ${error.message}` };
  }

  revalidatePath("/leads");
  revalidatePath("/deals");
  return { ok: true, message: "Lead dihapus." };
}

// Hapus massal dari checkbox tabel Pool Lead. ids dikirim sebagai beberapa
// input name="lead_ids" (satu per checkbox yang dicentang).
export async function deleteLeadsBulk(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user || !me) return { ok: false, message: "Tidak terautentikasi." };
  if (!canManage(me)) return { ok: false, message: "Tidak berwenang menghapus lead." };

  const ids = formData.getAll("lead_ids").map(String).filter(Boolean);
  if (ids.length === 0) return { ok: false, message: "Pilih minimal satu lead untuk dihapus." };
  const force = String(formData.get("force") || "") === "1";

  if (force) {
    const { error: attemptsError } = await supabase
      .from("prospect_attempts")
      .delete()
      .in("parent_lead_id", ids);
    if (attemptsError) {
      const msg =
        attemptsError.code === "23503"
          ? "Sebagian prospek terkait sudah menjadi merchant (transaksi berjalan) — tuntaskan/pindahkan dulu sebelum menghapus lead-nya."
          : `Gagal menghapus prospek terkait: ${attemptsError.message}`;
      return { ok: false, message: msg };
    }
  }

  const { error, count } = await supabase.from("leads").delete({ count: "exact" }).in("id", ids);
  if (error) {
    if (error.code === "23503") {
      return {
        ok: false,
        message:
          'Sebagian lead tidak bisa dihapus karena sudah punya prospek terkait. Klik "Hapus + Prospek Terkait" untuk menghapus beserta seluruh prospeknya.',
        requiresForce: true,
      };
    }
    return { ok: false, message: `Gagal menghapus lead terpilih: ${error.message}` };
  }

  revalidatePath("/leads");
  revalidatePath("/deals");
  return { ok: true, message: `${count ?? ids.length} lead dihapus.` };
}

export async function claimLead(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user || !me) return { ok: false, message: "Tidak terautentikasi." };
  if (me.division !== "BizDev" && !me.is_director) {
    return { ok: false, message: "Hanya BizDev yang dapat mengambil lead." };
  }

  const lead_id = String(formData.get("lead_id") || "");
  if (!lead_id) return { ok: false, message: "Lead tidak valid." };

  // Guard against grabbing a lead you already have an open attempt on.
  const { data: mine } = await supabase
    .from("prospect_attempts")
    .select("id")
    .eq("parent_lead_id", lead_id)
    .eq("owner_id", me.id)
    .maybeSingle();
  if (mine) return { ok: false, message: "Anda sudah punya prospek aktif untuk lead ini." };

  const { error } = await supabase
    .from("prospect_attempts")
    .insert({ parent_lead_id: lead_id, owner_id: me.id });
  if (error) return { ok: false, message: `Gagal mengambil lead: ${error.message}` };

  revalidatePath("/leads");
  return { ok: true, message: "Lead diambil — prospek [Pending Validation] dibuat." };
}

// Lead dari form meago.id masuk tanpa BD; "Ambil Lead" mengisi BD = pengklik
// secara atomik (RPC claim_website_lead, migrasi 0370) — dua BD klik bersamaan,
// satu menang.
export async function claimWebsiteLead(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user, me } = await ctx();
  if (!user || !me) return { ok: false, message: "Tidak terautentikasi." };

  const lead_id = String(formData.get("lead_id") || "");
  if (!lead_id) return { ok: false, message: "Lead tidak valid." };

  const { error } = await supabase.rpc("claim_website_lead", { p_lead_id: lead_id });
  if (error) return { ok: false, message: error.message };

  revalidatePath("/leads");
  return { ok: true, message: "Lead website diambil — Anda BD-nya sekarang." };
}

export async function advanceAttempt(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const { supabase, user } = await ctx();
  if (!user) return { ok: false, message: "Tidak terautentikasi." };

  const id = String(formData.get("id") || "");
  const to_status = String(formData.get("to_status") || "");
  const not_qualified_reason = String(formData.get("not_qualified_reason") || "") || null;
  if (!id || !to_status) return { ok: false, message: "Data transisi tidak lengkap." };

  const patch: Record<string, unknown> = { status: to_status };
  if (to_status === "[Not Qualified]") {
    if (!not_qualified_reason) return { ok: false, message: "[alasan tidak berkualitas wajib diisi]" };
    patch.not_qualified_reason = not_qualified_reason;
  }

  const { error } = await supabase.from("prospect_attempts").update(patch).eq("id", id);
  if (error) return { ok: false, message: `Transisi ditolak: ${error.message}` };

  revalidatePath("/leads");
  return { ok: true, message: `Prospek diubah ke ${to_status}.` };
}
