import { Body, Controller, Get, Patch, Post, Put } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { ListOut, MarkReadDto, MutedOut, MuteDto, OkOut, PrefsDto, PrefsOut, UnreadOut } from "./notifications.dto";
import { NotificationsService } from "./notifications.service";

/** /api/notifications: bell + page (NA1), preferences matrix (NA2). Realtime hint: `notifications.new` on the user channel. */
@Controller("notifications")
export class NotificationsController {
  constructor(private readonly svc: NotificationsService) {}

  @Get()
  @Route({ auth: "user", permission: "notifications.manage", out: ListOut })
  list(@CurrentUser() u: SessionUser) { return this.svc.list(u.id, u.tenantId); }

  @Get("unread-count")
  @Route({ auth: "user", out: UnreadOut })
  unread(@CurrentUser() u: SessionUser) { return this.svc.unread(u.id, u.tenantId); }

  @Post("read")
  @Route({ auth: "user", permission: "notifications.manage", out: OkOut, supportOk: false })
  read(@Body() b: MarkReadDto, @CurrentUser() u: SessionUser) { return this.svc.markRead(u.id, u.tenantId!, b.ids); }

  @Put("muted")
  @Route({ auth: "user", permission: "notifications.manage", out: MutedOut })
  mute(@Body() b: MuteDto, @CurrentUser() u: SessionUser) { return this.svc.setMuted(u.id, b.kind, b.muted); }

  /** Preferences are per person (account pages work without a workspace). */
  @Get("preferences")
  @Route({ auth: "user", out: PrefsOut })
  prefs(@CurrentUser() u: SessionUser) { return this.svc.getPrefs(u.id); }

  @Patch("preferences")
  @Route({ auth: "user", out: PrefsOut })
  save(@Body() b: PrefsDto, @CurrentUser() u: SessionUser) { return this.svc.savePrefs(u.id, b); }
}
