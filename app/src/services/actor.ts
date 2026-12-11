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

export const SYSTEM: Actor = actor({ type: "system", label: "System" });
