"use client";

// Kartu "Brand Dikecualikan dari GMV Video" (migrasi 0387). Daftarnya di DB
// (gmv_video_excluded_brands), bukan hard-code — Lead CM / management menambah (boleh
// banyak sekaligus, satu per baris) atau menghapus. Berlaku saat laporan dibaca, jadi
// langsung memengaruhi minggu lama juga. Aturan cocok: lib/mcn/gmv-video-exclusion.ts.

import { useActionState } from "react";
import { addExcludedBrands, removeExcludedBrand, type ActionResult } from "@/lib/actions/video-ingest";

type Brand = { id: string; brand_name: string; note: string | null; created_at: string };

function Msg({ state }: { state: ActionResult | null }) {
  if (!state) return null;
  return (
    <div className={state.ok ? "ok-msg" : "err"} style={{ whiteSpace: "pre-wrap" }}>
      {state.message}
    </div>
  );
}

function RemoveButton({ id, name }: { id: string; name: string }) {
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(removeExcludedBrand, null);
  return (
    <form
      action={action}
      onSubmit={(e) => {
        if (!confirm(`Hapus "${name}" dari daftar? GMV Video brand ini akan dihitung lagi.`)) e.preventDefault();
      }}
      style={{ display: "inline" }}
    >
      <input type="hidden" name="id" value={id} />
      <button type="submit" className="sm ghost2" disabled={pending}>
        {pending ? "…" : "Hapus"}
      </button>
      {state && !state.ok && <span className="err"> {state.message}</span>}
    </form>
  );
}

export function ExcludedBrandsCard({
  brands,
  matchCount,
  canManage,
}: {
  brands: Brand[];
  matchCount: Record<string, number>;
  canManage: boolean;
}) {
  const [state, action, pending] = useActionState<ActionResult | null, FormData>(addExcludedBrands, null);
  return (
    <div className="card">
      <h2>3. Brand Dikecualikan dari GMV Video ({brands.length})</h2>
      <p className="section-sub">
        Video yang nama lokasinya (Location name) memuat nama brand di bawah TIDAK dihitung di riwayat GMV Video dan
        Report Kreator Bulanan. Data videonya tetap tersimpan — menghapus brand dari daftar membuatnya dihitung lagi.
        {canManage ? "" : " Hanya Lead Creator Management / management yang bisa mengubah daftar."}
      </p>
      {brands.length === 0 ? (
        <p className="muted">Belum ada brand yang dikecualikan.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Brand</th>
                <th>Catatan</th>
                <th className="right">Baris video cocok (tampilan ini)</th>
                {canManage && <th>Aksi</th>}
              </tr>
            </thead>
            <tbody>
              {brands.map((b) => (
                <tr key={b.id}>
                  <td>{b.brand_name}</td>
                  <td className="muted">{b.note ?? "—"}</td>
                  <td className="right">{matchCount[b.brand_name] ?? 0}</td>
                  {canManage && (
                    <td>
                      <RemoveButton id={b.id} name={b.brand_name} />
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {canManage && (
        <form action={action} style={{ marginTop: 12 }}>
          <Msg state={state} />
          <label>Tambah brand (satu nama per baris — bisa tempel daftar sekaligus)</label>
          <textarea name="brands" rows={5} placeholder={"Sushi Yay\nKopi Kenangan"} required />
          <label>Catatan (opsional)</label>
          <input name="note" placeholder="mis. brand internal / bukan campaign MEAGO" />
          <button type="submit" disabled={pending}>
            {pending ? "Menyimpan…" : "Tambah ke Daftar"}
          </button>
        </form>
      )}
    </div>
  );
}
