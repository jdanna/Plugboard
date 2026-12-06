/** The self-hosted edition's hooks (src/edition.ts), registered when the self-hosted entry (src/selfhost.ts) loads:
 *  backups to storage the owner adds. The hosted service never loads this file; it keeps its customers' backups itself
 *  (src/saas/). */
import { BEFORE_RESTORE_FOLDER } from "../api/routes/restores";
import { r2Source } from "../backups/sources";
import { edition } from "../edition";
import { destinationSources } from "./backups/destinations";
// Registers the snapshot job and the nightly pass (src/jobs.ts).
import "./backups/runner";
import * as backups from "./routes/backups";

edition.mount.push((api) => {
  api.route("/api/v1", backups.router);
});

// A board is restored from a snapshot at a destination that is on, or from the copy kept in the files bucket before an
// earlier restore.
edition.snapshotSources = (ctx) => [r2Source(ctx, "restore", BEFORE_RESTORE_FOLDER, ["restore"]), ...destinationSources(ctx)];
