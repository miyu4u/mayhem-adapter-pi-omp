import { realpathSync } from "node:fs";

// Keep a host-provided path usable even if the directory has disappeared.
export function physicalCwd(cwd: string | undefined): string | undefined {
	if (!cwd) return cwd;
	try { return realpathSync(cwd); }
	catch { return cwd; }
}
