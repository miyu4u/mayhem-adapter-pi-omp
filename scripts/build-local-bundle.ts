import { constants, accessSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { bundleUsage, maxBearerBytes } from "../src/config";
async function buildLocalBundle(output: string, tokenFile: string) {
	if (!isAbsolute(tokenFile)) {
		throw new Error("The token file path must be absolute.");
	}
	try {
		const stat = lstatSync(tokenFile);
		if (
			!stat.isFile() ||
			stat.uid !== process.getuid?.() ||
			(stat.mode & 0o7777) !== 0o600 ||
			stat.size < 1 ||
			stat.size > maxBearerBytes
		) {
			throw new Error();
		}
		accessSync(tokenFile, constants.R_OK);
	} catch {
		throw new Error(
			`Use a readable, nonempty regular token file (up to ${maxBearerBytes} bytes) owned by the current user with mode 0600.`,
		);
	}

	const release = resolve(output);
	const root = resolve(import.meta.dir, "..");
	const bootstrap = readFileSync(join(root, "deploy/bootstrap.mjs"));
	const { outputs } = await Bun.build({
		entrypoints: [join(root, "src/main.ts")],
		target: "node",
		format: "esm",
		external: ["bun:sqlite"],
	});
	if (outputs.length !== 1) {
		throw new Error("Expected a single extension bundle.");
	}
	const extension = new Uint8Array(await outputs[0]!.arrayBuffer());

	// Claim a new directory exclusively. Write the loadable entry point last.
	mkdirSync(release, { mode: 0o700 });
	try {
		writeFileSync(join(release, "mayhem.mjs"), extension, { flag: "wx", mode: 0o600 });
		writeFileSync(join(release, "local-install.json"), `${JSON.stringify({ tokenFile }, null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		writeFileSync(join(release, "bootstrap.mjs"), bootstrap, { flag: "wx", mode: 0o600 });
	} catch (error) {
		throw new Error(`Incomplete bundle in ${release}: ${error instanceof Error ? error.message : error}`);
	}
	console.log(join(release, "bootstrap.mjs"));
}

const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
	console.log(bundleUsage);
} else if (args.length !== 2 || !args[0] || !args[1]) {
	console.error(bundleUsage);
	process.exitCode = 2;
} else {
	try {
		await buildLocalBundle(args[0], args[1]);
	} catch (error) {
		console.error(`Mayhem bundle: ${error instanceof Error ? error.message : error}`);
		process.exitCode = 1;
	}
}
