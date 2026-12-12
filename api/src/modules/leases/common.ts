// Shared leases helpers (port of apps/leases/common.py): errors, members, setup lookups, notify, serialization.
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "@/core/db/db";
import { AppError } from "@/core/http/errors";
import type { SessionUser } from "@/core/http/context";
import { principalOf } from "@/core/auth/principal";
import type { OutboxService } from "@/core/db/outbox";
import type { AuditService } from "@/core/db/audit";
import { tenantScoped } from "@/core/db/tenant";
import {
  leaseDocuments,
  leaseEntities,
  leasePeriods,
  leases,
  leaseSetupVersions,
  leaseVersions,
  memberServiceRoles,
  tenantMemberships,
  users,
} from "@/db/schema";
import {
  canPost,
  canPrepare,
  canReview,
  inForce,
  isAdmin,
  isApproverRole,
  legacyRole,
  type LegacyRole,
} from "@/domain/leases";

// ─── Errors (stable codes the web maps; original LEASE_* kinds) ────────────
export const leaseInvalid = (msg: string, field?: string) =>
  new AppError(422, "lease_invalid", msg, field ? { [field]: msg } : undefined);
export const leaseConflict = (msg: string) =>
  new AppError(409, "lease_conflict", msg);
export const leaseForbidden = (msg: string) =>
  new AppError(403, "lease_forbidden", msg);
export const leaseNotFound = (msg = "Not found.") =>
  new AppError(404, "lease_not_found", msg);
export const raiseFirst = (errs: Record<string, string>) => {
  const [k, msg] = Object.entries(errs)[0] ?? [];
  if (k) throw leaseInvalid(msg!, k);
};

export const tid = (u: SessionUser) => {
  if (!u.tenantId)
    throw new AppError(403, "no_workspace", "Select a workspace first.");
  return u.tenantId;
};
const roleMsg = (u: SessionUser) =>
  leaseForbidden(`Your role (${legacyRole(principalOf(u))}) can't do this.`);
export const need = {
  admin: (u: SessionUser) => {
    if (!isAdmin(principalOf(u))) throw roleMsg(u);
  },
  prepare: (u: SessionUser) => {
    if (!canPrepare(principalOf(u))) throw roleMsg(u);
  },
  review: (u: SessionUser) => {
    if (!canReview(principalOf(u))) throw roleMsg(u);
  },
  post: (u: SessionUser) => {
    if (!canPost(principalOf(u))) throw roleMsg(u);
  },
};
export const adminOf = (u: SessionUser) => isAdmin(principalOf(u));

export const iso = (d: Date | string | null | undefined) =>
  d == null ? null : d instanceof Date ? d.toISOString() : d;
export const today = () => new Date().toISOString().slice(0, 10);
export const checksum = (o: unknown) =>
  createHash("sha256").update(JSON.stringify(o)).digest("hex");

// ─── Members ───────────────────────────────────────────────────────────────
export type Member = {
  id: string;
  name: string;
  initials: string;
  role: LegacyRole;
  title: string;
};
const TITLES: Record<string, string> = {
  administrator: "Administrator",
  analyst: "Preparer",
  reviewer: "Reviewer",
  poster: "Poster",
  viewer: "Viewer",
};

export async function members(tx: Tx, tenantId: string): Promise<Member[]> {
  const rows = await tx
    .select({
      id: users.id,
      name: users.name,
      wr: tenantMemberships.workspaceRole,
      lr: memberServiceRoles.role,
    })
    .from(tenantMemberships)
    .innerJoin(users, eq(users.id, tenantMemberships.userId))
    .leftJoin(
      memberServiceRoles,
      and(
        eq(memberServiceRoles.membershipId, tenantMemberships.id),
        eq(memberServiceRoles.service, "leases"),
      ),
    )
    .where(
      and(
        eq(tenantMemberships.tenantId, tenantId),
        eq(tenantMemberships.status, "active"),
      ),
    );
  return rows.map((r) => {
    const role = legacyRole({
      workspaceRole: r.wr as never,
      services: { ecl: "none", leases: (r.lr ?? "none") as never },
    } as never);
    return {
      id: r.id,
      name: r.name,
      initials:
        r.name
          .split(/\s+/)
          .slice(0, 2)
          .map((w) => w[0] ?? "")
          .join("")
          .toUpperCase() || "U",
      role,
      title: TITLES[role] ?? role,
    };
  });
}
export const approverIds = async (tx: Tx, tenantId: string) =>
  new Set(
    (await members(tx, tenantId))
      .filter((m) => isApproverRole(m.role))
      .map((m) => m.id),
  );
