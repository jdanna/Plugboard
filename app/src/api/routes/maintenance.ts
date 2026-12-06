/** Whether a full restore holds the server (the web app asks after a 503: web/src/lib/maintenance.ts). Nothing here
 *  starts a restore, so there is never one to report. Mounted at /api/v1 without a signed-in user. */
import { Hono } from "hono";
import { NotFound } from "../../services/errors";
import type { HonoEnv } from "../app";

export const publicRouter = new Hono<HonoEnv>();

/** A full restore's progress, for the page that started it. Customers can't start one here, so there is never one to
 *  report: 404, which the web client reads as "no restore running" and forgets its token. */
publicRouter.get("/backups/status/:token", () => {
  throw new NotFound("Restore not found");
});

/** Whether the installation is closed for a restore: never, here. */
publicRouter.get("/maintenance", (c) => c.json({ active: false, label: null }));
