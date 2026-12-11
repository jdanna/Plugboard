/** Mounts every route module, in the original main.py's order. Each module exports `router` (and some `publicRouter`). */
import type { Hono } from "hono";
import type { HonoEnv } from "../app";
import * as workspaces from "./workspaces";
import * as inbox from "./inbox";
import * as instance from "./instance";
import * as maintenance from "./maintenance";
import * as invites from "./invites";
import * as passwordReset from "./passwordReset";
import * as dashboard from "./dashboard";
import * as folders from "./folders";
import * as boards from "./boards";
import * as notebooks from "./notebooks";
import * as panes from "./panes";
import * as presets from "./presets";
import * as rows from "./rows";
import * as files from "./files";
import * as automations from "./automations";
import * as integrations from "./integrations";
import * as connections from "./connections";
import * as database from "./database";
import * as recordFiles from "./recordFiles";
import * as trash from "./trash";
import * as publicLinks from "./publicLinks";
import * as transfer from "./transfer";
import * as realtime from "./realtime";
import * as restores from "./restores";
import * as workspaceImport from "./workspaceImport";
import * as unfurl from "./unfurl";
import * as identities from "./identities";
import * as githubApps from "./githubApps";
import * as tiles from "./tiles";

export function mountRoutes(api: Hono<HonoEnv>): void {
  for (const m of [workspaces, inbox, instance, database, invites, passwordReset, dashboard, folders, boards, notebooks, panes, presets, rows, files, automations, integrations, connections, recordFiles, trash, publicLinks, transfer, workspaceImport, restores, identities, githubApps, tiles]) api.route("/api/v1", m.router);
  api.route("/api/v1", publicLinks.publicRouter);
  api.route("/api/v1", maintenance.publicRouter);
  api.route("/api", integrations.publicRouter);
  api.route("/api", connections.publicRouter);
  api.route("/api", realtime.router);
  api.route("/api", unfurl.router);
}
