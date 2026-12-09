/** A self-hosted Plugboard server (docker/entrypoint.sh): the shared TenantDO and request path with the self-hosted
 *  router and the self-hosted hooks (src/selfhost/index.ts). The hosted service's entry is src/index.ts.
 *
 *  The server runs in plain workerd (docker/workerd/config.capnp.in), which has no R2. There the files bucket is an
 *  S3-compatible store (FILES_S3_*: Garage in docker-compose.yml), and this TenantDO puts it in place of `env.FILES`.
 *  The dev stack runs in `wrangler dev` (app/wrangler.selfhost.jsonc), which has the R2 binding and no FILES_S3_*.
 *  In both, the Worker reads each request body whole before its answer goes out (src/selfhost/drain.ts). */
import type { Env } from "./env";
import { drainBodies } from "./selfhost/drain";
import "./selfhost/index";
import { selfhostRouter } from "./selfhost/router";
import { withFileStore } from "./selfhost/storage/s3Bucket";
import { TenantDO as SharedTenantDO } from "./tenant";
import { makeWorker } from "./worker";

export class TenantDO extends SharedTenantDO {
  constructor(state: DurableObjectState, env: Env) {
    super(state, withFileStore(env));
  }
}

export default drainBodies(makeWorker(selfhostRouter));
