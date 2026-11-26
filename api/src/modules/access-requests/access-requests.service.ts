import { Inject, Injectable } from "@nestjs/common";
import type IORedis from "ioredis";
import { ClsService } from "nestjs-cls";
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import {
  accessRequests,
  entitlements,
  memberServiceRoles,
  requestEvents,
  tenantMemberships,
  tenants,
  users,
} from "@/db/schema";
import { AuditService } from "@/core/db/audit";
import type { Tx } from "@/core/db/db";
import { newId } from "@/core/db/ids";
import { TxService } from "@/core/db/tx";
import type { RequestStore, SessionUser } from "@/core/http/context";
import { AppError, forbidden, invalid } from "@/core/http/errors";
import { MailService } from "@/core/mail/mail.service";
import { REDIS } from "@/core/queue/redis";
import { can, ECL_ROLES, LEASES_ROLES } from "@/domain/auth/policy";
import { principalOf } from "@/core/auth/principal";
import { isEmail } from "@/domain/auth/password";
import { NotificationsService } from "../notifications/notifications.service";
import {
  ago,
  bumpAuthz,
  initials,
  link,
  refuse,
  reqCode,
  SERVICE_IDS,
  SERVICE_NAME,
  TRIAL_LIMITS,
} from "../workspaces/shared";
import type {
  ContactDto,
  DecideDto,
  RequestServiceDto,
} from "./access-requests.dto";

const DEFAULT_ROLE: Record<string, string> = {
  ecl: "Analyst",
  leases: "Preparer",
};
const KIND: Record<string, "grant" | "role" | "service"> = {
  access: "grant",
  role: "role",
  service: "service",
};
const ROLE_OF = (requested: string) =>
  requested.split("·").pop()!.trim().toLowerCase();
const TYPE: Record<string, string> = {
  quote: "Quote",
  trial: "Trial",
  demo: "Quote",
  support: "Quote",
};
const TOO_MANY =
  "Too many requests from this network. Try again in a few minutes.";
const svcOk = (s: string) => (SERVICE_IDS as readonly string[]).includes(s);

/** AC2-AC5 locked/upsell flows, CA5 member requests, public site forms (original lib/actions/{access,requests,public}.ts). */
@Injectable()
export class AccessRequestsService {
  constructor(
    private readonly tx: TxService,
    private readonly notes: NotificationsService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly cls: ClsService<RequestStore>,
    @Inject(REDIS) private readonly redis: IORedis,
  ) {}

  /** Fixed-window limit per caller IP. True = allowed (fails open when Redis is down). */
  private async allow(bucket: string, max: number, windowSec: number) {
    const key = `rl:${bucket}:${this.cls.get("ip") || "local"}`;
    const n = await this.redis.incr(key).catch(() => 0);
    if (n === 1) await this.redis.expire(key, windowSec).catch(() => null);
    return n <= max;
  }

