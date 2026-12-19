import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const frontendDir = path.join(rootDir, "frontend");
const frontendDist = path.join(frontendDir, "dist");
const rootDist = path.join(rootDir, "dist");

if (!fs.existsSync(path.join(frontendDir, "node_modules"))) {
  execSync("npm ci", { cwd: frontendDir, stdio: "inherit" });
}

execSync("npm run build", { cwd: frontendDir, stdio: "inherit" });

fs.rmSync(rootDist, { recursive: true, force: true });
fs.cpSync(frontendDist, rootDist, { recursive: true });

console.log(`[vercel_build] Copied frontend/dist -> ${rootDist}`);
