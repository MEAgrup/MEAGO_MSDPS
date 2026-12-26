-- =============================================================================
-- Uji link kontrak SPK/MoU diisi BD, Finance cek & ACC (migrasi 0385)
-- =============================================================================
-- Membuktikan di DB sungguhan:
--   1. BD mengisi link di deal (set_deal_contract_url); URL tidak valid /
--      kosong DITOLAK; divisi tanpa wewenang deal (Finance) DITOLAK.
--   2. Begitu deal mendapat transaksi Finance (create_poi_finance mengisi
--      brand_deals.transaction_id), link tersalin ke transactions.contract_url.
--   3. BD mengganti link sebelum Finance ACC → link transaksi ikut berganti.
--   4. Finance memverifikasi pertama TANPA mengetik link → DITERIMA (link dari
--      BD), contract_checked_by/at tercatat.
--   5. Setelah ACC, BD mengganti link DITOLAK; Finance mengganti link →
--      dicerminkan balik ke brand_deals.
--
-- Cara pakai:
--   bash scripts/pg_test_reset.sh
--   psql -h /tmp -p 55432 -U postgres -d msdps_reset -f scripts/test_deal_contract_url.sql
-- Tanpa migrasi 0385 skrip ini GAGAL. Seluruh isinya satu transaksi, di-ROLLBACK.
-- =============================================================================
\set ON_ERROR_STOP on
begin;

grant usage on schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on function can_manage_bridge() to authenticated;

-- ---- Fixture -----------------------------------------------------------------
create temporary table t_actor (label text primary key, uid uuid) on commit drop;
insert into t_actor (label, uid) values
  ('finance', 'e1111111-1111-4111-8111-111111111111'),
  ('bd',      'e2222222-2222-4222-8222-222222222222');
insert into auth.users (id, email) select uid, label || '@uji.local' from t_actor;
insert into employees (id, full_name, division, rank, is_director) values
  ('e1111111-1111-4111-8111-111111111111', 'Finance uji', 'Finance', 'staff', false),
  ('e2222222-2222-4222-8222-222222222222', 'BD uji',      'BizDev',  'staff', false);

insert into merchants (id, nama_toko, kota, link_toko, kategori, gmv_baseline, target_gmv, payment_intent)
  values ('e7777777-7777-4777-8777-777777777777', 'UJI Merchant SPK', 'Bandung', '-', 'Dining', 0, 0, 'Lunas');
insert into transactions (id, merchant_id, payment_intent, total_agreed_value) values
  ('e9999999-9999-4999-8999-999999999999', 'e7777777-7777-4777-8777-777777777777', 'Lunas', 10000000);

