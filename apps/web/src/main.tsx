import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { initNotifications } from "./notify";
import "./styles.css";

// The quick-entry window shares the page; only the main window notifies.
if (!new URLSearchParams(location.search).has("quick")) initNotifications();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
