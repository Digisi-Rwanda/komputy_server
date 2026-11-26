import { Global, Inject, Injectable, Logger, Module } from "@nestjs/common";
import { eq } from "drizzle-orm";
import nodemailer, { type Transporter } from "nodemailer";
import { Resend } from "resend";
import { emailOutbox } from "@/db/schema";
import { ENV, type Env } from "../config/env";
import { DB, type Db, type Tx } from "../db/db";
import { newId } from "../db/ids";
import { OutboxService } from "../db/outbox";
import { Job } from "../queue/queues";
import { TEMPLATES, type TemplateKey } from "./templates";

export type MailRequest = { to: string; template: TemplateKey; data: Record<string, unknown> };

/**
 * Outbox driven: `queue()` writes an email_outbox row + an `email.send` job in the caller's tx; the nest-worker
 * renders and sends (Resend when RESEND_API_KEY is set, SMTP/Mailpit otherwise).
 */
@Injectable()
export class MailService {
  private readonly log = new Logger("mail");
  private readonly smtp?: Transporter;
  private readonly resend?: Resend;

  constructor(@Inject(ENV) private readonly env: Env, @Inject(DB) private readonly db: Db, private readonly outbox: OutboxService) {
    if (env.RESEND_API_KEY) this.resend = new Resend(env.RESEND_API_KEY);
    else this.smtp = nodemailer.createTransport(env.SMTP_URL);
  }

  async queue(tx: Tx, m: MailRequest) {
    const id = newId();
    await tx.insert(emailOutbox).values({ id, taskName: m.template, payload: { to: m.to, data: m.data }, status: "pending" });
    // email.send is routed to `critical` by its contract: a notification backlog on `default` never delays a sign-in mail.
    await this.outbox.add(tx, { type: "email.send", payload: { emailId: id } });
    return id;
  }

  @Job("email.send")
  async handle({ emailId }: { emailId: string }) {
    const [row] = await this.db.select().from(emailOutbox).where(eq(emailOutbox.id, emailId));
    if (!row || row.status === "sent") return { sent: false };
    const { to, data } = row.payload as { to: string; data: Record<string, unknown> };
    const render = TEMPLATES[row.taskName as TemplateKey];
    if (!render) throw new Error(`unknown email template ${row.taskName}`);
    try {
      await this.send(to, render(data));
      await this.db.update(emailOutbox).set({ status: "sent", dispatchedAt: new Date() }).where(eq(emailOutbox.id, emailId));
      return { sent: true };
    } catch (e) {
      await this.db.update(emailOutbox).set({ status: "failed", dispatchAttempts: row.dispatchAttempts + 1, lastDispatchError: (e as Error).message.slice(0, 500) }).where(eq(emailOutbox.id, emailId));
      throw e; // BullMQ retries
    }
  }

  private async send(to: string, r: { subject: string; html: string; text: string }) {
    if (this.resend) {
      const { error } = await this.resend.emails.send({ from: this.env.MAIL_FROM, to, subject: r.subject, html: r.html, text: r.text });
      if (error) throw new Error(error.message);
    } else await this.smtp!.sendMail({ from: this.env.MAIL_FROM, to, subject: r.subject, html: r.html, text: r.text });
    this.log.log({ event: "mail.sent", to: to.replace(/(.).*@/, "$1***@"), subject: r.subject });
  }
}

@Global()
@Module({ providers: [MailService], exports: [MailService] })
export class MailModule {}
