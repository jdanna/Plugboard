/** Outgoing email (services/mail.py), sent through Cloudflare Email Service (the `EMAIL` send_email binding) instead of
 *  SMTP.
 *
 *  Messages are queued as `send_email` jobs so the job runner retries temporary failures. Nothing is queued unless the
 *  `EMAIL` binding and `MAIL_FROM` are set. The original's SMTP diagnostics (`explain`) have no counterpart: the binding's
 *  error message is kept on the job as it is. */
import { EMAIL_LOGO_PNG_BASE64 } from "../assets/emailLogo";
import type { Ctx } from "../ctx";
import type { Env } from "../env";
import { registerJob } from "../jobs";
import { enqueue } from "./events";

let boundEnv: Env | undefined;

/** The Worker's bindings, for callers with no Ctx at hand (`notifications.wantsEvent`). Every TenantDO of the Worker has
 *  the same ones; each calls this when it starts. */
export function bindEnv(env: Env): void {
  boundEnv = env;
}

/** Email can go out: the Email binding (Cloudflare), or on a self-hosted server the SMTP relay (docker/mailer) with an
 *  SMTP server set. Both need MAIL_FROM. */
export function configured(ctx?: Ctx): boolean {
  const env = ctx?.env ?? boundEnv;
  return Boolean(env?.MAIL_FROM && (env.EMAIL || relayOn(env)));
}

function relayOn(env: Env): boolean {
  return Boolean(env.SMTP_RELAY_URL && env.SMTP_HOST);
}

/** Self-hosted: hand the message to the SMTP relay (docker/mailer/server.mjs). Throws when it refuses, so the job
 *  retries. */
