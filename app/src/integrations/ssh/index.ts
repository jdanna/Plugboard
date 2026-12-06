/** SSH (integrations/ssh): no records, only an automation step that runs a command on a host (`ssh/actions.ts`). Each
 *  connection is one host: its address, a user, and a private key or a password, checked by signing in when saved
 *  (`accountInfo`). A workspace connects as many hosts as it likes.
 *
 *  The host's key is pinned: the connection's `host_key` (a SHA256 fingerprint, entered or else the key the host showed
 *  when first connected) must match the key the host shows every time, checked during key exchange, before the password
 *  or key is sent. Clearing it trusts the key shown at the next save.
 *
 *  Port notes: the client is ssh2 (pure JavaScript here: installed without its optional native addons, which a Worker
 *  can't load) over the Workers runtime's outbound TCP (`node:net` under `nodejs_compat`). The address goes through the
 *  webhooks' guard (`checkUrl`: blocked names, and loopback, link-local and the like when written as an IP), as for
 *  webhooks; a Worker resolves names itself, so an address a name resolves to isn't checked. A Worker reaches only the
 *  public internet: hosts on a private network need a public address (or a Cloudflare Tunnel in front of them). */
import "./shim";
import { createHash } from "node:crypto";
import { Client, type ClientChannel, type ConnectConfig, utils } from "ssh2";
import { BlockedURL, checkUrl } from "../../services/webhooks";
import { IntegrationError, Provider } from "../base";
import type { Api } from "../http";
import { register } from "../registry";

export const CONNECT_TIMEOUT = 15; // seconds: TCP, key exchange and sign-in
export const COMMAND_TIMEOUT = 60;
export const KEEP = 4000; // characters kept of each of stdout and stderr (their ends)

const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,253})$/;
const IPV6 = /^[0-9A-Fa-f:.]+$/;
const USER = /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,63}$/;
const FINGERPRINT = /SHA256:[A-Za-z0-9+/]{43}=?/;

const SETUP = `1. On the host, make a user for Plugboard and give it only what the commands need (sudo rules for the few it runs as root).
2. Enter the host's IP address or name, the user, and either a password or a private key (OpenSSH or PEM; \`ssh-keygen -t ed25519\` makes one, its \`.pub\` goes in the user's \`~/.ssh/authorized_keys\`).
3. Optional: enter the host key's fingerprint from \`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` on the host. Left empty, the key the host shows when first connected is trusted and filled in; compare it.
4. Anyone who may use the connection can run commands on the host from automations: keep **Usable by** on admins unless members should.
5. Plugboard connects from Cloudflare's network: the host must be reachable from the internet on its SSH port (a host on a private network needs a public address or a Cloudflare Tunnel).`;

export class SshError extends IntegrationError {}

/** A SHA256 fingerprint as entered, also within `ssh-keygen -l`'s line ("256 SHA256:… root@host (ED25519)"); "" for none. */
export function fingerprint(text: string): string {
  text = text.trim();
  if (!text) return "";
  const m = FINGERPRINT.exec(text);
  if (m) return m[0].replace(/=+$/, "");
  throw new SshError("The host key fingerprint looks like SHA256:… (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on the host)");
}

/** OpenSSH's fingerprint of a host key blob: `SHA256:` and the unpadded base64 of its SHA-256. */
export function keyFingerprint(blob: Uint8Array): string {
  return "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
}

export function target(creds: Record<string, any>): [string, number, string] {
  const host = String(creds.host ?? "").trim().replace(/^\[|\]$/g, "");
  const user = String(creds.username ?? "").trim();
  if (!(HOST.test(host) || (host.includes(":") && IPV6.test(host)))) throw new SshError("That isn't an IP address or host name");
  if (!USER.test(user)) throw new SshError("That isn't a valid user name");
  const port = String(creds.port ?? "").trim() || "22";
  if (!/^\d+$/.test(port) || !(Number(port) > 0 && Number(port) < 65536)) throw new SshError("The port is a number from 1 to 65535");
  return [host, Number(port), user];
}

/** The private key as ssh2 reads it, checked here so a bad key or passphrase gets its own message. */
function clientKey(creds: Record<string, any>): { privateKey: string; passphrase?: string } | null {
  const text = String(creds.private_key ?? "").trim();
  if (!text) return null;
  const passphrase = String(creds.passphrase ?? "") || undefined;
  const parsed = utils.parseKey(text + "\n", passphrase);
  if (parsed instanceof Error) {
    const msg = parsed.message.toLowerCase();
    if (msg.includes("no passphrase")) throw new SshError("The private key is encrypted: enter its passphrase");
    if (msg.includes("passphrase") || msg.includes("integrity check") || msg.includes("bad decrypt")) throw new SshError("The private key's passphrase is wrong");
    throw new SshError("That private key can't be read: paste the whole file (OpenSSH or PEM)");
  }
  return { privateKey: text + "\n", ...(passphrase ? { passphrase } : {}) };
}

