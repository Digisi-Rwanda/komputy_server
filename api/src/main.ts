import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import { Logger } from "nestjs-pino";
import { AppModule } from "./app.module";
import { ENV, loadEnv, type Env } from "./core/config/env";
import { REDIS } from "./core/queue/redis";
import type IORedis from "ioredis";

export async function createApp() {
  const tp = loadEnv().TRUST_PROXY ?? "loopback"; // the Next.js rewrite locally; Render's proxy in production
  const adapter = new FastifyAdapter({
    trustProxy: tp === "true" || tp,
    bodyLimit: 1_048_576, // files never come through the API (presigned uploads)
    keepAliveTimeout: 75_000, // above the load balancer's idle timeout so it never reuses a socket we closed
    genReqId: (req: IncomingMessage) => {
      const h = req.headers["x-request-id"];
      const id = typeof h === "string" && /^[\w-]{1,64}$/.test(h) ? h : randomUUID();
      req.headers["x-request-id"] = id; // pino-http + CLS read it back from the raw request
      return id;
    },
  });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  const env = app.get<Env>(ENV);
  await app.register(helmet);
  await app.register(cookie);
  app.getHttpAdapter().getInstance().addHook("onSend", async (req, reply) => {
    if (req.url.startsWith("/api/") && !reply.hasHeader("cache-control")) void reply.header("cache-control", "no-store");
  });
  // Request latency samples per UTC hour for the staff Health page (p50/p95), 25 h retention.
  const redis = app.get<IORedis>(REDIS);
  app.getHttpAdapter().getInstance().addHook("onResponse", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.url.startsWith("/api/realtime/stream")) return;
    const k = `lat:${new Date().toISOString().slice(0, 13)}`;
    void redis.multi().lpush(k, Math.round(reply.elapsedTime)).ltrim(k, 0, 4999).expire(k, 90_000).exec().catch(() => null);
  });
  app.enableCors({ origin: env.WEB_ORIGIN.split(",").map((o) => o.trim()), credentials: true });
  app.setGlobalPrefix("api", { exclude: ["health", "health/ready"] });
  app.enableShutdownHooks();
  return { app, env };
}

if (require.main === module) {
  void (async () => {
    const { app, env } = await createApp();
    await app.listen({ port: env.PORT, host: "0.0.0.0" });
    app.getHttpServer().headersTimeout = 76_000; // must exceed keepAliveTimeout
  })();
}
