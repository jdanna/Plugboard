import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { createBrowserRouter, Navigate, RouterProvider, useRouteError } from "react-router";
import { AppShell } from "./layout/AppShell";
import { MaintenanceScreen } from "./layout/MaintenanceScreen";
import { authProviders } from "./lib/authProviders";
import { isChunkError, reloadForNewBuild } from "./lib/lazy";
import { connectRealtime } from "./lib/realtime";
import { SECTIONS } from "./settings/sections";
import { SectionGate, SettingsLayout } from "./settings/SettingsLayout";

// Pages load as separate chunks (route `lazy`), so the first download is the shell plus the page being opened. The router
// keeps the current page on screen while the next one's chunk loads.
// The sign-in page knows its social buttons before it first renders: the card is centered, and buttons added later would
// move it.
const signIn = async () => {
  const [{ AuthPage }, providers] = await Promise.all([import("./pages/AuthPage"), authProviders()]);
  return { element: <AuthPage providers={providers} /> };
};
const boot = <div className="page" />;

/** What a page that failed to load or render shows. A chunk of an older build (`isChunkError`: a page, a dialog or a widget
 *  loaded after a deploy) reloads the page for the new one, blank meanwhile; anything else, or a reload that didn't help, says
 *  so with a way to try again. */
function RouteError() {
  const error = useRouteError();
  if (isChunkError(error) && reloadForNewBuild()) return boot;
  const chunk = isChunkError(error);
  return (
    <div className="page">
      <div className="page-inner">
        <div className="empty stack" style={{ gap: 12, alignItems: "center" }}>
          <div>{chunk ? (navigator.onLine ? "Plugboard was updated, and part of this page didn't load." : "You're offline, so part of this page didn't load.")
            : "Something went wrong showing this page."}</div>
          {!chunk && <div className="hint mono">{error instanceof Error ? error.message : String(error)}</div>}
          <button className="btn" onClick={() => location.reload()}>Reload</button>
        </div>
      </div>
    </div>
  );
}

const router = createBrowserRouter([
  { path: "/signin", lazy: signIn, hydrateFallbackElement: boot, errorElement: <RouteError /> },
  // There are no sign-ups (administrators add people); old links land on the sign-in page.
  { path: "/signup", element: <Navigate to="/signin" replace /> },
  // A public link: outside the app shell (no account, no live feed).
  { path: "/p/:token", lazy: async () => ({ Component: (await import("./pages/PublicPage")).PublicPage }), hydrateFallbackElement: boot, errorElement: <RouteError /> },
  { path: "/forgot-password", lazy: async () => ({ Component: (await import("./pages/PasswordReset")).ForgotPassword }), hydrateFallbackElement: boot, errorElement: <RouteError /> },
  { path: "/reset-password", lazy: async () => ({ Component: (await import("./pages/PasswordReset")).ResetPassword }), hydrateFallbackElement: boot, errorElement: <RouteError /> },
  { path: "/activate", lazy: async () => ({ Component: (await import("./pages/PasswordReset")).Activate }), hydrateFallbackElement: boot, errorElement: <RouteError /> },
  { path: "/invite", lazy: async () => ({ Component: (await import("./pages/InvitePage")).InvitePage }), hydrateFallbackElement: boot, errorElement: <RouteError /> },
  { path: "/invite/:token", lazy: async () => ({ Component: (await import("./pages/InvitePage")).InvitePage }), hydrateFallbackElement: boot, errorElement: <RouteError /> },
  {
    element: <Realtime><AppShell /></Realtime>,
    hydrateFallbackElement: boot,
    errorElement: <RouteError />,
    children: [
      {
        // Pages' errors show in the page, the sidebar staying.
        errorElement: <RouteError />,
        children: [
          { path: "/", lazy: async () => ({ Component: (await import("./pages/Home")).Home }) },
          { path: "/boards/:boardId", lazy: async () => ({ Component: (await import("./pages/BoardPage")).BoardPage }) },
          { path: "/notebooks/:notebookId", lazy: async () => ({ Component: (await import("./pages/NotebookPage")).NotebookPage }) },
          { path: "/panes/:paneId", lazy: async () => ({ Component: (await import("./pages/PanePage")).PanePage }) },
          { path: "/rows/:rowId", lazy: async () => ({ Component: (await import("./pages/RowRedirect")).RowRedirect }) },
          { path: "/import", lazy: async () => ({ Component: (await import("./pages/ImportPage")).ImportPage }) },
          { path: "/export", lazy: async () => ({ Component: (await import("./pages/ExportPage")).ExportPage }) },
          { path: "/help/tokens", lazy: async () => ({ Component: (await import("./pages/TokenReference")).TokenReference }) },
          { path: "/integrations/callback", lazy: async () => ({ Component: (await import("./pages/IntegrationCallback")).IntegrationCallback }) },
          {
            path: "/settings",
            element: <SettingsLayout />,
            children: [
              { index: true, element: <Navigate to="/settings/profile" replace /> },
              ...SECTIONS.map((s) => ({ path: s.path, element: <SectionGate section={s} /> })),
              { path: "*", element: <Navigate to="/settings/profile" replace /> },
            ],
          },
          { path: "/profile", element: <Navigate to="/settings/profile" replace /> },
          { path: "/instance", element: <Navigate to="/settings/server/users" replace /> },
          { path: "*", element: <Navigate to="/" replace /> },
        ],
      },
    ],
  },
]);

function Realtime({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  useEffect(() => connectRealtime(qc), [qc]);
  return <>{children}</>;
}

export function App() {
  return <><RouterProvider router={router} /><MaintenanceScreen /></>;
}
