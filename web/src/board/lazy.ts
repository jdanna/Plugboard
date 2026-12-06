import { lazyNamed } from "../lib/lazy";

/** Board UI that most page loads never open, each in its own chunk. Render these inside a Suspense boundary. */
export const FieldDialog = lazyNamed(() => import("./FieldDialog"), "FieldDialog");
export const RowPanel = lazyNamed(() => import("./RowPanel"), "RowPanel");
export const IntegrationsPanel = lazyNamed(() => import("./IntegrationsPanel"), "IntegrationsPanel");
export const AutomationsPanel = lazyNamed(() => import("../automations/AutomationsPanel"), "AutomationsPanel");
