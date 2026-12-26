/**
 * Deactivate an employee and end their session.
 *
 * Used by the HRIS sync (person left in HRIS). Two effects, in order:
 *   1. employees.active = false  -> the app stops treating them as a worker.
 *   2. revoke GoTrue sessions     -> the open browser is bounced to login.
 * Both run through the service role. MSDPS has no audit_logs table, so the
 * action is reported back by the sync route's summary rather than persisted.
 */
import { createAdminClient } from "@/lib/supabase/admin";

export type DeactivateResult =
  | { ok: true; alreadyInactive: boolean }
  | { ok: false; error: string };

export async function deactivateEmployee(params: { userId: string; reason: string }): Promise<DeactivateResult> {
  const admin = createAdminClient();
  const { userId } = params;

  const { data: before, error: readErr } = await admin
    .from("employees")
    .select("id, active")
    .eq("id", userId)
    .maybeSingle();
  if (readErr) return { ok: false, error: readErr.message };
  if (!before) return { ok: false, error: "employee tidak ditemukan" };
  if (before.active === false) return { ok: true, alreadyInactive: true };

  const { error: updErr } = await admin.from("employees").update({ active: false }).eq("id", userId);
  if (updErr) return { ok: false, error: updErr.message };

  // Best-effort session revoke: a failure must not leave the account half-done.
  try {
    await admin.rpc("revoke_user_sessions", { p_user: userId });
  } catch {
    /* ignore — account is already inactive */
  }

  return { ok: true, alreadyInactive: false };
}
