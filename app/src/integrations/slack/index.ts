/** Slack (integrations/slack): no records, only automation steps that post to it (`slack/actions.ts`). A workspace admin
 *  makes a Slack app for their Slack workspace and enters its tokens: the bot token (`xoxb-…`) signs every request,
 *  checked with `auth.test` when saved; the app-level token (`xapp-…`) is kept for Socket Mode and nothing reads it yet.
 *  Slack answers HTTP 200 with `{"ok": false, "error": …}` for most failures, so `call` reads the body, not the status.
 *  The step's channel picker lists the channels the app can see (`listChoices`, `conversations.list`). */
import { type Choice, IntegrationError, Provider } from "../base";
import type { Api } from "../http";
import { register } from "../registry";

const API_BASE = "https://slack.com/api/";
/** Web API methods that only read (sent as GETs); every other one may post or change something. */
const READS = ["auth.test", "conversations.list"];
/** Of 200 channels each, for the picker. */
const CHANNEL_PAGES = 10;

const SETUP = `1. At [api.slack.com/apps](https://api.slack.com/apps), **Create New App** → *From scratch*, in your Slack workspace.
2. Under **OAuth & Permissions** → *Bot Token Scopes*, add \`chat:write\`, \`channels:read\` and \`groups:read\` (to list channels), and \`chat:write.public\` to post in public channels without inviting the app.
3. **Install to Workspace**, then copy the *Bot User OAuth Token* (\`xoxb-…\`) into Bot token.
4. Under **Basic Information** → *App-Level Tokens*, generate one (\`xapp-…\`) for App token.
5. In a private channel the app should post in, invite it first: \`/invite @your-app\`.`;

/** Slack's error codes, as the person setting up the step can act on them. */
const ERRORS: Record<string, string> = {
  channel_not_found: "the channel wasn't found (use its ID, or invite the app to a private channel)",
  not_in_channel: "the app isn't in that channel: invite it (/invite @your-app), or add the chat:write.public scope",
  is_archived: "the channel is archived",
  msg_too_long: "the message is too long",
  no_text: "the message is empty",
  missing_scope: "the app lacks the chat:write scope (OAuth & Permissions), then reinstall it",
  restricted_action: "the workspace doesn't allow the app to post there",
  invalid_auth: "the bot token was refused",
  not_authed: "the bot token was refused",
  token_revoked: "the bot token was revoked",
  account_inactive: "the bot token's app was removed or deactivated",
  ratelimited: "too many messages at once; try again in a minute",
};
/** Refusals of the bot token itself: the connection needs new credentials, and its steps aren't offered until then. */
const SIGNED_OUT = ["invalid_auth", "not_authed", "token_revoked", "account_inactive"];

