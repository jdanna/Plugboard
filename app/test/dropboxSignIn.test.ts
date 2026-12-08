/** Dropbox shows its approval page on every sign-in (`force_reapprove`), so a new connection or a reconnect never
 *  passes silently on an approval from before. */
import { describe, expect, it } from "vitest";
import "../src/integrations/dropbox";
import type { Api } from "../src/integrations/http";
import { getProvider } from "../src/integrations/registry";

describe("Dropbox sign-in", () => {
  it("asks for approval again and for a refresh token", () => {
    const api = { creds: { client_id: "app-key" } } as unknown as Api;
    const params = getProvider("dropbox").authorizeParams(api, "https://example.plugboard.cc/integrations/callback", "state");
    expect(params).toMatchObject({ client_id: "app-key", response_type: "code", force_reapprove: "true", token_access_type: "offline", state: "state" });
  });
});
