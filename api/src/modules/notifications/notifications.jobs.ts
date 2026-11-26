import { Injectable } from "@nestjs/common";
import type { NotifyDispatchPayload } from "@/contracts/jobs";
import { TxService } from "@/core/db/tx";
import { Job } from "@/core/queue/queues";
import type { NotifyEvent, NotifyKind } from "@/domain/notify-events";
import type { z } from "zod";
import { link } from "../workspaces/shared";
import { NotificationsService } from "./notifications.service";

/** Engine notice (original engine.outbox_events `notify` payload), sent by Python / ECL / leases via `notify.dispatch`. */
type EngineNotice = { to: string[] | "*" | "*reviewers"; event: NotifyEvent; kind: NotifyKind; title: string; body: string; href?: string | null; action?: string | null; exclude?: string[] };

@Injectable()
export class NotificationsJobs {
  constructor(private readonly tx: TxService, private readonly notes: NotificationsService) {}

  /** payload { tenantId, event: "notify", data: EngineNotice }: in-app + email per each recipient's preferences. */
  @Job("notify.dispatch")
  async dispatch(p: z.infer<typeof NotifyDispatchPayload>) {
    if (!p.tenantId) return { delivered: 0 };
    const n = p.data as EngineNotice;
    const tenantId = p.tenantId;
    const ids = await this.tx.run(async (tx) => {
      const to = await this.notes.recipients(tx, tenantId, n.to, n.kind, n.exclude);
      return this.notes.notify(tx, to, {
        event: n.event, kind: n.kind, tenantId, title: n.title, body: n.body, href: n.href ?? undefined, action: n.action ?? undefined,
        email: { subject: n.title, message: { preview: n.title, headline: n.title, paragraphs: [n.body], ...(n.href && { cta: { label: n.action ?? "Open", href: link(n.href) } }) } },
      });
    }, { tenantId });
    await this.notes.pushed(ids);
    return { delivered: ids.length };
  }
  // NA2 digest cron: platform/system.jobs.ts `notifications.digest` (N4).
}