async function sendByRelay(env: Env, msg: { from: string; to: string; subject: string; text: string; html: string }): Promise<void> {
  const inline = msg.html.includes(`cid:${LOGO_CID}`);
  const res = await fetch(new URL("/send", env.SMTP_RELAY_URL), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.MAILER_TOKEN ?? ""}` },
    body: JSON.stringify({
      ...msg,
      attachments: inline ? [{ cid: LOGO_CID, filename: "plugboard.png", contentType: "image/png", content: EMAIL_LOGO_PNG_BASE64 }] : [],
    }),
  });
  if (!res.ok) throw new Error(`mail relay answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/** Header values must never carry line breaks (header injection). */
function oneLine(text: string): string {
  return String(text).split(/\s+/).filter(Boolean).join(" ");
}

export const LOGO_CID = "plugboard-logo";

// Brand colors (from the app icon and theme). Emails stay light: most clients restyle dark emails badly.
const INK = "#0d1b2a"; // headings, wordmark (the icon's background)
const TEXT = "#3b4250";
const MUTED = "#7a8290";
const PAGE = "#eef2f4";
const TEAL = "#38e8c0"; // the green of the icon's cable
const TEAL_DEEP = "#187a66"; // buttons: white text on this passes WCAG AA
const FONT = "'Hanken Grotesk',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

function e(s: string): string {
  return String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
}

export interface Message {
  heading: string;
  lines: string[];
  /** [label, url] */
  button?: [string, string] | null;
  footer?: string;
  quote?: string | null;
  eyebrow?: string | null;
}

/** [plain text, HTML] for a short branded message: logo header, white card with an optional eyebrow, heading, paragraphs,
 *  quoted text and a call-to-action button, then a footer. Every argument is plain text; it's escaped for the HTML part.
 *  Layout is table-based with inline styles so it holds up in Gmail, Outlook and Apple Mail. */
export function render(ctx: Ctx, m: Message): [string, string] {
  const heading = oneLine(m.heading);
  const { lines, button, quote, eyebrow } = m;
  const footer = m.footer ?? "";
  const text = [...(eyebrow ? [eyebrow.toUpperCase(), ""] : []), heading, "", ...lines];
  if (quote) text.push("", ...quote.split(/\r\n|\n|\r/).map((q) => `> ${q}`));
  if (button) text.push("", `${button[0]}: ${button[1]}`);
  if (footer) text.push("", "—", footer);

  const p = `margin:0 0 14px;font:400 15px/1.6 ${FONT};color:${TEXT}`;
  let body = lines.map((line) => `<p style="${p}">${e(line)}</p>`).join("");
  if (quote) {
    body += `<div style="margin:6px 0 18px;padding:12px 16px;background:#f2f8f7;border-left:3px solid ${TEAL};` +
      `border-radius:0 10px 10px 0;font:400 15px/1.6 ${FONT};color:#2c3340;white-space:pre-wrap">${e(quote)}</div>`;
  }
  if (button) {
    const label = e(button[0]), url = e(button[1]);
    body += '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 6px"><tr>' +
      `<td style="border-radius:10px;background:${TEAL_DEEP}">` +
      `<a href="${url}" style="display:inline-block;padding:12px 22px;font:600 15px/1 ${FONT};color:#ffffff;` +
      `text-decoration:none;border-radius:10px">${label} &rarr;</a></td></tr></table>` +
      `<p style="margin:12px 0 0;font:400 12.5px/1.5 ${FONT};color:${MUTED}">Or open this link: ` +
      `<a href="${url}" style="color:${TEAL_DEEP};word-break:break-all">${e(button[1])}</a></p>`;
  }
  const site = ctx.tenant.origin.replace(/\/+$/, "");
  const host = site.includes("://") ? site.slice(site.indexOf("://") + 3) : site;
  const preheader = e(lines.length ? lines[0] : (quote || heading).slice(0, 140));
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${e(heading)}</title></head>
<body style="margin:0;padding:0;background:${PAGE};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${PAGE}">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${PAGE}">
<tr><td align="center" style="padding:32px 14px 40px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
<tr><td style="padding:0 6px 18px">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="vertical-align:middle"><img src="cid:${LOGO_CID}" width="36" height="36" alt="Plugboard" style="display:block;border:0;border-radius:9px"></td>
    <td style="vertical-align:middle;padding-left:10px;font:750 21px/1 ${FONT};letter-spacing:-0.02em;color:${INK}">Plugboard</td>
  </tr></table>
</td></tr>
<tr><td style="background:#ffffff;border-radius:16px;border-top:4px solid ${TEAL};padding:30px 32px 28px;box-shadow:0 1px 3px rgba(13,27,42,0.08)">
  ${eyebrow ? `<p style="margin:0 0 8px;font:700 11.5px/1.4 ${FONT};letter-spacing:0.08em;text-transform:uppercase;color:${TEAL_DEEP}">${e(eyebrow)}</p>` : ""}
  <h1 style="margin:0 0 16px;font:700 21px/1.3 ${FONT};letter-spacing:-0.01em;color:${INK}">${e(heading)}</h1>
  ${body}
</td></tr>
<tr><td style="padding:20px 18px 0;text-align:center;font:400 12.5px/1.6 ${FONT};color:${MUTED}">
  ${footer ? `${e(footer)}<br>` : ""}Sent by <a href="${e(site)}" style="color:${MUTED}">Plugboard</a> · ${e(host)}
</td></tr>
</table></td></tr></table>
</body></html>`;
  return [text.join("\n"), page];
}

/** `MAIL_FROM` as the binding takes it: "Plugboard <no-reply@plugboard.cc>" → {name, email}; a bare address stays one. */
export function sender(from: string): string | { name: string; email: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^<>\s]+)>\s*$/.exec(from);
  if (!m) return from.trim();
  return m[1] ? { name: m[1], email: m[2] } : m[2];
}

function logo(): Uint8Array {
  const bin = atob(EMAIL_LOGO_PNG_BASE64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Send immediately (throws on failure). Prefer `queue` outside of diagnostics. With no `EMAIL` binding (or no
 *  `MAIL_FROM`) it logs and sends nothing. */
export async function sendNow(ctx: Ctx, to: string, subject: string, text: string, htmlBody: string): Promise<void> {
  const { EMAIL, MAIL_FROM } = ctx.env;
  if (!EMAIL && MAIL_FROM && relayOn(ctx.env)) {
    await sendByRelay(ctx.env, { from: MAIL_FROM.trim(), to: oneLine(to), subject: oneLine(subject).slice(0, 200), text, html: htmlBody });
    return;
  }
  if (!EMAIL || !MAIL_FROM) {
    console.log(`email not sent (EMAIL binding or MAIL_FROM is not set): "${oneLine(subject).slice(0, 200)}"`);
    return;
  }
  await EMAIL.send({
    from: sender(MAIL_FROM),
    to: oneLine(to),
    subject: oneLine(subject).slice(0, 200),
    text,
    html: htmlBody,
    // Embedded rather than linked: most clients block remote images (and SVG) by default.
    ...(htmlBody.includes(`cid:${LOGO_CID}`)
      ? { attachments: [{ disposition: "inline" as const, contentId: LOGO_CID, filename: "plugboard.png", type: "image/png", content: logo() }] }
      : {}),
  });
}

/** Queue an email for the job runner. Returns false (and does nothing) when email is off. */
export function queue(ctx: Ctx, to: string, subject: string, text: string, htmlBody: string): boolean {
  if (!configured(ctx) || !to) return false;
  enqueue(ctx, "send_email", { to, subject, text, html: htmlBody }, { maxAttempts: 6 });
  return true;
}

export async function handleJob(ctx: Ctx, payload: Record<string, any>): Promise<void> {
  await sendNow(ctx, payload.to, payload.subject, payload.text, payload.html);
}

registerJob("send_email", handleJob);
