import { Inject, Injectable } from "@nestjs/common";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { authenticator } from "otplib";
import { ENV, type Env } from "../config/env";

authenticator.options = { window: 1 }; // ±30 s clock drift
const STEP_MS = 30_000;

/** TOTP + backup codes; secrets are AES-256-GCM encrypted at rest with a key derived from APP_SECRET. */
@Injectable()
export class TotpService {
  private readonly key: Buffer;
  constructor(@Inject(ENV) env: Env) { this.key = createHash("sha256").update(`totp:${env.APP_SECRET}`).digest(); }

  newSecret() { return authenticator.generateSecret(); }
  uri(account: string, secret: string) { return authenticator.keyuri(account, "Komputy", secret); }
  /** Matched time step (persist it to block replays: only accept step > last), or null. */
  verify(token: string, secret: string): number | null {
    if (!/^\d{6}$/.test(token)) return null;
    const delta = authenticator.checkDelta(token, secret);
    return delta === null ? null : Math.floor(Date.now() / STEP_MS) + delta;
  }
  encrypt(plain: string) {
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
  }
  decrypt(enc: string) {
    const [iv, tag, body] = enc.split(".").map((s) => Buffer.from(s, "base64url"));
    const d = createDecipheriv("aes-256-gcm", this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString("utf8");
  }
  /** 10 one-time codes; store sha256 of each. */
  backupCodes() {
    const codes = Array.from({ length: 10 }, () => randomBytes(5).toString("hex"));
    return { codes, hashes: codes.map((c) => createHash("sha256").update(c).digest("hex")) };
  }
}
