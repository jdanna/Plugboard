/** Who is performing an operation. `depth` counts automation hops (loop guard). `workspace_scope` is set for an API key
 *  limited to one workspace; `access.requireWorkspace` refuses every other one. It isn't carried into events. */
export interface Actor {
  type: "user" | "api" | "automation" | "hook" | "system" | "form" | string;
  user_id: string | null;
  label: string;
  depth: number;
  automation_id: string | null;
  workspace_scope?: string | null;
  /** A person in the browser: the tag of the session (`sessionTag` in api/deps.ts). A sign-in to a service is bound to
   *  it (integrations/connections.ts `stateSession`). Not carried into events. */
  session?: string | null;
}

export function actor(a: Partial<Actor> & { type: Actor["type"] }): Actor {
  return { user_id: null, label: "", depth: 0, automation_id: null, workspace_scope: null, ...a };
}

/** System and automation actors bypass access checks (automations are validated when saved). */
export function trusted(a: Actor): boolean {
  return a.type === "system" || a.type === "automation";
}

export function actorDict(a: Actor): Record<string, unknown> {
  return { type: a.type, user_id: a.user_id, label: a.label, depth: a.depth, automation_id: a.automation_id };
}

export function actorFrom(d: Record<string, unknown> | null | undefined): Actor {
  d = d ?? {};
  return actor({
    type: (d.type as string) ?? "user",
    user_id: (d.user_id as string) ?? null,
    label: (d.label as string) ?? "",
    automation_id: (d.automation_id as string) ?? null,
    depth: Number(d.depth ?? 0) || 0,
  });
}

/** The header that tells a server how many automation hops made a request (the loop guard across servers). "Send a
 *  webhook" sends the depth of its run's actor; a delivery of an event sends the event's depth plus one. A request to the
 *  inbound hooks or the API that carries it starts its actor at that depth (`hopDepth`), so a loop through the server's
 *  own hook or API stops as a loop inside one server does. A client can only lower its own rights with it. */
export const DEPTH_HEADER = "X-Plugboard-Depth";
/** The highest depth a request can bring in: one more than the automations' MAX_DEPTH (automations/engine.ts). An
 *  event at this depth comes only from a loop through webhooks: it starts no automation and no webhook delivery. */
export const MAX_HOP_DEPTH = 6;

/** The depth that a request's DEPTH_HEADER asks for: 0 without it, at most MAX_HOP_DEPTH. */
export function hopDepth(headers: Headers): number {
  const raw = headers.get(DEPTH_HEADER);
  if (!raw || !/^\s*\d{1,6}\s*$/.test(raw)) return 0;
  return Math.min(MAX_HOP_DEPTH, Number(raw));
}

export const SYSTEM: Actor = actor({ type: "system", label: "System" });
