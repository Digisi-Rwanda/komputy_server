import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { CurrentUser } from "@/core/auth/decorators";
import type { SessionUser } from "@/core/http/context";
import { Route } from "@/core/http/route";
import { CompleteDto, CreateUploadDto, DownloadOut, FileOut, UploadOut } from "./files.dto";
import { FilesService } from "./files.service";

/** /api/files: presigned upload/download with authorisation per purpose (bytes never pass through the API). */
@Controller("files")
export class FilesController {
  constructor(private readonly svc: FilesService) {}

  @Post("uploads")
  @Route({ auth: "user", permission: "workspace.view", out: UploadOut })
  create(@Body() b: CreateUploadDto, @CurrentUser() u: SessionUser) { return this.svc.create(u, b); }

  @Post(":id/complete")
  @Route({ auth: "user", permission: "workspace.view", out: FileOut })
  complete(@Param("id") id: string, @Body() b: CompleteDto, @CurrentUser() u: SessionUser) { return this.svc.complete(u, id, b.parts); }

  @Get(":id")
  @Route({ auth: "user", permission: "workspace.view", out: FileOut })
  get(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.get(u, id); }

  @Get(":id/download")
  @Route({ auth: "user", permission: "workspace.view", out: DownloadOut })
  download(@Param("id") id: string, @CurrentUser() u: SessionUser) { return this.svc.download(u, id); }
}
