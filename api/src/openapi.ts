// Writes ../contracts/openapi.json (no listen, no infra calls at build: providers connect lazily).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { createApp } from "./main";

void (async () => {
  const { app } = await createApp();
  await app.init();
  const doc = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle("Komputy API").setVersion("1").build());
  const out = join(__dirname, "../../contracts/openapi.json");
  writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
  console.log(`wrote ${out}`);
  await app.close();
  process.exit(0);
})();
