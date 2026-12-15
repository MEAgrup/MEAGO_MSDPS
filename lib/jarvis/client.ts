/**
 * Jarvis Identity API client (server-only).
 *
 * Jarvis is the company-wide identity service backed by HRIS. We use it ONLY to
 * verify a staff member's office/personal email + HRIS password and to list
 * active employees for the "add user" picker. Jarvis never issues a session —
 * the app mints its own Supabase session after Jarvis confirms the password
 * (see ./session.ts).
 *
 * The API key is a server secret: this module must never reach the client
 * bundle. Base URL + key come from env (JARVIS_BASE_URL, JARVIS_API_KEY).
 */

export type JarvisPerson = {
  id: number | string;
  name: string;
  personal_email: string;
  office_email: string;
  department: string | null;
  division: string | null;
  job_role: string | null;
  active: boolean;
};

/** /integrations/personal-email answer (identity lookup, no password). */
export type JarvisIdentity = {
  office_email: string;
  personal_email: string;
  name: string;
  active: boolean;
  source: "hris" | "jarvis";
  office_email_required: boolean;
};

export type JarvisLoginErrorCode =
  | "invalid_credentials"
  | "account_inactive"
  | "office_email_required"
  | "validation_error"
  | "too_many_attempts"
  | "not_found"
  | "unavailable";

export type JarvisLoginResult =
  | { ok: true; person: JarvisPerson }
  | { ok: false; code: JarvisLoginErrorCode; message: string };

function cfg() {
  const baseUrl = process.env.JARVIS_BASE_URL || "https://jarvis.smarketing.id/api/v1";
  const apiKey = process.env.JARVIS_API_KEY;
  if (!apiKey) throw new Error("JARVIS_API_KEY is not set");
  return { baseUrl: baseUrl.replace(/\/$/, ""), apiKey };
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  const { baseUrl, apiKey } = cfg();
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "X-API-Key": apiKey,
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
  });
}

/**
 * Resolve who owns an email (office OR personal). Returns null when Jarvis has
 * nobody for that address (404) — the caller treats that as "not an HRIS
 * account, fall back to local login".
 */
export async function jarvisIdentity(email: string): Promise<JarvisIdentity | null> {
  const res = await call(`/integrations/personal-email?email=${encodeURIComponent(email)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`jarvis personal-email ${res.status}`);
  return (await res.json()) as JarvisIdentity;
}

/**
 * Verify an office email + HRIS password. Jarvis checks the password; we get the
 * person back on success. Never throws on a normal auth failure — returns a
 * typed code so the login action can show the right message.
 */
export async function jarvisLogin(email: string, password: string): Promise<JarvisLoginResult> {
  let res: Response;
  try {
    res = await call(`/integrations/login`, { method: "POST", body: JSON.stringify({ email, password }) });
  } catch {
    return { ok: false, code: "unavailable", message: "Layanan login sedang bermasalah." };
  }
  if (res.ok) {
    // Jarvis wraps the person in { "user": {...} }; tolerate a flat body too.
    const body = (await res.json()) as { user?: JarvisPerson } & Partial<JarvisPerson>;
    const person = (body.user ?? (body as JarvisPerson));
    return { ok: true, person };
  }
  let body: { error?: string; message?: string } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    /* ignore */
  }
  const known: JarvisLoginErrorCode[] = [
    "invalid_credentials",
    "account_inactive",
    "office_email_required",
    "validation_error",
    "too_many_attempts",
    "not_found",
  ];
  const code = known.includes(body.error as JarvisLoginErrorCode) ? (body.error as JarvisLoginErrorCode) : "unavailable";
  return { ok: false, code, message: body.message ?? "Gagal masuk." };
}

/** One page of the active-staff list for the add-user picker. */
export async function jarvisListUsers(params: { q?: string; status?: "active" | "inactive" | "all"; page?: number; perPage?: number } = {}): Promise<{ data: JarvisPerson[]; total: number; page: number; totalPages: number }> {
  const qs = new URLSearchParams();
  qs.set("status", params.status ?? "active");
  if (params.q) qs.set("q", params.q);
  qs.set("page", String(params.page ?? 1));
  qs.set("per_page", String(params.perPage ?? 25));
  const res = await call(`/integrations/users?${qs.toString()}`);
  if (!res.ok) throw new Error(`jarvis users ${res.status}`);
  const json = (await res.json()) as { data: JarvisPerson[]; meta: { total: number; page: number; total_pages: number } };
  return { data: json.data, total: json.meta.total, page: json.meta.page, totalPages: json.meta.total_pages };
}

export function jarvisLoginEnabled(): boolean {
  return process.env.JARVIS_LOGIN_ENABLED === "true";
}

export type JarvisLoginPolicy = { officeEmailRequired: boolean; officeDomains: string[] };

const DEFAULT_LOGIN_POLICY: JarvisLoginPolicy = { officeEmailRequired: false, officeDomains: [] };

/**
 * The company sign-in rule (GET /integrations/login-policy), for the login
 * page's hint. Read live by Jarvis (a policy change shows within ~30s), so we
 * cache it only briefly. NEVER throws — the public login page must render even
 * when Jarvis is unreachable, the key is unset, or the endpoint isn't deployed
 * yet (404): all of those fall back to "office or personal allowed".
 */
export async function jarvisLoginPolicy(): Promise<JarvisLoginPolicy> {
  try {
    const { baseUrl, apiKey } = cfg();
    const res = await fetch(`${baseUrl}/integrations/login-policy`, {
      headers: { "X-API-Key": apiKey, Accept: "application/json" },
      next: { revalidate: 30 },
    });
    if (!res.ok) return DEFAULT_LOGIN_POLICY;
    const j = (await res.json()) as { office_email_required?: boolean; office_domains?: string[] };
    return {
      officeEmailRequired: Boolean(j.office_email_required),
      officeDomains: Array.isArray(j.office_domains) ? j.office_domains : [],
    };
  } catch {
    return DEFAULT_LOGIN_POLICY;
  }
}

export function jarvisSyncEnabled(): boolean {
  return process.env.JARVIS_SYNC_ENABLED === "true";
}

/**
 * Every Jarvis person currently INACTIVE in HRIS, as a set of string ids. Used
 * by the hourly sync to find connected staff accounts to deactivate. Paginates
 * fully; throws on any page error so the caller can abort WITHOUT deactivating
 * anyone on a transient failure (never mass-deactivate on a glitch).
 */
export async function jarvisInactiveIds(): Promise<Set<string>> {
  const ids = new Set<string>();
  let page = 1;
  // Hard cap on pages as a safety belt against an unexpected loop.
  for (let guard = 0; guard < 50; guard++) {
    const res = await jarvisListUsers({ status: "inactive", page, perPage: 100 });
    for (const p of res.data) ids.add(String(p.id));
    if (page >= res.totalPages || res.data.length === 0) break;
    page += 1;
  }
  return ids;
}
