/** Self-hosted Plugboard's SMTP relay (docker-compose.yml `mailer`). The app Worker can't speak SMTP, so it POSTs each
 *  message here (app/src/services/mail.ts `sendByRelay`) and this sends it with the original's SMTP settings.
 *
 *    POST /send   Authorization: Bearer $MAILER_TOKEN
 *                 {from, to, subject, text, html, attachments: [{cid?, filename, contentType, content (base64)}]}
 *                 200 sent · 401 wrong token · 422 bad message · 502 the SMTP server refused · 503 no SMTP_HOST
 *    GET /health  200
 *
 *  Settings: SMTP_HOST, SMTP_PORT (587), SMTP_USERNAME, SMTP_PASSWORD, SMTP_SECURITY (starttls | ssl | none),
 *  MAILER_TOKEN, PORT (8025). The backup container sends its failure emails here too. */
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import nodemailer from "nodemailer";

const env = process.env;
const PORT = Number(env.PORT || 8025);
const MAX_BODY = 20 * 2 ** 20;

function transport() {
  const security = (env.SMTP_SECURITY || "starttls").toLowerCase();
  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT || (security === "ssl" ? 465 : 587)),
    secure: security === "ssl",
    requireTLS: security === "starttls",
    ignoreTLS: security === "none",
    auth: env.SMTP_USERNAME ? { user: env.SMTP_USERNAME, pass: env.SMTP_PASSWORD || "" } : undefined,
  });
}

let mailer = null;

function authorized(header) {
  const want = Buffer.from(`Bearer ${env.MAILER_TOKEN || ""}`);
  const got = Buffer.from(header || "");
  return !!env.MAILER_TOKEN && want.length === got.length && timingSafeEqual(want, got);
}

/** One line: header values never carry line breaks. */
const oneLine = (s) => String(s ?? "").split(/\s+/).filter(Boolean).join(" ");

function reply(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error("too large");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function message(m) {
  if (!m || typeof m !== "object" || !m.from || !m.to || !m.subject) throw new Error("from, to and subject are required");
  return {
    from: oneLine(m.from),
    to: oneLine(m.to),
    subject: oneLine(m.subject).slice(0, 200),
    text: typeof m.text === "string" ? m.text : undefined,
    html: typeof m.html === "string" ? m.html : undefined,
    attachments: (Array.isArray(m.attachments) ? m.attachments : []).map((a) => ({
      filename: oneLine(a.filename) || "attachment",
      contentType: oneLine(a.contentType) || "application/octet-stream",
      content: Buffer.from(String(a.content || ""), "base64"),
      ...(a.cid ? { cid: oneLine(a.cid), contentDisposition: "inline" } : {}),
    })),
  };
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") return reply(res, 200, { ok: true, smtp: !!env.SMTP_HOST });
  if (req.method !== "POST" || req.url !== "/send") return reply(res, 404, { detail: "Not found" });
  if (!authorized(req.headers.authorization)) return reply(res, 401, { detail: "Wrong token" });
  if (!env.SMTP_HOST) return reply(res, 503, { detail: "Email is off: SMTP_HOST is not set" });
  let msg;
  try {
    msg = message(await readJson(req));
  } catch (e) {
    return reply(res, 422, { detail: String(e.message || e) });
  }
  try {
    mailer ??= transport();
    const info = await mailer.sendMail(msg);
    console.log(`sent "${msg.subject}" (${info.messageId})`);
    return reply(res, 200, { id: info.messageId });
  } catch (e) {
    console.error(`not sent: "${msg.subject}": ${e.message}`);
    return reply(res, 502, { detail: `The SMTP server refused the message: ${e.message}` });
  }
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  server.listen(PORT, () => console.log(`mailer on :${PORT}, SMTP ${env.SMTP_HOST ? `${env.SMTP_HOST}:${env.SMTP_PORT || 587}` : "off"}`));
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
}
