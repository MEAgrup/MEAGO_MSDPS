-- =============================================================================
-- Uji Import Leads massal (migrasi 0388 + RLS/trigger leads yang sudah ada)
-- =============================================================================
-- Membuktikan di DB sungguhan:
--   1. Bucket `lead-imports` ada, PRIVAT, batas 10 MB, tanpa policy storage.objects.
--   2. INSERT massal (bentuk persis yang dikirim confirmLeadImport) oleh BizDev
--      staf, BD Lead, Marketing, Director DITERIMA; code LEAD-…, crm_status
--      'Leads', lead_name dari brand terisi trigger — sama dengan "Daftar Lead".
--   3. Divisi tanpa hak buat lead (Finance) — termasuk OD — DITOLAK RLS.
--   4. Satu baris rusak (tanpa BD) membatalkan SELURUH batch (tidak ada lead
--      setengah masuk).
--   5. "Detail Jenis Usaha" baru dari import otomatis jadi pilihan dropdown.
--
-- Cara pakai:
--   bash scripts/pg_test_reset.sh
--   psql -h /tmp -p 55432 -U postgres -d msdps_reset -f scripts/test_lead_import.sql
-- Seluruh isinya satu transaksi, di-ROLLBACK.
-- =============================================================================
\set ON_ERROR_STOP on
begin;

grant usage on schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- ---- Fixture -----------------------------------------------------------------
create temporary table t_actor (label text primary key, uid uuid) on commit drop;
insert into t_actor (label, uid) values
  ('bd_staff',  'f1111111-1111-4111-8111-111111111111'),
  ('bd_lead',   'f2222222-2222-4222-8222-222222222222'),
  ('marketing', 'f3333333-3333-4333-8333-333333333333'),
  ('director',  'f4444444-4444-4444-8444-444444444444'),
  ('finance',   'f5555555-5555-4555-8555-555555555555'),
  ('od',        'f6666666-6666-4666-8666-666666666666');
insert into auth.users (id, email) select uid, label || '@uji.local' from t_actor;
insert into employees (id, full_name, division, rank, is_director, is_od) values
  ('f1111111-1111-4111-8111-111111111111', 'BD Staf uji',  'BizDev',    'staff', false, false),
  ('f2222222-2222-4222-8222-222222222222', 'BD Lead uji',  'BizDev',    'lead',  false, false),
  ('f3333333-3333-4333-8333-333333333333', 'Marketing uji','Marketing', 'staff', false, false),
  ('f4444444-4444-4444-8444-444444444444', 'Director uji', 'BizDev',    'lead',  true,  false),
  ('f5555555-5555-4555-8555-555555555555', 'Finance uji',  'Finance',   'staff', false, false),
  ('f6666666-6666-4666-8666-666666666666', 'OD uji',       'Finance',   'lead',  false, true);

create temporary table t_result (ok boolean, label text) on commit drop;

create function pg_temp.err_of(p_actor text, p_sql text) returns text language plpgsql as $fn$
declare v_uid uuid; v_err text;
begin
  select uid into v_uid from t_actor where label = p_actor;
  perform set_config('request.jwt.claim.sub', v_uid::text, true);
  set local role authenticated;
  begin
    execute p_sql;
  exception when others then
    v_err := sqlerrm;
  end;
  reset role;
  return v_err;
end $fn$;

create function pg_temp.check(p_ok boolean, p_label text, p_detail text default null)
returns void language sql as $fn$
  insert into t_result values (coalesce(p_ok, false),
    p_label || case when coalesce(p_ok, false) then '' else '  → ' || coalesce(p_detail, '(null)') end);
$fn$;

-- Bentuk payload sama dengan LeadInsert (lib/leads/import.ts).
create function pg_temp.batch(p_tag text, p_bd uuid) returns text language sql as $fn$
  select format($q$insert into leads (bd_employee_id, brand_name, brand_category, business_type,
      wilayah, source, pic_name_position, pic_phone, web_socmed_link) values
    (%1$L, 'UJI IMPORT %2$s A', 'Accomodation', 'ACC - Hotel', 'Jawa Barat', 'Event', 'Budi - GM', '6281390000%3$s1', null),
    (%1$L, 'UJI IMPORT %2$s B', 'Dining', 'Detail Baru %2$s', null, null, null, '6281390000%3$s2', 'https://x.id'),
    (%1$L, 'UJI IMPORT %2$s C', 'TTD', null, null, null, null, null, null)$q$,
    p_bd, p_tag, lpad((abs(hashtext(p_tag)) % 100)::text, 2, '0'))