/** A channel as people copy it: an ID (C…, G…, D…), a link ending in one, or a name with or without its #. */
const LINK_ID = /\/([CGD][A-Z0-9]{6,})\/?(?:[?#].*)?$/;

export function channelOf(text: string): string {
  text = text.trim();
  const m = LINK_ID.exec(text);
  return m ? m[1] : text;
}

export class SlackError extends IntegrationError {
  constructor(message: string, readonly code: string) {
    super(message);
    this.summary = code;
  }
}

const token = (creds: Record<string, any>, key: string): string => String(creds[key] ?? "").trim();

export class Slack extends Provider {
  key = "slack";
  label = "Slack";
  description = "Post messages to Slack channels from automations.";
  icon = "slack";
  docsUrl = "https://api.slack.com/apps";
  setupHelp = SETUP;
  credentialFields = [
    { key: "bot_token", type: "password", label: "Bot token", required: true, secret: true, help: "OAuth & Permissions → Bot User OAuth Token (xoxb-…)." },
    { key: "app_token", type: "password", label: "App token", secret: true,
      help: "Basic Information → App-Level Tokens (xapp-…). Not needed to post messages." },
  ];
  /** One per Slack workspace (or app). */
  multipleConnections = true;
  choices = { channels: "Channels" };

  async authHeaders(api: Api): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${token(api.creds, "bot_token")}` };
  }

  isWrite(_method: string, url: string): boolean {
    return !READS.includes(url.startsWith(API_BASE) ? url.slice(API_BASE.length).split("?")[0] : url);
  }

  /** A Web API method, POSTed as JSON (a read: a GET with `body` as its query); its answer. SlackError with Slack's
   *  reason when it isn't `ok`; a refused token marks the connection as needing reconnecting, unless the call is
   *  `checking` credentials (being entered: the stored ones may still work). */
  async call(api: Api, name: string, body: Record<string, any> | null = null, opts: { checking?: boolean } = {}): Promise<Record<string, any>> {
    const r = READS.includes(name)
      ? await api.request("GET", API_BASE + name, { params: body ?? {} })
      : await api.request("POST", API_BASE + name, { json: body ?? {}, headers: { "Content-Type": "application/json; charset=utf-8" } });
    const out = r.jsonOr({});
    if (r.status === 429) throw new SlackError(`Slack: ${ERRORS.ratelimited}`, "ratelimited");
    const isObject = out && typeof out === "object" && !Array.isArray(out);
    if (!isObject || !out.ok) {
      const code = isObject ? String(out.error || `HTTP ${r.status}`) : `HTTP ${r.status}`;
      const message = `Slack: ${ERRORS[code] ?? code}`;
      if (SIGNED_OUT.includes(code) && !opts.checking) await api.refused(`${message}: enter a new one in Settings`);
      throw new SlackError(message, code);
    }
    return out;
  }

  async accountInfo(api: Api, _params: Record<string, string>): Promise<[string | null, string]> {
    const bot = token(api.creds, "bot_token"), app = token(api.creds, "app_token");
    if (!bot.startsWith("xoxb-")) throw new IntegrationError("The bot token starts with xoxb- (OAuth & Permissions → Bot User OAuth Token)");
    if (app && !app.startsWith("xapp-")) throw new IntegrationError("The app token starts with xapp- (Basic Information → App-Level Tokens)");
    const info = await this.call(api, "auth.test", null, { checking: true });
    return [String(info.team_id ?? "") || null, String(info.team || this.label)];
  }

  /** Posts `text` (Slack's mrkdwn) to `channel`; Slack's answer (`channel`, `ts`). */
  async postMessage(api: Api, channel: string, text: string): Promise<Record<string, any>> {
    return this.call(api, "chat.postMessage", { channel: channelOf(channel), text });
  }

  /** The channels the app can see, by name: public ones (`channels:read`) and the private ones it's in (`groups:read`;
   *  without it, public ones only). */
  async listChoices(api: Api, kind: string): Promise<Choice[]> {
    if (kind !== "channels") return super.listChoices(api, kind);
    let types = "public_channel,private_channel";
    const found: Record<string, any>[] = [];
    let cursor = "";
    for (let n = 0; n < CHANNEL_PAGES; n++) {
      let page: Record<string, any>;
      try {
        page = await this.call(api, "conversations.list", { types, exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) });
      } catch (e) {
        if (!(e instanceof SlackError) || e.code !== "missing_scope") throw e;
        if (types === "public_channel" || found.length) {
          throw new IntegrationError("Slack: the app can't list channels: add the channels:read scope (OAuth & Permissions), then reinstall it");
        }
        types = "public_channel"; // no groups:read: the public ones still list
        continue;
      }
      for (const c of page.channels ?? []) if (c && typeof c === "object" && c.id) found.push(c);
      cursor = String((page.response_metadata ?? {}).next_cursor ?? "");
      if (!cursor) break;
    }
    const name = (c: Record<string, any>) => String(c.name ?? "").toLowerCase();
    return found.sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0)).map((c) => ({
      value: String(c.id), label: `#${c.name || c.id}`, hint: [...(c.is_private ? ["private"] : []), ...(c.is_member ? [] : ["app not in it"])].join(", "),
    }));
  }
}
register(new Slack());
