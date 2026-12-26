-- 0388: bucket Storage untuk Import Leads massal (tab Leads & Prospek → "Import Excel").
--
-- File Excel/CSV diunggah browser LANGSUNG ke bucket ini lewat signed upload URL
-- (dibuat server action lib/actions/lead-import.ts setelah cek wewenang), jadi
-- tidak terkena batas body server action 2 MB. Server membaca file untuk preview,
-- lalu menghapusnya setelah konfirmasi/batal (upload yang ditinggal >1 jam
-- dibersihkan saat user yang sama mengunggah lagi).
--
-- Bucket PRIVAT tanpa policy storage.objects (pola sama dengan
-- merchant-report-uploads, 0381): hanya service-role yang bisa membaca/menulis;
-- user hanya bisa mengunggah lewat signed URL ke path miliknya sendiri.
--
-- Tidak ada perubahan tabel / RLS leads: INSERT lead hasil import memakai
-- client ber-RLS milik user, sehingga leads_insert (0101) + trigger
-- leads_validate (0370) berlaku sama persis dengan "Daftar Lead" manual.
--
-- Idempoten.

insert into storage.buckets (id, name, public, file_size_limit)
values ('lead-imports', 'lead-imports', false, 10485760)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit;
