import { useMutation } from "@tanstack/react-query";
import { usePrompt } from "../../components/ui/prompt";
import { Spinner } from "../../components/ui/primitives";
import { useToast } from "../../components/ui/toast";
import { api } from "../../lib/api";
import { useMe } from "../../lib/hooks";
import { SettingsCard, SettingsSection } from "../Section";
import { useEmailStatus } from "./shared";

export function EmailSection() {
  const toast = useToast();
  const prompt = usePrompt();
  const me = useMe();
  const status = useEmailStatus();
  const test = useMutation({
    mutationFn: (to: string) => api.post<{ to: string }>("/instance/email/test", { to }),
    onSuccess: (r) => toast.info("Test email sent", `Check ${r.to}.`),
    onError: (e) => toast.error("Test email failed", e),
  });
  const sendTest = async () => {
    const to = await prompt({ title: "Send a test email", label: "Send to", value: me.data?.user.email ?? "", confirm: "Send" });
    if (to?.trim()) test.mutate(to.trim());
  };
  const s = status.data;
  return (
    <SettingsSection title="Email" description="Used for invites and the notifications people opt into. Configured in the server's .env.">
      <SettingsCard title="Outgoing mail"
        actions={s?.configured && <button className="btn sm" disabled={test.isPending} onClick={sendTest}>{test.isPending && <Spinner />} Send test email</button>}>
        {!s ? <Spinner /> : s.configured ? (
          <p className="muted">
            Sending as <strong>{s.from}</strong> through {s.host}:{s.port} ({s.security}),{" "}
            {s.username ? <>signing in as <strong>{s.username}</strong>{s.password_set ? "" : " with no password set"}</> : "without signing in (SMTP_USERNAME is empty)"}.
          </p>
        ) : (
          <p className="muted">
            Not set up. Add <span className="mono">SMTP_HOST</span>, <span className="mono">SMTP_FROM</span> and your login to the server's
            <span className="mono"> .env</span> (see <span className="mono">.env.example</span>), then restart. Until then, invites can't be emailed.
          </p>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
