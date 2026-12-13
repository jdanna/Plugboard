/** Snapshots encrypted at the destination with a passphrase the owner gives (a destination's `passphrase`).
 *
 *  The key comes from the passphrase with PBKDF2 (SHA-256, 100,000 rounds) and a salt kept at the destination in
 *  `plugboard-key.json`, so another server with the same passphrase reads the same snapshots. That file also holds a
 *  check value: a wrong passphrase is refused before anything is read or written. The server keeps a copy of the file's
 *  text (`KeyFileCopy`) and writes it again when it is missing at the destination.
 *
 *  An object is a 32-byte header and then chunks of CHUNK plain bytes, each sealed with AES-256-GCM (16 more bytes). The
 *  object's own key is HKDF(master key, its salt, its name), and a chunk's nonce is its number, so no nonce repeats under one key.
 *  A range of the plain object is read from the chunks that hold it: a restore of one board still reads only that board.
 *
 *  Two formats:
 *  - `PBENC2` (written now): header = magic (6 bytes), log2 of CHUNK (1 byte), 0, the object's salt (8 bytes), the
 *    destination's salt (16 bytes). The object's salt has 8 bytes only, because both formats keep a 32-byte header:
 *    `plainSize` gives a size from a listed size alone, without a read of the header. The HKDF info holds the object's
 *    name, so a repeated salt gives a repeated key only for the same name (a snapshot's names hold its time). Each chunk is sealed with additional data: the object's key and whether it is the
 *    last chunk. An object always has one chunk at least. So a chunk moved to another object or another place, a
 *    swapped object and a cut object do not open (PassphraseError). The destination's salt in each header opens the
 *    snapshots when the key file is lost.
 *  - `PBENC1` (read only): header = magic (8 bytes), the object's salt (16 bytes), CHUNK (4 bytes), 4 bytes of 0. No
 *    additional data. */
import type { WritableStore } from "./s3";

export const KEY_FILE = "plugboard-key.json";
const MAGIC1 = new TextEncoder().encode("PBENC1\0\0");
const MAGIC2 = new TextEncoder().encode("PBENC2");
const HEADER = 32;
export const CHUNK = 64 * 1024;
const CHUNK_LOG2 = 16;
const TAG = 16;
const ROUNDS = 100_000;
const SNAPSHOT_KEY = /^(nightly|manual|restore)\//;

export class PassphraseError extends Error {}

/** The text of a destination's key file, kept by the server (`_meta.backup_destinations[].key_file`). */
export interface KeyFileCopy {
  text: string | null;
  save(text: string): void;
}

const utf8 = new TextEncoder();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));

/** The plain size of an encrypted object of this size (both formats: their headers have one size). */
export function plainSize(sealed: number): number {
  if (sealed <= HEADER) return 0;
  return sealed - HEADER - Math.ceil((sealed - HEADER) / (CHUNK + TAG)) * TAG;
}

/** The number of sealed chunks of an object of this size. */
const chunkCount = (sealed: number) => Math.ceil(Math.max(0, sealed - HEADER) / (CHUNK + TAG));

async function masterKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8.encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ROUNDS }, base, 256);
  return crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey", "deriveBits"]);
}

/** An object's own key. PBENC2 (`name` given) also puts the object's name into the HKDF info: two objects get the same
 *  key only with the same name and the same salt. */
async function objectKey(master: CryptoKey, salt: Uint8Array, name?: string): Promise<CryptoKey> {
  const info = name === undefined ? utf8.encode("plugboard snapshot object") : utf8.encode(`plugboard snapshot object v2\0${name}`);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info }, master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function checkValue(master: CryptoKey): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(16), info: utf8.encode("plugboard passphrase check") }, master, 128)));
}

function nonce(n: number): Uint8Array {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, n);
  return iv;
}

/** The additional data of a PBENC2 chunk: the object's key, a zero byte, and 1 for the last chunk, else 0. */
function extra(key: string, last: boolean): Uint8Array {
  const k = utf8.encode(key);
  const out = new Uint8Array(k.length + 2);
  out.set(k, 0);
  out[k.length + 1] = last ? 1 : 0;
  return out;
}

