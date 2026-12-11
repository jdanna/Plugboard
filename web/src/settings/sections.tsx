/** Every settings section. Drives the settings nav, the /settings/* routes (App.tsx) and the search palette. */
import {
  ActivityLogIcon, ArchiveIcon, BellIcon, BlendingModeIcon, CodeIcon, Component1Icon, CubeIcon, GearIcon, LayersIcon,
  LockClosedIcon, PersonIcon, Share1Icon, TokensIcon,
} from "@radix-ui/react-icons";
import type { ComponentType, ReactNode } from "react";
import { editionSections } from "../edition";
import { lazyNamed } from "../lib/lazy";
import { isAdmin, type Me, type Workspace } from "../lib/types";

// Each section is its own chunk; this registry stays light because the search palette (always loaded) reads it.
const ProfileSection = lazyNamed(() => import("./account/Profile"), "ProfileSection");
const AppearanceSection = lazyNamed(() => import("./account/appearance/AppearanceSection"), "AppearanceSection");
const NotificationsSection = lazyNamed(() => import("./account/Notifications"), "NotificationsSection");
const SecuritySection = lazyNamed(() => import("./account/Security"), "SecuritySection");
const ApiKeysSection = lazyNamed(() => import("./ApiKeys"), "ApiKeysSection");
const WorkspaceGeneralSection = lazyNamed(() => import("./workspace/General"), "WorkspaceGeneralSection");
const MembersSection = lazyNamed(() => import("./Members"), "MembersSection");
const WebhooksSection = lazyNamed(() => import("./workspace/WebhooksSection"), "WebhooksSection");
const IntegrationsSection = lazyNamed(() => import("./workspace/IntegrationsSection"), "IntegrationsSection");
const WorkspacesSection = lazyNamed(() => import("./server/Workspaces"), "WorkspacesSection");
const UsersSection = lazyNamed(() => import("./server/Users"), "UsersSection");
const RetentionSection = lazyNamed(() => import("./server/Retention"), "RetentionSection");
const AuditLogSection = lazyNamed(() => import("./server/AuditLog"), "AuditLogSection");
const DatabaseSection = lazyNamed(() => import("./server/Database"), "DatabaseSection");

export type SettingsGroup = "account" | "workspace" | "server";

export interface SettingsSectionDef {
  group: SettingsGroup;
  /** Under /settings/. */
  path: string;
  label: string;
  icon: ReactNode;
  /** `preload` (lazyNamed): fetch the section's chunk before it is opened. */
  component: ComponentType & { preload?: () => void };
  visible: (me: Me, workspace: Workspace | undefined) => boolean;
  /** Organization sections only: the place in the nav, low first. The editions' sections fit between the shared ones
   *  (Workspaces 10, Users 20, Retention 30, Audit log 50, Database size 70). */
  order?: number;
}

const always = () => true;
const workspaceAdmin = (_: Me, ws: Workspace | undefined) => !!ws && isAdmin(ws.role);
const superadmin = (me: Me) => !!me.superadmin;

const ALL: SettingsSectionDef[] = [
  { group: "account", path: "profile", label: "Profile", icon: <PersonIcon />, component: ProfileSection, visible: always },
  { group: "account", path: "appearance", label: "Appearance", icon: <BlendingModeIcon />, component: AppearanceSection, visible: always },
  { group: "account", path: "notifications", label: "Notifications", icon: <BellIcon />, component: NotificationsSection, visible: always },
  { group: "account", path: "security", label: "Security", icon: <LockClosedIcon />, component: SecuritySection, visible: always },
  { group: "account", path: "api-keys", label: "API keys", icon: <CodeIcon />, component: ApiKeysSection, visible: always },
  { group: "workspace", path: "workspace", label: "General", icon: <GearIcon />, component: WorkspaceGeneralSection, visible: workspaceAdmin },
  { group: "workspace", path: "workspace/members", label: "Members", icon: <PersonIcon />, component: MembersSection, visible: workspaceAdmin },
  { group: "workspace", path: "workspace/integrations", label: "Integrations", icon: <Component1Icon />, component: IntegrationsSection, visible: workspaceAdmin },
  { group: "workspace", path: "workspace/webhooks", label: "Webhooks", icon: <Share1Icon />, component: WebhooksSection, visible: workspaceAdmin },
  ...editionSections.first,
  { group: "server", path: "server/workspaces", label: "Workspaces", icon: <LayersIcon />, component: WorkspacesSection, visible: superadmin, order: 10 },
  { group: "server", path: "server/users", label: "Users", icon: <TokensIcon />, component: UsersSection, visible: superadmin, order: 20 },
  { group: "server", path: "server/retention", label: "Retention", icon: <ArchiveIcon />, component: RetentionSection, visible: superadmin, order: 30 },
  { group: "server", path: "server/audit", label: "Audit log", icon: <ActivityLogIcon />, component: AuditLogSection, visible: superadmin, order: 50 },
  { group: "server", path: "server/database", label: "Database size", icon: <CubeIcon />, component: DatabaseSection, visible: superadmin, order: 70 },
  ...editionSections.last,
];

/** Every section: Account and Workspace ones as listed, then the Organization ones by `order`. */
export const SECTIONS: SettingsSectionDef[] = [
  ...ALL.filter((s) => s.group !== "server"),
  ...ALL.filter((s) => s.group === "server").sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity)),
];

export const GROUPS: SettingsGroup[] = ["account", "workspace", "server"];

export function groupLabel(group: SettingsGroup, workspace: Workspace | undefined): string {
  return group === "account" ? "Account" : group === "server" ? "Organization" : `Workspace · ${workspace?.name ?? ""}`;
}

export const visibleSections = (me: Me | undefined, workspace: Workspace | undefined) =>
  me ? SECTIONS.filter((s) => s.visible(me, workspace)) : [];
