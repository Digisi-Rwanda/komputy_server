import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

export const DB = Symbol("DB");
export const createDb = (url: string, max: number) =>
  drizzle(postgres(url, { max, idle_timeout: 30, connect_timeout: 5, onnotice: () => {} }), { schema });
export type Db = ReturnType<typeof createDb>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
