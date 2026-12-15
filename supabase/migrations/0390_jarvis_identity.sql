-- 0390_jarvis_identity.sql
-- Jarvis/HRIS identity link for employee accounts (login + "connected" status)
-- and session revocation for the hourly HRIS sync.
--
-- Scope: employees only. Creators (mcn_creators) and merchants
-- (merchant_portal_users) are not HRIS staff and keep local login — no columns
-- added there.
--
-- jarvis_id   : the person's stable Jarvis id. Its PRESENCE means "connected":
--               a connected account signs in via Jarvis (HRIS password) and is
--               never sent to /ganti-password (no temporary password exists).
--               NULL = local account (e.g. Yohan, service accounts).
-- office_email: company office email, accepted as a login identifier alongside
--               the app email.
--
-- revoke_user_sessions(uid): deletes a user's GoTrue sessions so a deactivated
--               employee is bounced to login even while already logged in
--               (delete cascades to auth.refresh_tokens). SECURITY DEFINER,
--               service-role only.
--
-- No data is backfilled here; email alignment + stamping is a separate step.

alter table public.employees
  add column if not exists jarvis_id text,
  add column if not exists office_email text;

create unique index if not exists uq_employees_jarvis_id
  on public.employees (jarvis_id)
  where jarvis_id is not null;

create unique index if not exists uq_employees_office_email
  on public.employees (lower(office_email))
  where office_email is not null;

comment on column public.employees.jarvis_id is
  'Jarvis/HRIS person id. Not null = connected: login via Jarvis, no temporary password, /ganti-password skipped.';
comment on column public.employees.office_email is
  'Company office email from HRIS; accepted as a login identifier alongside the app email.';

create or replace function public.revoke_user_sessions(p_user uuid)
returns integer
language plpgsql
security definer
set search_path = auth, public
as $$
declare
  n integer;
begin
  delete from auth.sessions where user_id = p_user;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.revoke_user_sessions(uuid) from public, anon, authenticated;
grant execute on function public.revoke_user_sessions(uuid) to service_role;

comment on function public.revoke_user_sessions(uuid) is
  'Delete all GoTrue sessions for a user (HRIS sync logs out a deactivated employee). Service-role only.';
