import { LeasesPyJobs } from "../py-jobs";
import { Module } from "@nestjs/common";
import { LeasesRegisterJobs } from "./leases-register.jobs";
import { LeasesRegisterService } from "./leases-register.service";

/** Loaded only by the nest-worker (worker.module.ts). */
@Module({ providers: [LeasesPyJobs, LeasesRegisterService, LeasesRegisterJobs] })
export class LeasesRegisterWorkerModule {}
