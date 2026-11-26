import { Controller, Get, Headers, Query, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { Public } from "../auth/decorators";
import type { SessionUser } from "../http/context";
import { RawResponse } from "../http/envelope";
import { AppError } from "../http/errors";
import { CurrentUser } from "../auth/decorators";
import { Route } from "../http/route";
import { RealtimeService } from "./realtime.service";

@Controller("realtime")
export class RealtimeController {
  constructor(private readonly rt: RealtimeService) {}

  @Get("ticket")
  @Route({ auth: "user", out: z.object({ ticket: z.string() }) })
  async ticket(@CurrentUser() u: SessionUser) {
    return { ticket: await this.rt.ticket(u.id, u.tenantId) };
  }

  /** SSE: `GET /api/realtime/stream?ticket=…` ; Last-Event-ID (header or ?lastEventId) replays missed hints. */
  @Get("stream")
  @Public()
  @RawResponse()
  async stream(@Query("ticket") ticket: string, @Query("lastEventId") qLast: string | undefined, @Headers("last-event-id") hLast: string | undefined, @Res() reply: FastifyReply) {
    const who = ticket ? await this.rt.redeem(ticket) : null;
    if (!who) throw new AppError(401, "unauthenticated", "Invalid or expired realtime ticket");
    const channels = [`rt:user:${who.userId}`, ...(who.tenantId ? [`rt:tenant:${who.tenantId}`] : [])];
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    const send = (e: { id: string; type: string; data: unknown }) => res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);
    const unsubscribe = this.rt.subscribe(channels, send);
    const last = hLast ?? qLast;
    if (last && /^\d+-\d+$/.test(last)) for (const e of await this.rt.replay(channels, last)) send(e);
    res.write(": connected\n\n");
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    res.on("close", () => { clearInterval(ping); unsubscribe(); });
  }
}
