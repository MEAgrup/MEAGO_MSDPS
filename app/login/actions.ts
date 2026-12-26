"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { jarvisLogin, jarvisLoginEnabled } from "@/lib/jarvis/client";
import { mintSupabaseSession } from "@/lib/jarvis/session";

/**
 * A connected employee owning this email (by app email OR office email). Only
 * accounts with jarvis_id set are returned — those authenticate through Jarvis.
 */
async function findConnectedEmployee(email: string) {
  const admin = createAdminClient();
  for (const column of ["email", "office_email"] as const) {
    const { data } = await admin
      .from("employees")
      .select("id, email, office_email, jarvis_id, active")
      .eq(column, email)
      .not("jarvis_id", "is", null)
      .maybeSingle();
    if (data) return data as { id: string; email: string | null; office_email: string | null; jarvis_id: string | null; active: boolean | null };
  }
  return null;
}

/** Jarvis login for a connected employee: verify HRIS password, mint a Supabase
 *  session (no local password) and route to the dashboard. */
async function loginViaJarvis(email: string, password: string): Promise<never> {
  const result = await jarvisLogin(email, password);
  if (!result.ok) {
    if (result.code === "account_inactive") redirect("/login?error=inactive");
    if (result.code === "too_many_attempts") redirect("/login?error=too_many");
    if (result.code === "office_email_required") redirect("/login?error=office_required");
    if (result.code === "unavailable") redirect("/login?error=unavailable");
    redirect("/login?error=invalid");
  }
  const authEmail = (result.person.personal_email || email).toLowerCase();
  const mint = await mintSupabaseSession(authEmail);
  if (!mint.ok) redirect("/login?error=unavailable");
  redirect("/dashboard");
}

export async function login(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  if (!email || !password) redirect("/login?error=missing");

  // Connected employees authenticate through Jarvis (HRIS password). Creators,
  // merchants and not-yet-connected accounts keep local login.
  if (jarvisLoginEnabled()) {
    const emp = await findConnectedEmployee(email);
    if (emp) {
      if (emp.active === false) redirect("/login?error=inactive");
      await loginViaJarvis(email, password); // never returns
    }
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error || !data.user) redirect("/login?error=invalid");

  // Route by identity: employee -> app; creator -> portal; merchant -> merchant.
  const admin = createAdminClient();
  const uid = data.user!.id;

  const { data: emp } = await admin.from("employees").select("id").eq("id", uid).maybeSingle();
  if (emp) redirect("/dashboard");

  const { data: creator } = await admin.from("mcn_creators").select("id").eq("auth_user_id", uid).maybeSingle();
  if (creator) redirect("/kreator/performa");

  const { data: merchant } = await admin.from("merchant_portal_users").select("id").eq("auth_user_id", uid).limit(1);
  if (merchant && merchant.length > 0) redirect("/merchant");

  await supabase.auth.signOut();
  redirect("/login?error=no_identity");
}