  /** AC2 member: ask workspace admins for access to a service (lands in CA5, admins notified). */
  async askAdmin(u: SessionUser, service: string, rawNote?: string, adminId?: string) {
    if (!svcOk(service))
      throw invalid({ service: "Unknown service." }, "Unknown service.");
    const note = (rawNote ?? "").trim().slice(0, 500),
      name = SERVICE_NAME[service],
      role = DEFAULT_ROLE[service];
    const id = newId();
    let to = "your workspace administrators";
    const pushed = await this.tx.run(async (tx) => {
      const admins = await this.notes.workspaceAdmins(tx, u.tenantId!);
      // Optional recipient: must be one of this workspace's admins (trust boundary).
      if (adminId && !admins.includes(adminId)) throw invalid({ adminId: "Not a workspace admin." }, "Not a workspace admin.");
      if (adminId) to = (await tx.select({ name: users.name }).from(users).where(eq(users.id, adminId)))[0]?.name ?? to;
      const [dupe] = await tx
        .select({ id: accessRequests.id })
        .from(accessRequests)
        .where(
          and(
            eq(accessRequests.tenantId, u.tenantId!),
            eq(accessRequests.requesterId, u.id),
            eq(accessRequests.service, service),
            eq(accessRequests.status, "open"),
          ),
        );
      if (dupe) return [];
      await tx
        .insert(accessRequests)
        .values({
          id,
          code: reqCode(id),
          tenantId: u.tenantId!,
          requesterId: u.id,
          kind: role ? "access" : "service",
          scope: "member",
          status: "open",
          service,
          details: {
            title: `${u.name} asked for ${name}${role ? " access" : ""}`,
            meta: note
              ? `“${note}”`
              : role
                ? `Role requested: ${role}`
                : "Service not active in this workspace",
            current: `ECL ${u.services.ecl} · Leases ${u.services.leases}`,
            requested: role ? `${name} · ${role}` : name,
          },
        });
      const ids = await this.notes.notify(
        tx,
        adminId ? [adminId] : admins,
        {
          event: "requests",
          kind: "access",
          tenantId: u.tenantId!,
          title: `${u.name} asked for ${name}`,
          body: note || "New access request",
          href: "/admin/requests",
          action: "Review",
          email: {
            subject: `${u.name} asked for ${name}`,
            message: {
              preview: "New access request",
              headline: `${u.name} asked for ${name}`,
              paragraphs: [
                note
                  ? `“${note}”`
                  : `They'd like ${name}${role ? ` as ${role}` : ""}.`,
              ],
              cta: { label: "Review request", href: link("/admin/requests") },
            },
          },
        },
      );
      await this.audit.record(tx, {
        action: "access.requested",
        entity: "access_request",
        entityId: id,
        after: { service },
      });
      return ids;
    });
    await this.notes.pushed(pushed);
    return { ref: reqCode(id), to };
  }

  /** AC3 admin: self-serve 14-day trial of a live service the workspace has never had. */
  async startTrial(u: SessionUser, service: string, ack: boolean) {
    if (!svcOk(service))
      throw invalid({ service: "Unknown service." }, "Unknown service.");
    if (!ack)
      throw refuse(
        "Please confirm you understand trial outputs aren't for statutory reporting.",
        "ack_required",
      );
    if (service !== "ecl" && service !== "leases")
      throw refuse(
        "This service isn't available for trials yet. Join the waitlist instead.",
        "not_trialable",
      );
    if (!can(principalOf(u), "services.request"))
      throw forbidden(
        "Only workspace administrators can start a trial. Ask your admin instead.",
      );
    const id = newId();
    await this.tx.run(async (tx) => {
      const [cur] = await tx
        .select()
        .from(entitlements)
        .where(
          and(
            eq(entitlements.tenantId, u.tenantId!),
            eq(entitlements.service, service),
          ),
        );
      if (cur && cur.state !== "requested")
        throw refuse(
          cur.state === "trial"
            ? "A trial is already running."
            : "This workspace already used its trial. Request access and our team will help.",
          "trial_used",
        );
      const values = {
        state: "trial",
        trialEndsAt: new Date(Date.now() + 14 * 864e5),
        limits: TRIAL_LIMITS[service],
        watermark: true,
        updatedBy: u.id,
        updatedAt: new Date(),
      };
      if (cur)
        await tx
          .update(entitlements)
          .set(values)
          .where(eq(entitlements.id, cur.id));
      else
        await tx
          .insert(entitlements)
          .values({ id, tenantId: u.tenantId!, service, ...values });
      // The admin who starts it can use it straight away.
      const [m] = await tx
        .select({ id: tenantMemberships.id })
        .from(tenantMemberships)
        .where(
          and(
            eq(tenantMemberships.tenantId, u.tenantId!),
            eq(tenantMemberships.userId, u.id),
          ),
        );
      if (m)
        await tx
          .insert(memberServiceRoles)
          .values({
            id: newId(),
            tenantId: u.tenantId!,
            membershipId: m.id,
            service,
            role: "reviewer",
          })
          .onConflictDoNothing();
      await bumpAuthz(tx, u.tenantId!);
      await this.audit.record(tx, {
        action: "trial.started",
        entity: "entitlement",
        entityId: cur?.id ?? id,
        after: {
          service: service === "ecl" ? "ECL" : "Leases",
          object: `${SERVICE_NAME[service]} · 14 days`,
          days: 14,
        },
      });
    });
    return { ref: reqCode(id) };
  }

