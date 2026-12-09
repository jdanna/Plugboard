/** The size of the organization's database (services/dbSize.ts), for its owners: Settings → Organization →
 *  Database size. */
import { Hono } from "hono";
import * as dbSize from "../../services/dbSize";
import type { HonoEnv } from "../app";
import { accountUser } from "../deps";

export const router = new Hono<HonoEnv>();

/** The size now, the last report and the scan. Starts a scan when the report is missing or older than a day (not more
 *  often than every 10 minutes). The job moves the alarm through `ctx.jobsQueued`. */
router.get("/instance/database", (c) => {
  const { user } = accountUser(c);
  return c.json(dbSize.ownerStatus(c.get("ctx"), user.id));
});

/** Measure again now. 429 when the last scan started less than 10 minutes ago; nothing new while one runs. */
router.post("/instance/database/scan", (c) => {
  const { user } = accountUser(c);
  return c.json(dbSize.ownerRefresh(c.get("ctx"), user.id), 202);
});
