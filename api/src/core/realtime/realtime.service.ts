import { Inject, Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import type IORedis from "ioredis";
import { REDIS } from "../queue/redis";

/**
 * Realtime = invalidation hints, never data of record. Same wire format as workers/runtime/events.py:
 *   XADD rtlog:tenant:<id> MAXLEN ~1000 * m <json {type, tenantId, data, at}>   (replay, 24 h)
 *   PUBLISH rt:tenant:<id> <json {id, type, data}>                              (live)
 * and the same with `user:<id>` for per-user events (notifications).
 */
export type Target = { tenantId?: string | null; userId?: string | null };
export type RtEvent = { id: string; type: string; data: unknown };
type Listener = (e: RtEvent) => void;

export async function emitRealtime(redis: IORedis, t: Target, type: string, data: unknown) {
  const at = new Date().toISOString();
  for (const [kind, id] of [["tenant", t.tenantId], ["user", t.userId]] as const) {
    if (!id) continue;
    const log = `rtlog:${kind}:${id}`;
    const xid = await redis.xadd(log, "MAXLEN", "~", "1000", "*", "m", JSON.stringify({ type, tenantId: t.tenantId ?? null, data, at }));
    await redis.expire(log, 86_400);
    await redis.publish(`rt:${kind}:${id}`, JSON.stringify({ id: xid, type, data }));
  }
}

@Injectable()
export class RealtimeService implements OnApplicationShutdown {
  private readonly log = new Logger("realtime");
  private sub?: IORedis;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(@Inject(REDIS) private readonly redis: IORedis) {}

  emit(t: Target, type: string, data: unknown) { return emitRealtime(this.redis, t, type, data); }

  /** One-time ticket (60 s) so EventSource can authenticate without headers. */
  async ticket(userId: string, tenantId: string | null) {
    const t = randomBytes(24).toString("base64url");
    await this.redis.set(`rt:ticket:${t}`, JSON.stringify({ userId, tenantId }), "EX", 60);
    return t;
  }

  async redeem(ticket: string): Promise<{ userId: string; tenantId: string | null } | null> {
    const raw = await this.redis.getdel(`rt:ticket:${ticket}`);
    return raw ? (JSON.parse(raw) as { userId: string; tenantId: string | null }) : null;
  }

  /** Events after `lastId` from both logs, merged by id. shortcut: ids of two streams compared by time, fine for hints. */
  async replay(channels: string[], lastId: string): Promise<RtEvent[]> {
    const all: RtEvent[] = [];
    for (const ch of channels) {
      const rows = await this.redis.xrange(ch.replace(/^rt:/, "rtlog:"), `(${lastId}`, "+", "COUNT", 500);
      for (const [id, fields] of rows) {
        const m = JSON.parse(fields[1] ?? "{}") as { type: string; data: unknown };
        all.push({ id, type: m.type, data: m.data });
      }
    }
    return all.sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /** One PSUBSCRIBE rt:* per process, fanned out in memory to the open SSE streams. */
  subscribe(channels: string[], fn: Listener) {
    if (!this.sub) {
      this.sub = this.redis.duplicate();
      void this.sub.psubscribe("rt:tenant:*", "rt:user:*");
      this.sub.on("pmessage", (_p, ch, msg) => {
        const set = this.listeners.get(ch);
        if (!set) return;
        try { const e = JSON.parse(msg) as RtEvent; for (const l of set) l(e); } catch (err) { this.log.warn(`bad realtime message on ${ch}: ${(err as Error).message}`); }
      });
    }
    for (const ch of channels) (this.listeners.get(ch) ?? this.listeners.set(ch, new Set()).get(ch)!).add(fn);
    return () => { for (const ch of channels) this.listeners.get(ch)?.delete(fn); };
  }

  async onApplicationShutdown() { await this.sub?.quit().catch(() => null); }
}
