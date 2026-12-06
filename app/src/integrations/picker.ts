/** The service's own file picker (Google's), and the records a person chose in it. A connection with limited access
 *  (`Provider.limitedAccess`: Google's `drive.file`) reads only the files that Plugboard made and the files that the
 *  person chose in the picker. The picker runs in the browser and needs an access token of the connection.
 *
 *  Why a token may go to a browser: it is a token of a limited connection only. It reads no file that the person did
 *  not choose, it lasts about an hour, and the member who gets it may use the connection already. A connection that
 *  reads the whole account is refused, so a token with full access never reaches a browser. The refresh token and the
 *  client secret never leave the server. */
import type { Ctx } from "../ctx";
import type { ExternalRecord, IntegrationConnection } from "../models";
import type { Actor } from "../services/actor";
import { Forbidden, Invalid } from "../services/errors";
import * as connections from "./connections";
import { getProvider } from "./registry";
import * as sync from "./sync";

/** The token is good for at least this long when the picker opens. */
export const PICKER_TOKEN_SECONDS = 600;
export const MAX_PICKED = 50;

export interface PickerGrant extends Record<string, unknown> {
  access_token: string;
  /** Epoch seconds. */
  expires_at: number;
}

/** What the browser opens the picker with. For a person in the web app who may use the connection: never an API key,
 *  an automation or a hook. Refuses a connection that is not connected, one that reads the whole account, and one
 *  without the picker's values. */
export async function pickerGrant(ctx: Ctx, conn: IntegrationConnection, actor: Actor): Promise<PickerGrant> {
  if (actor.type !== "user" || !actor.user_id) throw new Forbidden("Open the file picker from the web app");
  connections.checkUsable(ctx, conn, actor); // a member of its workspace who may use it
  const provider = getProvider(conn.provider);
  const config = provider.pickerConfig(ctx, conn);
  if (!config) throw new Invalid(`“${conn.name}” has no file picker set up`);
  const api = await connections.api(ctx, conn); // refuses a connection that is not connected
  // The tokens say what they reach, whatever the settings keep.
  if (provider.limitedAccess(api.tokens) !== true) {
    throw new Forbidden(`“${conn.name}” reads the whole account, so Plugboard does not send its access to a browser. ` +
      "Search by name, or sign in again in Settings → Integrations to use the picker");
  }
  if (Number(api.tokens.expires_at ?? 0) < Date.now() / 1000 + PICKER_TOKEN_SECONDS) await api.refresh({ force: true });
  return { access_token: await api.accessToken(), expires_at: Math.trunc(Number(api.tokens.expires_at ?? 0)), ...config };
}

/** The records with these ids, read from the service now and cached, so that a cell can link them (`RecordField.coerce`
 *  reads the cache). Ids the service does not know (or does not show to this connection) are left out. */
export async function pick(ctx: Ctx, conn: IntegrationConnection, entity: string, ids: string[]): Promise<ExternalRecord[]> {
  const provider = getProvider(conn.provider);
  const wanted = [...new Set(ids.map(String))].slice(0, MAX_PICKED);
  const found = await provider.fetch(await connections.api(ctx, conn), provider.entity(entity).key, wanted);
  // A change it finds reaches the rows linking the record. The connection may be gone after the await.
  return ctx.db.tx(() => (connections.getConnection(ctx, conn.id) ? sync.observed(ctx, conn, entity, found.filter((r) => !r.deleted)) : []));
}
