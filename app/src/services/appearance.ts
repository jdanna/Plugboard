/** Per-user color mode and schemes (services/appearance.py). The frontend owns the presets; the server only stores the
 *  choice so it follows the account across devices. */
import type { Ctx } from "../ctx";
import { ensureUserSetting } from "./instance";

/** The saved appearance, or null if the user never chose one (the frontend then keeps its local default). */
export function get(ctx: Ctx, userId: string): Record<string, unknown> | null {
  const row = ctx.db.one<{ appearance: Record<string, unknown> | null }>("user_setting", "SELECT appearance FROM user_setting WHERE user_id = ?", userId);
  const a = row?.appearance;
  return a && Object.keys(a).length ? a : null;
}

export function put(ctx: Ctx, userId: string, data: Record<string, unknown>): Record<string, unknown> {
  ensureUserSetting(ctx, userId);
  ctx.db.update("user_setting", { appearance: data }, "user_id = ?", userId);
  return data;
}
