/** A folder on a host reached over SFTP as the place a self-hosted server keeps its snapshots (ssh2, as the SSH
 *  integration uses it). The host's key is pinned the first time it is seen (`host_key` in the destination's config);
 *  a host that later shows another key is refused.
 *
 *  One connection serves a store, opened at first use and ended after IDLE_MS without a call, or by `close`. */
import "../../integrations/ssh/shim";
import { Client, type ConnectConfig, type SFTPWrapper, utils } from "ssh2";
import { fingerprint, keyFingerprint, target } from "../../integrations/ssh";
import { StoreError, type WritableStore } from "./s3";

export interface SftpConfig {
  host: string;
  port?: string;
  username: string;
  /** The folder, absolute or under the account's home. */
  path?: string;
  /** The host key's fingerprint, once seen. */
  host_key?: string;
}

export interface SftpSecrets {
  password?: string;
  private_key?: string;
  key_passphrase?: string;
}

const CONNECT_MS = 15_000;
const IDLE_MS = 15_000;
const READ = 256 * 1024;
const NO_FILE = 2; // SSH_FX_NO_SUCH_FILE

type FxError = Error & { code?: number | string };
const missing = (e: unknown) => (e as FxError)?.code === NO_FILE || /no such file/i.test(String((e as Error)?.message));

