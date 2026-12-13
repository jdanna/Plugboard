import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, errorMessage } from "../../lib/api";
import { useApiAction } from "../../lib/hooks";
import type { components } from "../../lib/api-types";
import { openableUrl } from "../../lib/util";
import { SettingsCard } from "../Section";

type Identities = components["schemas"]["Identities"];

/** Settings → My account → Profile: the person's GitHub account. GitHub steps of automations name people by it (assign,
 *  ask for a review, copy people to a People column). Only the person links it: GitHub asks them to sign in. */
export function LinkedAccounts() {
  const qc = useQueryClient();
  const run = useApiAction();
  const [busy, setBusy] = useState(false);
  const q = useQuery({ queryKey: ["identities"], queryFn: () => api.get<Identities>("/me/identities") });
  const gh = q.data?.github;
  // A first read that failed shows its reason and Retry. Without an answer nothing says whether the person has a link or
  // can link, so this card shows to every person until a read succeeds. A later read that fails keeps the last answer.
  if (q.error && !q.data) {
    return (
      <SettingsCard title="GitHub">
        <div className="row" role="alert">
          <span className="error-text grow">{errorMessage(q.error)}</span>
          <button className="btn sm" disabled={q.isFetching} onClick={() => q.refetch()}>Retry</button>
        </div>
      </SettingsCard>
    );
  }
  if (!gh || (!gh.linked && !gh.can_link)) return null;
  const link = async () => {
    setBusy(true);
    const r = await run(() => api.post<{ authorize_url: string }>("/me/identities/github/link"), { failed: "Couldn't start the GitHub link" });
    if (openableUrl(r?.authorize_url)) window.location.assign(r.authorize_url);
    else setBusy(false);
  };
  const unlink = async () => {
    setBusy(true);
    const r = await run(() => api.del<Identities>("/me/identities/github"), { failed: "Couldn't unlink GitHub", ok: "GitHub unlinked" });
    setBusy(false);
    if (r) qc.setQueryData(["identities"], r);
  };
  return (
    <SettingsCard title="GitHub" description="Automations use your GitHub account to assign you, to ask you for a review, and to show you in People columns.">
      <div className="row">
        <span className="grow">
          {gh.linked ? <>Linked to <strong>{gh.login ?? `account ${gh.external_id}`}</strong>{gh.source === "signin" ? " (you sign in with it)" : ""}</> : "Not linked"}
        </span>
        {gh.linked && gh.source === "link" && <button className="btn ghost" disabled={busy} onClick={unlink}>Unlink</button>}
        {gh.can_link && <button className="btn" disabled={busy} onClick={link}>{gh.linked ? "Link another account" : "Link GitHub"}</button>}
      </div>
    </SettingsCard>
  );
}
