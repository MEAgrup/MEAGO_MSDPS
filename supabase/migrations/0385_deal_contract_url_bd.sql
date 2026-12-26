-- =============================================================================
-- MSDPS · M5 Finance × Merchant Deals · migrasi 0385 — link kontrak SPK/MoU
-- diisi BD saat mengajukan transaksi; Finance tinggal cek & ACC
-- =============================================================================
-- Arahan pemilik (Yohan, 12 Nov 2026): di 0378 Finance yang harus menempelkan
-- link kontrak SPK/MoU di Antrian Verifikasi. Padahal yang memegang kontrak
-- adalah BD yang menutup deal. Sekarang:
--
--   * brand_deals.contract_url (BARU) — diisi BD di form "Daftarkan
--     Transaksi" (wajib untuk deal Berbayar, divalidasi di server action),
--     atau sesudahnya lewat set_deal_contract_url() selama Finance belum
--     memverifikasi pembayaran pertama.
--   * Trigger brand_deals_sync_contract_url menyalin link itu ke
--     transactions.contract_url begitu deal punya transaksi Finance (termasuk
--     saat create_poi_finance() mengisi brand_deals.transaction_id) — HANYA
--     selama transaksinya belum diverifikasi (amount_verified = 0). Setelah
--     Finance ACC, link transaksi dikunci dari sisi BD; Finance tetap bisa
--     menggantinya (set_transaction_contract_url) dan perubahan itu dicerminkan
--     balik ke brand_deals.
--   * transactions.contract_checked_by / contract_checked_at (BARU) — jejak
--     siapa di Finance yang mengecek link & meng-ACC, diisi verify_payment()
--     pada verifikasi PERTAMA.
--
-- Aturan 0378 tetap: verify_payment() menolak verifikasi pertama tanpa link.
-- Bedanya, link itu sekarang biasanya sudah ada dari BD; kolom input link di
-- Finance hanya muncul sebagai jalan cadangan untuk transaksi lama/manual
-- yang belum punya link.
--
-- Tidak ada backfill brand_deals dari transactions: halaman /deals membaca
-- link transaksi bila ada, jadi tidak perlu menyentuh (dan memicu trigger
-- validasi/audit) baris deal lama.
-- =============================================================================

-- ---- Kolom -------------------------------------------------------------------
alter table brand_deals add column contract_url text;
alter table brand_deals add constraint brand_deals_contract_url_valid
  check (contract_url is null or is_valid_contract_url(contract_url));

comment on column brand_deals.contract_url is
  'Link kontrak SPK/MoU yang ditandatangani merchant, diisi BD (0385). Disalin ke transactions.contract_url selama pembayaran belum diverifikasi Finance.';

alter table transactions add column contract_checked_by uuid references employees(id);
alter table transactions add column contract_checked_at timestamptz;

comment on column transactions.contract_checked_by is
  'Finance/Director yang mengecek link kontrak & meng-ACC pada verifikasi pembayaran pertama (0385).';

-- ---- Sinkron brand_deals → transactions --------------------------------------
create or replace function brand_deals_sync_contract_url()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.transaction_id is null or new.contract_url is null then
    return null;
  end if;
  if tg_op = 'UPDATE'
     and new.contract_url is not distinct from old.contract_url
     and new.transaction_id is not distinct from old.transaction_id then
    return null;
  end if;
  update transactions
     set contract_url = new.contract_url
   where id = new.transaction_id
     and amount_verified = 0
     and contract_url is distinct from new.contract_url;
  return null;
end $$;

revoke execute on function brand_deals_sync_contract_url() from public, anon, authenticated;

create trigger trg_brand_deals_sync_contract_url
  after insert or update of contract_url, transaction_id on brand_deals
  for each row execute function brand_deals_sync_contract_url();

