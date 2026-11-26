import { Inject, Injectable, Logger, type OnModuleInit } from "@nestjs/common";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, importPKCS8, importSPKI, jwtVerify, type CryptoKey, type JWK } from "jose";
import type IORedis from "ioredis";
import { ENV, type Env } from "../config/env";
import type { SessionUser } from "../http/context";
import { unauthenticated } from "../http/errors";
import { REDIS } from "../queue/redis";

export const ACCESS_TTL_S = 600;
export const REFRESH_TTL_S = 30 * 86_400;
export const STEP_UP_TTL_S = 300;
const ISS = "komputy", AUD = "komputy-api", ALG = "EdDSA";

/** Opaque token hashes (refresh, reset, verify, invite): keyed with APP_SECRET so a DB leak can't be replayed. */
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Access + step-up JWTs (EdDSA). Refresh tokens are opaque: `newOpaque()` gives raw + hash; the auth module stores the
 * hash with its family/rotation columns (plan §6 auth tables) and calls `denySessions` on revoke.
 */
@Injectable()
export class TokenService implements OnModuleInit {
  private readonly log = new Logger(TokenService.name);
  private priv!: CryptoKey;
  private pub!: CryptoKey;
  private jwk!: JWK;

  constructor(@Inject(ENV) private readonly env: Env, @Inject(REDIS) private readonly redis: IORedis) {}

  async onModuleInit() {
    if (this.env.JWT_PRIVATE_KEY.includes("BEGIN")) {
      this.priv = await importPKCS8(this.env.JWT_PRIVATE_KEY, ALG);
      this.pub = await importSPKI(this.env.JWT_PUBLIC_KEY, ALG, { extractable: true });
    } else {
      this.log.warn("JWT_PRIVATE_KEY is empty: using an EPHEMERAL dev keypair, sessions die on restart (make keys)");
      ({ privateKey: this.priv, publicKey: this.pub } = await generateKeyPair(ALG, { extractable: true }));
    }
    const jwk = await exportJWK(this.pub);
    this.jwk = { ...jwk, kid: await calculateJwkThumbprint(jwk), alg: ALG, use: "sig" };
  }

  /** Public key set for the web's proxy.ts (GET /api/auth/jwks). */
  jwks() { return { keys: [this.jwk] }; }

  private sign(claims: Record<string, unknown>, sub: string, ttl: number) {
    return new SignJWT(claims).setProtectedHeader({ alg: ALG, kid: this.jwk.kid })
      .setIssuer(ISS).setAudience(AUD).setSubject(sub).setIssuedAt().setExpirationTime(`${ttl}s`).sign(this.priv);
  }

  private async verify(token: string, typ: string) {
    const { payload } = await jwtVerify(token, this.pub, { issuer: ISS, audience: AUD, algorithms: [ALG] }).catch(() => { throw unauthenticated(); });
    if (payload.typ !== typ || typeof payload.sub !== "string" || typeof payload.sid !== "string") throw unauthenticated();
    return payload as typeof payload & { sub: string; sid: string };
  }

  signAccess(u: SessionUser) {
    const { id, ...claims } = u;
    return this.sign({ typ: "access", ...claims }, id, ACCESS_TTL_S);
  }

  async verifyAccess(token: string): Promise<SessionUser> {
    const p = await this.verify(token, "access");
    if (await this.denied(p.sid)) throw unauthenticated("Session revoked");
    return {
      id: p.sub, sid: p.sid, tenantId: (p.tenantId as string | null) ?? null, workspaceRole: (p.workspaceRole as SessionUser["workspaceRole"]) ?? null,
      services: (p.services as SessionUser["services"]) ?? { ecl: "none", leases: "none" }, staff: (p.staff as SessionUser["staff"]) ?? null,
      mfa: p.mfa === true, act: typeof p.act === "string" ? p.act : undefined, av: typeof p.av === "number" ? p.av : 0,
      email: String(p.email ?? ""), name: String(p.name ?? ""),
    };
  }

  /** Issued by the auth module after a fresh password/TOTP check. */
  signStepUp(u: SessionUser) { return this.sign({ typ: "step_up", sid: u.sid }, u.id, STEP_UP_TTL_S); }

  async verifyStepUp(token: string, u: SessionUser) {
    const p = await this.verify(token, "step_up").catch(() => null);
    return !!p && p.sub === u.id && p.sid === u.sid;
  }

  /** Random opaque token; store only `hash`. */
  newOpaque() {
    const raw = randomBytes(32).toString("base64url");
    return { raw, hash: this.hashOpaque(raw) };
  }
  hashOpaque(raw: string) { return createHmac("sha256", this.env.APP_SECRET).update(raw).digest("hex"); }

  /** Revoked sessions: their still-valid access tokens are refused until they expire anyway. */
  async denySessions(sids: string[]) {
    await Promise.all(sids.map((sid) => this.redis.set(`auth:deny:${sid}`, "1", "EX", ACCESS_TTL_S)));
  }
  private async denied(sid: string) {
    // Fail open only when Redis is down (logged): the token is still signed and short lived.
    return this.redis.get(`auth:deny:${sid}`).then((v) => v === "1", (e: Error) => { this.log.warn(`denylist unavailable: ${e.message}`); return false; });
  }
}
