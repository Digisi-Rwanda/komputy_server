// Helpers shared by the N1 modules (ported from the original web server/dal/{members,provision}.ts, lib/code.ts, server/image.ts).
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  entitlements,
  memberServiceRoles,
  tenantMemberships,
  tenants,
} from "@/db/schema";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { AppError } from "@/core/http/errors";

/** Expected refusal the user should read (original UserError): 409 with a stable code. */
export const refuse = (message: string, errorType = "refused") =>
  new AppError(409, errorType, message);

export const appUrl = () => process.env.APP_URL ?? "http://localhost:3000";
export const link = (path: string) => new URL(path, appUrl()).toString();
export const safeNext = (n: string | undefined) =>
  n && n.startsWith("/") && !n.startsWith("//") ? n : "/hub";

export const initials = (n: string) =>
  n
    .split(/[\s.]+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

export function ago(d: Date | null, now = Date.now()): string {
  if (!d) return "Never";
  const m = Math.round((now - d.getTime()) / 6e4);
  if (m < 5) return "Now";
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  if (m < 60 * 48) return "Yesterday";
  if (m < 60 * 24 * 14) return `${Math.round(m / 1440)} days ago`;
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}

export const showCode = (code: string | null | undefined): string =>
  (code ?? "").replace(/-(?=[A-Z0-9])/g, " ");
export const codesInText = (text: string): string =>
  text.replace(/\b[A-Z]{1,5}(?:-[A-Z0-9]+)+\b/g, showCode);
export const reqCode = (id: string) => `REQ-${id.slice(-4)}`;

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
/** "30 Sep 2026" (original lib/format date). */
export const fmtDate = (d: Date) =>
  `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

export const SERVICE_NAME: Record<string, string> = {
  ecl: "Expected Credit Loss",
  leases: "Lease Accounting",
  "credit-score": "Credit Risk & Scoring",
  ifrs17: "Insurance Contracts",
};
export const SERVICE_IDS = ["ecl", "leases", "credit-score", "ifrs17"] as const;

const MAGIC: [string, (b: Buffer) => boolean][] = [
  [
    "image/webp",
    (b) =>
      b.subarray(0, 4).toString("ascii") === "RIFF" &&
      b.subarray(8, 12).toString("ascii") === "WEBP",
  ],
  [
    "image/png",
    (b) =>
      b
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  ],
  ["image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
];
/** Small raster data URL whose bytes match its type (SVG never). shortcut: ≤ 200 KB in the DB row; move to S3 + CDN if they grow. */
export function validImage(dataUrl: string): string | null {
  const m = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(
    dataUrl,
  );
  if (!m || m[2].length > 270_000) return null;
  const bytes = Buffer.from(m[2], "base64");
  return MAGIC.some(([type, ok]) => type === m[1] && ok(bytes))
    ? dataUrl
    : null;
}

/** Loads a membership that must belong to `tenantId` (never trust ids from the client). */
export async function membershipIn(
  tx: Tx,
  tenantId: string,
  membershipId: string,
) {
  const [m] = await tx
    .select()
    .from(tenantMemberships)
    .where(
      and(
        eq(tenantMemberships.id, membershipId),
        eq(tenantMemberships.tenantId, tenantId),
      ),
    );
  if (!m)
    throw refuse(
      "That member isn't in this workspace any more.",
      "member_not_found",
    );
  return m;
}

/** Admins + owner still active, excluding `exceptId` (guards "at least one administrator"). */
export async function remainingAdmins(
  tx: Tx,
  tenantId: string,
  exceptId: string,
) {
  const rows = await tx
    .select({ id: tenantMemberships.id })
    .from(tenantMemberships)
    .where(
      and(
        eq(tenantMemberships.tenantId, tenantId),
        eq(tenantMemberships.status, "active"),
        inArray(tenantMemberships.workspaceRole, ["owner", "admin"]),
      ),
    );
  return rows.filter((r) => r.id !== exceptId).length;
}

/** Any permission change: tokens carrying the old `av` get fresh claims at their next refresh. */
export async function bumpAuthz(tx: Tx, tenantId: string) {
  await tx
    .update(tenants)
    .set({ authzVersion: sql`${tenants.authzVersion} + 1` })
    .where(eq(tenants.id, tenantId));
}

export type TrialService = "ecl" | "leases";
// Trial defaults (PA6): ECL 3 runs · 5,000 loans/run; Leases 10 leases · 1 entity; 14 days.
export const TRIAL_LIMITS: Record<TrialService, Record<string, number>> = {
  ecl: { runs_month: 3, loans_run: 5000 },
  leases: { active_leases: 10, entities: 1 },
};
const OWNER_ROLES = { ecl: "reviewer", leases: "reviewer" } as const;
const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "workspace";

/** Creates a workspace owned by `userId` with 14-day trials for the chosen services. Caller owns the transaction. */
export async function provisionWorkspace(
  tx: Tx,
  o: {
    userId: string;
    name: string;
    country?: string;
    currency?: string;
    fiscalYearEnd?: string;
    services: TrialService[];
    emailDomain?: string;
  },
) {
  const tenantId = newId(),
    membershipId = newId();
  const base = slugify(o.name);
  const [taken] = await tx
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.slug, base))
    .limit(1);
  await tx.insert(tenants).values({
    id: tenantId,
    name: o.name.trim(),
    slug: taken ? `${base}-${tenantId.slice(-6).toLowerCase()}` : base,
    legalName: o.name.trim(),
    country: o.country ?? null,
    currency: o.currency ?? "USD",
    fiscalYearEnd: o.fiscalYearEnd ?? "12-31",
    plan: "trial",
    status: "trial",
    // Personal domains are blocked at sign-up, so the founder's domain is a safe default allow-list.
    allowedDomains: o.emailDomain ? [o.emailDomain] : [],
  });
  await tx
    .insert(tenantMemberships)
    .values({
      id: membershipId,
      tenantId,
      userId: o.userId,
      workspaceRole: "owner",
      role: "administrator",
      status: "active",
    });
  const ends = new Date(Date.now() + 14 * 864e5);
  for (const svc of o.services) {
    await tx
      .insert(memberServiceRoles)
      .values({
        id: newId(),
        tenantId,
        membershipId,
        service: svc,
        role: OWNER_ROLES[svc],
      });
    await tx
      .insert(entitlements)
      .values({
        id: newId(),
        tenantId,
        service: svc,
        state: "trial",
        trialEndsAt: ends,
        limits: TRIAL_LIMITS[svc],
        watermark: true,
      });
  }
  return { tenantId, membershipId };
}

/** Original sign-up sends "12" (month) or "12-31": both become MM-DD (last day of that month). */
export function fiscalYearEnd(v: string | undefined) {
  if (!v) return "12-31";
  if (/^\d{2}-\d{2}$/.test(v)) return v;
  const m = Number(v);
  if (!Number.isInteger(m) || m < 1 || m > 12) return "12-31";
  return `${String(m).padStart(2, "0")}-${String(new Date(Date.UTC(2026, m, 0)).getUTCDate()).padStart(2, "0")}`;
}
