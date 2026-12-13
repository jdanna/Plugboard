/** Types and queries shared by the Server settings sections (superadmins only). */
import { useQuery, type QueryKey } from "@tanstack/react-query";
import { api } from "../../lib/api";

/** Per kind: drop entries older than `days` and all but the newest `count`; null = no limit. */
export interface RetentionLimits { days: number | null; count?: number | null }
export interface InstanceSettings {
  retention: Record<string, RetentionLimits>;
  /** The plan's part (hosted): the most days for the kinds in `follows`, and which of them have no limit of their own
   *  (they follow the plan). `max_days` null: no plan sets a maximum. */
  retention_plan?: { max_days: number | null; follows: Record<string, boolean> };
  /** Self-hosted only (the server sends it only there): webhooks and "Send a webhook" may reach private addresses. */
  webhooks_private?: boolean;
}
export interface EmailStatus {
  configured: boolean; host: string | null; port: number; from: string | null; security: string;
  username: string | null; password_set: boolean;
}
export interface InstanceWorkspace { id: string; name: string; image: string | null; created_at: string | null; member_count: number; board_count: number }
export interface InstanceUser {
  id: string; name: string; email: string; image: string | null; created_at: string | null; superadmin: boolean; deactivated_at: string | null;
  workspaces: { workspace_id: string; workspace_name: string; role: string }[];
  /** Two-step verification with an authenticator app is on. */
  two_factor?: boolean;
  /** The number of passkeys. */
  passkeys?: number;
}
export interface ServerInvite { id: string; email: string; role: string; expires_at: string; expired: boolean; workspace_id: string; workspace_name: string }

/** Membership and account changes refresh everything that depends on access. */
export const ACCESS_KEYS: QueryKey[] = [["instance"], ["me"], ["members"]];

export const useInstanceSettings = () => useQuery({ queryKey: ["instance", "settings"], queryFn: () => api.get<InstanceSettings>("/instance/settings") });
export const useInstanceWorkspaces = () => useQuery({ queryKey: ["instance", "workspaces"], queryFn: () => api.get<InstanceWorkspace[]>("/instance/workspaces") });
export const useInstanceUsers = () => useQuery({ queryKey: ["instance", "users"], queryFn: () => api.get<InstanceUser[]>("/instance/users") });
export const useInstanceInvites = () => useQuery({ queryKey: ["instance", "invites"], queryFn: () => api.get<ServerInvite[]>("/instance/invites") });
export const useEmailStatus = () => useQuery({ queryKey: ["instance", "email"], queryFn: () => api.get<EmailStatus>("/instance/email") });
