-- 0386: hapus 8 lead tertentu + rapikan duplikasi "Jenis Usaha".
-- Idempotent: aman dijalankan ulang.

-- 1) Hapus lead (prospek terkait dihapus dulu karena FK tanpa cascade).
--    Bila ada prospek yang sudah jadi merchant (FK lain), statement gagal
--    dan seluruh migrasi di-rollback — tidak ada data setengah terhapus.
delete from prospect_attempts
 where parent_lead_id in (select id from leads where code in (
   'LEAD-202610-0001','LEAD-202611-0008','LEAD-202611-0011','LEAD-202611-0003',
   'LEAD-202609-0612','LEAD-202611-0005','LEAD-202609-0802','LEAD-202610-0005'));

delete from leads where code in (
  'LEAD-202610-0001','LEAD-202611-0008','LEAD-202611-0011','LEAD-202611-0003',
  'LEAD-202609-0612','LEAD-202611-0005','LEAD-202609-0802','LEAD-202610-0005');

-- 2) Seragamkan nama jenis usaha.
create temp table _bt_map (old_label text primary key, new_label text not null) on commit drop;
insert into _bt_map values
  ('Bakery / Pastry',      'Bakery & Pastry'),
  ('Café',                 'Cafe'),
  ('Coffee',               'Cafe'),
  ('Coffee Shop',          'Cafe'),
  ('Local Food / Warung',  'Local Food'),
  ('Amusement Center',     'Amusement Park'),
  ('Spa / Wellnes',        'Spa / Wellness');

update leads l set business_type = m.new_label
  from _bt_map m where l.business_type = m.old_label;

-- Opsi dropdown: tambahkan nama baru (kategori mengikuti opsi lama), buang yang lama.
insert into lead_business_types (brand_category, label)
select distinct t.brand_category, m.new_label
  from lead_business_types t join _bt_map m on m.old_label = t.label
on conflict (brand_category, label) do nothing;

delete from lead_business_types where label in (select old_label from _bt_map);