interface Head {
  v: 1 | 2;
  salt: Uint8Array;
  /** PBENC2: the destination's salt. */
  master?: Uint8Array;
}

function readHead(head: Uint8Array): Head {
  if (head.length >= HEADER && MAGIC1.every((b, i) => head[i] === b)) {
    if (new DataView(head.buffer, head.byteOffset).getUint32(24) !== CHUNK) throw new PassphraseError("That snapshot was encrypted in another way");
    return { v: 1, salt: head.slice(8, 24) };
  }
  if (head.length >= HEADER && MAGIC2.every((b, i) => head[i] === b)) {
    if (head[6] !== CHUNK_LOG2) throw new PassphraseError("That snapshot was encrypted in another way");
    return { v: 2, salt: head.slice(8, 16), master: head.slice(16, 32) };
  }
  throw new PassphraseError("That object is not an encrypted Plugboard snapshot");
}

function header2(salt: Uint8Array, master: Uint8Array): Uint8Array {
  const h = new Uint8Array(HEADER);
  h.set(MAGIC2, 0);
  h[6] = CHUNK_LOG2;
  h.set(salt, 8);
  h.set(master, 16);
  return h;
}

interface KeyFile { v: number; salt: string; check: string }

const parseKeyFile = (text: string | null | undefined): KeyFile | null => {
  if (!text) return null;
  try {
    const k = JSON.parse(text) as KeyFile;
    return typeof k.salt === "string" && typeof k.check === "string" ? k : null;
  } catch {
    return null;
  }
};

/** The destination's master key and its salt. The salt is read from the key file; when the file is missing, from the
 *  server's copy, else from the header of a PBENC2 snapshot, and the file is written again. A destination with no
 *  snapshot gets a new salt and a new file. */
