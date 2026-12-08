import { readFileSync } from "node:fs";
import mayhem from "./mayhem.mjs";

export default function bootstrap(api) {
  const env = process.env;
  const settings = JSON.parse(readFileSync(new URL("./local-install.json", import.meta.url), "utf8"));
  env.MAYHEM_MCP_URL ??= "http://127.0.0.1:3000/mcp";
  env.MAYHEM_BEARER_TOKEN_FILE ??= settings.tokenFile;
  env.MAYHEM_WORKSPACE ??= "local";
  env.MAYHEM_PROFILE ??= "default";
  env.MAYHEM_INTRODUCTION ??= "Pi/OMP coding assistant";
  env.MAYHEM_PI_AUTO_POLL ??= "1";
  env.MAYHEM_OMP_AUTO_POLL ??= "1";
  if (env.MAYHEM_MCP_URL === "http://127.0.0.1:3000/mcp" && env.MAYHEM_WORKSPACE === "local" && env.MAYHEM_PROFILE === "default") {
    env.MAYHEM_PI_START_TURN ??= "1";
    env.MAYHEM_OMP_START_TURN ??= "1";
  }
  env.MAYHEM_PI_POLL_MODE ??= "adaptive";
  env.MAYHEM_OMP_POLL_MODE ??= "adaptive";
  return mayhem(api);
}
