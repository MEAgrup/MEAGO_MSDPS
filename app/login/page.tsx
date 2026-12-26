import { login } from "./actions";
import { jarvisLoginEnabled, jarvisLoginPolicy } from "@/lib/jarvis/client";

const ERROR_MESSAGES: Record<string, string> = {
  missing: "Email dan password wajib diisi.",
  invalid: "Email atau password salah.",
  inactive: "Akun Anda sudah tidak aktif di HRIS.",
  office_required: "Gunakan email kantor Anda untuk masuk.",
  too_many: "Terlalu banyak percobaan. Coba lagi dalam 15 menit.",
  unavailable: "Layanan login sedang bermasalah. Coba beberapa saat lagi.",
  no_identity: "Akun ini tidak terhubung ke karyawan, kreator, maupun merchant. Hubungi admin.",
};

async function loginHint(): Promise<string> {
  if (!jarvisLoginEnabled()) return "Akun dibuat oleh admin (OD/Director). Tidak ada pendaftaran mandiri.";
  const { officeEmailRequired } = await jarvisLoginPolicy();
  if (officeEmailRequired) {
    return "Karyawan: email kantor + password HRIS. Kreator & merchant: seperti biasa.";
  }
  return "Karyawan: email kantor atau pribadi terdaftar + password HRIS. Kreator & merchant: seperti biasa.";
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const hint = await loginHint();

  return (
    <div className="login-wrap">
      <form className="login-card" action={login}>
        <div className="brand">MSDPS</div>
        <div className="sub">MEAGO! — Merchant Service Delivery &amp; Performance</div>
        {error && <div className="err">{ERROR_MESSAGES[error] ?? "Terjadi kesalahan. Coba lagi."}</div>}
        <label>Email</label>
        <input type="email" name="email" placeholder="nama@meago.id" required />
        <label>Password</label>
        <input type="password" name="password" required />
        <button type="submit" style={{ width: "100%" }}>Masuk</button>
        <p className="hint">{hint}</p>
      </form>
    </div>
  );
}
