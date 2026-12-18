import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: ".",
  base: "./",
  plugins: [react()],
  build: {
    sourcemap: true,
    outDir: "dist/renderer",
    emptyOutDir: true,
    target: "esnext",
    chunkSizeWarningLimit: 2000,
  },
  server: { port: 5199, strictPort: true },
});
