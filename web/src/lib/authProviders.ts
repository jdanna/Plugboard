/** The social sign-in buttons to show. Never throws: without an answer there are none. Its own module, without the auth
 *  client, so the sign-in route can start it at once, beside the page's chunk (App.tsx). */
export async function authProviders(): Promise<{ social: string[] }> {
  try {
    const r = await fetch("/api/auth/providers");
    if (r.ok) return await r.json();
  } catch {
    /* ignore */
  }
  return { social: [] };
}
