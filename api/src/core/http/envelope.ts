import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { map } from "rxjs";

const RAW = "komputy:raw";
/** Skip the envelope (health, SSE, file streams). */
export const RawResponse = () => SetMetadata(RAW, true);

/** Every JSON success body becomes {success, message, errorType, data}. */
@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}
  intercept(ctx: ExecutionContext, next: CallHandler) {
    if (ctx.getType() !== "http" || this.reflector.getAllAndOverride<boolean>(RAW, [ctx.getHandler(), ctx.getClass()])) return next.handle();
    return next.handle().pipe(map((data: unknown) => ({ success: true, message: "OK", errorType: null, data: data ?? null })));
  }
}
