/** Integrations with outside services (QuickBooks, Paddle, Scope, Slack, Dropbox, Google Drive; integrations/__init__.py):
 *  providers (`base.Provider`, registered in `registry`), connections (`connections.ts`), the record cache
 *  (`records.ts`), sync (`sync.ts`), their columns (`fields/integration.ts`) and automations (`automations.ts`), and boards
 *  imported from their records (`imports.ts`). Nothing outside a provider's own module knows which services exist.
 *
 *  Importing this module registers everything the package owns:
 *  - the providers (`PROVIDERS`);
 *  - their automation triggers and steps, and `extensions.checkStep` (automations/actions.ts);
 *  - the job `integration_sync` and the pass `integrations` (when a connection's sync is due: `sync.nextDue`);
 *  - the retention prune `integration_records` (cached records nothing links any more);
 *  - where Files columns keep files in a connected service (services/fileStorage.ts hooks);
 *  - `publicLinks.remoteFiles.holds` (record columns whose records are a service's files). */
import { register as registerAction } from "../automations/actions";
import { registeredTypes } from "../fields/base";
import { holdsRemoteFiles } from "../fields/integration";
import { Defer, registerJob, registerPass } from "../jobs";
import "../services/fileStorage";
import { remoteFiles } from "../services/publicLinks";
import { enqueue } from "../services/events";
import { registerPrune } from "../services/retention";
import { registerSteps } from "./automations";
import { STEPS as githubSteps } from "./github/actions";
import { WaitLater } from "./http";
import { STEPS3 as github3Steps } from "./github/actions3";
import { STEPS as paddleSteps } from "./paddle/actions";
import { PROVIDERS } from "./providers";
import * as refresh from "./refresh";
import { STEPS as quickbooksSteps } from "./quickbooks/actions";
import { STEPS as slackSteps } from "./slack/actions";
import { STEPS as sshSteps } from "./ssh/actions";
import * as sync from "./sync";

export { PROVIDERS, getProvider, register } from "./registry";

/** Each provider's own steps, after the generic ones under its name. */
const OWN: Record<string, typeof slackSteps> = { github: [...githubSteps, ...github3Steps], paddle: paddleSteps, quickbooks: quickbooksSteps, slack: slackSteps, ssh: sshSteps };

for (const provider of PROVIDERS.values()) {
  registerSteps(provider);
  for (const step of OWN[provider.key] ?? []) registerAction(step);
}

/** A service that asks for a long wait: the job comes back after it, and the other jobs run meanwhile. The last
 *  attempt stores the wait as a failure instead. */
function deferWaits(e: unknown): never {
  if (e instanceof WaitLater) throw new Defer(Math.max(5, Math.ceil(e.seconds)), { refund: false, reason: e.message });
  throw e;
}

registerJob("integration_sync", async (ctx, payload, job) => {
  await sync.run(ctx, String(payload.connection_id), { wait: job.attempts < job.max_attempts }).catch(deferWaits);
});
registerJob("record_refresh", async (ctx, payload, job) => {
  await refresh.slice(ctx, payload, (next, delay) => enqueue(ctx, "record_refresh", next, { delay }), { wait: job.attempts < job.max_attempts })
    .catch(deferWaits);
});
registerPass({ name: "integrations", everySeconds: 30, pausable: true, due: (ctx) => sync.nextDue(ctx), run: (ctx) => void sync.duePass(ctx) });
registerPrune("integration_records", (ctx) => sync.prune(ctx));

remoteFiles.holds = (f) => {
  const type = registeredTypes().get(f.type);
  return Boolean(type && holdsRemoteFiles(type, f.config));
};
