/**
 * Mint a real Supabase session for an already-authenticated staff account,
 * WITHOUT their Supabase password.
 *
 * Jarvis verifies the HRIS password; this turns that trust into a normal
 * Supabase session so RLS (auth.uid()), audit and every other code path keep
 * working unchanged. The account's own Supabase password stays in place but is
 * never used for connected accounts.
 *
 * How: service-role `admin.generateLink({ type: 'magiclink' })` produces a
 * one-time token hash for the user's email without sending any email; we verify
 * that token on the cookie-aware server client, which writes the session
 * cookies. Nothing is ever emailed to the user.
 */
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

export type MintResult = { ok: true } | { ok: false; reason: "no_user" | "error" };

export async function mintSupabaseSession(authEmail: string): Promise<MintResult> {
  const admin = createAdminClient();
  const { data, error } = await admin.auth.admin.generateLink({ type: "magiclink", email: authEmail });
  if (error || !data?.properties?.hashed_token) return { ok: false, reason: error ? "error" : "no_user" };

  const supabase = await createClient();
  const { error: verifyError } = await supabase.auth.verifyOtp({
    type: "magiclink",
    token_hash: data.properties.hashed_token,
  });
  if (verifyError) return { ok: false, reason: "error" };
  return { ok: true };
}
