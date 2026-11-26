import { Module } from "@nestjs/common";
import { NotificationsJobs } from "./notifications.jobs";
import { NotificationsService } from "./notifications.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [NotificationsService, NotificationsJobs], exports: [NotificationsService] })
export class NotificationsWorkerModule {}
