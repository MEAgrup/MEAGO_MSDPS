-- =============================================================================
-- Uji migrasi 0389 — creator_video_gmv: RLS sekali per query + index riwayat
-- =============================================================================
-- Yang dikunci:
--   (a) Arti policy TIDAK berubah: CM (staff/lead) & OD boleh tulis/hapus; BizDev hanya
--       baca; Finance tidak melihat apa pun; anon ditolak.
--   (b) Fungsi RLS tidak lagi dievaluasi per baris: rencana query select/delete memakai
--       InitPlan dan filter tidak memanggil is_od()/auth_division() per baris.
--   (c) Volume besar (60.000 baris, setara riwayat penuh): baca halaman terdalam &
--       count tetap jalan sebagai CM; upload ulang minggu yang sama (delete + insert
--       batch 500) idempoten — jumlah baris tetap.
--   (d) Index (period_start desc, id) ada.
--
-- Pakai (lokal):
--   bash scripts/pg_test_reset.sh
--   psql -h /tmp -p 55432 -U postgres -d msdps_reset -v ON_ERROR_STOP=1 -f scripts/test_gmv_video_0389.sql
-- Staging: isi file apa adanya lewat SQL Editor. JANGAN di production. Semua di-ROLLBACK.
-- =============================================================================
begin;

grant usage on schema public to authenticated, anon;
grant select on employees to authenticated;
grant select, insert, delete on gmv_video_excluded_brands to authenticated;
grant select, insert, delete on creator_video_gmv to authenticated;
grant usage on all sequences in schema public to authenticated;

create temporary table t_actor (label text primary key, uid uuid) on commit drop;
insert into t_actor (label, uid) values
  ('od',       'd0000000-0000-4000-8000-000000000001'),
  ('lead_cm',  'd0000000-0000-4000-8000-000000000002'),
  ('staff_cm', 'd0000000-0000-4000-8000-000000000003'),
  ('bd',       'd0000000-0000-4000-8000-000000000004'),
  ('finance',  'd0000000-0000-4000-8000-000000000005');
grant select on t_actor to authenticated;
insert into auth.users (id, email) select uid, label || '@uji-gv89.local' from t_actor;
insert into employees (id, full_name, division, rank, is_od, is_director, active) values
  ('d0000000-0000-4000-8000-000000000001','Uji OD',      'Marketing',        'staff',true, false,true),
  ('d0000000-0000-4000-8000-000000000002','Uji Lead CM', 'CreatorManagement','lead', false,false,true),
  ('d0000000-0000-4000-8000-000000000003','Uji Staff CM','CreatorManagement','staff',false,false,true),
  ('d0000000-0000-4000-8000-000000000004','Uji BD',      'BizDev',           'staff',false,false,true),
  ('d0000000-0000-4000-8000-000000000005','Uji Finance', 'Finance',          'staff',false,false,true);

insert into mcn_creators (id, name, status) values ('d1000000-0000-4000-8000-000000000001', 'Kreator Uji GV 0389', 'aktif');
insert into upload_batches (batch_id, source_type, period_start, period_end, status)
  values ('ingest:2026-11-01:uji0389', 'tiktok_video', '2026-11-01', '2026-11-07', 'processed');

-- ---- Mesin assertion (pola scripts/test_merchant_report.sql) -----------------
create temporary table t_result (ok boolean, label text) on commit drop;
grant insert on t_result to authenticated;

create function pg_temp.expect(p_actor text, p_expect boolean, p_label text, p_sql text,
                               p_need_rows boolean default false)
returns void language plpgsql as $fn$
declare
  v_uid uuid; v_ok boolean; v_rows bigint := 0; v_detail text := '';
