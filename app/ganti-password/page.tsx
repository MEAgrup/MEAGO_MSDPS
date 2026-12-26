import { redirect } from "next/navigation";
import { getEmployee } from "@/lib/supabase/server";
import { GantiPasswordForm } from "./form";

// Akun terkonek HRIS (jarvis_id terisi) login dengan password HRIS lewat
// Jarvis; password lokalnya tidak dipakai, jadi tidak ada yang perlu/boleh
// diganti di sini — ganti password lewat HRIS (keputusan 2026-12-15).
export default async function GantiPasswordPage() {
  const me = await getEmployee();
  if (me?.jarvis_id) redirect("/dashboard");
  return <GantiPasswordForm />;
}