-- kategori_poi NULL: blok validasi POI penuh tidak relevan untuk link kontrak
-- (lihat catatan serupa di scripts/test_bridge_auto.sql).
insert into brand_deals (id, brand_name, bentuk_kerjasama) values
  ('eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'UJI Deal SPK', 'Berbayar');

-- ---- Mesin assertion -----------------------------------------------------------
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

-- ---- 1. BD mengisi link di deal -------------------------------------------------
select pg_temp.check(e like '%link kontrak tidak valid%', 'BD: URL tidak valid DITOLAK', e)
from (select pg_temp.err_of('bd',
  $$select set_deal_contract_url('eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'drive.google.com/x')$$) e) x;

select pg_temp.check(e like '%data tidak lengkap%', 'BD: link kosong DITOLAK', e)
from (select pg_temp.err_of('bd',
  $$select set_deal_contract_url('eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '  ')$$) e) x;

select pg_temp.check(e like '%akses ditolak%', 'Finance memakai set_deal_contract_url DITOLAK', e)
from (select pg_temp.err_of('finance',
  $$select set_deal_contract_url('eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'https://mea.id/spk')$$) e) x;

select pg_temp.check(e is null, 'BD: link valid DITERIMA (tanpa approval Director)', e)
from (select pg_temp.err_of('bd',
  $$select set_deal_contract_url('eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ' https://drive.google.com/file/d/SPK-1/view ')$$) e) x;

select pg_temp.check(contract_url = 'https://drive.google.com/file/d/SPK-1/view',
  'link tersimpan di brand_deals (di-trim)', contract_url)
from brand_deals where id = 'eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

-- ---- 2. Transaksi Finance terbentuk → link tersalin -----------------------------
-- Sama persis dengan langkah terakhir create_poi_finance().
update brand_deals set transaction_id = 'e9999999-9999-4999-8999-999999999999'
 where id = 'eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

select pg_temp.check(contract_url = 'https://drive.google.com/file/d/SPK-1/view',
  'transaksi Finance otomatis membawa link dari BD', contract_url)
from transactions where id = 'e9999999-9999-4999-8999-999999999999';

-- ---- 3. BD mengganti link sebelum ACC → transaksi ikut -------------------------
select pg_temp.check(e is null, 'BD mengganti link sebelum ACC DITERIMA', e)
from (select pg_temp.err_of('bd',
  $$select set_deal_contract_url('eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'https://drive.google.com/file/d/SPK-2/view')$$) e) x;

select pg_temp.check(contract_url = 'https://drive.google.com/file/d/SPK-2/view',
  'link transaksi ikut berganti', contract_url)
from transactions where id = 'e9999999-9999-4999-8999-999999999999';

-- ---- 4. Finance ACC tanpa mengetik link ----------------------------------------
select pg_temp.check(e is null, 'Finance verifikasi pertama tanpa input link DITERIMA (link dari BD)', e)
from (select pg_temp.err_of('finance',
  $$select verify_payment('e9999999-9999-4999-8999-999999999999', 4000000, 'BKT-1')$$) e) x;

select pg_temp.check(contract_checked_by = 'e1111111-1111-4111-8111-111111111111'
                     and contract_checked_at is not null
                     and contract_url = 'https://drive.google.com/file/d/SPK-2/view',
  'contract_checked_by/at tercatat, link tetap', coalesce(contract_checked_by::text, 'null'))
from transactions where id = 'e9999999-9999-4999-8999-999999999999';

select pg_temp.check(e is null, 'cicilan kedua DITERIMA', e)
from (select pg_temp.err_of('finance',
  $$select verify_payment('e9999999-9999-4999-8999-999999999999', 1000000)$$) e) x;

-- ---- 5. Setelah ACC ----------------------------------------------------------------
select pg_temp.check(e like '%sudah diverifikasi Finance%', 'BD mengganti link SETELAH ACC DITOLAK', e)
from (select pg_temp.err_of('bd',
  $$select set_deal_contract_url('eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'https://drive.google.com/file/d/SPK-3/view')$$) e) x;

select pg_temp.check(e is null, 'Finance mengganti link setelah ACC DITERIMA', e)
from (select pg_temp.err_of('finance',
  $$select set_transaction_contract_url('e9999999-9999-4999-8999-999999999999',
      'https://drive.google.com/file/d/SPK-REV/view')$$) e) x;

select pg_temp.check(d.contract_url = 'https://drive.google.com/file/d/SPK-REV/view'
                     and t.contract_url = d.contract_url,
  'link Finance dicerminkan ke brand_deals', d.contract_url)
from brand_deals d join transactions t on t.id = d.transaction_id
where d.id = 'eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

-- Sebagai superuser (lewat RLS director-only) — yang diuji CHECK-nya.
do $$
declare v_err text;
begin
  begin
    update brand_deals set contract_url = 'javascript:alert(1)'
     where id = 'eaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  exception when check_violation then
    v_err := sqlerrm;
  end;
  perform pg_temp.check(v_err like '%brand_deals_contract_url_valid%',
    'UPDATE langsung brand_deals.contract_url tidak valid DITOLAK (CHECK)', v_err);
end $$;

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
