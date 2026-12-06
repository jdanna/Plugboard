/** R2 keys. Every customer shares the bucket, so each object lives under `t/<tenant id>/`: the original's key layout goes
 *  after that prefix. Deleting a customer deletes the prefix (TenantDO.deleteAllData). Always build keys with `r2Key`. */
import type { Ctx } from "./ctx";

export function tenantPrefix(tenantId: string): string {
  return `t/${tenantId}/`;
}

export function r2Key(ctx: Pick<Ctx, "tenant">, key: string): string {
  return tenantPrefix(ctx.tenant.id) + key.replace(/^\/+/, "");
}
