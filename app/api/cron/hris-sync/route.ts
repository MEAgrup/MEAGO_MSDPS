/**
 * GET /api/cron/hris-sync — hourly HRIS sync (Vercel Cron).
 *
 * Deactivates employee accounts whose Jarvis/HRIS person is now INACTIVE (left
 * the company) but who are still active in the app. Only CONNECTED accounts
 * (employees.jarvis_id set) are ever touched.
 *
 * Schedule: hourly during WIB working hours on weekdays (see vercel.json).
 * Safety: if the Jarvis fetch fails we abort and deactivate NOBODY.
 */
import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { jarvisInactiveIds, jarvisSyncEnabled } from "@/lib/jarvis/client";
import { deactivateEmployee } from "@/lib/jarvis/deactivate";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

export async function GET(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!jarvisSyncEnabled()) return NextResponse.json({ skipped: "JARVIS_SYNC_ENABLED is not true" });

  let inactive: Set<string>;
  try {
    inactive = await jarvisInactiveIds();
  } catch (e) {
    return NextResponse.json({ error: "jarvis_fetch_failed", detail: String(e) }, { status: 502 });
  }
  if (inactive.size === 0) {
    return NextResponse.json({ checked: 0, deactivated: [], note: "Jarvis returned no inactive users" });
  }

  const admin = createAdminClient();
  const { data: connected, error } = await admin
    .from("employees")
    .select("id, jarvis_id")
    .not("jarvis_id", "is", null)
    .eq("active", true);
  if (error) return NextResponse.json({ error: "db_read_failed", detail: error.message }, { status: 500 });

  const targets = (connected ?? []).filter((t) => t.jarvis_id && inactive.has(String(t.jarvis_id)));
  const deactivated: string[] = [];
  const failed: { id: string; error: string }[] = [];
  for (const t of targets) {
    const res = await deactivateEmployee({ userId: t.id, reason: "HRIS status inactive (sync)" });
    if (res.ok && !res.alreadyInactive) deactivated.push(t.id);
    else if (!res.ok) failed.push({ id: t.id, error: res.error });
  }

  return NextResponse.json({ checked: connected?.length ?? 0, inactiveInHris: inactive.size, deactivated, failed });
}
