// Every feature module, registered once here (app.module / worker.module import these lists).
import { AuthModule } from "./auth/auth.module";
import { AccountModule } from "./account/account.module";
import { WorkspacesModule } from "./workspaces/workspaces.module";
import { MembersModule } from "./members/members.module";
import { CatalogModule } from "./catalog/catalog.module";
import { EntitlementsModule } from "./entitlements/entitlements.module";
import { AccessRequestsModule } from "./access-requests/access-requests.module";
import { OnboardingModule } from "./onboarding/onboarding.module";
import { NotificationsModule } from "./notifications/notifications.module";
import { ActivityModule } from "./activity/activity.module";
import { AuditModule } from "./audit/audit.module";
import { FilesModule } from "./files/files.module";
import { EclSetupModule } from "./ecl/setup/ecl-setup.module";
import { EclRunsModule } from "./ecl/runs/ecl-runs.module";
import { EclReviewModule } from "./ecl/review/ecl-review.module";
import { EclResultsModule } from "./ecl/results/ecl-results.module";
import { EclReportsModule } from "./ecl/reports/ecl-reports.module";
import { EclSampleModule } from "./ecl/sample/ecl-sample.module";
import { LeasesSetupModule } from "./leases/setup/leases-setup.module";
import { LeasesRegisterModule } from "./leases/register/leases-register.module";
import { LeasesImportsModule } from "./leases/imports/leases-imports.module";
import { LeasesIntakeModule } from "./leases/intake/leases-intake.module";
import { LeasesCloseModule } from "./leases/close/leases-close.module";
import { LeasesJournalsModule } from "./leases/journals/leases-journals.module";
import { LeasesReportsModule } from "./leases/reports/leases-reports.module";
import { LeasesInboxModule } from "./leases/inbox/leases-inbox.module";
import { PlatformModule } from "./platform/platform.module";
import { RulebookModule } from "./rulebook/rulebook.module";
import { AuthWorkerModule } from "./auth/auth.worker.module";
import { AccountWorkerModule } from "./account/account.worker.module";
import { WorkspacesWorkerModule } from "./workspaces/workspaces.worker.module";
import { MembersWorkerModule } from "./members/members.worker.module";
import { CatalogWorkerModule } from "./catalog/catalog.worker.module";
import { EntitlementsWorkerModule } from "./entitlements/entitlements.worker.module";
import { AccessRequestsWorkerModule } from "./access-requests/access-requests.worker.module";
import { OnboardingWorkerModule } from "./onboarding/onboarding.worker.module";
import { NotificationsWorkerModule } from "./notifications/notifications.worker.module";
import { ActivityWorkerModule } from "./activity/activity.worker.module";
import { AuditWorkerModule } from "./audit/audit.worker.module";
import { FilesWorkerModule } from "./files/files.worker.module";
import { EclSetupWorkerModule } from "./ecl/setup/ecl-setup.worker.module";
import { EclRunsWorkerModule } from "./ecl/runs/ecl-runs.worker.module";
import { EclReviewWorkerModule } from "./ecl/review/ecl-review.worker.module";
import { EclResultsWorkerModule } from "./ecl/results/ecl-results.worker.module";
import { EclReportsWorkerModule } from "./ecl/reports/ecl-reports.worker.module";
import { EclSampleWorkerModule } from "./ecl/sample/ecl-sample.worker.module";
import { LeasesSetupWorkerModule } from "./leases/setup/leases-setup.worker.module";
import { LeasesRegisterWorkerModule } from "./leases/register/leases-register.worker.module";
import { LeasesImportsWorkerModule } from "./leases/imports/leases-imports.worker.module";
import { LeasesCloseWorkerModule } from "./leases/close/leases-close.worker.module";
import { LeasesJournalsWorkerModule } from "./leases/journals/leases-journals.worker.module";
import { LeasesReportsWorkerModule } from "./leases/reports/leases-reports.worker.module";
import { LeasesInboxWorkerModule } from "./leases/inbox/leases-inbox.worker.module";
import { PlatformWorkerModule } from "./platform/platform.worker.module";

export const FEATURE_MODULES = [
  AuthModule,
  AccountModule,
  WorkspacesModule,
  MembersModule,
  CatalogModule,
  EntitlementsModule,
  AccessRequestsModule,
  OnboardingModule,
  NotificationsModule,
  ActivityModule,
  AuditModule,
  FilesModule,
  EclSetupModule,
  EclRunsModule,
  EclReviewModule,
  EclResultsModule,
  EclReportsModule,
  EclSampleModule,
  LeasesSetupModule,
  LeasesRegisterModule,
  LeasesImportsModule,
  LeasesIntakeModule,
  LeasesCloseModule,
  LeasesJournalsModule,
  LeasesReportsModule,
  LeasesInboxModule,
  PlatformModule,
  RulebookModule,
];

export const WORKER_FEATURE_MODULES = [
  AuthWorkerModule,
  AccountWorkerModule,
  WorkspacesWorkerModule,
  MembersWorkerModule,
  CatalogWorkerModule,
  EntitlementsWorkerModule,
  AccessRequestsWorkerModule,
  OnboardingWorkerModule,
  NotificationsWorkerModule,
  ActivityWorkerModule,
  AuditWorkerModule,
  FilesWorkerModule,
  EclSetupWorkerModule,
  EclRunsWorkerModule,
  EclReviewWorkerModule,
  EclResultsWorkerModule,
  EclReportsWorkerModule,
  EclSampleWorkerModule,
  LeasesSetupWorkerModule,
  LeasesRegisterWorkerModule,
  LeasesImportsWorkerModule,
  LeasesCloseWorkerModule,
  LeasesJournalsWorkerModule,
  LeasesReportsWorkerModule,
  LeasesInboxWorkerModule,
  PlatformWorkerModule,
];
