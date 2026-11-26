import { z } from "zod";
import { invalid } from "../http/errors";

export const pageQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) });
export type PageQuery = z.infer<typeof pageQuery>;

type Key = readonly (string | number)[];
const encode = (key: Key) => Buffer.from(JSON.stringify(key)).toString("base64url");

/** Opaque keyset cursor → last row's sort key(s); null when absent, 422 when malformed. */
export function decodeCursor(c: string | undefined): (string | number)[] | null {
  if (!c) return null;
  try {
    const v: unknown = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v;
  } catch { /* fall through */ }
  throw invalid({ cursor: "Invalid cursor" });
}

/** Fetch limit+1 rows, then call this. */
export function page<T>(rows: T[], limit: number, keyOf: (r: T) => Key) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? encode(keyOf(items[items.length - 1])) : null };
}
