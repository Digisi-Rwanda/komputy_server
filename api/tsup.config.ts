import { cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

// SWC (auto-enabled by emitDecoratorMetadata + @swc/core) keeps Nest's decorator metadata.
export default defineConfig({
  entry: { main: "src/main.ts", worker: "src/worker.ts", openapi: "src/openapi.ts", migrate: "src/migrate.ts", seed: "src/seed.ts" },
  format: "cjs",
  target: "node22",
  sourcemap: true,
  splitting: false,
  clean: true,
  external: ["@node-rs/argon2"],
  // dist/migrate.js reads dist/migrations, so a deploy needs only dist + node_modules.
  onSuccess: async () => { cpSync("src/db/migrations", "dist/migrations", { recursive: true }); cpSync("src/modules/leases/intake/assets", "dist/intake-assets", { recursive: true }); cpSync("src/modules/ecl/setup/assets", "dist/ecl-template-assets", { recursive: true }); },
  esbuildOptions(o) {
    o.alias = { "@": fileURLToPath(new URL("./src", import.meta.url)) };
  },
});
