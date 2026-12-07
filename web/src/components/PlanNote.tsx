/** A line that says the plan does not include something, with the way to the Billing page for an owner. Shown only on
 *  the hosted service: a self-hosted server locks nothing (lib/plan.ts). */
import { LockClosedIcon } from "@radix-ui/react-icons";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useMe } from "../lib/hooks";

export function PlanNote({ children }: { children: ReactNode }) {
  const me = useMe().data;
  return (
    <p className="plan-note">
      <LockClosedIcon aria-hidden />
      <span>
        {children}{" "}
        {me?.superadmin ? <Link to="/settings/server/billing">See the plans</Link> : "An owner can change the plan on the Billing page."}
      </span>
    </p>
  );
}
