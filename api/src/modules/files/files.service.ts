import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { files } from "@/db/schema";
import { newId } from "@/core/db/ids";
import { TxService } from "@/core/db/tx";
import type { SessionUser } from "@/core/http/context";
import { AppError, forbidden, notFound } from "@/core/http/errors";
import { MAX_UPLOAD_BYTES, PART_BYTES, StorageService } from "@/core/storage/storage.service";
import { can, type Action } from "@/domain/auth/policy";
import { principalOf } from "@/core/auth/principal";

/** Who may upload / read each purpose. Service modules (ECL, leases) can also create rows themselves with the same key layout. */
export const PURPOSES: Record<string, { write: Action; read: Action; types: RegExp }> = {
  "ecl-input": { write: "ecl.prepare", read: "ecl.view", types: /^(application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|application\/vnd\.ms-excel|text\/csv)$/ },
  "ecl-report": { write: "ecl.review", read: "ecl.view", types: /.*/ },
  "lease-document": { write: "leases.prepare", read: "leases.view", types: /^(application\/pdf|image\/(png|jpeg)|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet))$/ },
  "lease-import": { write: "leases.prepare", read: "leases.view", types: /^(text\/csv|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet)$/ },
  "lease-report": { write: "leases.review", read: "leases.view", types: /.*/ },
  "audit-export": { write: "audit.view", read: "audit.view", types: /^text\/csv$/ },
};

/** Presigned uploads (single PUT ≤ 8 MB, multipart above, 20 MB cap) and authorised downloads. */
@Injectable()
export class FilesService {
  constructor(private readonly tx: TxService, private readonly storage: StorageService) {}

  private rule(u: SessionUser, purpose: string, mode: "write" | "read") {
    const r = PURPOSES[purpose];
    if (!r) throw new AppError(400, "unknown_purpose", "Unknown file purpose.");
    if (!can(principalOf(u), r[mode])) throw forbidden();
    return r;
  }

  async create(u: SessionUser, b: { purpose: string; filename: string; contentType: string; size: number }) {
    const r = this.rule(u, b.purpose, "write");
    if (!r.types.test(b.contentType)) throw new AppError(415, "unsupported_type", "This file type isn't allowed here.");
    if (b.size > MAX_UPLOAD_BYTES) throw new AppError(413, "file_too_large", "Files can be up to 20 MB.");
    const key = StorageService.key(u.tenantId, b.purpose, b.filename);
    const id = newId();
    if (b.size <= PART_BYTES) {
      const put = await this.storage.presignPut(key, b.contentType, b.size);
      await this.tx.run((tx) => tx.insert(files).values({ id, tenantId: u.tenantId, purpose: b.purpose, key, filename: b.filename, contentType: b.contentType, size: b.size, createdBy: u.id }));
      return { id, mode: "single" as const, url: put.url, expiresAt: put.expiresAt, parts: [] as string[], partSize: 0 };
    }
    const mp = await this.storage.createMultipart(key, b.contentType, b.size);
    await this.tx.run((tx) => tx.insert(files).values({ id, tenantId: u.tenantId, purpose: b.purpose, key, filename: b.filename, contentType: b.contentType, size: b.size, uploadId: mp.uploadId, createdBy: u.id }));
    return { id, mode: "multipart" as const, url: null, expiresAt: new Date(Date.now() + 3600e3).toISOString(), parts: mp.urls, partSize: mp.partSize };
  }

  private async row(u: SessionUser, id: string) {
    const [f] = await this.tx.run((tx) => tx.select().from(files).where(and(eq(files.id, id), eq(files.tenantId, u.tenantId!))));
    if (!f || f.status === "deleted") throw notFound("File");
    return f;
  }

  async complete(u: SessionUser, id: string, parts?: { partNumber: number; etag: string }[]) {
    const f = await this.row(u, id);
    this.rule(u, f.purpose, "write");
    if (f.status === "uploaded") return this.out(f);
    if (f.uploadId) {
      if (!parts?.length) throw new AppError(400, "parts_required", "Send the uploaded parts to finish.");
      await this.storage.completeMultipart(f.key, f.uploadId, parts);
    }
    const head = await this.storage.head(f.key);
    if (!head) throw new AppError(409, "upload_missing", "The upload didn't reach storage. Try again.");
    if (head.size > MAX_UPLOAD_BYTES) { await this.storage.delete(f.key); throw new AppError(413, "file_too_large", "Files can be up to 20 MB."); }
    const [up] = await this.tx.run((tx) => tx.update(files).set({ status: "uploaded", size: head.size, updatedAt: new Date() }).where(eq(files.id, f.id)).returning());
    return this.out(up);
  }

  async download(u: SessionUser, id: string) {
    const f = await this.row(u, id);
    this.rule(u, f.purpose, "read");
    if (f.status !== "uploaded") throw new AppError(409, "not_uploaded", "This file isn't ready yet.");
    return { url: await this.storage.presignGet(f.key, f.filename ?? undefined), filename: f.filename ?? "file" };
  }

  async get(u: SessionUser, id: string) {
    const f = await this.row(u, id);
    this.rule(u, f.purpose, "read");
    return this.out(f);
  }

  private out(f: typeof files.$inferSelect) {
    return { id: f.id, purpose: f.purpose, filename: f.filename ?? "", contentType: f.contentType ?? "", size: f.size ?? 0, status: f.status, createdAt: f.createdAt.toISOString() };
  }
}
