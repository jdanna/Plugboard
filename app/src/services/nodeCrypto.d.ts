/** The parts of `node:crypto` (Workers `nodejs_compat`) that public links, notebooks and backups use: synchronous hashes,
 *  so they can run inside a database stretch. The project's tsconfig loads only the Workers types. */
declare module "node:crypto" {
  interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: "hex" | "base64"): string;
    digest(): Uint8Array;
  }
  export function createHash(algorithm: string): Hash;
  export function createHmac(algorithm: string, key: string | Uint8Array): Hash;
  export function scryptSync(password: string | Uint8Array, salt: string | Uint8Array, keylen: number,
    options?: { N?: number; r?: number; p?: number; maxmem?: number }): Uint8Array;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}
