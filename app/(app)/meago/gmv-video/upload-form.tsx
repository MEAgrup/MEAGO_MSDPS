"use client";

// VideoGmvForm — card "Upload GMV Video Mingguan" di /meago/gmv-video.
//
// File (atau teks tempelan Excel) dikirim browser LANGSUNG ke Supabase Storage lewat
// signed upload URL, lalu server action hanya menerima path-nya — pola Laporan Merchant
// (../laporan-merchant/upload-form.tsx). Export TikTok GO nyata (34 kolom) bisa > 2 MB,
// melebihi batas body server action (next.config.mjs) → dulu gagal "unexpected response
// from server". Jangan kembalikan file ke body server action.
//
// Tiga metode (Unggah File / Tempel dari Excel / Unduh Template) tetap berakhir di
// server action yang SAMA (runVideoGmvIngest → parseVideoGmvAny).

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import * as XLSX from "xlsx";
import { createClient } from "@/lib/supabase/client";
import { createVideoGmvUploadUrl, runVideoGmvIngest, type ActionResult } from "@/lib/actions/video-ingest";
import { buildVideoGmvTemplateSheets, VIDEO_UPLOAD_CATEGORIES } from "@/lib/mcn/video-ingest";

const UPLOAD_BUCKET = "gmv-video-uploads";

function downloadTemplate() {
  const wb = XLSX.utils.book_new();
  for (const s of buildVideoGmvTemplateSheets()) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.cells), s.name);
  }
  XLSX.writeFile(wb, "template-gmv-video-mingguan.xlsx");
}

type Mode = "unggah" | "tempel";

export function VideoGmvForm() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("unggah");
  const [state, setState] = useState<ActionResult | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    let upload: Blob;
    let fileName: string;
    if (mode === "unggah") {
      const file = fd.get("file");
      if (!(file instanceof File) || file.size === 0) return setState({ ok: false, message: "Pilih file export." });
      upload = file;
      fileName = file.name;
    } else {
      const text = String(fd.get("paste") ?? "");
      if (text.trim() === "") return setState({ ok: false, message: "Tempelkan data dari Excel." });
      upload = new Blob([text], { type: "text/tab-separated-values" });
      fileName = "tempel.tsv";
    }
    setState(null);
    start(async () => {
      setStep("Menyiapkan upload…");
      const url = await createVideoGmvUploadUrl(fileName);
      if (!url.ok) {
        setStep(null);
        return setState({ ok: false, message: url.message });
      }
      setStep(`Mengunggah ${(upload.size / 1e6).toFixed(1)} MB…`);
      const up = await createClient().storage.from(UPLOAD_BUCKET).uploadToSignedUrl(url.path, url.token, upload);
      if (up.error) {
        setStep(null);
        return setState({ ok: false, message: `Gagal mengunggah: ${up.error.message}` });
      }
      setStep("Memproses (membaca file, mencocokkan kreator, menyimpan)…");
      const data = new FormData();
      data.set("mode", mode === "tempel" ? "paste" : "file");
      data.set("upload_path", url.path);
      data.set("file_name", fileName);
      data.set("category", String(fd.get("category") ?? "all"));
      data.set("period_start", String(fd.get("period_start") ?? ""));
      data.set("period_end", String(fd.get("period_end") ?? ""));
      if (fd.get("force_reprocess")) data.set("force_reprocess", "1");
      const res = await runVideoGmvIngest(null, data);
      setStep(null);
      setState(res);
      if (res.ok) {
        form.reset();
        router.refresh();
      }
    });
  }

  return (
    <form onSubmit={submit}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <button type="button" className={mode === "unggah" ? "sm" : "sm ghost2"} onClick={() => setMode("unggah")}>
          Unggah File
        </button>
        <button type="button" className={mode === "tempel" ? "sm" : "sm ghost2"} onClick={() => setMode("tempel")}>
          Tempel dari Excel
        </button>
        <button type="button" className="sm ghost2" onClick={downloadTemplate}>
          Unduh Template Baku
        </button>
      </div>

      <label>Kategori *</label>
      <select name="category" defaultValue="all">
        {VIDEO_UPLOAD_CATEGORIES.map((c) => (
          <option key={c.key} value={c.key}>
            {c.label}
          </option>
        ))}
      </select>
      <p className="hint">
        Pilih sesuai filter Industry saat export di TikTok GO. All = file berisi semua kategori (kategori tiap video
        dibaca dari kolom Industry). Upload satu kategori hanya mengganti data kategori itu.
      </p>

      {mode === "unggah" ? (
        <>
          <label>File GMV Video (XLSX/CSV) *</label>
          <input type="file" name="file" accept=".csv,.xlsx,.xls" required />
          <p className="hint">File besar (puluhan MB) didukung — diunggah langsung ke penyimpanan, lalu diproses server.</p>
        </>
      ) : (
        <>
          <label>Periode Mulai *</label>
          <input type="date" name="period_start" required />
          <label>Periode Selesai *</label>
          <input type="date" name="period_end" required />
          <label>Data dari Excel (salin termasuk baris header) *</label>
          <textarea
            name="paste"
            rows={8}
            required
            placeholder={"Blok tabel di Excel (header + isi) → Ctrl+C → tempel di sini.\nKolom: export Content Analysis TikTok GO atau Template Baku MSDPS."}
          />
        </>
      )}
      <label>
        <input type="checkbox" name="force_reprocess" value="1" /> Proses ulang jika file duplikat (timpa data periode yang
        sama)
      </label>
      <button type="submit" disabled={pending}>
        {pending ? (step ?? "Memproses…") : "Upload & Proses"}
      </button>
      {state && (
        <div className={state.ok ? "ok-msg" : "err"} style={{ whiteSpace: "pre-wrap", marginTop: 10 }}>
          {state.message}
        </div>
      )}
    </form>
  );
}
