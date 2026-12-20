/** A self-hosted server's router (src/worker.ts `Router`), used by the self-hosted entry src/selfhost.ts. Pure, so tests
 *  can import it.
 *
 *  One server per install: every host is the one tenant `selfhost`, served at PUBLIC_URL. It also makes the first
 *  account from the shell (`/__setup/owner`, scripts/create-owner.sh) and seeds the dev stack's accounts (DEV_SEED). */
import type { Env } from "../env";
import { type Found, type Router, seedOnce } from "../worker";
import { refuseWeakSecrets, weakSecrets } from "./secrets";
import { withFileStore } from "./storage/s3Bucket";

/** The self-hosted server's one tenant. */
export const SELFHOST_TENANT: Found = { slug: "main", route: { id: "selfhost", status: "active" } };

/** The address the pages are served at: PUBLIC_URL (the server may sit behind a proxy that changes the host), else the
 *  request's own. */
export function publicOrigin(env: Pick<Env, "PUBLIC_URL">, url: URL): string {
  if (env.PUBLIC_URL) {
    try {
      return new URL(env.PUBLIC_URL).origin;
    } catch {
      /* a bad PUBLIC_URL: fall back to the request's own */
    }
  }
  return `${url.protocol}//${url.host}`;
}

/** Equal strings, compared in constant time. */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** POST /__setup/owner: `Authorization: Bearer <SETUP_TOKEN>`, body {email, name?, password, workspace?}. Makes the first
 *  account (superadmin, with the starter workspace) through TenantDO.init. 404 without SETUP_TOKEN or with a wrong token;
 *  409 once the server has an account. */
export async function setupOwner(request: Request, env: Env, found: Found, origin: string): Promise<Response> {
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (request.method !== "POST" || !env.SETUP_TOKEN || !sameSecret(token, env.SETUP_TOKEN)) return new Response("Not found", { status: 404 });
  const b = (await request.json().catch(() => null)) as { email?: string; name?: string; password?: string; workspace?: string } | null;
  const email = (b?.email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || (b?.password ?? "").length < 8) {
    return Response.json({ detail: "Give an email address and a password of at least 8 characters." }, { status: 422 });
  }
  const { id } = found.route;
  const stub = env.TENANT.get(env.TENANT.idFromName(id));
  if (await stub.userCount()) return Response.json({ detail: "This server already has an account. Sign in, or ask an owner for an invite." }, { status: 409 });
  const out = await stub.init({ id, slug: found.slug, origin, status: "active", company: b?.workspace?.trim() || null,
    owner: { email, name: b?.name?.trim() || email.split("@")[0], password: b!.password! } });
  return Response.json({ ...out, url: origin }, { status: 201 });
}

/** The S3 store in place of `env.FILES` (plain workerd has no R2), made once per isolate. */
let files: { env: Env; bucket: R2Bucket } | null = null;

export const selfhostRouter: Router = {
  files(env) {
    if (files?.env !== env) files = { env, bucket: withFileStore(env).FILES };
    return files.bucket;
  },
  async resolve() {
    return { slug: SELFHOST_TENANT.slug, route: { ...SELFHOST_TENANT.route } };
  },
  origin: (env, url) => publicOrigin(env, url),
  async before(request, env, url, found, origin) {
    // An example, dev or short secret: the server answers nothing else (secrets.ts).
    const weak = weakSecrets(env);
    if (weak.length) return refuseWeakSecrets(weak);
    // The first account, made from the shell (scripts/create-owner.sh) while the server has none.
    if (url.pathname === "/__setup/owner") return setupOwner(request, env, found, origin);
    // The self-hosted dev stack (docker-compose.dev.yml) asks for the dev accounts with DEV_SEED.
    if (env.DEV_SEED === "true") await seedOnce(env, found, origin);
    return null;
  },
};
