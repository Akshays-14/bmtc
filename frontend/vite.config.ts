import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const proxyTarget = process.env.VITE_DEV_PROXY_TARGET || "http://127.0.0.1:8000";

function stampServiceWorkerVersion(): Plugin {
  return {
    name: "bmtc-sw-version-stamp",
    apply: "build",
    closeBundle() {
      // Never leave models-private or models-private-lod in production build output
      for (const dirName of ["models-private", "models-private-lod"]) {
        const privOut = path.resolve(__dirname, "dist", "assets", dirName);
        if (fs.existsSync(privOut)) {
          fs.rmSync(privOut, { recursive: true, force: true });
        }
      }
      const distSw = path.resolve(__dirname, "dist", "sw.js");
      if (!fs.existsSync(distSw)) return;
      const hash = crypto
        .randomBytes(4)
        .toString("hex");
      const raw = fs.readFileSync(distSw, "utf-8");
      const stamped = raw.replaceAll("__BUILD_HASH__", hash);
      fs.writeFileSync(distSw, stamped, "utf-8");
    },
  };
}

export default defineConfig({
  plugins: [stampServiceWorkerVersion()],
  server: {
    host: true,
    port: 5173,
    proxy: {
      "/api": {
        target: proxyTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
