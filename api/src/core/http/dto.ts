import { createZodDto } from "nestjs-zod";
import { z } from "zod";

// nestjs-zod pulls in @nest-zod/z, which installs a zod-3 global error map that throws on zod 4 (422s became 500s).
z.config({ customError: undefined });

/** `class CreateRunDto extends dto(CreateRun) {}`; the global ZodValidationPipe validates @Body()/@Query() with it. */
export const dto = <S extends z.ZodType>(schema: S) =>
  // cast: nestjs-zod's generic signature lags zod 4; the runtime class is identical.
  createZodDto(schema as never) as unknown as { new (): z.infer<S>; schema: S; isZodDto: true };

/** Money and rates leave the API as strings (plan §5.4). Use for every numeric column. */
export const decimal = z.string().regex(/^-?\d+(\.\d+)?$/, "Expected a decimal string");
export const id = z.string().min(1).max(64);
export const isoDate = z.iso.date();
