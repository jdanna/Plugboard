/** Snapshots encrypted at the destination with a passphrase the owner gives (a destination's `passphrase`).
 *
 *  The key comes from the passphrase with PBKDF2 (SHA-256, 100,000 rounds) and a salt kept at the destination in
 *  `plugboard-key.json`, so another server with the same passphrase reads the same snapshots. That file also holds a
 *  check value: a wrong passphrase is refused before anything is read or written.
 *
 *  An object is a 32-byte header (magic, a random salt, the chunk size) and then chunks of CHUNK plain bytes, each
 *  sealed with AES-256-GCM (16 more bytes). The object's own key is HKDF(master key, its salt), and a chunk's nonce is
 *  its number, so no nonce repeats under one key. A range of the plain object is read from the chunks that hold it:
 *  a restore of one board still reads only that board. */
import type { WritableStore } from "./s3";

export const KEY_FILE = "plugboard-key.json";
const MAGIC = new TextEncoder().encode("PBENC1\0\0");
const HEADER = 32;
export const CHUNK = 64 * 1024;
const TAG = 16;
const ROUNDS = 100_000;

export class PassphraseError extends Error {}

const utf8 = new TextEncoder();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));

/** The plain size of an encrypted object of this size. */
export function plainSize(sealed: number): number {
  if (sealed <= HEADER) return 0;
  return sealed - HEADER - Math.ceil((sealed - HEADER) / (CHUNK + TAG)) * TAG;
}

async function masterKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8.encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ROUNDS }, base, 256);
  return crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey", "deriveBits"]);
}

async function objectKey(master: CryptoKey, salt: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: utf8.encode("plugboard snapshot object") }, master, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function checkValue(master: CryptoKey): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(16), info: utf8.encode("plugboard passphrase check") }, master, 128)));
}

function nonce(n: number): Uint8Array {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, n);
  return iv;
}

async function sealChunks(key: CryptoKey, plain: Uint8Array, first: number): Promise<Uint8Array> {
  const count = Math.ceil(plain.length / CHUNK);
  const out = new Uint8Array(plain.length + count * TAG);
  let at = 0;
  for (let i = 0; i < count; i++) {
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(first + i) }, key, plain.subarray(i * CHUNK, (i + 1) * CHUNK)));
    out.set(sealed, at);
    at += sealed.length;
  }
  return out;
}

function header(salt: Uint8Array): Uint8Array {
  const h = new Uint8Array(HEADER);
  h.set(MAGIC, 0);
  h.set(salt, 8);
  new DataView(h.buffer).setUint32(24, CHUNK);
  return h;
}

function saltOf(head: Uint8Array): Uint8Array {
  if (head.length < HEADER || MAGIC.some((b, i) => head[i] !== b)) throw new PassphraseError("That object is not an encrypted Plugboard snapshot");
  if (new DataView(head.buffer, head.byteOffset).getUint32(24) !== CHUNK) throw new PassphraseError("That snapshot was encrypted in another way");
  return head.slice(8, 24);
}

/** The destination's master key: its salt is read from the key file, which is written when the destination has none. */
async function openKey(base: WritableStore, passphrase: string): Promise<CryptoKey> {
  const stored = await base.json<{ v: number; salt: string; check: string }>(KEY_FILE);
  if (stored) {
    const key = await masterKey(passphrase, unhex(stored.salt));
    if ((await checkValue(key)) !== stored.check) throw new PassphraseError("The passphrase is not the one this storage's snapshots are encrypted with");
    return key;
  }
  if ((await base.list("")).some((o) => /^(nightly|manual|restore)\//.test(o.key))) {
    throw new PassphraseError("This storage holds snapshots that are not encrypted. Use an empty folder for encrypted snapshots, or add the destination without a passphrase");
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await masterKey(passphrase, salt);
  await base.put(KEY_FILE, JSON.stringify({ v: 1, kdf: "PBKDF2-SHA256", rounds: ROUNDS, salt: hex(salt), check: await checkValue(key) }), "application/json");
  return key;
}

/** `base` with every object sealed. Sizes and ranges are those of the plain objects. */
export function encryptedStore(base: WritableStore, passphrase: string): WritableStore {
  let opened: Promise<CryptoKey> | null = null;
  const master = () => (opened ??= openKey(base, passphrase).catch((e) => {
    opened = null;
    throw e;
  }));
  const keys = new Map<string, CryptoKey>();
  async function keyOf(key: string): Promise<CryptoKey> {
    let k = keys.get(key);
    if (!k) {
      k = await objectKey(await master(), saltOf(await base.range(key, 0, HEADER)));
      keys.set(key, k);
    }
    return k;
  }
  async function open(k: CryptoKey, sealed: Uint8Array, n: number): Promise<Uint8Array> {
    try {
      return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce(n) }, k, sealed));
    } catch {
      throw new PassphraseError("The snapshot is damaged, or it was not encrypted with this passphrase");
    }
  }
  async function range(key: string, offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    const k = await keyOf(key);
    const first = Math.floor(offset / CHUNK);
    const last = Math.floor((offset + length - 1) / CHUNK);
    const sealed = await base.range(key, HEADER + first * (CHUNK + TAG), (last - first + 1) * (CHUNK + TAG));
    const parts: Uint8Array[] = [];
    for (let i = 0; i * (CHUNK + TAG) < sealed.length; i++) parts.push(await open(k, sealed.subarray(i * (CHUNK + TAG), (i + 1) * (CHUNK + TAG)), first + i));
    const plain = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      plain.set(p, at);
      at += p.length;
    }
    const from = offset - first * CHUNK;
    return plain.subarray(from, from + length);
  }
  async function fresh(): Promise<{ k: CryptoKey; head: Uint8Array }> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    return { k: await objectKey(await master(), salt), head: header(salt) };
  }
  const join = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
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
      const { k, head } = await fresh();
      const plain = typeof body === "string" ? utf8.encode(body) : body;
      await base.put(key, join(head, await sealChunks(k, plain, 0)), contentType);
    },
    async upload(key, contentType) {
      const { k, head } = await fresh();
      const up = await base.upload(key, contentType);
      let chunks = 0;
      let ended = false;
      // The sealed object is the header and then the sealed chunks, so the sealed bytes of the first part are HEADER
      // longer than those of the next parts. Some storage (Cloudflare R2) wants every part but the last to have one
      // size. So the bytes are cut again: each part sent to the storage is `size` long (the sealed length of the
      // caller's first part), and what is left over goes in front of the next part. The last part is shorter. The
      // bytes of the object and their order do not change.
      let size = 0;
      let calls = 0;
      let held: Uint8Array = new Uint8Array(0);
      return {
        async part(data) {
          // Only the last part may end inside a chunk: the chunks of an object are all CHUNK long but the last.
          if (ended) throw new Error("A part after a short one: parts must be whole chunks");
          if (data.length % CHUNK) ended = true;
          const sealed = await sealChunks(k, data, chunks);
          chunks += Math.ceil(data.length / CHUNK);
          calls += 1;
          if (calls === 1) {
            // Nothing is sent yet: when no part follows, `finish` sends the whole object as one part of any size.
            size = sealed.length;
            held = join(head, sealed);
            return;
          }
          held = join(held, sealed);
          while (size > 0 && held.length >= size) {
            await up.part(held.subarray(0, size));
            held = held.slice(size);
          }
        },
        async finish() {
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
