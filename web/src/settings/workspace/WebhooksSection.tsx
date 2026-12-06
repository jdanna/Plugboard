import { useWorkspace } from "../../layout/workspace";
import { SettingsSection } from "../Section";
import { Webhooks } from "../Webhooks";

export function WebhooksSection() {
  const ws = useWorkspace()!;
  return (
    <SettingsSection title="Webhooks" description="Send this workspace's events to other services as they happen.">
      <Webhooks workspaceId={ws.id} />
    </SettingsSection>
  );
}
