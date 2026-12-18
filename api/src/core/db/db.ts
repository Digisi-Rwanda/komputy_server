import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

export const DB = Symbol("DB");
/** `system`: every connection sees all tenants' rows (the seed). The app never passes it: TxService decides per transaction. */
export const createDb = (url: string, max: number, system = false) =>
  drizzle(postgres(url, { max, idle_timeout: 30, connect_timeout: 5, onnotice: () => {}, ...(system && { connection: { "app.system": "on" } as Record<string, string> }) }), { schema });
export type Db = ReturnType<typeof createDb>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
