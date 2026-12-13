import { useEffect, useRef } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { Spinner } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorMessage } from "../lib/api";
import type { Connection } from "../lib/types";
import {
  ACCOUNT, CALLBACK_PATH, callbackRequest, failureView, INTEGRATIONS, openableUrl, type CallbackFailure, type CallbackRequest,
} from "./integrationCallback";

/** /integrations/callback: where a provider sends an admin back after signing in. What it sent goes to the API (a POST:
 *  GETs never write), once, then back to Settings → Integrations ("Link GitHub": back to My account). A failure takes
 *  `code` and `state` out of the address and keeps the reason in the navigation state: a reload then shows the same
 *  reason and does not post the spent code again. */
export function IntegrationCallback() {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const failure = (location.state as { callbackFailure?: CallbackFailure } | null)?.callbackFailure ?? null;
  const sent = useRef(false);

  useEffect(() => {
    if (sent.current || failure) return;  // a code can be spent once (StrictMode runs effects twice)
    sent.current = true;
    const query = Object.fromEntries(params.entries());
    const fail = (kind: CallbackRequest["kind"], error: string) => {
      void navigate(CALLBACK_PATH, { replace: true, state: { callbackFailure: { kind, error } satisfies CallbackFailure } });
    };
    if (!query.state && !query.code && !query.error) {
      fail("oauth", "This address has nothing to finish. Start the connection again.");
      return;
    }
    const req = callbackRequest(query);
    if (req.kind === "link") {
      api.post(req.path, req.body)
        .then(() => {
          qc.invalidateQueries({ queryKey: ["identities"] });
          toast.info("GitHub linked");
          navigate(ACCOUNT, { replace: true });
        })
        .catch((e) => fail(req.kind, errorMessage(e)));
      return;
    }
    if (req.kind === "manifest_denied") {
      fail(req.kind, "GitHub did not create the app");
      return;
    }
    if (req.kind === "manifest") {
      api.post<{ connection: Connection; authorize_url: string | null }>(req.path, req.body)
        .then((r) => {
          qc.invalidateQueries({ queryKey: ["connections", r.connection.workspace_id] });
          // Install the new app: GitHub then comes back here as for any connection.
          if (openableUrl(r.authorize_url)) window.location.assign(r.authorize_url);
          else navigate(INTEGRATIONS, { replace: true });
        })
        .catch((e) => fail(req.kind, errorMessage(e)));
      return;
    }
    api.post<Connection>(req.path, req.body)
      .then((c) => {
        qc.invalidateQueries({ queryKey: ["connections", c.workspace_id] });
        toast.info(`Connected ${c.account_name ?? c.name}`);
        navigate(INTEGRATIONS, { replace: true });
      })
      .catch((e) => fail(req.kind, errorMessage(e)));
  }, [params, navigate, toast, qc, failure]);

  const view = failure && failureView(failure.kind);
  return (
    <div className="page">
      <div className="page-inner">
        {failure && view ? (
          <div className="empty stack" style={{ alignItems: "center" }} role="alert">
            <strong>{view.title}</strong>
            <span className="error-text">{failure.error}</span>
            <Link className="btn" to={view.back} replace>{view.backLabel}</Link>
          </div>
        ) : <div className="empty"><Spinner /> Finishing the connection…</div>}
      </div>
    </div>
  );
}
