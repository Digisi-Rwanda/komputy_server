import { LoggerModule as PinoModule } from "nestjs-pino";
import { ENV, type Env } from "../config/env";

export const LoggerModule = PinoModule.forRootAsync({ inject: [ENV], useFactory: (env: Env) => ({
  pinoHttp: {
    level: env.LOG_LEVEL,
    transport: env.NODE_ENV === "development" ? { target: "pino-pretty", options: { singleLine: true } } : undefined,
    genReqId: (req) => String(req.headers["x-request-id"] ?? ""),
    redact: ["req.headers.cookie", "req.headers.authorization", 'res.headers["set-cookie"]', 'req.headers["x-step-up-token"]'],
    autoLogging: { ignore: (req) => req.url?.startsWith("/health") ?? false },
  },
}) });