-- ---- set_deal_contract_url(): BD mengisi/mengganti link sebelum Finance ACC ---
-- Sengaja TIDAK lewat antrian approval Director (deal_change_requests, 0349):
-- link kontrak adalah dokumen pendukung, bukan data komersial deal, dan
-- Finance tetap menjadi pemeriksa akhirnya. Wewenang = can_manage_bridge()
-- (sama dengan siapa yang boleh mendaftarkan deal).
create function set_deal_contract_url(
  p_deal_id      uuid,
  p_contract_url text
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_url  text := nullif(btrim(p_contract_url), '');
  v_deal brand_deals%rowtype;
  v_verified numeric;
begin
  if not can_manage_bridge() then
    raise exception '[akses ditolak]' using errcode = 'insufficient_privilege';
  end if;
  if v_url is null then
    raise exception '[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]'
      using errcode = 'check_violation';
  end if;
  if not is_valid_contract_url(v_url) then
    raise exception '[link kontrak tidak valid]' using errcode = 'check_violation';
  end if;

  select * into v_deal from brand_deals where id = p_deal_id;
  if not found then
    raise exception '[deal tidak ditemukan]' using errcode = 'no_data_found';
  end if;

  if v_deal.transaction_id is not null then
    select amount_verified into v_verified from transactions where id = v_deal.transaction_id;
    if coalesce(v_verified, 0) > 0 then
      raise exception '[pembayaran sudah diverifikasi Finance — minta Finance mengganti link kontrak]'
        using errcode = 'check_violation';
    end if;
  end if;

  update brand_deals set contract_url = v_url where id = p_deal_id;
end $$;

comment on function set_deal_contract_url(uuid, text) is
  'BD/CM mengisi link kontrak SPK/MoU deal (0385); ditolak bila pembayaran sudah diverifikasi Finance.';

revoke execute on function set_deal_contract_url(uuid, text) from public, anon;
grant  execute on function set_deal_contract_url(uuid, text) to authenticated;

-- ---- verify_payment(): catat siapa yang cek & ACC link kontrak ----------------
-- Signature SAMA dengan 0378 (4 argumen) → create or replace aman. Selain
-- kolom contract_checked_*, isi fungsi identik dengan 0378, plus link yang
-- diisi Finance (jalan cadangan) dicerminkan ke brand_deals.
create or replace function verify_payment(
  p_transaction_id uuid,
  p_amount         numeric,
  p_proof          text default null,
  p_contract_url   text default null
) returns transaction_status
language plpgsql security definer set search_path = public as $$
declare
  v_trx transactions%rowtype;
  v_url text := nullif(btrim(p_contract_url), '');
  v_new_verified numeric;
  v_new_status transaction_status;
  v_first boolean;
begin
  if not (auth_division() = 'Finance' or is_director()) then
    raise exception '[hanya Finance yang dapat memverifikasi pembayaran]' using errcode='insufficient_privilege';
  end if;
  select * into v_trx from transactions where id = p_transaction_id;
  if not found then raise exception '[transaksi tidak ditemukan]'; end if;

  if v_url is not null and not is_valid_contract_url(v_url) then
    raise exception '[link kontrak tidak valid]' using errcode='check_violation';
  end if;
  v_first := v_trx.amount_verified = 0;
  if v_first and coalesce(v_url, v_trx.contract_url) is null then
    raise exception '[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]'
      using errcode='check_violation';
  end if;

  v_new_verified := v_trx.amount_verified + p_amount;
  if v_new_verified > v_trx.total_agreed_value then
    raise exception '[jumlah melebihi total transaksi, periksa kembali]' using errcode='check_violation';
  end if;

  if v_new_verified >= v_trx.total_agreed_value then
    v_new_status := '[Lunas]';
  elsif v_new_verified > 0 then
    v_new_status := '[Terverifikasi - Sebagian]';
  else
    v_new_status := v_trx.status;
  end if;

  update transactions
     set amount_verified = v_new_verified,
         status = v_new_status,
         contract_attachment = coalesce(p_proof, contract_attachment),
         contract_url = coalesce(v_url, contract_url),
         contract_checked_by = case when v_first then auth_emp_id() else contract_checked_by end,
         contract_checked_at = case when v_first then now() else contract_checked_at end,
         released_to_account_at = coalesce(released_to_account_at,
           case when v_new_status in ('[Terverifikasi - Sebagian]','[Lunas]') then now() end)
   where id = p_transaction_id;

  if v_url is not null then
    update brand_deals set contract_url = v_url
     where transaction_id = p_transaction_id
       and contract_url is distinct from v_url;
  end if;

  return v_new_status;
end $$;

revoke execute on function verify_payment(uuid, numeric, text, text) from public, anon;
grant  execute on function verify_payment(uuid, numeric, text, text) to authenticated;

-- ---- set_transaction_contract_url(): cerminkan ke brand_deals -----------------
create or replace function set_transaction_contract_url(
  p_transaction_id uuid,
  p_contract_url   text
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_url text := nullif(btrim(p_contract_url), '');
begin
  if not (auth_division() = 'Finance' or is_director()) then
    raise exception '[hanya Finance yang dapat mengubah link kontrak]' using errcode='insufficient_privilege';
  end if;
  if v_url is null then
    raise exception '[data tidak lengkap, silahkan lengkapi semua pertanyaan wajib!]'
      using errcode='check_violation';
  end if;
  if not is_valid_contract_url(v_url) then
    raise exception '[link kontrak tidak valid]' using errcode='check_violation';
  end if;
  update transactions set contract_url = v_url where id = p_transaction_id;
  if not found then raise exception '[transaksi tidak ditemukan]'; end if;

  update brand_deals set contract_url = v_url
   where transaction_id = p_transaction_id
     and contract_url is distinct from v_url;
end $$;

revoke execute on function set_transaction_contract_url(uuid, text) from public, anon;
grant  execute on function set_transaction_contract_url(uuid, text) to authenticated;
