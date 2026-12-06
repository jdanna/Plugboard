import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({ baseURL: window.location.origin, basePath: "/api/auth" });

/** The social sign-in buttons to show. */
export async function authProviders(): Promise<{ social: string[] }> {
  try {
    const r = await fetch("/api/auth/providers");
    if (r.ok) return await r.json();
  } catch {
    /* ignore */
  }
  return { social: [] };
}
