// Zod request/response schemas for platform (owner: N4). Shapes follow komputy_web/src/{data,mock}/platform.ts.
import { z } from "zod";
import { dto, id, isoDate } from "@/core/http/dto";

export const SERVICE = z.enum(["ecl", "leases"]);
const reason = z.string().trim().min(3, "A reason is required").max(500);
const serviceState = z.string(); // ServiceState on the web (active | trial | trial-expired | suspended | expired | requested)
const tone = z.string();

// ---- reads ----
export const PWorkspaceOut = z.object({
  id: z.string(),
  name: z.string(),
  country: z.string(),
  owner: z.string(),
  email: z.string(),
  services: z.array(z.tuple([z.string(), serviceState])),
  trialEnds: z.string().optional(),
  usage: z.array(z.tuple([z.string(), z.number(), z.number()])),
  last: z.string(),
  am: z.string().optional(),
  inactiveDays: z.number(),
  paying: z.boolean(),
});
export const WorkspacesOut = z.array(PWorkspaceOut);

export const OverviewOut = z.object({
  stats: z.array(z.tuple([z.string(), z.string(), z.string(), z.string()])),
  adoption: z.array(z.tuple([z.string(), z.number(), z.string()])),
  waitlist: z.array(z.tuple([z.string(), z.number()])),
  byState: z.array(
    z.object({
      m: z.string(),
      trial: z.number(),
      active: z.number(),
      suspended: z.number(),
      expired: z.number(),
    }),
  ),
  trials: WorkspacesOut,
});

export const LeadOut = z.object({
  id: z.string(),
  code: z.string(),
  stage: z.string(),
  type: z.string(),
  company: z.string(),
  services: z.array(z.string()),
  size: z.string(),
  source: z.string(),
  age: z.string(),
  assignee: z.string().optional(),
  assigneeId: z.string().optional(),
  workspace: z.string().optional(),
  contact: z.string().optional(),
  message: z.string().optional(),
  timeline: z.array(z.string()),
});
export const LeadsOut = z.array(LeadOut);

const AuditRow = z.object({
  id: z.string(),
  at: z.string(),
  actor: z.string(),
  actorId: z.string().nullable(),
  action: z.string(),
  ws: z.string(),
  wsId: z.string().nullable(),
  detail: z.string(),
  reason: z.string(),
});
export const AuditOut = z.object({
  rows: z.array(AuditRow),
  nextCursor: z.string().nullable(),
});

export const DetailOut = z.object({
  workspace: PWorkspaceOut,
  /** Lease intake AI spend this calendar month (contracts read, USD). */
  intakeAi: z.object({ enabled: z.boolean(), contracts: z.number(), cost: z.number() }).optional(),
  tenant: z.object({
    slug: z.string(),
    plan: z.string(),
    createdAt: z.string(),
    status: z.string(),
    supportPolicy: z.enum(["approve", "auto", "never"]),
    accountManager: z.string().optional(),
    accountManagerId: z.string().nullable(),
    currency: z.string(),
    engineVersionPin: z.string().nullable(),
  }),
  services: z.array(
    z.object({
      service: SERVICE,
      state: z.string(),
      trialEndsAt: z.string().nullable(),
      startsAt: z.string().nullable(),
      endsAt: z.string().nullable(),
      limits: z.record(z.string(), z.number()),
      watermark: z.boolean(),
      contractRef: z.string().nullable(),
      priceNote: z.string().nullable(),
      clientMessage: z.string().nullable(),
    }),
  ),
  members: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
      mfa: z.boolean(),
      last: z.string(),
      verified: z.boolean(),
      active: z.boolean(),
    }),
  ),
  notes: z.array(z.object({ body: z.string(), by: z.string() })),
  sessions: z.array(
    z.object({
      id: z.string(),
      staff: z.string(),
      staffId: z.string(),
      reason: z.string(),
      minutes: z.number(),
      status: z.string(),
      startsAt: z.string().nullable(),
      endsAt: z.string().nullable(),
      actions: z.number(),
    }),
  ),
  usageSeries: z.array(
    z.object({ m: z.string(), runs: z.number(), leases: z.number() }),
  ),
  requests: LeadsOut,
  audit: z.array(AuditRow),
});

export const PeopleOut = z.object({
  people: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      ws: z.array(z.string()),
      mfa: z.boolean(),
      last: z.string(),
      status: z.enum(["active", "disabled"]),
    }),
  ),
  staff: z.array(z.tuple([z.string(), z.string(), z.string(), z.string()])), // [id, name, email, role]
});

