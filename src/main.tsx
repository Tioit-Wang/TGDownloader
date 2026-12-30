import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import {initTheme} from "./theme";

initTheme();

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
if (import.meta.env.MODE === "unified-e2e" && location.hash === "#unified-e2e") {
  void import("./unifiedFixture").then(({mountFixture}) => mountFixture(root));
} else {
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