export const nameMap = async (tx: Tx, tenantId: string) =>
  new Map((await members(tx, tenantId)).map((m) => [m.id, m.name]));

// ─── Notify + audit (in the business tx) ───────────────────────────────────
/** to: user id(s), "*" (every member) or "*reviewer" (approver pool). notify.dispatch delivers per each person's prefs. */
export async function notify(tx: Tx, outbox: OutboxService, tenantId: string, to: string | string[], title: string, body: string, href: string, event: "approvals" | "close" = "approvals") {
  const target = to === "*" ? "*" : to === "*reviewer" ? "*reviewers" : (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (Array.isArray(target) && !target.length) return;
  await outbox.add(tx, { type: "notify.dispatch", payload: { tenantId, event: "notify", data: { to: target, event, kind: "leases", title, body, href, action: "Open" } } });
}
export const audit = (
  tx: Tx,
  a: AuditService,
  action: string,
  entity: string,
  entityId: string | null,
  after?: unknown,
  reason?: string,
) =>
  a.record(tx, { action: `leases.${action}`, entity, entityId, after, reason });

/** Queue a books recalculation (Python leases.calculate, mode books) for each lease with an approved version. */
export async function recalcBooks(tx: Tx, outbox: OutboxService, tenantId: string, userId: string, leaseIds?: string[]) {
  const vs = await tenantScoped(tx, leaseVersions, tenantId).select(and(eq(leaseVersions.status, "approved"), ...(leaseIds ? [inArray(leaseVersions.leaseId, leaseIds)] : [])));
  const last = new Map<string, { id: string; n: number }>();
  for (const v of vs) if ((last.get(v.leaseId)?.n ?? -1) < v.n) last.set(v.leaseId, { id: v.id, n: v.n });
  for (const [leaseId, v] of last) await outbox.add(tx, { type: "leases.calculate", payload: { tenantId, leaseId, versionId: v.id, mode: "books", requestedBy: userId } });
  return last.size;
}
/** IFRS 18.C1: the first day of the first financial year beginning on or after 1 January 2027. */
export const ifrs18Required = (fyStartMonth: number) => `2027-${String(fyStartMonth || 1).padStart(2, "0")}-01`;
export const FRAMEWORKS = { IFRS16: "IFRS 16 (2016, as amended)", SMES: "IFRS for SMEs Section 20 (third edition, 2025)" } as const;

// ─── Setup lookups ─────────────────────────────────────────────────────────
export async function entityOf(tx: Tx, tenantId: string, lock = false) {
  const q = tenantScoped(tx, leaseEntities, tenantId).select();
  const [e] = lock ? await q.for("update") : await q;
  return e ?? null;
}
export type SetupRow = typeof leaseSetupVersions.$inferSelect;
export const setupVersions = (tx: Tx, tenantId: string, kind?: string) =>
  tenantScoped(tx, leaseSetupVersions, tenantId)
    .select(kind ? eq(leaseSetupVersions.kind, kind) : undefined)
    .orderBy(asc(leaseSetupVersions.version));
export const inForceOn = (vs: SetupRow[], on: string) =>
  inForce(
    vs.map((v) => ({ ...v, effectiveFrom: String(v.effectiveFrom) })),
    on,
  );

export async function setupStatus(tx: Tx, tenantId: string) {
  const vs = await setupVersions(tx, tenantId);
  const has = (k: string) =>
    vs.some((v) => v.kind === k && v.status === "approved");
  const [p] = await tenantScoped(tx, leasePeriods, tenantId).select().limit(1);
  return {
    entity: !!(await entityOf(tx, tenantId)),
    periods: !!p,
    policy: has("policies"),
    rates: has("curves"),
    gl: has("gl"),
  };
}
export async function requireSetup(
  tx: Tx,
  tenantId: string,
  needs: ("entity" | "periods" | "policy" | "rates" | "gl")[] = [
    "entity",
    "periods",
    "policy",
    "rates",
  ],
) {
  const s = await setupStatus(tx, tenantId);
  const missing = needs.filter((k) => !s[k]);
  if (missing.length)
    throw leaseInvalid(`Finish Leases setup first (${missing.join(", ")}).`);
}
export const lockedKeys = async (tx: Tx, tenantId: string) =>
  new Set(
    (
      await tenantScoped(tx, leasePeriods, tenantId).select(
        eq(leasePeriods.status, "locked"),
      )
    ).map((p) => p.key),
  );

// ─── Lease load / serialization ────────────────────────────────────────────
export type LeaseRow = typeof leases.$inferSelect;
export type VersionRow = typeof leaseVersions.$inferSelect;

export async function loadLease(
  tx: Tx,
  tenantId: string,
  leaseId: string,
  lock = false,
) {
  const q = tenantScoped(tx, leases, tenantId).select(eq(leases.id, leaseId));
  const [lease] = lock ? await q.for("update") : await q;
  if (!lease) throw leaseNotFound("Lease not found.");
  const vs = await tenantScoped(tx, leaseVersions, tenantId)
    .select(eq(leaseVersions.leaseId, lease.id))
    .orderBy(asc(leaseVersions.n));
  return { lease, vs };
}
/** Domain view of a version row (dates as strings). */
export const vlike = (v: VersionRow) => ({
  ...v,
  effectiveDate: v.effectiveDate ? String(v.effectiveDate) : null,
  terms: v.terms as Record<string, any>,
  assessment: v.assessment as Record<string, any>,
  rate: v.rate as Record<string, any>,
});

/** Optimistic lock on lease.rev (service.touch). Returns the new rev; caller writes it. */
export function nextRev(lease: LeaseRow, rev: number | null) {
  if (rev !== null && rev !== lease.rev)
    throw leaseConflict(
      "Someone else changed this lease while you were editing. Reload to see their changes.",
    );
  return lease.rev + 1;
}
export const touch = (
  tx: Tx,
  tenantId: string,
  lease: LeaseRow,
  rev: number | null,
) => {
  const r = nextRev(lease, rev);
  return tenantScoped(tx, leases, tenantId)
    .update(
      { rev: r, updatedAt: new Date() },
      and(eq(leases.id, lease.id), eq(leases.rev, lease.rev)),
    )
    .returning({ rev: leases.rev })
    .then((rows) => {
      if (!rows.length)
        throw leaseConflict(
          "Someone else changed this lease while you were editing. Reload to see their changes.",
        );
      return r;
    });
};

export const serVersion = (v: VersionRow, names: ReadonlyMap<string, string> = new Map()) => ({
  id: v.id,
  n: v.n,
  status: v.status,
  event: v.event,
  effectiveDate: v.effectiveDate ? String(v.effectiveDate) : "",
  reason: v.reason,
  terms: v.terms,
  assessment: v.assessment,
  rate: v.rate,
  scopeDecrease: v.scopeDecrease,
  terminationPenalty: v.terminationPenalty,
  createdBy: v.createdBy,
  createdAt: iso(v.createdAt),
  submittedBy: v.submittedBy,
  submittedAt: iso(v.submittedAt),
  approverId: v.approverId,
  decidedBy: v.decidedBy ? { id: v.decidedBy, name: names.get(v.decidedBy) ?? null } : null,
  decidedAt: iso(v.decidedAt),
  comments: (v.comments as unknown[]) ?? [],
  calculated: v.calcAt
    ? {
        at: iso(v.calcAt),
        liability: v.calcLiability ?? "",
        rou: v.calcRou ?? "",
        checksOk: !!v.calcChecksOk,
      }
    : null,
  engineVersion: v.engineVersion,
});
export const serDoc = (d: typeof leaseDocuments.$inferSelect) => ({
  id: d.id,
  name: d.name,
  size: d.size,
  sha256: d.sha256,
  kind: d.kind,
  contentType: d.contentType,
  uploadedBy: d.uploadedBy,
  uploadedAt: iso(d.uploadedAt),
  versionN: d.versionN,
});
export const serSetup = (v: SetupRow) => ({
  ...(v.data as Record<string, unknown>),
  kind: v.kind,
  version: v.version,
  effectiveFrom: String(v.effectiveFrom),
  status: v.status,
  reason: v.reason,
  createdBy: v.createdBy,
  createdAt: iso(v.createdAt),
  approvedBy: v.approvedBy,
  approvedAt: iso(v.approvedAt),
});

export const docsOf = (tx: Tx, tenantId: string, leaseIds: string[]) =>
  leaseIds.length
    ? tenantScoped(tx, leaseDocuments, tenantId)
        .select(inArray(leaseDocuments.leaseId, leaseIds))
        .orderBy(asc(leaseDocuments.uploadedAt))
    : Promise.resolve([]);

/** Raw SQL rows (postgres-js returns an array). Money sums/compares run here so Postgres numeric stays exact. */
export const rows = async <T>(tx: Tx, q: ReturnType<typeof sql>) => (await tx.execute(q)) as unknown as T[];

// ─── Uploads (presigned; bytes never pass through the API) ─────────────────
import { files } from "@/db/schema";
import { MAX_UPLOAD_BYTES, PART_BYTES, type StorageService } from "@/core/storage/storage.service";
import { newId } from "@/core/db/ids";
import { z } from "zod";

export const UploadIn = z.object({ name: z.string().min(1).max(200), size: z.number().int().min(1), contentType: z.string().max(100), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export const CompleteIn = z.object({ fileId: z.string().max(26), parts: z.array(z.object({ partNumber: z.number().int().min(1), etag: z.string().max(200) })).optional() });
export const UploadOut = z.object({ fileId: z.string(), key: z.string(), url: z.string().optional(), expiresAt: z.string().optional(), uploadId: z.string().optional(), partSize: z.number().optional(), urls: z.array(z.string()).optional() });

/** files row (pending) + presigned PUT (≤ 8 MB) or multipart (≤ 20 MB). */
export async function presignUpload(tx: Tx, storage: StorageService, tenantId: string, userId: string, purpose: string, key: string, f: z.infer<typeof UploadIn>) {
  if (f.size > MAX_UPLOAD_BYTES) throw leaseInvalid(`${f.name} is larger than 20 MB.`);
  const fileId = newId();
  if (f.size <= PART_BYTES) {
    const p = await storage.presignPut(key, f.contentType, f.size);
    await tx.insert(files).values({ id: fileId, tenantId, purpose, key, filename: f.name, contentType: f.contentType, size: f.size, sha256: f.sha256, createdBy: userId });
    return { fileId, key, url: p.url, expiresAt: p.expiresAt };
  }
  const m = await storage.createMultipart(key, f.contentType, f.size);
  await tx.insert(files).values({ id: fileId, tenantId, purpose, key, filename: f.name, contentType: f.contentType, size: f.size, sha256: f.sha256, uploadId: m.uploadId, createdBy: userId });
  return { fileId, key, uploadId: m.uploadId, partSize: m.partSize, urls: m.urls };
}

/** Finish an upload: multipart complete, head() check, status uploaded. Returns the files row. */
export async function completeUpload(tx: Tx, storage: StorageService, tenantId: string, purpose: string, c: z.infer<typeof CompleteIn>) {
  const [f] = await tx.select().from(files).where(and(eq(files.id, c.fileId), eq(files.tenantId, tenantId), eq(files.purpose, purpose))).for("update");
  if (!f) throw leaseNotFound("Upload not found.");
  if (f.status === "uploaded") return f;
  if (f.uploadId) await storage.completeMultipart(f.key, f.uploadId, c.parts ?? []);
  const h = await storage.head(f.key);
  if (!h || h.size !== f.size) throw leaseInvalid("The upload didn't finish. Try again.");
  await tx.update(files).set({ status: "uploaded", updatedAt: new Date() }).where(eq(files.id, f.id));
  return { ...f, status: "uploaded" };
}

/** Put generated bytes (CSV exports) and return a short-lived download URL. */
export async function putDownload(tx: Tx, storage: StorageService, tenantId: string, userId: string, purpose: string, name: string, body: string | Uint8Array, contentType = "text/csv; charset=utf-8") {
  const key = storageKey(tenantId, purpose, name);
  await storage.put(key, body, contentType);
  await tx.insert(files).values({ id: newId(), tenantId, purpose, key, filename: name, contentType, size: Buffer.byteLength(body), status: "uploaded", createdBy: userId });
  return { url: await storage.presignGet(key, name), fileName: name };
}
export const storageKey = (tenantId: string, purpose: string, name: string) => `t/${tenantId}/${purpose}/${newId()}/${name.replace(/[^\w.-]/g, "_").slice(0, 120)}`;

/** RFC 4180 CSV (quotes only when needed), BOM-prefixed like the original exports. */
export const toCsv = (rowsIn: (string | number | null | undefined)[][]) =>
  "\uFEFF" + rowsIn.map((r) => r.map((v) => { const s = v == null ? "" : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(",")).join("\r\n") + "\r\n";

/** Minimal CSV parser (quotes, escaped quotes, CRLF); drops blank rows. */
export function parseCsv(text: string): string[][] {
  const out: string[][] = []; let row: string[] = [], cell = "", q = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; continue; }
    if (ch === '"') q = true; else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && s[i + 1] === "\n") i++; row.push(cell); cell = ""; if (row.some((x) => x.trim())) out.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell); if (row.some((x) => x.trim())) out.push(row);
  return out;
}
