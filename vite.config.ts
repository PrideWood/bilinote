import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // Keep the browser's Host for the storage API's same-origin check.
      "/api": { target: "http://localhost:3001", changeOrigin: false }
    }
  }
});
