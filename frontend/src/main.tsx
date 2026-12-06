import "./styles/tokens.css";
import "./styles/workbench.css";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";

const viewParam =
  typeof window !== "undefined"
    ? new URLSearchParams(window.location.search).get("view")
    : null;

const LazyApp = lazy(() => import("./App").then((m) => ({ default: m.App })));
const LazyMqttWorkbench = lazy(() =>
  import("./features/mqtt/MqttWorkbench").then((m) => ({ default: m.MqttWorkbench })),
);
const LazyDevWebBar = lazy(() =>
  import("./features/browser/DevWebBar").then((m) => ({ default: m.DevWebBar })),
);

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <Suspense fallback={null}>
        {viewParam === "mqtt" ? (
          <LazyMqttWorkbench />
        ) : viewParam === "devweb-bar" ? (
          <LazyDevWebBar />
        ) : (
          <LazyApp />
        )}
      </Suspense>
    </StrictMode>,
  );
}
