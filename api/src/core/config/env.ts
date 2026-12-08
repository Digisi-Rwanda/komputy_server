import { createPublicKey } from "node:crypto";
import { Global, Module } from "@nestjs/common";
import { z } from "zod";

const pem = z.string().transform((s) => s.replace(/\\n/g, "\n"));
export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().default(4100),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  APP_URL: z.string().url().default("http://localhost:3000"),
  DATABASE_URL: z.string().url(),
  DB_POOL_MAX: z.coerce.number().int().min(1).default(10),
  REDIS_URL: z.string().url(),
  BULLMQ_PREFIX: z.string().default("komputy"),
  JWT_PRIVATE_KEY: pem.default(""),
  JWT_PUBLIC_KEY: pem.default(""),
  APP_SECRET: z.string().min(32),
  S3_ENDPOINT: z.string().url(),
  /** Host the browser uses for presigned URLs (differs from S3_ENDPOINT inside docker). */
  S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_ACCESS_KEY: z.string(),
  S3_SECRET_KEY: z.string(),
  S3_BUCKET: z.string().default("komputy"),
  SMTP_URL: z.string().default("smtp://localhost:1050"),
  MAIL_FROM: z.string().default("Komputy <no-reply@komputy.local>"),
  RESEND_API_KEY: z.string().optional().transform((v) => v || undefined),
  LOG_LEVEL: z.string().default("info"),
  /** Fastify trustProxy: "true" or comma separated CIDRs/IPs. Defaults: loopback (Next.js rewrite), true in production (Render's proxy). */
  TRUST_PROXY: z.string().optional(),
  /** Worker heartbeat names /health/ready reports on (python names match Procfile.dev --name). */
  EXPECTED_WORKERS: z.string().default("nest-worker,py-ecl-io,py-ecl-calc,py-leases").transform((s) => s.split(",").map((n) => n.trim()).filter(Boolean)),
  GIT_SHA: z.string().optional(),
  RENDER_GIT_COMMIT: z.string().optional(),
  /** Lease intake: contracts are read by the python worker (qwen/llama on Cloudflare Workers AI, sonnet/opus on Claude); the API only reports which providers are configured. */
  CF_ACCOUNT_ID: z.string().optional().transform((v) => v || undefined),
  CF_AI_TOKEN: z.string().optional().transform((v) => v || undefined),
  CF_AI_GATEWAY: z.string().optional().transform((v) => v || undefined),
  ANTHROPIC_API_KEY: z.string().optional().transform((v) => v || undefined),
});
export type Env = z.infer<typeof EnvSchema>;

/** Parsed once at import; a bad env fails boot with every problem listed. */
export function loadEnv(src: NodeJS.ProcessEnv = process.env): Env {
  const r = EnvSchema.safeParse(src);
  if (!r.success) throw new Error(`Invalid environment:\n${r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  const e = r.data;
  if (e.JWT_PRIVATE_KEY.includes("BEGIN") && !e.JWT_PUBLIC_KEY) e.JWT_PUBLIC_KEY = createPublicKey(e.JWT_PRIVATE_KEY).export({ type: "spki", format: "pem" }).toString();
  e.GIT_SHA ??= e.RENDER_GIT_COMMIT;
  if (e.NODE_ENV === "production") {
    e.TRUST_PROXY ??= "true"; // Render terminates TLS in front of the service
    const bad: string[] = [];
    for (const k of ["WEB_ORIGIN", "APP_URL", "MAIL_FROM", "RESEND_API_KEY", "JWT_PRIVATE_KEY"] as const) if (!src[k]) bad.push(`${k}: required in production`);
    for (const k of ["WEB_ORIGIN", "APP_URL"] as const) if (/localhost|127\.0\.0\.1/.test(e[k])) bad.push(`${k}: must not point at localhost in production`);
    if (e.JWT_PRIVATE_KEY && !e.JWT_PRIVATE_KEY.includes("BEGIN")) bad.push("JWT_PRIVATE_KEY: must be an Ed25519 PKCS8 PEM");
    if (bad.length) throw new Error(`Invalid environment:\n${bad.map((b) => `  ${b}`).join("\n")}`);
  }
  return e;
}

export const ENV = Symbol("ENV");

@Global()
@Module({ providers: [{ provide: ENV, useFactory: () => loadEnv() }], exports: [ENV] })
export class ConfigModule {}
