import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../lib/api";
import type { Connection } from "../lib/types";
import { callbackRequest, openableUrl } from "./integrationCallback";

const BACK = "/settings/workspace/integrations";
const ACCOUNT = "/settings/account/profile";

/** /integrations/callback: where a provider sends an admin back after signing in. What it sent goes to the API (a POST:
 *  GETs never write), once, then back to Settings → Integrations. */
export function IntegrationCallback() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const sent = useRef(false);

  useEffect(() => {
    if (sent.current) return;  // a code can be spent once (StrictMode runs effects twice)
    sent.current = true;
    const req = callbackRequest(Object.fromEntries(params.entries()));
    if (req.kind === "link") {
      api.post(req.path, req.body)
        .then(() => {
          qc.invalidateQueries({ queryKey: ["identities"] });
          toast.info("GitHub linked");
          navigate(ACCOUNT, { replace: true });
        })
        .catch((e) => setError(errorMessage(e)));
      return;
    }
    if (req.kind === "manifest_denied") return setError("GitHub did not create the app");
    if (req.kind === "manifest") {
      api.post<{ connection: Connection; authorize_url: string | null }>(req.path, req.body)
        .then((r) => {
          qc.invalidateQueries({ queryKey: ["connections", r.connection.workspace_id] });
          // Install the new app: GitHub then comes back here as for any connection.
          if (openableUrl(r.authorize_url)) window.location.assign(r.authorize_url);
          else navigate(BACK, { replace: true });
        })
        .catch((e) => setError(errorMessage(e)));
      return;
    }
    api.post<Connection>(req.path, req.body)
      .then((c) => {
        qc.invalidateQueries({ queryKey: ["connections", c.workspace_id] });
        toast.info(`Connected ${c.account_name ?? c.name}`);
        navigate(BACK, { replace: true });
      })
      .catch((e) => setError(errorMessage(e)));
  }, [params, navigate, toast, qc]);

  return (
    <div className="page">
      <div className="page-inner">
        {error ? (
          <div className="empty stack" style={{ alignItems: "center" }}>
            <strong>Couldn't connect</strong>
            <span className="error-text">{error}</span>
            <Link className="btn" to={BACK} replace>Back to Integrations</Link>
          </div>
        ) : <div className="empty"><Spinner /> Finishing the connection…</div>}
      </div>
    </div>
  );
}
