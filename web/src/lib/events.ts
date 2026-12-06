/** The server's event registry (`EVENT_TYPES` in app/src/services/events.ts, sent in `/meta`): how live updates
 *  (realtime.ts) treat each event type, and which ones webhooks can subscribe to. */
import type { EventTypeMeta, Meta } from "./types";

const UNKNOWN: EventTypeMeta = {
  public: false, page: null, renames: false, schema: false, structural: false, columns: false, row: null, linking: false,
  comments: false, subitems: false, bulk: false, trash: false, inbox: false, reset: false, visibility: "never",
};
let registry: Record<string, EventTypeMeta> | null = null;

/** Called with each /meta response (`useMeta`). */
export function registerEventTypes(meta: Meta) {
  registry = meta.events;
}

export const eventTypesKnown = () => registry !== null;

/** How to treat an event type; an unknown one (a newer server) changes nothing. */
export const eventType = (name: string): EventTypeMeta => registry?.[name] ?? UNKNOWN;

/** The types webhooks and automations can subscribe to. */
export const publicEvents = (meta: Meta) => Object.keys(meta.events).filter((k) => meta.events[k].public);
