-- =============================================================================
-- MSDPS · MCN · migrasi 0387 — GMV Video Mingguan: upload via Storage, kategori,
-- dan daftar brand yang dikecualikan
-- =============================================================================
-- Laporan Rizal (CM Lead) 14 Nov 2026, sesudah PR #62:
--   1. Export TikTok GO nyata (34 kolom, > 2 MB) gagal "unexpected response from
--      server" — file lewat body server action (batas 2 MB). File kini diunggah
--      browser langsung ke bucket privat `gmv-video-uploads` (signed upload URL, pola
--      0381 merchant-report-uploads); server membaca lalu MENGHAPUSnya (drop-raw).
--   2. Kategori upload All / Dining / Accommodation / TTD → creator_video_gmv.category
--      (dari kolom Industry export; NULL = tidak diketahui / data lama).
--   3. Brand yang dikecualikan dari perhitungan GMV Video, bisa diedit di aplikasi →
--      tabel gmv_video_excluded_brands. Diterapkan saat laporan DIBACA (dicocokkan ke
--      location_name), jadi baris video tetap tersimpan dan perubahan daftar langsung
--      berlaku juga untuk minggu lama.
--
-- Grain creator_video_gmv berubah dari (kreator, video, minggu) menjadi
-- (kreator, video, minggu, outlet): satu post TikTok GO bisa menandai beberapa outlet
-- (bisa beda brand/kategori). Baris lama (location_id NULL) tetap unik seperti dulu
-- lewat coalesce(location_id, ''). Pembaca menjumlahkan baris per video.
--
-- Aditif & aman diulang. Tidak menyentuh data yang ada.
-- =============================================================================

-- ---- 1. Bucket upload mentah --------------------------------------------------
-- Tanpa policy storage.objects — semua akses lewat service-role di server action
-- (signed upload URL + download + remove), sama dengan 0381.
insert into storage.buckets (id, name, public) values ('gmv-video-uploads', 'gmv-video-uploads', false)
on conflict (id) do nothing;

-- ---- 2. creator_video_gmv: kategori + outlet ----------------------------------
alter table creator_video_gmv
  add column if not exists category      text,
  add column if not exists location_id   text,
  add column if not exists location_name text;

do $c$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.creator_video_gmv'::regclass and conname = 'creator_video_gmv_category_check'
  ) then
    alter table creator_video_gmv
      add constraint creator_video_gmv_category_check
      check (category is null or category in ('dining','accommodation','ttd'));
  end if;
end $c$;

comment on column creator_video_gmv.category is
  'Kategori outlet (dining/accommodation/ttd) dari kolom Industry export TikTok GO atau pilihan upload. NULL = tidak diketahui. (0387)';
comment on column creator_video_gmv.location_id is
  'Location ID (outlet TikTok GO). NULL untuk data lama / Template Baku tanpa lokasi. (0387)';
comment on column creator_video_gmv.location_name is
  'Location name — dicocokkan ke gmv_video_excluded_brands saat laporan dibaca. (0387)';

-- Unique lama (creator_id, video_id, period_start) → tambah outlet.
alter table creator_video_gmv
  drop constraint if exists creator_video_gmv_creator_id_video_id_period_start_key;
create unique index if not exists creator_video_gmv_video_location_uniq
  on creator_video_gmv (creator_id, video_id, period_start, (coalesce(location_id, '')));
create index if not exists creator_video_gmv_period_category_idx
  on creator_video_gmv (period_start, category);

-- ---- 3. Daftar brand yang dikecualikan ----------------------------------------
create table if not exists gmv_video_excluded_brands (
  id          uuid primary key default gen_random_uuid(),
  brand_name  text not null check (length(btrim(brand_name)) between 1 and 100),
  -- Kunci pencocokan = lib/mcn/gmv-video-exclusion.ts brandKey(): huruf kecil, a–z0–9.
  brand_key   text generated always as (lower(regexp_replace(brand_name, '[^A-Za-z0-9]', '', 'g'))) stored,
  note        text,
  created_by  uuid references employees (id) on delete set null,
  created_at  timestamptz not null default now(),
  constraint gmv_video_excluded_brands_key_len check (length(brand_key) >= 3)
);
create unique index if not exists gmv_video_excluded_brands_key_uniq on gmv_video_excluded_brands (brand_key);

comment on table gmv_video_excluded_brands is
  'Brand yang dikecualikan dari perhitungan GMV Video (/meago/gmv-video & Report Kreator Bulanan). Cocok bila location_name memuat brand_key. Diedit Lead CM / management. (0387)';

alter table gmv_video_excluded_brands enable row level security;
-- Baca: semua yang bisa membuka /meago/gmv-video.
drop policy if exists gveb_select on gmv_video_excluded_brands;
create policy gveb_select on gmv_video_excluded_brands for select to authenticated
  using (is_od() or is_director() or auth_division() in ('CreatorManagement','BizDev','Acquisition','KOL'));
-- Ubah: Lead Creator Management + management (pola canAssignOwner di /meago/creators).
drop policy if exists gveb_insert on gmv_video_excluded_brands;
create policy gveb_insert on gmv_video_excluded_brands for insert to authenticated
  with check (is_od() or is_director() or (auth_division() = 'CreatorManagement' and is_lead()));
drop policy if exists gveb_delete on gmv_video_excluded_brands;
create policy gveb_delete on gmv_video_excluded_brands for delete to authenticated
  using (is_od() or is_director() or (auth_division() = 'CreatorManagement' and is_lead()));
-- Sengaja tanpa UPDATE: ganti nama = hapus + tambah.
