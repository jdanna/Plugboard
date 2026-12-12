/** How the starter templates (src/starter.ts) mark their own sessions and requests. Neither is a sign that a person
 *  used the workspace: the hosted edition does not count them as activity (src/saas/platform.ts `activated`,
 *  `touchActive`). A module without imports, so that a reader does not load the starter and the API with it. */
export const STARTER_AGENT = "Plugboard starter templates";
export const STARTER_HEADER = "x-plugboard-starter";
