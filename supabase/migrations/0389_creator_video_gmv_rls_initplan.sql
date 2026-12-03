-- =============================================================================
-- MSDPS · MCN · Migration 0389 — GMV Video: RLS sekali per query + index riwayat
-- =============================================================================
-- Kenapa ada: laporan Rizal (CM Lead) 1 Des 2026 — upload GMV Video Mingguan dari
-- export asli TikTok GO gagal "canceling statement due to statement timeout", dan
-- sesudah upload (jalur Tempel) halaman /meago/gmv-video (Riwayat Mingguan) ikut
-- timeout.
--
-- Akar masalah sama dengan 0384 (Laporan Merchant): policy 0317 `cvg_*` memakai
-- `is_od() or is_director() or auth_division() ...` — fungsi SECURITY DEFINER yang
-- tidak bisa di-inline, jadi dievaluasi PER BARIS (3 lookup employees per baris).
-- Biayanya ikut membesar dengan isi tabel: halaman riwayat membaca s/d 60.000 baris
-- (per halaman 1.000, ORDER BY period_start desc, id) dan tiap halaman harus menyaring
-- + mengurutkan SELURUH tabel lewat RLS per baris; delete/insert per potongan saat
-- ingest export besar juga membayar RLS per baris.
--
-- Perbaikan:
--   1. Bungkus jadi `(select fungsi())` → Postgres menghitung SEKALI per query
--      (initPlan, pola resmi Supabase & 0384). Arti policy TIDAK berubah (fungsinya
--      tidak bergantung pada baris).
--   2. Index (period_start desc, id) sesuai urutan query riwayat — halaman bisa dibaca
--      lewat index tanpa sort seluruh tabel tiap halaman.
--
-- Aditif, idempoten, tidak menyentuh data. Belum di-apply ke production.
-- =============================================================================

drop policy if exists cvg_select on creator_video_gmv;
create policy cvg_select on creator_video_gmv for select to authenticated
  using ((select is_od()) or (select is_director())
         or (select auth_division()) in ('CreatorManagement','BizDev','Acquisition'));

drop policy if exists cvg_insert on creator_video_gmv;
create policy cvg_insert on creator_video_gmv for insert to authenticated
  with check ((select is_od()) or (select is_director()) or (select auth_division()) = 'CreatorManagement');

drop policy if exists cvg_delete on creator_video_gmv;
create policy cvg_delete on creator_video_gmv for delete to authenticated
  using ((select is_od()) or (select is_director()) or (select auth_division()) = 'CreatorManagement');

create index if not exists creator_video_gmv_period_id_idx
  on creator_video_gmv (period_start desc, id);