  private async platformRequest(
    tx: Tx,
    u: SessionUser,
    kind: string,
    service: string,
    source: string,
    title: string,
    type: string,
    size: string,
    note?: string,
  ) {
    const [t] = await tx
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, u.tenantId!));
    const id = newId();
    await tx
      .insert(accessRequests)
      .values({
        id,
        code: reqCode(id),
        tenantId: u.tenantId!,
        requesterId: u.id,
        kind,
        scope: "platform",
        status: "new",
        service,
        source,
        details: {
          title: `${title} · ${service === "ecl" ? "ECL" : service === "leases" ? "Leases" : service}`,
          company: t.name,
          type,
          services: [service === "ecl" ? "ECL" : service],
          size,
          message: note || undefined,
          contact: `${u.name} · ${u.email}`,
        },
      });
    await tx
      .insert(requestEvents)
      .values({
        id: newId(),
        requestId: id,
        actorId: u.id,
        kind: "created",
        note: `${title} from ${t.name}`,
      });
    return id;
  }

  /** AC5: more capacity → request to the account manager (no in-app pricing or payment). */
  async requestMore(u: SessionUser, option: string, note?: string) {
    const what = (
      {
        plus20: "+20 runs this quarter",
        plus50: "+50 runs this quarter",
        suite: "Move to Suite (unlimited runs)",
      } as Record<string, string>
    )[option];
    if (!what)
      throw invalid({ option: "Choose an option." }, "Choose an option.");
    const id = await this.tx.run(async (tx) => {
      const rid = await this.platformRequest(
        tx,
        u,
        "capacity",
        "ecl",
        "Request more drawer",
        `More capacity (${what})`,
        "More capacity",
        what,
        (note ?? "").trim().slice(0, 1000),
      );
      await this.audit.record(tx, {
        action: "services.requested",
        entity: "access_request",
        entityId: rid,
        after: { kind: "capacity", option, service: "ECL" },
      });
      return rid;
    });
    return { ref: reqCode(id) };
  }

  /** CA4 levers: every entitlement change is a request to Komputy. */
  async requestService(u: SessionUser, b: RequestServiceDto) {
    const kind = b.kind === "extend" ? "trial" : b.kind;
    const title = {
      capacity: `More capacity (${b.need ?? "runs"}${b.amount ? ` → ${b.amount}` : ""})`,
      access: "Request full access",
      extend: "Extend trial",
      waitlist: "Join waitlist",
    }[b.kind];
    const id = await this.tx.run(async (tx) => {
      const open = await tx
        .select({ id: accessRequests.id })
        .from(accessRequests)
        .where(
          and(
            eq(accessRequests.tenantId, u.tenantId!),
            eq(accessRequests.scope, "platform"),
            eq(accessRequests.kind, kind),
            eq(accessRequests.service, b.service),
            eq(accessRequests.status, "new"),
          ),
        );
      if (open.length)
        throw refuse(
          "You already have an open request for this. We'll be in touch within 1 business day.",
          "request_open",
        );
      const rid = await this.platformRequest(
        tx,
        u,
        kind,
        b.service,
        "Services & usage",
        title,
        title,
        b.amount ? String(b.amount) : "",
        b.note,
      );
      await this.audit.record(tx, {
        action: "services.requested",
        entity: "access_request",
        entityId: rid,
        after: { kind: b.kind, service: b.service, requestId: rid },
      });
      return rid;
    });
    return { ref: reqCode(id) };
  }

  /** CA5: member requests (open + decided). */
  /** AC2/AC4 locked page: admin names for "Send to" (members can't list members) + the open request for this service, if any. */
  async locked(u: SessionUser, service: string) {
    return this.tx.run(async (tx) => {
      const ids = await this.notes.workspaceAdmins(tx, u.tenantId!);
      const admins = ids.length ? (await tx.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids))).sort((a, b) => a.name.localeCompare(b.name)) : [];
      const [r] = await tx.select({ code: accessRequests.code, at: accessRequests.createdAt }).from(accessRequests)
        .where(and(eq(accessRequests.tenantId, u.tenantId!), eq(accessRequests.service, service),
          or(and(eq(accessRequests.scope, "member"), eq(accessRequests.requesterId, u.id), eq(accessRequests.status, "open")),
            and(eq(accessRequests.scope, "platform"), inArray(accessRequests.status, ["new", "contacted", "negotiating"])))))
        .orderBy(desc(accessRequests.createdAt)).limit(1);
      return { admins, pending: r ? { ref: r.code ?? "", at: r.at.toISOString() } : null };
    });
  }

  async list(u: SessionUser) {
    return this.tx.run(async (tx) => {
      const rows = await tx
        .select({ r: accessRequests, who: users.name })
        .from(accessRequests)
        .leftJoin(users, eq(users.id, accessRequests.requesterId))
        .where(
          and(
            eq(accessRequests.tenantId, u.tenantId!),
            eq(accessRequests.scope, "member"),
          ),
        )
        .orderBy(desc(accessRequests.createdAt))
        .limit(100);
      return rows.map(({ r, who }) => {
        const d = r.details as Record<string, string | undefined>;
        const name = who ?? "Former member";
        return {
          id: r.id,
          who: name,
          initials: initials(name),
          title: d.title ?? `${name} asked for access`,
          meta: d.meta ?? "",
          age: ago(r.createdAt),
          kind: KIND[r.kind] ?? "grant",
          note: d.note,
          current: d.current ?? "None",
          requested: d.requested ?? r.service ?? "None",
          status: r.status as "open" | "approved" | "declined" | "forwarded",
        };
      });
    });
  }

  /** CA5: approve (grants the requested role), decline, or forward to Komputy sales. */
  async decide(u: SessionUser, id: string, b: DecideDto) {
    const pushed = await this.tx.run(async (tx) => {
      const [r] = await tx
        .select()
        .from(accessRequests)
        .where(
          and(
            eq(accessRequests.id, id),
            eq(accessRequests.tenantId, u.tenantId!),
            eq(accessRequests.scope, "member"),
          ),
        )
        .for("update");
      if (!r || r.status !== "open")
        throw refuse("This request was already handled.", "already_handled");
      const d = r.details as Record<string, string>;
      if (b.decision === "approved") {
        if (r.kind === "service")
          throw refuse(
            "This service isn't active in the workspace. Forward it to Komputy instead.",
            "service_inactive",
          );
        if (r.requesterId === u.id)
          throw refuse("You can't approve your own request.", "self_approval");
        const svc = r.service as "ecl" | "leases",
          role = ROLE_OF(d.requested ?? "");
        if (!(svc === "ecl" ? ECL_ROLES : LEASES_ROLES).includes(role as never))
          throw refuse(
            "This request doesn't name a valid role.",
            "invalid_role",
          );
        const [m] = await tx
          .select()
          .from(tenantMemberships)
          .where(
            and(
              eq(tenantMemberships.tenantId, u.tenantId!),
              eq(tenantMemberships.userId, r.requesterId!),
            ),
          );
        if (!m)
          throw refuse("The requester is no longer a member.", "member_gone");
        await tx
          .delete(memberServiceRoles)
          .where(
            and(
              eq(memberServiceRoles.membershipId, m.id),
              eq(memberServiceRoles.service, svc),
            ),
          );
        await tx
          .insert(memberServiceRoles)
          .values({
            id: newId(),
            tenantId: u.tenantId!,
            membershipId: m.id,
            service: svc,
            role,
          });
        await bumpAuthz(tx, u.tenantId!);
      }
      if (b.decision === "forwarded") {
        const [t] = await tx
          .select({ name: tenants.name })
          .from(tenants)
          .where(eq(tenants.id, u.tenantId!));
        const fid = newId();
        await tx
          .insert(accessRequests)
          .values({
            id: fid,
            code: reqCode(fid),
            tenantId: u.tenantId!,
            requesterId: r.requesterId,
            kind: "service",
            scope: "platform",
            status: "new",
            service: r.service,
            source: `Forwarded by ${u.name}`,
            details: {
              company: t.name,
              type: "Forwarded",
              services: [d.requested ?? r.service],
              size: "Forwarded by a member",
              message: b.reply,
            },
          });
        await tx
          .insert(requestEvents)
          .values({
            id: newId(),
            requestId: fid,
            actorId: u.id,
            kind: "created",
            note: `Forwarded from ${t.name} by ${u.name}`,
          });
      }
      await tx
        .update(accessRequests)
        .set({ status: b.decision, updatedAt: new Date() })
        .where(eq(accessRequests.id, r.id));
      await tx
        .insert(requestEvents)
        .values({
          id: newId(),
          requestId: r.id,
          actorId: u.id,
          kind: "decided",
          note: b.reply ?? b.decision,
        });
      const ids = r.requesterId
        ? await this.notes.notify(tx, [r.requesterId], {
            event: "requests",
            kind: "access",
            tenantId: u.tenantId!,
            title:
              b.decision === "approved"
                ? `Your request was approved: ${d.requested}`
                : b.decision === "declined"
                  ? `Your request was declined: ${d.requested}`
                  : "Your request was forwarded to Komputy",
            body: b.reply ? `${u.name}: “${b.reply}”` : `by ${u.name}`,
            href: "/hub",
          })
        : [];
      await this.audit.record(tx, {
        action: `request.${b.decision}`,
        entity: "access_request",
        entityId: r.id,
        after: {
          kind: r.kind,
          service: r.service,
          requested: d.requested,
          object: d.requested,
        },
      });
      return ids;
    });
    await this.notes.pushed(pushed);
    return { ok: true };
  }

  // ---------------------------------------------------------------- public site (no session)
  /** Same email + kind within 10 minutes → the existing request (double submits, retries). */
  private async recent(tx: Tx, email: string, kind: string) {
    const [r] = await tx
      .select({ id: accessRequests.id, code: accessRequests.code })
      .from(accessRequests)
      .where(
        and(
          eq(accessRequests.kind, kind),
          sql`lower(${accessRequests.details}->>'email') = ${email.toLowerCase()}`,
          gt(accessRequests.createdAt, new Date(Date.now() - 10 * 6e4)),
        ),
      );
    return r;
  }

  /** Contact / quote form → a new lead in the platform pipeline (PA5) + acknowledgement email. */
  async contact(b: ContactDto) {
    if (b.website) return { reference: "REQ-0000", name: "" }; // honeypot
    const e: Record<string, string> = {};
    if (b.name.trim().length < 2) e.name = "Enter your full name.";
    if (!isEmail(b.email)) e.email = "Enter a valid email address.";
    if (b.company.trim().length < 2) e.company = "Enter your company.";
    if (!b.country) e.country = "Choose your country.";
    if (!b.services.length) e.services = "Pick at least one service.";
    else if (b.services.some((s) => !svcOk(s)))
      e.services = "Unknown service selected.";
    if (b.message.length > 2000)
      e.message = "Keep the message under 2,000 characters.";
    if (!b.consent) e.consent = "Please agree to be contacted.";
    if (Object.keys(e).length) throw invalid(e);
    const first = b.name.trim().split(" ")[0];
    return this.tx.run(
      async (tx) => {
        const dupe = await this.recent(tx, b.email, "lead");
        if (dupe) return { reference: dupe.code, name: first };
        if (!(await this.allow("contact", 5, 3600)))
          throw new AppError(429, "rate_limited", TOO_MANY, {
            message: TOO_MANY,
          });
        const id = newId(),
          names = b.services.map((s) =>
            s === "credit-score" ? "Credit Risk & Scoring" : SERVICE_NAME[s],
          );
        await tx
          .insert(accessRequests)
          .values({
            id,
            code: reqCode(id),
            kind: "lead",
            scope: "platform",
            status: "new",
            service: b.services[0] ?? null,
            source: `Website · ${b.topic || "contact"}${b.pkg ? ` · ${b.pkg}` : ""}`,
            details: {
              title: `${b.company} · ${TYPE[b.topic] ?? "Quote"}`,
              type: TYPE[b.topic] ?? "Quote",
              company: b.company.trim(),
              country: b.country,
              services: names,
              size: b.size,
              message: b.message.trim() || undefined,
              time: b.time || undefined,
              contact: `${b.name.trim()} · ${b.email.trim()}`,
              email: b.email.trim(),
            },
          });
        await tx
          .insert(requestEvents)
          .values({
            id: newId(),
            requestId: id,
            actorId: null,
            kind: "created",
            note: `Website form (${b.topic || "contact"})`,
          });
        await this.mail.queue(tx, {
          to: b.email.trim(),
          template: "public.lead_ack",
          data: {
            code: reqCode(id),
            first,
            details: [
              ["Reference", reqCode(id)],
              ["Company", b.company.trim()],
              ["Services", names.join(", ")],
              ...(b.time ? [["Best time", b.time]] : []),
            ],
          },
        });
        await this.audit.record(tx, {
          action: "lead.created",
          entity: "access_request",
          entityId: id,
          tenantId: null,
          after: { requestId: id, topic: b.topic },
        });
        return { reference: reqCode(id), name: first };
      },
      { tenantId: null },
    );
  }

  /** Newsletter: consent record (scope `list`). Idempotent per email. */
  async subscribe(email: string, website?: string) {
    if (website) return { email: "" };
    const e = email.trim().slice(0, 254);
    if (!isEmail(e))
      throw invalid(
        { email: "Enter a valid email address." },
        "Enter a valid email address.",
      );
    return this.tx.run(
      async (tx) => {
        const [exists] = await tx
          .select({ id: accessRequests.id })
          .from(accessRequests)
          .where(
            and(
              eq(accessRequests.kind, "newsletter"),
              sql`lower(${accessRequests.details}->>'email') = ${e.toLowerCase()}`,
            ),
          );
        if (exists) return { email: e };
        if (!(await this.allow("subscribe", 10, 3600)))
          throw new AppError(429, "rate_limited", TOO_MANY);
        const id = newId();
        await tx
          .insert(accessRequests)
          .values({
            id,
            code: reqCode(id),
            kind: "newsletter",
            scope: "list",
            status: "subscribed",
            source: "Website footer",
            details: { email: e, consentAt: new Date().toISOString() },
          });
        return { email: e };
      },
      { tenantId: null },
    );
  }

  /** Waitlist for a service that isn't live yet → pipeline lead typed "Waitlist" + confirmation email. */
  async waitlist(email: string, service: string, website?: string) {
    if (website) return { email: "" };
    const e = email.trim().slice(0, 254);
    if (!isEmail(e))
      throw invalid(
        { email: "Enter a valid email address." },
        "Enter a valid email address.",
      );
    if (!svcOk(service))
      throw invalid({ service: "Unknown service." }, "Unknown service.");
    return this.tx.run(
      async (tx) => {
        const [exists] = await tx
          .select({ id: accessRequests.id })
          .from(accessRequests)
          .where(
            and(
              eq(accessRequests.kind, "waitlist"),
              eq(accessRequests.service, service),
              sql`lower(${accessRequests.details}->>'email') = ${e.toLowerCase()}`,
            ),
          );
        if (exists) return { email: e };
        if (!(await this.allow("waitlist", 10, 3600)))
          throw new AppError(429, "rate_limited", TOO_MANY);
        const id = newId(),
          name =
            service === "credit-score"
              ? "Credit Risk & Scoring"
              : SERVICE_NAME[service],
          domain = e.split("@")[1];
        await tx
          .insert(accessRequests)
          .values({
            id,
            code: reqCode(id),
            kind: "waitlist",
            scope: "platform",
            status: "new",
            service,
            source: "Website waitlist",
            details: {
              title: `${domain} · Waitlist`,
              type: "Waitlist",
              company: domain,
              services: [name],
              size: "",
              contact: e,
              email: e,
            },
          });
        await tx
          .insert(requestEvents)
          .values({
            id: newId(),
            requestId: id,
            actorId: null,
            kind: "created",
            note: `Joined the ${name} waitlist`,
          });
        await this.mail.queue(tx, {
          to: e,
          template: "public.waitlist",
          data: { service: name },
        });
        return { email: e };
      },
      { tenantId: null },
    );
  }
}
