-- =============================================================================
-- Uji migrasi 0387 — GMV Video: Storage, kategori, brand dikecualikan
-- =============================================================================
-- Yang dikunci:
--   (a) gmv_video_excluded_brands: Lead CM & OD boleh tambah/hapus; CM staff & BizDev
--       hanya baca; Finance tidak melihat apa pun; anon ditolak;
--   (b) brand_key (generated) unik: "Sushi Yay!" dan "sushi yay" dianggap sama; nama
--       < 3 huruf/angka ditolak;
--   (c) creator_video_gmv: satu video boleh punya beberapa baris per minggu (beda
--       outlet), tapi (kreator, video, minggu, outlet) tetap unik — termasuk baris lama
--       tanpa outlet (location_id NULL);
--   (d) category hanya dining/accommodation/ttd/NULL;
--   (e) bucket gmv-video-uploads privat.
--
-- Pakai (lokal):
--   bash scripts/pg_test_reset.sh
--   psql -h /tmp -p 55432 -U postgres -d msdps_reset -v ON_ERROR_STOP=1 -f scripts/test_gmv_video_0387.sql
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
insert into auth.users (id, email) select uid, label || '@uji-gv.local' from t_actor;
insert into employees (id, full_name, division, rank, is_od, is_director, active) values
  ('d0000000-0000-4000-8000-000000000001','Uji OD',      'Marketing',        'staff',true, false,true),
  ('d0000000-0000-4000-8000-000000000002','Uji Lead CM', 'CreatorManagement','lead', false,false,true),
  ('d0000000-0000-4000-8000-000000000003','Uji Staff CM','CreatorManagement','staff',false,false,true),
  ('d0000000-0000-4000-8000-000000000004','Uji BD',      'BizDev',           'staff',false,false,true),
  ('d0000000-0000-4000-8000-000000000005','Uji Finance', 'Finance',          'staff',false,false,true);

insert into mcn_creators (id, name, status) values ('d1000000-0000-4000-8000-000000000001', 'Kreator Uji GV', 'aktif');
insert into upload_batches (batch_id, source_type, period_start, period_end, status)
  values ('ingest:2026-11-01:uji0387', 'tiktok_video', '2026-11-01', '2026-11-07', 'processed');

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

-- ---- (a)(b) Daftar brand ---------------------------------------------------------
select pg_temp.expect('lead_cm', true, 'Lead CM tambah brand',
  $q$insert into gmv_video_excluded_brands (brand_name) values ('Sushi Yay!')$q$, true);
select pg_temp.expect('od', true, 'OD tambah brand',
  $q$insert into gmv_video_excluded_brands (brand_name) values ('Kopi Kenangan')$q$, true);
select pg_temp.expect('staff_cm', false, 'CM staff tidak bisa tambah',
  $q$insert into gmv_video_excluded_brands (brand_name) values ('Brand Staff')$q$);
select pg_temp.expect('bd', false, 'BizDev tidak bisa tambah',
  $q$insert into gmv_video_excluded_brands (brand_name) values ('Brand BD')$q$);
select pg_temp.expect('lead_cm', false, 'duplikat beda kapital/tanda baca ditolak (brand_key unik)',
  $q$insert into gmv_video_excluded_brands (brand_name) values ('sushi yay')$q$);
select pg_temp.expect('lead_cm', false, 'nama < 3 huruf/angka ditolak',
  $q$insert into gmv_video_excluded_brands (brand_name) values ('A!')$q$);
select pg_temp.expect_bool('brand_key dinormalisasi',
  (select brand_key = 'sushiyay' from gmv_video_excluded_brands where brand_name = 'Sushi Yay!'));
select pg_temp.expect('staff_cm', true, 'CM staff bisa membaca daftar', 'select 1 from gmv_video_excluded_brands', true);
select pg_temp.expect('bd', true, 'BizDev bisa membaca daftar', 'select 1 from gmv_video_excluded_brands', true);
select pg_temp.expect('finance', false, 'Finance: daftar kosong (RLS)', 'select 1 from gmv_video_excluded_brands', true);
select pg_temp.expect('anon', false, 'anon ditolak', 'select 1 from gmv_video_excluded_brands');
select pg_temp.expect('staff_cm', false, 'CM staff tidak bisa menghapus',
  $q$delete from gmv_video_excluded_brands where brand_name = 'Kopi Kenangan'$q$, true);
select pg_temp.expect('lead_cm', true, 'Lead CM menghapus brand',
  $q$delete from gmv_video_excluded_brands where brand_name = 'Kopi Kenangan'$q$, true);

-- ---- (c)(d) creator_video_gmv per outlet + kategori ------------------------------
create function pg_temp.ins(p_video text, p_loc text, p_cat text) returns text language sql as $fn$
  select format($q$insert into creator_video_gmv (creator_id, batch_id, video_id, period_start, period_end,
                  sales_value, category, location_id, location_name)
                values ('d1000000-0000-4000-8000-000000000001', 'ingest:2026-11-01:uji0387', %L, '2026-11-01',
                  '2026-11-07', 1000, %L, %L, 'Outlet ' || coalesce(%L, '-'))$q$, p_video, p_cat, p_loc, p_loc)
$fn$;
select pg_temp.expect('staff_cm', true, 'video v1 outlet 1 (dining)', pg_temp.ins('v1', '4220001', 'dining'));
select pg_temp.expect('staff_cm', true, 'video v1 outlet 2 (accommodation) — baris kedua sah', pg_temp.ins('v1', '4220002', 'accommodation'));
select pg_temp.expect('staff_cm', false, 'video v1 outlet 1 lagi — duplikat ditolak', pg_temp.ins('v1', '4220001', 'dining'));
select pg_temp.expect('staff_cm', true, 'video lama tanpa outlet', pg_temp.ins('v2', null, null));
select pg_temp.expect('staff_cm', false, 'video lama tanpa outlet dua kali — ditolak', pg_temp.ins('v2', null, null));
select pg_temp.expect('staff_cm', false, 'kategori asing (live) ditolak', pg_temp.ins('v3', '4220003', 'live'));
select pg_temp.expect('bd', false, 'BizDev tidak bisa menulis video', pg_temp.ins('v4', '4220004', 'ttd'));
select pg_temp.expect_bool('3 baris tersimpan',
  (select count(*) = 3 from creator_video_gmv where creator_id = 'd1000000-0000-4000-8000-000000000001'));

-- ---- (e) Bucket ----------------------------------------------------------------
select pg_temp.expect_bool('bucket gmv-video-uploads ada & privat',
  (select not public from storage.buckets where id = 'gmv-video-uploads'));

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
