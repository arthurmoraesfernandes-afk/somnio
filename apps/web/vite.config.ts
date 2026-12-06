import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const server = process.env.SOMNIO_SERVER ?? "http://127.0.0.1:4317";

export default defineConfig({
  plugins: [react()],
  base: "./",
  server: {
    port: 5317,
    proxy: { "/ws": { target: server.replace(/^http/, "ws"), ws: true }, "/a/": { target: server }, "/art": server },
  },
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
});