const Pkg = z.object({
  name: z.string().trim().min(1).max(40),
  price: z.string().max(40),
  unit: z.string().max(40),
  detail: z.string().max(200),
  cta: z.string().trim().min(1).max(24),
  featured: z.boolean(),
  features: z.array(z.string().max(80)).max(12),
});
export const CatalogDraft = z.object({
  services: z
    .array(
      z.object({
        name: z.string().max(60),
        status: z.enum(["live", "soon", "hidden"]),
      }),
    )
    .max(20),
  packages: z.array(Pkg).min(1).max(6),
  trialDefaults: z.array(z.tuple([z.string(), z.string()])).max(6),
});
export const CatalogOut = z.object({
  draft: CatalogDraft.nullable(),
  published: CatalogDraft.nullable(),
  publishedAt: z.string().nullable(),
  publishedBy: z.string().nullable(),
});

export const EnginesOut = z.object({
  running: z.record(z.string(), z.string().nullable()),
  versions: z.array(
    z.object({
      id: z.string(),
      svc: z.string(),
      service: SERVICE,
      v: z.string(),
      status: z.string(),
      released: z.string(),
      ws: z.number(),
      notes: z.array(z.string()),
    }),
  ),
});

export const HealthOut = z.object({
  status: z.string(),
  version: z.string(),
  rows: z.array(z.tuple([z.string(), z.string(), tone])),
  latency: z.array(z.object({ h: z.string(), p50: z.number().nullable(), p95: z.number().nullable() })),
  incidents: z.array(z.tuple([z.string(), z.string(), z.string()])),
  workers: z.record(
    z.string(),
    z.object({
      status: z.string(),
      version: z.string().optional(),
      at: z.string().optional(),
    }),
  ),
  queues: z.record(z.string(), z.record(z.string(), z.number()).nullable()),
});

export const Ok = z.object({ ok: z.literal(true) });
export const IdOut = z.object({ id: z.string() });
export const ProposedOut = z.object({ proposed: z.boolean() });
export const StatusOut = z.object({ status: z.string() });

// ---- inputs ----
export const ChangeEntitlement = z.object({
  service: SERVICE,
  kind: z.enum(["trial", "extend", "units", "activate", "suspend", "expire"]),
  reason,
  days: z.number().int().min(1).max(30).optional(),
  limits: z
    .record(z.string(), z.number().int().min(0).max(10_000_000))
    .optional(),
  startsAt: isoDate.optional(),
  endsAt: isoDate.optional(),
  contractRef: z.string().max(60).optional(),
  priceNote: z.string().max(200).optional(),
  clientMessage: z.string().max(1000).optional(),
  watermark: z.boolean().optional(),
  linkedRequest: id.optional(),
});
export class ChangeEntitlementDto extends dto(ChangeEntitlement) {}
export class WorkspaceStatusDto extends dto(
  z.object({ suspend: z.boolean(), reason }),
) {}
export class IntakeAiDto extends dto(z.object({ enabled: z.boolean(), reason })) {}
export class CreateWorkspaceDto extends dto(
  z.object({
    name: z.string().trim().min(2).max(80),
    ownerEmail: z.email().max(254),
    country: z.string().max(64),
    services: z.array(SERVICE).max(2).default([]),
  }),
) {}
export class AccountManagerDto extends dto(
  z.object({ userId: id.nullable() }),
) {}
export class NoteDto extends dto(
  z.object({ body: z.string().trim().min(1).max(2000) }),
) {}
export class LeadPatchDto extends dto(
  z.object({
    stage: z
      .enum(["new", "contacted", "negotiating", "won", "lost"])
      .optional(),
    note: z.string().trim().max(1000).optional(),
    assigneeId: id.nullable().optional(),
  }),
) {}
export class StaffRoleDto extends dto(
  z.object({ role: z.enum(["admin", "sales", "support"]) }),
) {}
export class AddStaffDto extends dto(
  z.object({
    email: z.email().max(254),
    role: z.enum(["admin", "sales", "support"]),
  }),
) {}
export class ReasonDto extends dto(z.object({ reason })) {}
export class MfaResetDto extends dto(
  z.object({
    note: z
      .string()
      .trim()
      .min(10, "Describe how you verified the person (min 10 characters)")
      .max(500),
  }),
) {}
export class CatalogDto extends dto(
  z.object({ draft: CatalogDraft, publish: z.boolean() }),
) {}
export class SupportRequestDto extends dto(
  z.object({
    reason: z
      .string()
      .trim()
      .min(10, "Give a specific reason (min 10 characters)")
      .max(300),
    minutes: z.union([z.literal(30), z.literal(60), z.literal(120)]),
  }),
) {}
export class PromoteDto extends dto(
  z.object({ service: SERVICE, version: z.string().min(1).max(32) }),
) {}
export class PurgeDto extends dto(
  z.object({ confirm: z.string().min(1).max(80), reason }),
) {}
export const AuditQuery = z.object({
  q: z.string().max(100).optional(),
  action: z.string().max(64).optional(),
  tenantId: id.optional(),
  actorId: id.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export class AuditQueryDto extends dto(AuditQuery) {}
export class SupportDecisionDto extends dto(
  z.object({ note: z.string().max(300).optional() }),
) {}
