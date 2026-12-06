import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/hanken-grotesk";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/ui.css";
import "./styles/layout.css";
import "./styles/board.css";
import "./styles/gantt.css";
import "./styles/files.css";
import "./styles/panels.css";
import "./styles/notebook.css";
import "./styles/transfer.css";
import "./styles/sheen.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Tooltip } from "radix-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ConfirmProvider } from "./components/ui/confirm";
import { PromptProvider } from "./components/ui/prompt";
import { ToastProvider } from "./components/ui/toast";
import { ApiError } from "./lib/api";
import { prefetchShell } from "./lib/hooks";
import { reloadForNewBuild } from "./lib/lazy";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2,
    },
  },
});
prefetchShell(queryClient);
// A chunk of the build this tab started with is gone (a deploy since): load the new build. The import still fails, and the
// route's error element shows a blank page until the reload.
window.addEventListener("vite:preloadError", () => reloadForNewBuild());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <ConfirmProvider>
          <PromptProvider>
            <Tooltip.Provider>
              <App />
            </Tooltip.Provider>
          </PromptProvider>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
