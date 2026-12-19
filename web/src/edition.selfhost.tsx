/** A self-hosted server's edition of the web app: the shared app, and the server's own Backups page. It takes the place of src/edition.tsx in
 *  a self-hosted build (vite.config.ts `PLUGBOARD_EDITION=selfhost`, and the open-source export). It exports the same
 *  names as src/edition.tsx. */
import { CounterClockwiseClockIcon } from "@radix-ui/react-icons";
import { lazyNamed } from "./lib/lazy";
import type { Me } from "./lib/types";
import type { SettingsSectionDef } from "./settings/sections";

/** A line over the page (the hosted edition's subscription state): none. */
export function EditionBanner(_: { me: Me }) {
  return null;
}

/** Each API response (the hosted edition reads its channel header): nothing to note. */
export function noteResponse(_res: Response) {}

/** Which build serves the workspace (the hosted beta channel): always the one build. */
export const useChannel = () => "stable";

/** The full changelog of Plugboard updates (the hosted bell's link): none. */
export const changelogAvailable = false;
export function ChangelogDialog(_: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return null;
}

/** A page in place of the whole app (the hosted rule "Require two-step verification"): none. */
export const useEditionGate = (_me: Me | undefined): null => null;

const BackupsSection = lazyNamed(() => import("./settings/server/Backups"), "BackupsSection");

export const editionSections: { first: SettingsSectionDef[]; last: SettingsSectionDef[] } = {
  first: [],
  last: [
    { group: "server", path: "server/backups", label: "Backups", icon: <CounterClockwiseClockIcon />, component: BackupsSection, visible: (me: Me) => !!me.superadmin, order: 60 },
  ],
};
