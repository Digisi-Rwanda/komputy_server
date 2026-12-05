import { Injectable, Logger } from "@nestjs/common";
import { eq, sql } from "drizzle-orm";
import { TxService } from "@/core/db/tx";
import { MailService } from "@/core/mail/mail.service";
import { Job } from "@/core/queue/queues";
import { StorageService } from "@/core/storage/storage.service";
import { zip } from "@/core/storage/zip";
import { tenants, users } from "@/db/schema";

// Staff-only or internal tables stay out of a customer export.
const SKIP = new Set(["outbox", "workspace_notes", "invitations", "user_notifications", "lease_alerts_sent"]);
// shortcut: rows per table capped (in memory zip); stream per table if a workspace needs more than this in one export.
const CAP = 50_000;
const WEEK = 7 * 86_400;

/** nest-worker handlers for workspaces. Its crons (auth.cleanup, workspaces.close_expired, entitlements.expire, trial reminders, digest) live in platform/system.jobs.ts (N4). */
@Injectable()
export class WorkspacesJobs {
  private readonly log = new Logger("workspaces.export");
  constructor(private readonly tx: TxService, private readonly storage: StorageService, private readonly mail: MailService) {}

  /** N8: every tenant table as <table>.json (+ manifest.json) in one zip, emailed as a 7-day link. */
  @Job("workspaces.export")
  async export(p: { tenantId: string; requestedBy: string }) {
    const { entries, manifest, name, email } = await this.tx.run(async (tx) => {
      const tables = (await tx.execute(sql`select table_name as t from information_schema.columns where table_schema = 'public' and column_name = 'tenant_id' order by 1`)) as unknown as { t: string }[];
      const entries: { name: string; data: Buffer }[] = [];
      const manifest: Record<string, { rows: number; truncated: boolean }> = {};
      for (const { t } of tables.filter((x) => !SKIP.has(x.t))) {
        const [{ n }] = (await tx.execute(sql`select count(*)::int as n from ${sql.identifier(t)} where tenant_id = ${p.tenantId}`)) as unknown as { n: number }[];
        const [{ j }] = (await tx.execute(sql`select coalesce(json_agg(x), '[]'::json) as j from (select * from ${sql.identifier(t)} where tenant_id = ${p.tenantId} limit ${CAP}) x`)) as unknown as { j: unknown }[];
        entries.push({ name: `${t}.json`, data: Buffer.from(JSON.stringify(j)) });
        manifest[t] = { rows: n, truncated: n > CAP };
      }
      const [t] = await tx.select({ name: tenants.name, slug: tenants.slug }).from(tenants).where(eq(tenants.id, p.tenantId));
      const [me] = await tx.select({ email: users.email }).from(users).where(eq(users.id, p.requestedBy));
      return { entries, manifest, name: t?.slug ?? p.tenantId, email: me?.email };
    }, { tenantId: p.tenantId });
    const body = zip([{ name: "manifest.json", data: Buffer.from(JSON.stringify({ tenantId: p.tenantId, exportedAt: new Date().toISOString(), tables: manifest }, null, 2)) }, ...entries]);
    const file = `komputy-${name}-${new Date().toISOString().slice(0, 10)}.zip`;
    const key = StorageService.key(p.tenantId, "workspace-export", file);
    await this.storage.put(key, body, "application/zip");
    const url = await this.storage.presignGet(key, file, WEEK);
    if (email)
      await this.tx.run((tx) => this.mail.queue(tx, { to: email, template: "notification", data: { title: "Your workspace export is ready", body: `The download link works for 7 days. It holds ${entries.length} tables as JSON.`, url, action: "Download export" } }), { tenantId: p.tenantId });
    this.log.log({ tenantId: p.tenantId, bytes: body.length }, "export_ready");
    return { key, bytes: body.length };
  }
}
