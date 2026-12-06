/** A new customer's first run (TenantDO.init): the owner gets the first workspace, named after the company. */
import type { Ctx } from "../ctx";
import type { User } from "../models";
import { ensureMembership } from "./workspaces";

export function setupOwner(ctx: Ctx, userId: string, workspaceName?: string): void {
  const user = ctx.db.one<User>("user", 'SELECT * FROM "user" WHERE id = ?', userId);
  if (!user) throw new Error(`setupOwner: no user ${userId}`);
  ctx.db.tx(() => ensureMembership(ctx, user, { workspaceName }));
}
