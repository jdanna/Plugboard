/** Stands in for ssh2's optional native helper `cpu-features` (wrangler.jsonc `alias`): a Worker can't load native
 *  addons. ssh2 calls it inside try/catch and, when it throws, picks its ciphers without it. */
export default function cpuFeatures(): never {
  throw new Error("cpu-features is not available in a Worker");
}
