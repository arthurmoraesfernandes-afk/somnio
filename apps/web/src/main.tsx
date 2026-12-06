import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { initNotifications } from "./notify";
import "./styles.css";

initNotifications();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
