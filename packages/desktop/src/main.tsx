import "@fontsource-variable/inter";
import "@fontsource/doto/600.css";
import "@fontsource/doto/800.css";
import "@fontsource/doto/900.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./styles/app.css";
import { createRoot } from "react-dom/client";
import { App } from "./components/App";
import { isMac } from "./keys";

// Mac: room for the traffic lights on the left. Elsewhere: room for the window buttons on the right.
document.documentElement.dataset.platform = isMac ? "mac" : "other";

createRoot(document.getElementById("root")!).render(<App />);
