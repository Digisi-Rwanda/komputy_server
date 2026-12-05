import { Global, Inject, Injectable, Module } from "@nestjs/common";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CopyObjectCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";
import { ENV, type Env } from "../config/env";
import { newId } from "../db/ids";

const TTL = 300;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // current product limit (workbooks)
export const PART_BYTES = 8 * 1024 * 1024;

/** S3/MinIO. Browsers upload/download with presigned URLs; bytes never pass through the API. */
@Injectable()
export class StorageService {
  readonly bucket: string;
  readonly s3: S3Client;
  /** Signs with the host the browser can reach (S3_PUBLIC_ENDPOINT). */
  private readonly signer: S3Client;

  constructor(@Inject(ENV) env: Env) {
    this.bucket = env.S3_BUCKET;
    const mk = (endpoint: string) => new S3Client({
      endpoint, region: env.S3_REGION, forcePathStyle: true,
      // R2 (region "auto") and browsers PUTting presigned URLs can't supply the SDK's default CRC32 checksums.
      requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
      credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
    });
    this.s3 = mk(env.S3_ENDPOINT);
    this.signer = env.S3_PUBLIC_ENDPOINT ? mk(env.S3_PUBLIC_ENDPOINT) : this.s3;
  }

  /** `t/<tenant>/<purpose>/<ulid>/<filename>`: tenant first so purge_tenant deletes one prefix. */
  static key(tenantId: string | null, purpose: string, filename = "file") {
    return `${tenantId ? `t/${tenantId}` : "global"}/${purpose}/${newId()}/${filename.replace(/[^\w.-]/g, "_").slice(0, 120)}`;
  }

  async presignPut(key: string, contentType: string, size: number) {
    const url = await getSignedUrl(this.signer, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: size }), { expiresIn: TTL });
    return { url, key, expiresAt: new Date(Date.now() + TTL * 1000).toISOString() };
  }

  presignGet(key: string, filename?: string, ttl = TTL) {
    return getSignedUrl(this.signer, new GetObjectCommand({
      Bucket: this.bucket, Key: key,
      ResponseContentDisposition: filename ? `attachment; filename="${filename.replace(/["\\\r\n]/g, "_")}"` : undefined,
    }), { expiresIn: ttl });
  }

  /** Multipart: create → presign each part → browser PUTs parts → complete with their ETags. */
  async createMultipart(key: string, contentType: string, size: number) {
    const { UploadId } = await this.s3.send(new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }));
    const parts = Math.max(1, Math.ceil(size / PART_BYTES));
    const urls = await Promise.all(Array.from({ length: parts }, (_, i) =>
      getSignedUrl(this.signer, new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId, PartNumber: i + 1 }), { expiresIn: 3600 })));
    return { key, uploadId: UploadId!, partSize: PART_BYTES, urls };
  }

  async completeMultipart(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]) {
    await this.s3.send(new CompleteMultipartUploadCommand({
      Bucket: this.bucket, Key: key, UploadId: uploadId,
      MultipartUpload: { Parts: parts.sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    }));
  }

  async abortMultipart(key: string, uploadId: string) {
    await this.s3.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }

  /** null when missing. */
  async head(key: string) {
    try {
      const h = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: h.ContentLength ?? 0, contentType: h.ContentType ?? null, etag: h.ETag ?? null };
    } catch (e) {
      if (e instanceof Error && (e.name === "NotFound" || e.name === "NoSuchKey")) return null;
      throw e;
    }
  }

  async put(key: string, body: Uint8Array | string, contentType: string) {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async getStream(key: string) {
    return (await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))).Body as Readable;
  }

  async delete(key: string) { await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })); }

  async move(from: string, to: string) {
    await this.s3.send(new CopyObjectCommand({ Bucket: this.bucket, Key: to, CopySource: `${this.bucket}/${encodeURIComponent(from)}` }));
    await this.delete(from);
  }
}

@Global()
@Module({ providers: [StorageService], exports: [StorageService] })
export class StorageModule {}