function call<T>(run: (cb: (err: Error | null | undefined, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => run((err, value) => (err ? reject(err) : resolve(value as T))));
}

/** `onHostKey`: called with the fingerprint the host showed when the destination had none pinned. */
export function sftpStore(config: SftpConfig, secrets: SftpSecrets, onHostKey?: (seen: string) => void): WritableStore {
  const root = (config.path ?? "").trim().replace(/\/+$/, "") || "plugboard-backups";
  const full = (key: string) => (key ? `${root}/${key}` : root);
  let live: Promise<{ conn: Client; sftp: SFTPWrapper }> | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;

  const alive = () => live !== null;

  function end(): void {
    if (idle) clearTimeout(idle);
    idle = null;
    const was = live;
    live = null;
    was?.then(({ conn }) => conn.end()).catch(() => undefined);
  }

  async function connect(): Promise<{ conn: Client; sftp: SFTPWrapper }> {
    const [host, port, user] = target(config as unknown as Record<string, unknown>);
    const password = secrets.password || undefined;
    const keyText = (secrets.private_key ?? "").trim();
    if (!password && !keyText) throw new StoreError("Enter a password or a private key");
    if (keyText) {
      const parsed = utils.parseKey(keyText + "\n", secrets.key_passphrase || undefined);
      if (parsed instanceof Error) throw new StoreError(/passphrase|decrypt|integrity/i.test(parsed.message) ? "The private key's passphrase is missing or wrong" : "That private key can't be read: paste the whole file (OpenSSH or PEM)");
    }
    const pinned = fingerprint(String(config.host_key ?? ""));
    let seen = "";
    const conn = new Client();
    const options: ConnectConfig = {
      host, port, username: user, readyTimeout: CONNECT_MS, tryKeyboard: false,
      ...(password ? { password } : {}),
      ...(keyText ? { privateKey: keyText + "\n", ...(secrets.key_passphrase ? { passphrase: secrets.key_passphrase } : {}) } : {}),
      authHandler: [...(keyText ? ["publickey"] : []), ...(password ? ["password"] : [])] as unknown as ConnectConfig["authHandler"],
      hostVerifier: (blob: Buffer) => {
        seen = keyFingerprint(blob);
        return !pinned || seen === pinned;
      },
    };
    await new Promise<void>((resolve, reject) => {
      conn.once("ready", () => resolve());
      conn.once("error", (e: Error & { level?: string; code?: string }) => {
        const msg = String(e.message || e);
        if (/host denied|verification failed/i.test(msg)) reject(new StoreError(`The host's key changed: it shows ${seen || "another key"}, not ${pinned}. If the host was rebuilt, clear the host key in the destination's settings`));
        else if (e.level === "client-authentication" || /authentication methods failed/i.test(msg)) reject(new StoreError(`${user}@${host} refused the ${keyText ? "private key" : "password"}`));
        else if (e.level === "client-timeout" || /timed out/i.test(msg)) reject(new StoreError(`${host}:${port} didn't answer in ${CONNECT_MS / 1000} s`));
        else if (e.code === "ECONNREFUSED" || /refused/i.test(msg)) reject(new StoreError(`${host}:${port} refused the connection (is SSH running on that port?)`));
        else reject(new StoreError(`Can't connect to ${host}:${port}: ${msg}`));
      });
      conn.connect(options);
    }).catch((e) => {
      conn.end();
      throw e;
    });
    if (!pinned && seen) onHostKey?.(seen);
    // A connection that drops is forgotten: the next call opens another.
    conn.on("error", () => end());
    conn.on("close", () => {
      if (live) end();
    });
    const sftp = await call<SFTPWrapper>((cb) => conn.sftp(cb)).catch((e) => {
      conn.end();
      throw new StoreError(`${host} doesn't offer SFTP: ${e instanceof Error ? e.message : e}`);
    });
    return { conn, sftp };
  }

  async function use<T>(what: string, fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    if (idle) clearTimeout(idle);
    idle = null;
    live ??= connect().catch((e) => {
      live = null;
      throw e;
    });
    try {
      return await fn((await live).sftp);
    } catch (e) {
      if (e instanceof StoreError) throw e;
      throw new StoreError(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (alive()) idle = setTimeout(end, IDLE_MS);
    }
  }

  async function mkdirs(sftp: SFTPWrapper, dir: string): Promise<void> {
    const parts = dir.split("/");
    let at = dir.startsWith("/") ? "" : ".";
    for (const p of parts) {
      if (!p) continue;
      at = `${at}/${p}`;
      await call<void>((cb) => sftp.mkdir(at, cb)).catch(() => undefined); // there already, or the next call says why not
    }
    await call((cb) => sftp.stat(dir.startsWith("/") ? dir : `./${dir}`, cb));
  }

  async function walk(sftp: SFTPWrapper, dir: string, rel: string, depth: number, out: { key: string; size: number }[]): Promise<void> {
    let list: { filename: string; attrs: { size: number; isDirectory(): boolean } }[];
    try {
      list = await call((cb) => sftp.readdir(dir, cb as never));
    } catch (e) {
      if (missing(e)) return;
      throw e;
    }
    for (const f of list) {
      if (f.filename.endsWith(".part")) continue;
      if (f.attrs.isDirectory()) {
        if (depth > 0) await walk(sftp, `${dir}/${f.filename}`, `${rel}${f.filename}/`, depth - 1, out);
      } else out.push({ key: rel + f.filename, size: f.attrs.size });
    }
  }

  async function readAt(sftp: SFTPWrapper, path: string, offset: number, length: number): Promise<Uint8Array> {
    const handle = await call<Buffer>((cb) => sftp.open(path, "r", cb));
    try {
      const out = Buffer.alloc(length);
      let got = 0;
      while (got < length) {
        const n = await call<number>((cb) => sftp.read(handle, out, got, Math.min(READ, length - got), offset + got, (err, bytes) => cb(err, bytes)));
        if (!n) break;
        got += n;
      }
      return new Uint8Array(out.buffer, out.byteOffset, got);
    } finally {
      await call<void>((cb) => sftp.close(handle, cb)).catch(() => undefined);
    }
  }

  async function writeAll(sftp: SFTPWrapper, handle: Buffer, data: Uint8Array, position: number): Promise<void> {
    const buf = Buffer.from(data.buffer, data.byteOffset, data.length);
    for (let at = 0; at < buf.length; at += READ) {
      const n = Math.min(READ, buf.length - at);
      await call<void>((cb) => sftp.write(handle, buf, at, n, position + at, cb));
    }
  }

  async function replace(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
    await call<void>((cb) => sftp.unlink(to, cb)).catch(() => undefined);
    await call<void>((cb) => sftp.rename(from, to, cb));
  }

  const parent = (path: string) => path.slice(0, path.lastIndexOf("/"));

  return {
    list: (prefix) => use("Listing the backups", async (sftp) => {
      // Walk from the deepest folder the prefix names; snapshots are three levels down from the root.
      const dir = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
      const out: { key: string; size: number }[] = [];
      await walk(sftp, full(dir), dir ? `${dir}/` : "", 3, out);
      return out.filter((o) => o.key.startsWith(prefix)).sort((a, b) => (a.key < b.key ? -1 : 1));
    }),
    range: (key, offset, length) => use("Reading the backup", (sftp) => readAt(sftp, full(key), offset, length)),
    json: <T>(key: string) => use("Reading the backup", async (sftp) => {
      let size: number;
      try {
        size = (await call<{ size: number }>((cb) => sftp.stat(full(key), cb as never))).size;
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
      return JSON.parse(new TextDecoder().decode(await readAt(sftp, full(key), 0, size))) as T;
    }),
    put: (key, body) => use("Writing to the storage", async (sftp) => {
      const path = full(key);
      await mkdirs(sftp, parent(path));
      const handle = await call<Buffer>((cb) => sftp.open(`${path}.part`, "w", cb));
      try {
        await writeAll(sftp, handle, typeof body === "string" ? new TextEncoder().encode(body) : body, 0);
      } finally {
        await call<void>((cb) => sftp.close(handle, cb)).catch(() => undefined);
      }
      await replace(sftp, `${path}.part`, path);
    }),
    async upload(key) {
      const path = full(key);
      const handle = await use("Starting the upload", async (sftp) => {
        await mkdirs(sftp, parent(path));
        return call<Buffer>((cb) => sftp.open(`${path}.part`, "w", cb));
      });
      let at = 0;
      return {
        part: (data) => use("Uploading the backup", async (sftp) => {
          await writeAll(sftp, handle, data, at);
          at += data.length;
        }),
        finish: () => use("Finishing the upload", async (sftp) => {
          await call<void>((cb) => sftp.close(handle, cb));
          await replace(sftp, `${path}.part`, path);
        }),
        abort: () => use("Stopping the upload", async (sftp) => {
          await call<void>((cb) => sftp.close(handle, cb)).catch(() => undefined);
          await call<void>((cb) => sftp.unlink(`${path}.part`, cb)).catch(() => undefined);
        }).catch(() => undefined),
      };
    },
    delete: (keys) => use("Deleting an old backup", async (sftp) => {
      const folders = new Set<string>();
      for (const key of keys) {
        await call<void>((cb) => sftp.unlink(full(key), cb)).catch((e) => {
          if (!missing(e)) throw e;
        });
        if (key.includes("/")) folders.add(parent(full(key)));
      }
      // A snapshot's folder, once empty. One that still holds a file stays: rmdir refuses it.
      for (const dir of folders) await call<void>((cb) => sftp.rmdir(dir, cb)).catch(() => undefined);
    }),
    close: end,
  };
}
