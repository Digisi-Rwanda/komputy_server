import { Injectable } from "@nestjs/common";
import { hash, verify } from "@node-rs/argon2";

// argon2id (the @node-rs default; Algorithm is a const enum, unusable under isolatedModules). Same parameters as the
// original web app and Python engine so their hashes verify unchanged.
const OPTS = { memoryCost: 65536, timeCost: 3, parallelism: 4 };

@Injectable()
export class PasswordService {
  private dummy?: Promise<string>;
  hash(pw: string) { return hash(pw, OPTS); }
  /** null hash (SSO-only account) fails closed after an equal-time dummy verify. */
  async verify(stored: string | null | undefined, pw: string) {
    if (!stored) {
      await verify(await (this.dummy ??= this.hash("timing-equaliser")), pw).catch(() => false);
      return false;
    }
    return verify(stored, pw).catch(() => false);
  }
}
