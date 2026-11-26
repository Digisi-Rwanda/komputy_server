// Ported 1:1 from the original web app src/lib/password.ts (form strength + server acceptance rule).
// shortcut: local common-password list here; the API adds the HIBP k-anonymity check (modules/auth) like the original.
const COMMON = new Set(["password", "password1", "password123", "123456789012", "qwertyuiop12", "letmein12345", "welcome12345", "komputy", "komputy2026", "iloveyou1234", "admin1234567", "passw0rd1234"]);

export interface Strength { score: 0 | 1 | 2 | 3 | 4; label: "Too weak" | "Weak" | "Fair" | "Strong" | "Very strong"; checks: { long: boolean; mixed: boolean; notBreached: boolean } }

export function strength(pw: string): Strength {
  const long = pw.length >= 12;
  const mixed = /[a-z]/.test(pw) && /[A-Z]/.test(pw) && /\d/.test(pw);
  const notBreached = pw.length > 0 && !COMMON.has(pw.toLowerCase());
  let score = 0;
  if (pw.length >= 8) score++;
  if (long) score++;
  if (mixed) score++;
  if (/[^A-Za-z0-9]/.test(pw) || pw.length >= 16) score++;
  if (!notBreached) score = 0;
  const s = Math.min(4, score) as Strength["score"];
  return { score: s, label: (["Too weak", "Weak", "Fair", "Strong", "Very strong"] as const)[s], checks: { long, mixed, notBreached } };
}

/** Accepted when long enough, not breached and at least "Fair". Max 128 (original Better Auth limit). */
export const passwordOk = (pw: string) => { const s = strength(pw); return pw.length <= 128 && s.checks.long && s.checks.notBreached && s.score >= 2; };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const isEmail = (v: string) => EMAIL.test(v.trim());
