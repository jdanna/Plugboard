import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../lib/api";
import type { Connection } from "../lib/types";

const BACK = "/settings/workspace/integrations";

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
    const all = Object.fromEntries(params.entries());
    const { state = "", code = "", error: denied, ...rest } = all;
    api.post<Connection>("/integrations/oauth/complete", { state, code, error: denied ?? null, params: rest })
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