/** Signed in to the host, its key checked (`seen`: the fingerprint it showed). SshError says why not. */
async function open(creds: Record<string, any>): Promise<{ conn: Client; seen: string; pinned: string }> {
  const [host, port, user] = target(creds);
  const password = String(creds.password ?? "") || undefined;
  const key = clientKey(creds);
  if (!password && !key) throw new SshError("Enter a password or a private key");
  const pinned = fingerprint(String(creds.host_key ?? ""));
  try {
    checkUrl(`http://${host.includes(":") ? `[${host}]` : host}:${port}/`);
  } catch (e) {
    if (e instanceof BlockedURL) throw new SshError(e.message);
    throw e;
  }
  const conn = new Client();
  let seen = "";
  const config: ConnectConfig = {
    host, port, username: user, readyTimeout: CONNECT_TIMEOUT * 1000, tryKeyboard: false,
    ...(password ? { password } : {}), ...(key ?? {}),
    // Publickey first, then the password (the original's preferred_auth); nothing from this machine (no agent).
    authHandler: [...(key ? ["publickey"] : []), ...(password ? ["password"] : [])] as unknown as ConnectConfig["authHandler"],
    hostVerifier: (blob: Buffer) => {
      seen = keyFingerprint(blob);
      return !pinned || seen === pinned;
    },
  };
  await new Promise<void>((resolve, reject) => {
    conn.once("ready", () => resolve());
    conn.once("error", (e: Error & { level?: string; code?: string }) => {
      const msg = String(e.message || e);
      if (/host denied|verification failed/i.test(msg)) {
        reject(new SshError(`The host's key changed: it shows ${seen || "another key"}, not ${pinned}. If the host was rebuilt, ` +
          "clear Host key fingerprint in the connection's settings and save to trust the new one"));
      } else if (e.level === "client-authentication" || /authentication methods failed/i.test(msg)) {
        reject(new SshError(`${user}@${host} refused the ${key ? "private key" : "password"}${key && password ? " and password" : ""}`));
      } else if (e.level === "client-timeout" || /timed out/i.test(msg)) {
        reject(new SshError(`${host}:${port} didn't answer in ${CONNECT_TIMEOUT} s`));
      } else if (e.code === "ECONNREFUSED" || /refused/i.test(msg)) {
        reject(new SshError(`${host}:${port} refused the connection (is SSH running on that port?)`));
      } else {
        reject(new SshError(`Can't connect to ${host}:${port}: ${msg}`));
      }
    });
    conn.connect(config);
  }).catch((e) => {
    conn.end();
    throw e;
  });
  return { conn, seen, pinned };
}

/** A stream read to its end, its last KEEP characters kept. */
function tail(stream: NodeJS.ReadableStream): Promise<string> {
  const dec = new TextDecoder("utf-8");
  let kept = "";
  return new Promise((resolve) => {
    stream.on("data", (chunk: Uint8Array) => {
      kept = (kept + dec.decode(chunk, { stream: true })).slice(-KEEP);
    });
    stream.on("end", () => resolve((kept + dec.decode()).slice(-KEEP)));
    stream.on("close", () => resolve((kept + dec.decode()).slice(-KEEP)));
  });
}

export interface CommandResult {
  exit_status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export class Ssh extends Provider {
  key = "ssh";
  label = "SSH";
  description = "Run commands on your servers from automations.";
  icon = "console-network";
  setupHelp = SETUP;
  credentialFields = [
    { key: "host", type: "text", label: "Host", required: true, placeholder: "203.0.113.20", help: "IP address or host name." },
    { key: "port", type: "text", label: "Port", placeholder: "22" },
    { key: "username", type: "text", label: "User", required: true },
    { key: "password", type: "password", label: "Password", secret: true, help: "Or a private key below." },
    { key: "private_key", type: "textarea", label: "Private key", secret: true, max_length: 16000,
      placeholder: "-----BEGIN OPENSSH PRIVATE KEY-----", help: "OpenSSH or PEM; its public key in the user's authorized_keys." },
    { key: "passphrase", type: "password", label: "Key passphrase", secret: true },
    { key: "host_key", type: "text", label: "Host key fingerprint", placeholder: "SHA256:…",
      help: "Filled in when first connected; clear it to trust a new key." },
  ];
  /** One per host. */
  multipleConnections = true;

  /** Signs in and leaves; pins the host key when none was entered (`connections.checkCredentials` keeps it). */
  async accountInfo(api: Api, _params: Record<string, string>): Promise<[string | null, string]> {
    const [host, port, user] = target(api.creds);
    const { conn, seen, pinned } = await open(api.creds);
    conn.end();
    api.settings.host_key = pinned || seen;
    return [null, `${user}@${host}` + (port !== 22 ? `:${port}` : "")];
  }

  /** Runs `command` in the user's shell on the host: its exit status and the ends of its output. A command still
   *  running after COMMAND_TIMEOUT is cut off with the connection. */
  async runCommand(api: Api, command: string): Promise<CommandResult> {
    if (!fingerprint(String(api.creds.host_key ?? ""))) {
      throw new SshError(`“${api.connName}” has no host key: save it in Settings → Integrations to trust one`);
    }
    const { conn } = await open(api.creds);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<CommandResult>((resolve, reject) => {
        timer = setTimeout(() => reject(new SshError(`The command was still running after ${COMMAND_TIMEOUT} s, so it was stopped`)),
          COMMAND_TIMEOUT * 1000);
        conn.once("error", (e: Error) => reject(new SshError(`The host closed the session: ${e.message}`)));
        conn.exec(command, (err: Error | undefined, stream: ClientChannel) => {
          if (err) return reject(new SshError(`The host closed the session: ${err.message}`));
          let status: number | null = null, signal: string | null = null;
          stream.on("exit", (code: number | null, sig?: string) => {
            status = typeof code === "number" && code >= 0 ? code : null;
            signal = sig ?? null;
          });
          stream.end(); // no input
          Promise.all([tail(stream), tail(stream.stderr), new Promise((ok) => stream.once("close", ok))])
            .then(([stdout, stderr]) => resolve({ exit_status: status, signal, stdout, stderr }));
        });
      });
    } finally {
      clearTimeout(timer);
      conn.end();
    }
  }
}

register(new Ssh());