begin
  select uid into v_uid from t_actor where label = p_actor;
  perform set_config('request.jwt.claim.sub', coalesce(v_uid::text, ''), true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
  if p_actor = 'anon' then set local role anon; else set local role authenticated; end if;
  begin
    execute p_sql;
    get diagnostics v_rows = ROW_COUNT;
    if p_need_rows and v_rows = 0 then v_ok := false; v_detail := '0 baris';
    else v_ok := true; end if;
  exception when others then
    v_ok := false; v_detail := sqlerrm;
  end;
  reset role;
  insert into t_result (ok, label)
    values (v_ok = p_expect, p_actor || ' · ' || p_label ||
            case when v_ok = p_expect then '' else '  → ' || coalesce(nullif(v_detail,''),'(diterima, seharusnya ditolak)') end);
end $fn$;

create function pg_temp.expect_bool(p_label text, p_actual boolean, p_expected boolean default true)
returns void language sql as $fn$
  insert into t_result (ok, label)
  values (p_actual is not distinct from p_expected,
          p_label || case when p_actual is not distinct from p_expected then '' else '  → dapat ' || coalesce(p_actual::text,'NULL') end)
$fn$;

-- ---- (a) Arti policy tetap -----------------------------------------------------------
create function pg_temp.ins(p_video text) returns text language sql as $fn$
  select format($q$insert into creator_video_gmv (creator_id, batch_id, video_id, period_start, period_end, sales_value)
                values ('d1000000-0000-4000-8000-000000000001', 'ingest:2026-11-01:uji0389', %L, '2026-11-01', '2026-11-07', 1000)$q$, p_video)
$fn$;
select pg_temp.expect('staff_cm', true,  'CM staff menulis video', pg_temp.ins('a1'));
select pg_temp.expect('lead_cm',  true,  'Lead CM menulis video', pg_temp.ins('a2'));
select pg_temp.expect('od',       true,  'OD menulis video', pg_temp.ins('a3'));
select pg_temp.expect('bd',       false, 'BizDev tidak bisa menulis', pg_temp.ins('a4'));
select pg_temp.expect('finance',  false, 'Finance tidak bisa menulis', pg_temp.ins('a5'));
select pg_temp.expect('staff_cm', true,  'CM staff membaca', 'select 1 from creator_video_gmv', true);
select pg_temp.expect('bd',       true,  'BizDev membaca', 'select 1 from creator_video_gmv', true);
select pg_temp.expect('finance',  false, 'Finance: kosong (RLS)', 'select 1 from creator_video_gmv', true);
select pg_temp.expect('anon',     false, 'anon ditolak', 'select 1 from creator_video_gmv');
select pg_temp.expect('bd',       false, 'BizDev tidak bisa menghapus',
  $q$delete from creator_video_gmv where video_id = 'a1'$q$, true);
select pg_temp.expect('staff_cm', true,  'CM staff menghapus',
  $q$delete from creator_video_gmv where video_id = 'a1'$q$, true);

-- ---- (b) Rencana query: InitPlan, bukan fungsi per baris ---------------------------
create function pg_temp.plan_of(p_sql text) returns text language plpgsql as $fn$
declare r record; t text := '';
begin
  perform set_config('request.jwt.claim.sub', 'd0000000-0000-4000-8000-000000000003', true);
  set local role authenticated;
  for r in execute 'explain (costs off) ' || p_sql loop t := t || r."QUERY PLAN" || E'\n'; end loop;
  reset role;
  return t;
end $fn$;
select pg_temp.expect_bool('select riwayat memakai InitPlan',
  pg_temp.plan_of('select creator_id from creator_video_gmv order by period_start desc, id limit 1000') like '%InitPlan%');
select pg_temp.expect_bool('select riwayat: filter tanpa is_od()/auth_division() per baris',
  pg_temp.plan_of('select creator_id from creator_video_gmv order by period_start desc, id limit 1000') !~ '(is_od|is_director|auth_division)\(\)');
select pg_temp.expect_bool('delete per minggu memakai InitPlan',
  pg_temp.plan_of($q$delete from creator_video_gmv where period_start = '2026-11-01'$q$) like '%InitPlan%');
select pg_temp.expect_bool('delete per minggu: filter tanpa fungsi per baris',
  pg_temp.plan_of($q$delete from creator_video_gmv where period_start = '2026-11-01'$q$) !~ '(is_od|is_director|auth_division)\(\)');

-- ---- (c) Volume besar + upload ulang minggu sama ------------------------------------
insert into mcn_creators (id, name, status)
  select ('e1000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'Kreator Volume ' || g, 'aktif'
  from generate_series(1, 300) g;
-- 60.000 baris (300 kreator × 200 video) di minggu 2026-11-01 — riwayat penuh (cap halaman).
create temporary table t_bulk on commit drop as
  select ('e1000000-0000-4000-8000-' || lpad((1 + g % 300)::text, 12, '0'))::uuid as creator_id,
         'bulk' || g as video_id
  from generate_series(1, 60000) g;
grant select on t_bulk to authenticated;
select pg_temp.expect('staff_cm', true, 'CM insert 60.000 baris (batch)',
  $q$insert into creator_video_gmv (creator_id, batch_id, video_id, period_start, period_end, sales_value, orders)
     select creator_id, 'ingest:2026-11-01:uji0389', video_id, '2026-11-01', '2026-11-07', 9999999999999.99, 1 from t_bulk$q$, true);
select pg_temp.expect('staff_cm', true, 'CM membaca halaman riwayat terdalam (offset 59.000)',
  'select creator_id from creator_video_gmv order by period_start desc, id offset 59000 limit 1000', true);
select pg_temp.expect('staff_cm', true, 'CM count seluruh riwayat',
  'select count(*) from creator_video_gmv', true);
-- Upload ulang minggu sama untuk 100 kreator pertama: delete per potongan lalu insert.
select pg_temp.expect('staff_cm', true, 'upload ulang: delete minggu sama (100 kreator)',
  $q$delete from creator_video_gmv where period_start = '2026-11-01'
     and creator_id in (select distinct creator_id from t_bulk order by creator_id limit 100)$q$, true);
select pg_temp.expect('staff_cm', true, 'upload ulang: insert ulang (100 kreator)',
  $q$insert into creator_video_gmv (creator_id, batch_id, video_id, period_start, period_end, sales_value)
     select creator_id, 'ingest:2026-11-01:uji0389', video_id, '2026-11-01', '2026-11-07', 5
     from t_bulk where creator_id in (select distinct creator_id from t_bulk order by creator_id limit 100)$q$, true);
select pg_temp.expect_bool('upload ulang: jumlah baris tetap 60.000 (idempoten)',
  (select count(*) = 60000 from creator_video_gmv where batch_id = 'ingest:2026-11-01:uji0389' and video_id like 'bulk%'));
select pg_temp.expect_bool('GMV maks numeric(15,2) tersimpan apa adanya',
  (select max(sales_value) = 9999999999999.99 from creator_video_gmv));
select pg_temp.expect('staff_cm', false, 'GMV ≥ 10 triliun tetap ditolak DB (dicegah di aplikasi)',
  $q$insert into creator_video_gmv (creator_id, batch_id, video_id, period_start, period_end, sales_value)
     values ('d1000000-0000-4000-8000-000000000001', 'ingest:2026-11-01:uji0389', 'ovf', '2026-11-01', '2026-11-07', 10000000000000)$q$);

-- ---- (d) Index -------------------------------------------------------------------
select pg_temp.expect_bool('index creator_video_gmv_period_id_idx ada',
  exists (select 1 from pg_indexes where indexname = 'creator_video_gmv_period_id_idx'));

-- ---- Laporan ----------------------------------------------------------------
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
