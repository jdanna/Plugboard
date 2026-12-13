/** What the page /integrations/callback (IntegrationCallback.tsx) sends to the API. Pure, so a test can check it.
 *
 *  Rule: the page never builds a request path from the state or the query. The state and the query come from an
 *  address that anyone can make, and a path made from them could send the admin's browser to any API route. They go
 *  only into request bodies; the server checks the state's MAC and reads what it names. */

/** What a state is for: its payload is base64url JSON (`[<slug>~]<payload>.<mac>`). `k`: "gh_link" (Link GitHub),
 *  "gh_manifest" (Create the GitHub App for me), else a connection's sign-in. Not checked: use it only to choose a
 *  fixed route. */
export function stateKind(state: string): { k?: string } {
  try {
    const payload = state.slice(state.indexOf("~") + 1).split(".")[0] ?? "";
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (payload.length % 4)) % 4));
    const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0))));
    return data && typeof data === "object" ? { k: typeof data.k === "string" ? data.k : undefined } : {};
  } catch {
    return {};
  }
}

export type CallbackRequest =
  | { kind: "link"; path: "/me/identities/github/complete"; body: { state: string; code: string; params: Record<string, string> } }
  | { kind: "manifest"; path: "/integrations/github/manifest/complete"; body: { state: string; code: string } }
  | { kind: "manifest_denied" }
  | { kind: "oauth"; path: "/integrations/oauth/complete"; body: { state: string; code: string; error: string | null; params: Record<string, string> } };

/** The request for the query of the callback address. Every path is a fixed text. */
export function callbackRequest(query: Record<string, string>): CallbackRequest {
  const { state = "", code = "", error: denied, ...rest } = query;
  const kind = stateKind(state).k;
  if (kind === "gh_link") {
    return { kind: "link", path: "/me/identities/github/complete", body: { state, code, params: { ...rest, ...(denied ? { error: denied } : {}) } } };
  }
  if (kind === "gh_manifest") {
    if (denied) return { kind: "manifest_denied" };
    return { kind: "manifest", path: "/integrations/github/manifest/complete", body: { state, code } };
  }
  return { kind: "oauth", path: "/integrations/oauth/complete", body: { state, code, error: denied ?? null, params: rest } };
}

export { openableUrl } from "../lib/util";

/** The page itself, without the query (after a failure the address loses `code` and `state`). */
export const CALLBACK_PATH = "/integrations/callback";
/** Settings → Workspace → Integrations: where a connection's sign-in comes back to. */
export const INTEGRATIONS = "/settings/workspace/integrations";
/** Settings → My account: where "Link GitHub" starts and comes back to. */
export const ACCOUNT = "/settings/account/profile";

/** A failure as the page keeps it: in the navigation state, so a reload shows the same reason and posts nothing. */
export interface CallbackFailure { kind: CallbackRequest["kind"]; error: string }

/** The text and the way back of a failure: "Link GitHub" goes back to My account, which is the person's own page;
 *  everything else to Integrations. */
export function failureView(kind: CallbackRequest["kind"]): { title: string; back: string; backLabel: string } {
  return kind === "link"
    ? { title: "Couldn't link GitHub", back: ACCOUNT, backLabel: "Back to My account" }
    : { title: "Couldn't connect", back: INTEGRATIONS, backLabel: "Back to Integrations" };
}
