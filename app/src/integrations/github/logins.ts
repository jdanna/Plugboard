/** People of Plugboard as GitHub logins. This file imports no step class: the provider (index.ts) uses it for the people
 *  values of the generic steps, and people.ts for its own steps. */
import type { ActionContext } from "../../automations/actions";
import * as identities from "../../services/identities";
import type { Api } from "../http";
import type { GitHub } from "./index";

export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** The GitHub logins of people: GitHub names each linked account by its id (`GET /user/{id}`). The stored login is
 *  never used as it is: its account may have renamed itself, and someone else may have taken the old login. A changed
 *  login is kept on the link. `missing`: the names of the people without a link, or whose account GitHub did not name. */
export async function loginsOf(a: ActionContext, api: Api, provider: GitHub, userIds: string[]): Promise<{ logins: string[]; missing: string[] }> {
  const links = identities.accountsOf(a.ctx, "github", userIds);
  const logins: string[] = [];
  const missing: string[] = [];
  for (const uid of userIds) {
    const link = links.get(uid);
    if (!link) {
      missing.push(a.graph.userName(uid) || uid);
      continue;
    }
    const r = await provider.call(api, "GET", `/user/${encodeURIComponent(link.external_id)}`, { ok: [404] });
    const body = (r.jsonOr({}) ?? {}) as Record<string, any>;
    const login: string | null = r.status < 400 && String(body.id ?? "") === link.external_id && typeof body.login === "string" ? body.login : null;
    if (login && LOGIN.test(login) && login !== link.login) {
      a.ctx.db.tx(() => identities.refreshLogin(a.ctx, "github", link.external_id, login));
    }
    if (login && LOGIN.test(login)) {
      if (!logins.some((l) => l.toLowerCase() === login!.toLowerCase())) logins.push(login);
    } else missing.push(a.graph.userName(uid) || uid);
  }
  return { logins, missing };
}
