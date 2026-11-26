import { ulid } from "ulid";

/** 26-char ULID: every primary key (matches the original varchar(26) ids and python-ulid in workers). */
export const newId = () => ulid();
export const iso = (t: number | Date = Date.now()) => new Date(t).toISOString();
