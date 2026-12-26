"use client";

import { useMemo, useState } from "react";

/** One HRIS employee in the picker. `taken` = already has an MSDPS account. */
export type HrisPickerOption = {
  jarvisId: string;
  name: string;
  email: string;
  department: string | null;
  division: string | null;
  taken: boolean;
};

// HrisPicker — pengganti input Nama + Email (Modul 3, 2026-12-15). Karyawan
// dipilih dari daftar AKTIF HRIS (Jarvis), dicari per nama, dengan departemen
// & divisi supaya nama mirip tidak tertukar. Yang sudah punya akun tampil tapi
// tidak bisa dipilih. Mengirim `jarvis_id` saja; server membaca ulang dari HRIS.
export function HrisPicker({
  options,
  loadError,
  resetKey,
}: {
  options: HrisPickerOption[];
  loadError: string | null;
  /** Berubah setelah simpan sukses → pilihan dikosongkan. */
  resetKey?: unknown;
}) {
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<HrisPickerOption | null>(null);
  const [open, setOpen] = useState(false);
  const [lastReset, setLastReset] = useState(resetKey);
  if (resetKey !== lastReset) {
    setLastReset(resetKey);
    setPicked(null);
    setQuery("");
  }

  const matches = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = words.length
      ? options.filter((o) => words.every((w) => o.name.toLowerCase().includes(w)))
      : options;
    return list.slice(0, 50);
  }, [options, query]);

  return (
    <div style={{ position: "relative" }}>
      <label>Karyawan (dari HRIS) *</label>
      <input type="hidden" name="jarvis_id" value={picked?.jarvisId ?? ""} />
      {loadError && <div className="err" style={{ marginBottom: 8 }}>{loadError}</div>}
      {picked ? (
        <div
          style={{
            display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8,
            border: "1px solid var(--border, #e2e8f0)", borderRadius: 8, padding: "8px 10px",
          }}
        >
          <span>
            <strong>{picked.name}</strong>{" "}
            <span style={{ color: "var(--muted)", fontSize: 13 }}>
              · {picked.department ?? "—"} / {picked.division ?? "—"} · {picked.email}
            </span>
          </span>
          <button type="button" className="btn-ghost sm" onClick={() => { setPicked(null); setOpen(true); }}>
            Ganti
          </button>
        </div>
      ) : (
        <input
          type="search"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          placeholder="Ketik nama karyawan…"
          disabled={!!loadError}
          autoComplete="off"
        />
      )}
      {open && !picked && !loadError && (
        <div
          role="listbox"
          style={{
            position: "absolute", zIndex: 20, left: 0, right: 0, maxHeight: 280, overflowY: "auto",
            background: "var(--card, #fff)", border: "1px solid var(--border, #e2e8f0)",
            borderRadius: 8, boxShadow: "0 8px 24px rgba(0,0,0,.08)",
          }}
        >
          {matches.length === 0 && (
            <div style={{ padding: "8px 10px", color: "var(--muted)", fontSize: 13 }}>Tidak ada nama yang cocok.</div>
          )}
          {matches.map((o) => (
            <button
              key={o.jarvisId}
              type="button"
              role="option"
              aria-selected={false}
              disabled={o.taken}
              onClick={() => { setPicked(o); setOpen(false); }}
              style={{
                display: "block", width: "100%", textAlign: "left", padding: "8px 10px",
                background: "none", border: "none", borderBottom: "1px solid var(--border, #f1f5f9)",
                cursor: o.taken ? "not-allowed" : "pointer", opacity: o.taken ? 0.5 : 1,
                color: "inherit", font: "inherit",
              }}
            >
              <strong>{o.name}</strong>
              {o.taken && <span className="badge gray" style={{ marginLeft: 6 }}>sudah punya akun</span>}
              <span style={{ display: "block", color: "var(--muted)", fontSize: 12 }}>
                {o.department ?? "—"} / {o.division ?? "—"}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
