import { z } from "zod";
import { dto } from "@/core/http/dto";

export class CreateUploadDto extends dto(z.object({ purpose: z.string().max(32), filename: z.string().min(1).max(200), contentType: z.string().max(200), size: z.number().int().positive() })) {}
export class CompleteDto extends dto(z.object({ parts: z.array(z.object({ partNumber: z.number().int().min(1).max(10000), etag: z.string().max(200) })).max(10000).optional() })) {}
export const UploadOut = z.object({ id: z.string(), mode: z.enum(["single", "multipart"]), url: z.string().nullable(), expiresAt: z.string(), parts: z.array(z.string()), partSize: z.number() });
export const FileOut = z.object({ id: z.string(), purpose: z.string(), filename: z.string(), contentType: z.string(), size: z.number(), status: z.string(), createdAt: z.string() });
export const DownloadOut = z.object({ url: z.string(), filename: z.string() });
