import { Module } from "@nestjs/common";
import { PlatformController, SupportSessionsController } from "./platform.controller";
import { PlatformService } from "./platform.service";

@Module({ controllers: [PlatformController, SupportSessionsController], providers: [PlatformService], exports: [PlatformService] })
export class PlatformModule {}
