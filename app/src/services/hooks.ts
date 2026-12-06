/** Late-bound calls between modules that would otherwise import each other in a cycle. The module that owns each one sets
 *  it when it loads (api/index.ts imports them all). Defaults do nothing. */
import type { Ctx } from "../ctx";

export const hooks = {
  /** automations/columns.ts: before a column is renamed, automations whose text names it store ids instead. */
  storeNamed: (_ctx: Ctx, _workspaceId: string, _name: string): void => {},
};