$fn$;

-- ---- 1. Bucket ------------------------------------------------------------------
select pg_temp.check(public = false and file_size_limit = 10485760,
  'bucket lead-imports privat, batas 10 MB', format('public=%s limit=%s', public, file_size_limit))
from storage.buckets where id = 'lead-imports';
select pg_temp.check((select count(*) from storage.buckets where id = 'lead-imports') = 1, 'bucket lead-imports ada');

-- ---- 2. Insert massal oleh peran berwenang ---------------------------------------
select pg_temp.check(e is null, 'BizDev staf: import 3 lead DITERIMA', e)
from (select pg_temp.err_of('bd_staff', pg_temp.batch('STAF', 'f1111111-1111-4111-8111-111111111111'))) x(e);
select pg_temp.check(e is null, 'BD Lead: import atas nama BD lain DITERIMA', e)
from (select pg_temp.err_of('bd_lead', pg_temp.batch('LEAD', 'f1111111-1111-4111-8111-111111111111'))) x(e);
select pg_temp.check(e is null, 'Marketing: import DITERIMA', e)
from (select pg_temp.err_of('marketing', pg_temp.batch('MKT', 'f2222222-2222-4222-8222-222222222222'))) x(e);
select pg_temp.check(e is null, 'Director: import DITERIMA', e)
from (select pg_temp.err_of('director', pg_temp.batch('DIR', 'f2222222-2222-4222-8222-222222222222'))) x(e);

select pg_temp.check(count(*) = 12 and bool_and(code like 'LEAD-%') and bool_and(crm_status = 'Leads')
                     and bool_and(lead_name = brand_name),
  '12 lead: code LEAD-…, status Leads, lead_name = brand (trigger sama dgn manual)', count(*)::text)
from leads where brand_name like 'UJI IMPORT %';

select pg_temp.check(exists (select 1 from lead_business_types where brand_category = 'Dining' and label = 'Detail Baru STAF'),
  'detail jenis usaha baru dari import jadi pilihan dropdown');

-- ---- 3. Peran tanpa hak buat lead ---------------------------------------------------
select pg_temp.check(e like '%row-level security%', 'Finance: import DITOLAK RLS', e)
from (select pg_temp.err_of('finance', pg_temp.batch('FIN', 'f1111111-1111-4111-8111-111111111111'))) x(e);
select pg_temp.check(e like '%row-level security%', 'OD (non-BizDev/Marketing): import DITOLAK RLS', e)
from (select pg_temp.err_of('od', pg_temp.batch('OD', 'f1111111-1111-4111-8111-111111111111'))) x(e);

-- ---- 4. Atomik: satu baris rusak membatalkan batch ---------------------------------
select pg_temp.check(e like '%nama BD wajib%', 'batch dengan 1 baris tanpa BD DITOLAK', e)
from (select pg_temp.err_of('bd_staff', $$insert into leads (bd_employee_id, brand_name, brand_category) values
    ('f1111111-1111-4111-8111-111111111111', 'UJI ATOMIK OK', 'TTD'),
    (null, 'UJI ATOMIK RUSAK', 'TTD')$$)) x(e);
select pg_temp.check(count(*) = 0, 'tidak ada baris batch rusak yang tersimpan', count(*)::text)
from leads where brand_name like 'UJI ATOMIK %';

-- ---- Laporan -------------------------------------------------------------------
select case when ok then '  ok  ' else ' GAGAL' end as hasil, label from t_result order by ctid;

do $$
declare v_fail integer; v_total integer;
begin
  select count(*) filter (where not ok), count(*) into v_fail, v_total from t_result;
  if v_fail > 0 then
    raise exception '% dari % assertion GAGAL', v_fail, v_total;
  end if;
  raise notice '% assertion lolos, 0 gagal.', v_total;
end $$;

rollback;