async function openKey(base: WritableStore, passphrase: string, copy?: KeyFileCopy): Promise<{ key: CryptoKey; salt: Uint8Array }> {
  const raw = await base.json<KeyFile>(KEY_FILE).catch(() => null);
  const fileText = raw ? JSON.stringify(raw) : null;
  const stored = parseKeyFile(fileText);
  const check = async (k: KeyFile) => {
    const key = await masterKey(passphrase, unhex(k.salt));
    if ((await checkValue(key)) !== k.check) throw new PassphraseError("The passphrase is not the one this storage's snapshots are encrypted with");
    return { key, salt: unhex(k.salt) };
  };
  const write = async (k: KeyFile) => {
    const text = JSON.stringify({ v: 1, kdf: "PBKDF2-SHA256", rounds: ROUNDS, salt: k.salt, check: k.check });
    await base.put(KEY_FILE, text, "application/json");
    copy?.save(text);
  };
  if (stored) {
    const out = await check(stored);
    if (copy && copy.text !== fileText && fileText) copy.save(fileText);
    return out;
  }
  // The key file is missing (or damaged).
  const kept = parseKeyFile(copy?.text);
  const snapshots = (await base.list("")).filter((o) => SNAPSHOT_KEY.test(o.key));
  if (snapshots.length) {
    const first = snapshots[0];
    let found: Head | null = null;
    try {
      found = readHead(await base.range(first.key, 0, HEADER));
    } catch {
      found = null;
    }
    if (!found) {
      throw new PassphraseError("This storage holds snapshots that are not encrypted. Use an empty folder for encrypted snapshots, or add the destination without a passphrase");
    }
    // The salt: from the header (PBENC2), else from the server's copy of the key file. It is right, and so is the
    // passphrase, when the first chunk of that snapshot opens.
    const salt = found.master ?? (kept ? unhex(kept.salt) : null);
    if (!salt) throw new PassphraseError(`This storage holds encrypted snapshots, but its key file ${KEY_FILE} is missing. Put the key file back to read them`);
    const key = await masterKey(passphrase, salt);
    const sealed = await base.range(first.key, HEADER, Math.min(CHUNK + TAG, first.size - HEADER));
    try {
      const alg = found.v === 2 ? { name: "AES-GCM", iv: nonce(0), additionalData: extra(first.key, chunkCount(first.size) === 1) } : { name: "AES-GCM", iv: nonce(0) };
      await crypto.subtle.decrypt(alg, await objectKey(key, found.salt, found.v === 2 ? first.key : undefined), sealed);
    } catch {
      throw new PassphraseError(found.master ? "The passphrase is not the one this storage's snapshots are encrypted with"
        : `This storage holds encrypted snapshots, but its key file ${KEY_FILE} is missing, and the passphrase or the server's copy of the file does not open them`);
    }
    await write({ v: 1, salt: hex(salt), check: await checkValue(key) });
    return { key, salt };
  }
  if (kept) {
    // An empty destination: the server's copy keeps the salt when the passphrase is still the same one.
    const out = await check(kept).catch(() => null);
    if (out) {
      await write(kept);
      return out;
    }
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await masterKey(passphrase, salt);
  await write({ v: 1, salt: hex(salt), check: await checkValue(key) });
  return { key, salt };
}

/** `base` with every object sealed. Sizes and ranges are those of the plain objects. `copy`: the server's copy of the
 *  key file. */
export function encryptedStore(base: WritableStore, passphrase: string, copy?: KeyFileCopy): WritableStore {
  let opened: Promise<{ key: CryptoKey; salt: Uint8Array }> | null = null;
  const master = () => (opened ??= openKey(base, passphrase, copy).catch((e) => {
    opened = null;
    throw e;
  }));
  const heads = new Map<string, { k: CryptoKey; v: 1 | 2; size: number }>();
  async function headOf(key: string): Promise<{ k: CryptoKey; v: 1 | 2; size: number }> {
    let h = heads.get(key);
    if (!h) {
      const m = await master();
      const found = readHead(await base.range(key, 0, HEADER));
      // The size of the sealed object: the last chunk is known from it, and a range past the end is refused.
      const size = found.v === 2 ? ((await base.list(key)).find((o) => o.key === key)?.size ?? -1) : -1;
      if (found.v === 2 && size < 0) throw new PassphraseError("That object is not in this storage");
      h = { k: await objectKey(m.key, found.salt, found.v === 2 ? key : undefined), v: found.v, size };
      heads.set(key, h);
    }
    return h;
  }
  async function open(h: { k: CryptoKey; v: 1 | 2 }, key: string, sealed: Uint8Array, n: number, last: boolean): Promise<Uint8Array> {
    try {
      const alg = h.v === 2 ? { name: "AES-GCM", iv: nonce(n), additionalData: extra(key, last) } : { name: "AES-GCM", iv: nonce(n) };
      return new Uint8Array(await crypto.subtle.decrypt(alg, h.k, sealed));
    } catch {
      throw new PassphraseError("The snapshot is damaged, or it was not encrypted with this passphrase");
    }
  }
  async function range(key: string, offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    const h = await headOf(key);
    const total = h.v === 2 ? chunkCount(h.size) : Infinity;
    if (h.v === 2 && offset + length > plainSize(h.size)) throw new PassphraseError("The snapshot is shorter than its index says: it is damaged");
    const first = Math.floor(offset / CHUNK);
    const last = Math.floor((offset + length - 1) / CHUNK);
    const sealed = await base.range(key, HEADER + first * (CHUNK + TAG), (last - first + 1) * (CHUNK + TAG));
    const parts: Uint8Array[] = [];
    for (let i = 0; i * (CHUNK + TAG) < sealed.length; i++) {
      parts.push(await open(h, key, sealed.subarray(i * (CHUNK + TAG), (i + 1) * (CHUNK + TAG)), first + i, first + i === total - 1));
    }
    const plain = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      plain.set(p, at);
      at += p.length;
    }
    const from = offset - first * CHUNK;
    if (from + length > plain.length) throw new PassphraseError("The snapshot is shorter than its index says: it is damaged");
    return plain.subarray(from, from + length);
  }
  async function fresh(key: string): Promise<{ k: CryptoKey; head: Uint8Array }> {
    const m = await master();
    const salt = crypto.getRandomValues(new Uint8Array(8));
    return { k: await objectKey(m.key, salt, key), head: header2(salt, m.salt) };
  }
  async function seal(k: CryptoKey, key: string, plain: Uint8Array, n: number, last: boolean): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(n), additionalData: extra(key, last) }, k, plain));
  }
  const join = (...list: Uint8Array[]) => {
    const out = new Uint8Array(list.reduce((n, b) => n + b.length, 0));
    let at = 0;
    for (const b of list) {
      out.set(b, at);
      at += b.length;
    }
    return out;
  };
  return {
    async list(prefix) {
      await master();
      return (await base.list(prefix)).filter((o) => o.key !== KEY_FILE).map((o) => ({ key: o.key, size: plainSize(o.size) }));
    },
    range,
    async json<T>(key: string) {
      await master();
      const found = (await base.list(key)).find((o) => o.key === key);
      if (!found) return null;
      return JSON.parse(new TextDecoder().decode(await range(key, 0, plainSize(found.size)))) as T;
    },
    async put(key, body, contentType) {
      const { k, head } = await fresh(key);
      const plain = typeof body === "string" ? utf8.encode(body) : body;
      const count = Math.max(1, Math.ceil(plain.length / CHUNK));
      const sealed: Uint8Array[] = [head];
      for (let i = 0; i < count; i++) sealed.push(await seal(k, key, plain.subarray(i * CHUNK, (i + 1) * CHUNK), i, i === count - 1));
      await base.put(key, join(...sealed), contentType);
    },
    async upload(key, contentType) {
      const { k, head } = await fresh(key);
      const up = await base.upload(key, contentType);
      let chunks = 0;
      let ended = false;
      // The last chunk is sealed as the last one, and only `finish` knows which chunk that is. So the last chunk of each
      // part waits, unsealed, until the next part or `finish` comes.
      let waiting: Uint8Array | null = null;
      // The sealed object is the header and then the sealed chunks, so the sealed bytes of the first part are HEADER
      // longer than those of the next parts. Some storage (Cloudflare R2) wants every part but the last to have one
      // size. So the bytes are cut again: each part sent to the storage is `size` long (the sealed length of the
      // caller's first part), and what is left over goes in front of the next part. The last part is shorter. The bytes
      // of the object and their order do not change.
      let size = 0;
      let held: Uint8Array = head;
      const send = async () => {
        while (size > 0 && held.length >= size) {
          await up.part(held.subarray(0, size));
          held = held.slice(size);
        }
      };
      return {
        async part(data) {
          // Only the last part may end inside a chunk: the chunks of an object are all CHUNK long but the last.
          if (ended) throw new Error("A part after a short one: parts must be whole chunks");
          if (!data.length) return;
          if (data.length % CHUNK) ended = true;
          if (!size) size = Math.ceil(data.length / CHUNK) * (CHUNK + TAG);
          const sealed: Uint8Array[] = [];
          if (waiting) sealed.push(await seal(k, key, waiting, chunks++, false));
          const count = Math.ceil(data.length / CHUNK);
          for (let i = 0; i < count - 1; i++) sealed.push(await seal(k, key, data.subarray(i * CHUNK, (i + 1) * CHUNK), chunks++, false));
          waiting = data.slice((count - 1) * CHUNK);
          held = join(held, ...sealed);
          await send();
        },
        async finish() {
          held = join(held, await seal(k, key, waiting ?? new Uint8Array(0), chunks++, true));
          waiting = null;
          await send();
          if (held.length) await up.part(held);
          held = new Uint8Array(0);
          await up.finish();
        },
        abort: () => up.abort(),
      };
    },
    delete: (list) => base.delete(list),
    close: () => base.close?.(),
  };
}
