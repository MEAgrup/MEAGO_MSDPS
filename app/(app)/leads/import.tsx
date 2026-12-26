"use client";

// Modal "Import Excel" — import Leads massal. Langkah:
//   1. Unduh template (dibuat di browser, daftar BD & jenis usaha terkini).
//   2. Pilih file → diunggah LANGSUNG ke Storage (signed URL, bukan body server
//      action 2 MB) → server membaca & memvalidasi → preview.
//   3. Preview: baris valid + error per baris (wajib kosong, jenis usaha salah,
//      duplikat nomor/brand terhadap Pool Lead & di dalam file).
//   4. Konfirmasi → server memvalidasi ulang lalu insert baris valid saja.

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  cancelLeadImport,
  confirmLeadImport,
  createLeadImportUploadUrl,
  previewLeadImport,
  type LeadImportPreview,
} from "@/lib/actions/lead-import";
import { LEAD_IMPORT_BUCKET, LEAD_IMPORT_MAX_BYTES, LEAD_IMPORT_MAX_ROWS, checkLeadImportFile } from "@/lib/leads/import";
import { downloadLeadImportTemplate } from "@/lib/leads/import-template";
import type { BdOption, BusinessTypeOptions } from "./intake-fields";

type Preview = Extract<LeadImportPreview, { ok: true }>;
const PAGE = 50;

