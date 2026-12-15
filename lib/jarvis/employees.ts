/**
 * HRIS employee directory for the "Tambah Akun" picker (Modul 3).
 *
 * New staff accounts are no longer typed in: they are picked from Jarvis's
 * ACTIVE employee list, so name + email always match HRIS and the account is
 * connected (jarvis_id) from birth. Server-only — wraps ./client (API key).
 */
import { jarvisListUsers, type JarvisPerson } from "./client";

export type HrisEmployeeOption = {
  jarvisId: string;
  name: string;
  personalEmail: string;
  officeEmail: string;
  department: string | null;
  division: string | null;
};

const lc = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

function toOption(p: JarvisPerson): HrisEmployeeOption {
  return {
    jarvisId: String(p.id),
    name: p.name,
    personalEmail: lc(p.personal_email),
    officeEmail: lc(p.office_email),
    department: p.department,
    division: p.division,
  };
}

/** Every ACTIVE employee in HRIS, sorted by name. Throws when Jarvis is unreachable. */
export async function listActiveHrisEmployees(): Promise<HrisEmployeeOption[]> {
  const out: HrisEmployeeOption[] = [];
  // Guard against a runaway meta (100 per page × 20 pages = 2,000 people).
  for (let page = 1, pages = 1; page <= pages && page <= 20; page++) {
    const res = await jarvisListUsers({ status: "active", page, perPage: 100 });
    pages = res.totalPages;
    for (const p of res.data) if (p.active !== false) out.push(toOption(p));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "id"));
}

/** One ACTIVE employee by Jarvis id — re-read on submit, never trusted from the form. */
export async function findActiveHrisEmployee(jarvisId: string): Promise<HrisEmployeeOption | null> {
  const all = await listActiveHrisEmployees();
  return all.find((e) => e.jarvisId === String(jarvisId)) ?? null;
}

/** The login email an account gets: the HRIS personal email, else the office email. */
export function accountEmailOf(e: HrisEmployeeOption): string {
  return e.personalEmail || e.officeEmail;
}

/**
 * Whether this HRIS person already has an account here: same Jarvis id, or
 * their personal/office email is already some account's email or office email.
 */
export function isAlreadyRegistered(
  e: HrisEmployeeOption,
  taken: { jarvisIds: Set<string>; emails: Set<string> },
): boolean {
  if (taken.jarvisIds.has(e.jarvisId)) return true;
  return [e.personalEmail, e.officeEmail].some((m) => m !== "" && taken.emails.has(m));
}
