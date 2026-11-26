import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadEnv } from "./env";

const base = { DATABASE_URL: "postgres://u:p@db:5432/k", REDIS_URL: "rediss://u:p@r:6379/1", APP_SECRET: "x".repeat(32), S3_ENDPOINT: "https://a.r2.cloudflarestorage.com", S3_ACCESS_KEY: "a", S3_SECRET_KEY: "s" };
const priv = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const prod = { ...base, NODE_ENV: "production", WEB_ORIGIN: "https://app.komputy.com", APP_URL: "https://app.komputy.com", MAIL_FROM: "K <no-reply@komputy.com>", RESEND_API_KEY: "re_x", JWT_PRIVATE_KEY: priv };

describe("loadEnv", () => {
  it("defaults locally", () => expect(loadEnv(base).EXPECTED_WORKERS).toEqual(["nest-worker", "py-ecl-io", "py-ecl-calc", "py-leases"]));
  it("production: derives the public key, trusts the proxy, falls back to RENDER_GIT_COMMIT", () => {
    const e = loadEnv({ ...prod, RENDER_GIT_COMMIT: "abc" });
    expect(e.JWT_PUBLIC_KEY).toContain("BEGIN PUBLIC KEY");
    expect(e.TRUST_PROXY).toBe("true");
    expect(e.GIT_SHA).toBe("abc");
  });
  it("production: refuses missing settings and localhost origins", () => {
    expect(() => loadEnv({ ...prod, RESEND_API_KEY: "" })).toThrow(/RESEND_API_KEY/);
    expect(() => loadEnv({ ...prod, APP_URL: "http://localhost:3000" })).toThrow(/APP_URL: must not/);
  });
});