export function ImportLeadsModal({
  bdOptions,
  businessTypeOptions,
}: {
  bdOptions: BdOption[];
  businessTypeOptions: BusinessTypeOptions;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<{ path: string; name: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [page, setPage] = useState(1);
  const [pending, start] = useTransition();

  const shown = useMemo(
    () => (preview ? (onlyErrors ? preview.rows.filter((r) => r.errors.length) : preview.rows) : []),
    [preview, onlyErrors]
  );
  const pageCount = Math.max(1, Math.ceil(shown.length / PAGE));
  const clamped = Math.min(page, pageCount);

  function reset() {
    setFile(null);
    setPreview(null);
    setOnlyErrors(false);
    setPage(1);
    setStep(null);
  }

  function close() {
    if (pending) return;
    if (file) void cancelLeadImport(file.path);
    reset();
    setMsg(null);
    setOpen(false);
  }

  function upload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget).get("file");
    if (!(f instanceof File) || f.size === 0) return setMsg({ ok: false, text: "Pilih file Excel/CSV." });
    const err = checkLeadImportFile(f.name, f.size);
    if (err) return setMsg({ ok: false, text: err });
    setMsg(null);
    start(async () => {
      setStep("Menyiapkan upload…");
      const url = await createLeadImportUploadUrl(f.name, f.size);
      if (!url.ok) {
        setStep(null);
        return setMsg({ ok: false, text: url.message });
      }
      setStep(`Mengunggah ${(f.size / 1024 / 1024).toFixed(1)} MB…`);
      const up = await createClient().storage.from(LEAD_IMPORT_BUCKET).uploadToSignedUrl(url.path, url.token, f);
      if (up.error) {
        setStep(null);
        return setMsg({ ok: false, text: `Gagal mengunggah: ${up.error.message}` });
      }
      setStep("Memeriksa baris & duplikat…");
      const res = await previewLeadImport(url.path, f.name);
      setStep(null);
      if (!res.ok) return setMsg({ ok: false, text: res.message });
      setFile({ path: url.path, name: f.name });
      setPreview(res);
      setPage(1);
    });
  }

  function confirm() {
    if (!file) return;
    start(async () => {
      setStep("Menyimpan lead…");
      const res = await confirmLeadImport(file.path, file.name);
      setStep(null);
      setMsg({ ok: res.ok, text: res.message });
      if (res.ok) {
        reset();
        router.refresh();
      }
    });
  }

  return (
    <>
      <button type="button" className="ghost2" onClick={() => setOpen(true)}>
        Import Excel
      </button>
      {open && (
        <div className="modal-backdrop" onClick={close}>
          <div className="modal" style={{ maxWidth: preview ? 1000 : undefined }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Import Leads dari Excel/CSV</h3>
              <button type="button" className="sm ghost2" onClick={close} disabled={pending}>
                ✕
              </button>
            </div>
            <div className="modal-body">
              {msg && (
                <div className={msg.ok ? "ok-msg" : "err"} style={{ whiteSpace: "pre-wrap" }}>
                  {msg.text}
                </div>
              )}

              {!preview && (
                <form onSubmit={upload} id="lead-import-form">
                  <p className="hint">
                    1. Unduh template, isi sheet &quot;Data&quot; (wajib: Brand, Nama BD, Jenis Usaha ACC/TTD/Dining).
                    <br />
                    2. Upload file (.xlsx/.xls/.csv, maks {LEAD_IMPORT_MAX_BYTES / 1024 / 1024} MB, {LEAD_IMPORT_MAX_ROWS} baris). Sistem
                    menampilkan preview dulu — belum ada yang disimpan sampai Anda konfirmasi.
                  </p>
                  <button
                    type="button"
                    className="sm ghost2"
                    onClick={() =>
                      downloadLeadImportTemplate({
                        bdNames: bdOptions.map((b) => b.full_name),
                        businessTypeOptions,
                      })
                    }
                  >
                    Unduh Template
                  </button>
                  <label style={{ marginTop: 12 }}>File *</label>
                  <input type="file" name="file" accept=".xlsx,.xls,.csv" required disabled={pending} />
                </form>
              )}

              {preview && file && (
                <>
                  <div className="stats">
                    <div className="stat">
                      <div className="k">Total baris</div>
                      <div className="v">{preview.rows.length}</div>
                    </div>
                    <div className="stat">
                      <div className="k">Valid (akan diimpor)</div>
                      <div className="v">{preview.validCount}</div>
                    </div>
                    <div className="stat">
                      <div className="k">Error (dilewati)</div>
                      <div className="v">{preview.errorCount}</div>
                    </div>
                  </div>
                  <p className="hint">
                    File: <b>{file.name}</b> (sheet &quot;{preview.sheet}&quot;). Baris error tidak akan disimpan — perbaiki di file lalu
                    upload ulang bila perlu.
                  </p>
                  <label className="actions-row" style={{ gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={onlyErrors}
                      onChange={(e) => {
                        setOnlyErrors(e.target.checked);
                        setPage(1);
                      }}
                    />
                    Tampilkan hanya baris error
                  </label>
                  <div style={{ overflowX: "auto", maxHeight: 420 }}>
                    <table>
                      <thead>
                        <tr>
                          <th>Baris</th>
                          <th>Brand</th>
                          <th>BD</th>
                          <th>Jenis Usaha</th>
                          <th>Detail</th>
                          <th>Wilayah</th>
                          <th>No. WA</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.slice((clamped - 1) * PAGE, clamped * PAGE).map((r) => (
                          <tr key={r.rowNumber}>
                            <td className="mono">{r.rowNumber}</td>
                            <td>{r.brand_name || "—"}</td>
                            <td>{r.bd_name || "—"}</td>
                            <td>{r.jenis_usaha || "—"}</td>
                            <td className="muted">{r.business_type || "—"}</td>
                            <td className="muted">{r.wilayah || "—"}</td>
                            <td className="mono">{r.pic_phone || "—"}</td>
                            <td>
                              {r.errors.length === 0 ? (
                                <span className="badge green">valid</span>
                              ) : (
                                <span className="err" style={{ display: "block", padding: "2px 6px" }}>
                                  {r.errors.join("; ")}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {pageCount > 1 && (
                    <div className="actions-row" style={{ marginTop: 8 }}>
                      <button type="button" className="sm ghost2" disabled={clamped <= 1} onClick={() => setPage(clamped - 1)}>
                        ‹
                      </button>
                      <span className="muted">
                        {clamped} / {pageCount}
                      </span>
                      <button
                        type="button"
                        className="sm ghost2"
                        disabled={clamped >= pageCount}
                        onClick={() => setPage(clamped + 1)}
                      >
                        ›
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="modal-foot">
              {preview && file ? (
                <>
                  <button
                    type="button"
                    className="ghost2"
                    disabled={pending}
                    onClick={() => {
                      void cancelLeadImport(file.path);
                      reset();
                    }}
                  >
                    Upload File Lain
                  </button>
                  <button type="button" onClick={confirm} disabled={pending || preview.validCount === 0}>
                    {pending ? step ?? "Menyimpan…" : `Konfirmasi Import ${preview.validCount} Lead`}
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="ghost2" onClick={close} disabled={pending}>
                    Tutup
                  </button>
                  <button type="submit" form="lead-import-form" disabled={pending}>
                    {pending ? step ?? "Memproses…" : "Upload & Preview"}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
