import { Module } from "@nestjs/common";
import { NotificationsModule } from "../notifications/notifications.module";
import { AccessRequestsController } from "./access-requests.controller";
import { AccessRequestsService } from "./access-requests.service";

@Module({ imports: [NotificationsModule], controllers: [AccessRequestsController], providers: [AccessRequestsService], exports: [AccessRequestsService] })
export class AccessRequestsModule {}
