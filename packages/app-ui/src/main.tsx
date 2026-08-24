import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import { initializeTheme } from "./theme";

initializeTheme();

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(<App />);
}
