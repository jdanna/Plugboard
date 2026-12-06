/** Slack's automation steps (integrations/slack/actions.py; integrations/index.ts registers `STEPS` after the provider's generic steps). */
import { type ActionClass, type ActionContext } from "../../automations/actions";
import { Invalid } from "../../services/errors";
import { RemoteAction } from "../automations";
import * as connections from "../connections";
import type { Slack } from "./index";

/** Slack truncates longer messages. */
const MAX_TEXT = 40_000;

/** Values put into a message read as text: Slack treats `&`, `<` and `>` as markup (links, mentions). */
export function mrkdwnEscape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export class PostMessage extends RemoteAction {
  static key = "slack.post_message";
  static label = "Slack: post a message";
  static description = "Posts to a channel as the Slack app. The message is Slack's markup (*bold*, _italic_, <https://…|links>); " +
    "column values in it read as plain text.";
  static settings = [
    { key: "connection_id", type: "integration", label: "Slack", provider: "slack", required: true },
    { key: "channel", type: "remote_choice", label: "Channel", required: true, choices: "channels", connection_key: "connection_id",
      placeholder: "Choose a channel", help: "The channels the app can see; private ones need it invited. Or type a name, an ID or {tokens}." },
    { key: "text", type: "template_long", label: "Message", required: true, placeholder: "*{Name}* is now {Status}: <{$row.url}|open it>" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [conn, provider] = this.connection(a);
    const channel = String(a.tokens.render(this.config.channel || "")).trim();
    const text = String(a.tokens.render(this.config.text || "", { escape: mrkdwnEscape }));
    if (!channel) throw new Invalid("Channel: empty for this item");
    if (!text.trim()) throw new Invalid("Message: empty for this item");
    const sent = await (provider as Slack).postMessage(await connections.api(a.ctx, conn), channel, text.slice(0, MAX_TEXT));
    return { channel: sent.channel || channel, ts: sent.ts ?? null };
  }
}

/** In the editor's menu order. */
export const STEPS: ActionClass[] = [PostMessage];
