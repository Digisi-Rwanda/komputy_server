// One function per email (ported 1:1 from the original web app: server/email/message.ts layout + every enqueueEmail
// call). Add a key here, then MailService.queue(tx, { to, template: "<key>", data }). Links in `data` are absolute URLs.
export interface MessageProps {
  preview: string;
  headline: string;
  paragraphs: string[];
  cta?: { label: string; href: string };
  details?: [string, string][];
  note?: string;
  footer?: string;
}
export type Rendered = { subject: string; html: string; text: string };
type D = Record<string, unknown>;

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
const font =
  "'Google Sans',-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const p = (text: string, style: string) =>
  `<p style="margin:0;${style}">${esc(text)}</p>`;

export function renderMessage(m: MessageProps): { html: string; text: string } {
  const footer =
    m.footer ?? "You're receiving this because you have a Komputy account.";
  const rows = (m.details ?? [])
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 0;border-top:1px solid #D5E6E4;color:#46607A;font-size:14px;width:120px">${esc(k)}</td><td style="padding:8px 0;border-top:1px solid #D5E6E4;color:#24425E;font-size:14px">${esc(v)}</td></tr>`,
    )
    .join("");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(m.headline)}</title></head>
<body style="margin:0;padding:32px 0;background:#F4FAF9;font-family:${font}">
<div style="display:none;max-height:0;overflow:hidden">${esc(m.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#FFFFFF;border:1px solid #D5E6E4;border-radius:16px;overflow:hidden"><tr><td style="background:#0B2D4D;padding:20px 32px;border-radius:15px 15px 0 0">
<p style="margin:0;color:#FFFFFF;font-size:18px;font-weight:600"><img src="${process.env.APP_URL ?? "https://komputy.com"}/brand/icon-192.png" width="28" height="28" alt="" style="vertical-align:middle;border-radius:8px;margin-right:8px">Komputy</p>
</td></tr><tr><td style="padding:32px">
${p(m.headline, "color:#0B2D4D;font-size:28px;line-height:34px;font-weight:500;letter-spacing:-0.02em;margin-bottom:16px")}
${m.paragraphs.map((t) => p(t, "color:#24425E;font-size:16px;line-height:24px;margin-bottom:12px")).join("\n")}
${rows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 16px">${rows}</table>` : ""}
${m.cta ? `<a href="${esc(m.cta.href)}" style="display:inline-block;background:#0B2D4D;color:#FFFFFF;border-radius:999px;padding:12px 24px;font-size:14px;font-weight:500;text-decoration:none;margin:8px 0 16px">${esc(m.cta.label)}</a>` : ""}
${m.note ? p(m.note, "color:#46607A;font-size:14px;margin-bottom:8px") : ""}
<hr style="border:0;border-top:1px solid #D5E6E4;margin:24px 0 16px">
${p(`Komputy · Powered by FSC (Rwanda) Limited · ${footer}`, "color:#46607A;font-size:12px")}
</td></tr></table></td></tr></table></body></html>`;
  const text = [
    m.headline,
    "",
    ...m.paragraphs,
    ...(m.details ?? []).map(([k, v]) => `${k}: ${v}`),
    ...(m.cta ? ["", `${m.cta.label}: ${m.cta.href}`] : []),
    ...(m.note ? ["", m.note] : []),
    "",
    `Komputy · ${footer}`,
  ].join("\n");
  return { html, text };
}

const s = (v: unknown) => String(v ?? "");
const first = (name: unknown) => s(name).split(" ")[0];
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const mk = (subject: string, m: MessageProps): Rendered => ({
  subject,
  ...renderMessage(m),
});
const SAFETY =
  "If this wasn't you, reset your password now and contact your administrator.";

export const TEMPLATES = {
  // ---- auth
  "auth.verify_email": (d: D) =>
    mk("Verify your email for Komputy", {
      preview: "Confirm your email address",
      headline: "Confirm your email",
      paragraphs: [
        `Hi ${first(d.name)}, confirm this address to finish setting up your account. The link works for 24 hours.`,
      ],
      cta: { label: "Verify email", href: s(d.url) },
    }),
  "auth.welcome": (d: D) =>
    mk("Welcome to Komputy", {
      preview: "Your account is ready",
      headline: `Welcome, ${first(d.name)}`,
      paragraphs: [
        "Your Komputy account is ready. Create a workspace for your company, or open the invite your administrator sent you.",
        "Tip: turn on two factor authentication in Account › Security. It takes a minute.",
      ],
      cta: { label: "Open Komputy", href: s(d.url) },
    }),
  "auth.signup_exists": (d: D) =>
    mk("Someone tried to sign up with your email", {
      preview: "Sign up attempt",
      headline: "You already have an account",
      paragraphs: [
        "Someone tried to create a Komputy account with this email. If it was you, sign in instead.",
        "If it wasn't, you can ignore this email.",
      ],
      cta: { label: "Sign in", href: s(d.url) },
    }),
  "auth.reset_password": (d: D) =>
    mk("Reset your Komputy password", {
      preview: "Reset your password",
      headline: "Reset your password",
      paragraphs: [
        "Someone asked to reset the password for this account. The link works for one hour.",
        "If it wasn't you, ignore this email. Your password stays the same.",
      ],
      cta: { label: "Choose a new password", href: s(d.url) },
    }),
  "auth.password_reset_done": (d: D) =>
    mk("Your Komputy password was changed", {
      preview: "Your password was changed",
      headline: "Your password was changed",
      paragraphs: [
        "Your password was just changed and other sessions were signed out.",
        "If this wasn't you, reset your password now and contact your administrator.",
      ],
      cta: { label: "Reset password", href: s(d.url) },
    }),
  "auth.change_email": (d: D) =>
    mk("Confirm your new email address", {
      preview: "Confirm the change of email",
      headline: "Confirm your new email",
      paragraphs: [
        `Someone asked to change the email on your Komputy account to ${s(d.newEmail)}.`,
        "If it was you, confirm below. If not, ignore this email and your address stays the same.",
      ],
      cta: { label: "Confirm change", href: s(d.url) },
    }),
  "auth.new_device": (d: D) =>
    mk("New sign in to your Komputy account", {
      preview: "New device sign in",
      headline: "New sign in from a new device",
      paragraphs: [
        "Your account was just used to sign in from a device we haven't seen before.",
        "If this was you, there's nothing to do. If not, change your password and sign out other sessions now.",
      ],
      details: [
        ["Device", s(d.device) || "Unknown"],
        ["IP", s(d.ip) || "Unknown"],
        ["Time", s(d.time)],
      ],
      cta: { label: "Review sessions", href: s(d.url) },
    }),
  /** Password changed in settings, MFA on/off, new backup codes: d.subject + d.message (original SEC map). */
  "auth.security": (d: D) =>
    mk(s(d.subject) || "Security alert", {
      preview: s(d.subject),
      headline: s(d.subject),
      paragraphs: [s(d.message), SAFETY],
      cta: { label: "Review security", href: s(d.url) },
    }),
  "auth.mfa_reminder": (d: D) =>
    mk("Turn on two factor authentication", {
      preview: "Protect your Komputy account",
      headline: "Turn on two factor authentication",
      paragraphs: [
        `Hi ${first(d.name)}, your administrator asked you to protect your account with an authenticator app. It takes about a minute.`,
      ],
      cta: { label: "Set up two factor", href: s(d.url) },
    }),
  // ---- workspace / members
  "auth.invite": (d: D) =>
    mk(`${s(d.inviter)} invited you to ${s(d.workspace)} on Komputy`, {
      preview: `Join ${s(d.workspace)} on Komputy`,
      headline: `Join ${s(d.workspace)}`,
      paragraphs: [
        `${s(d.inviter)} invited you to ${s(d.workspace)} on Komputy. The invite expires in 7 days.`,
        ...(d.message ? [`“${s(d.message)}”`] : []),
        "If you already have a Komputy account, you'll join with your existing login.",
      ],
      cta: { label: "Accept invite", href: s(d.url) },
    }),
  "auth.invite_reminder": (d: D) =>
    mk(`Reminder: join ${s(d.workspace)} on Komputy`, {
      preview: `Join ${s(d.workspace)}`,
      headline: `Join ${s(d.workspace)}`,
      paragraphs: [
        `${s(d.inviter)} resent your invite to ${s(d.workspace)}. It now expires in 7 days.`,
      ],
      cta: { label: "Accept invite", href: s(d.url) },
    }),
  "workspace.owner_invite": (d: D) =>
    mk(`Your Komputy workspace for ${s(d.workspace)} is ready`, {
      preview: "Your workspace is ready",
      headline: "Your workspace is ready",
      paragraphs: [
        `${s(d.staff)} at Komputy created ${s(d.workspace)} for you. Accept to become its owner. The link works for 14 days.`,
      ],
      cta: { label: "Open your workspace", href: s(d.url) },
    }),
  "workspace.ownership_received": (d: D) =>
    mk(`You're now the owner of ${s(d.workspace)}`, {
      preview: "Ownership transferred",
      headline: `You own ${s(d.workspace)} now`,
      paragraphs: [
        `${s(d.from)} transferred ownership of ${s(d.workspace)} to you. You have full control, including billing contacts and closing the workspace.`,
      ],
      cta: { label: "Open Komputy", href: s(d.url) },
    }),
  "workspace.suspended": (d: D) =>
    d.suspend
      ? mk(`${s(d.workspace)} was suspended`, {
          preview: "Workspace suspended",
          headline: `${s(d.workspace)} was suspended`,
          paragraphs: [
            "Members can't open the workspace for now. Your data is kept safely.",
            "Contact your account manager to restore access.",
          ],
          cta: { label: "Open Komputy", href: s(d.url) },
        })
      : mk(`${s(d.workspace)} is active again`, {
          preview: "Workspace reactivated",
          headline: `${s(d.workspace)} is active again`,
          paragraphs: ["Everyone can sign in and work as before."],
          cta: { label: "Open Komputy", href: s(d.url) },
        }),
  "trial.ending": (d: D) => {
    const n = Number(d.days ?? 0);
    return mk(`Your ${s(d.service)} trial ends in ${plural(n, "day")}`, {
      preview: `${plural(n, "day")} left in your trial`,
      headline: `${plural(n, "day")} left in your trial`,
      paragraphs: [
        `The ${s(d.service)} trial for ${s(d.workspace)} ends on ${s(d.endsOn)}.`,
        "Your data stays available view only after the trial.",
      ],
      cta: { label: "Request full access", href: s(d.url) },
    });
  },
  "notify.digest": (d: D) => {
    const items = (d.items ?? []) as [string, string][];
    const n = items.length;
    return mk(`Your Komputy ${s(d.digest)} digest · ${plural(n, "update")}`, {
      preview: `${n} updates since your last digest`,
      headline: `${plural(n, "update")} for you`,
      paragraphs: [
        `Hi ${first(d.name)}, here's what happened since your last digest.`,
      ],
      details: items,
      cta: { label: "Open notifications", href: s(d.url) },
      footer: "Change how often you get this in Account › Notifications.",
    });
  },
  // ---- public site
  "public.lead_ack": (d: D) =>
    mk(`We got your request · ${s(d.code)}`, {
      preview: "Thanks, we'll be in touch within one business day",
      headline: `Thanks, ${s(d.first)}`,
      paragraphs: [
        "We received your request and an account manager will reply within one business day.",
        "Reply to this email if you want to add anything.",
      ],
      details: (d.details ?? []) as [string, string][],
      footer: "You're receiving this because you contacted Komputy.",
    }),
  "public.waitlist": (d: D) =>
    mk(`You're on the ${s(d.service)} waitlist`, {
      preview: "We'll email you when it opens",
      headline: "You're on the list",
      paragraphs: [
        `We'll email you as soon as ${s(d.service)} opens. No other emails.`,
      ],
      footer: "You're receiving this because you joined a Komputy waitlist.",
    }),
  /** Every in-app notice that also emails (joined, role, requests, trial ended, service changed, support, runs, leases): d.subject + d.message (MessageProps). */
  message: (d: D) => mk(s(d.subject), d.message as MessageProps),
  /** Generic: title, body, optional url (kept for callers that only have a notice). */
  notification: (d: D) =>
    mk(s(d.title), {
      preview: s(d.title),
      headline: s(d.title),
      paragraphs: [s(d.body)],
      ...(d.url
        ? { cta: { label: s(d.action) || "Open", href: s(d.url) } }
        : {}),
    }),
} satisfies Record<string, (d: D) => Rendered>;
export type TemplateKey = keyof typeof TEMPLATES;
