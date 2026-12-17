import "@fontsource-variable/inter";
import "@fontsource/doto/600.css";
import "@fontsource/doto/800.css";
import "@fontsource/doto/900.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./styles/app.css";
import { createRoot } from "react-dom/client";
import { App } from "./components/App";

createRoot(document.getElementById("root")!).render(<App />);
