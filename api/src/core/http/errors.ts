import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { ZodValidationException } from "nestjs-zod";
import { ZodError } from "zod";

/** The only error type services throw for expected failures. errorType is the stable code the web switches on. */
export class AppError extends Error {
  constructor(readonly status: number, readonly errorType: string, message: string, readonly fields?: Record<string, string>, readonly data?: Record<string, unknown>) {
    super(message);
  }
}
export const badRequest = (msg: string) => new AppError(400, "bad_request", msg);
export const unauthenticated = (msg = "Not signed in") => new AppError(401, "unauthenticated", msg);
export const forbidden = (msg = "Forbidden") => new AppError(403, "forbidden", msg);
export const notFound = (what: string) => new AppError(404, "not_found", `${what} not found`);
export const conflict = (msg: string) => new AppError(409, "conflict", msg);
export const invalid = (fields: Record<string, string>, msg = "Validation failed") => new AppError(422, "validation", msg, fields);
export const rateLimited = () => new AppError(429, "rate_limited", "Too many requests. Try again shortly.");

type Detail = { loc: (string | number)[]; msg: string }[];
const zodDetail = (e: ZodError): Detail => e.issues.map((i) => ({ loc: ["body", ...i.path.map((p) => (typeof p === "symbol" ? String(p) : p))], msg: i.message }));

@Catch()
export class AppExceptionFilter implements ExceptionFilter {
  private readonly log = new Logger("Exception");

  catch(err: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    let status = 500, errorType = "internal", message = "Internal server error", detail: Detail | undefined, data: Record<string, unknown> | null = null;
    if (err instanceof AppError) {
      ({ status, errorType, message } = err);
      data = err.data ?? null;
      if (err.fields) detail = Object.entries(err.fields).map(([f, msg]) => ({ loc: ["body", f], msg }));
    } else if (err instanceof ZodValidationException) {
      status = 422; errorType = "validation"; message = "Validation failed";
      detail = zodDetail(err.getZodError() as ZodError);
    } else if (err instanceof HttpException) {
      status = err.getStatus();
      errorType = ({ 401: "unauthenticated", 403: "forbidden", 404: "not_found", 413: "payload_too_large", 429: "rate_limited" } as Record<number, string>)[status] ?? (status >= 500 ? "internal" : "bad_request");
      if (status < 500) message = err.message;
    }
    if (status >= 500) this.log.error(err);
    void reply.status(status).send({ success: false, message, errorType, data, ...(detail && { detail }) });
  }
}
