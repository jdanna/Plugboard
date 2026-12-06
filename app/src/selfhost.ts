/** A self-hosted Plugboard server (wrangler.selfhost.jsonc, docker/entrypoint.sh): the shared TenantDO and request path
 *  with the self-hosted router and the self-hosted hooks (src/selfhost/index.ts). The hosted service's entry is src/index.ts. */
import "./selfhost/index";
import { selfhostRouter } from "./selfhost/router";
import { makeWorker } from "./worker";

export { TenantDO } from "./tenant";

export default makeWorker(selfhostRouter);
