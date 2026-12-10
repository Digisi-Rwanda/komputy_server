import { Module } from "@nestjs/common";
import { LeasesRulebookController, PlatformRulebookController } from "./rulebook.controller";
import { RulebookService } from "./rulebook.service";

@Module({ controllers: [PlatformRulebookController, LeasesRulebookController], providers: [RulebookService] })
export class RulebookModule {}
