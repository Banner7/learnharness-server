/** Prepare source-plugin dependencies for checkout validation, never distribution.
 * Invoke through npm so npm_execpath works identically on Windows and Unix. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

function runNpm(args, cwd) {
	const npm = process.env.npm_execpath;
	if (!npm) throw new Error("Run this helper through npm run plugins:setup");
	const result = spawnSync(process.execPath, [npm, ...args], { cwd, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${path.basename(cwd)}: npm ${args.join(" ")} failed (${result.signal ?? result.status})`);
}

export function setupPlugins(root, { run = runNpm, ciOnly = false, sdkOnly = false, coreOnly = false } = {}) {
	if (ciOnly && sdkOnly) throw new Error("Cannot combine --ci-only and --sdk-only");
	const source = path.join(root, "plugins");
	const coreIds = coreOnly ? new Set(JSON.parse(readFileSync(path.join(root, "core-plugins.json"), "utf8"))) : null;
	const packages = readdirSync(source, { withFileTypes: true })
		.filter(entry => entry.isDirectory())
		.filter(entry => !coreIds || coreIds.has(entry.name))
		.map(entry => path.join(source, entry.name))
		.filter(directory => existsSync(path.join(directory, "package.json")))
		.sort()
		.map(directory => {
			if (!existsSync(path.join(directory, "package-lock.json"))) throw new Error(`${path.basename(directory)}: package-lock.json is required for reproducible setup`);
			return { directory, manifest: JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) };
		});
	for (const { directory, manifest } of packages) {
		console.log(`[plugin-setup] ${path.basename(directory)}`);
		if (!ciOnly && typeof manifest.scripts?.sdk === "string") run(["run", "sdk"], directory);
		if (!sdkOnly) run(["ci"], directory);
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const flags = new Set(process.argv.slice(2));
	const known = new Set(["--ci-only", "--sdk-only", "--core-only"]);
	for (const flag of flags) if (!known.has(flag)) {
		console.error(`[plugin-setup] Unknown option: ${flag}`);
		process.exit(1);
	}
	try {
		setupPlugins(path.resolve(import.meta.dirname, ".."), {
			ciOnly: flags.has("--ci-only"),
			sdkOnly: flags.has("--sdk-only"),
			coreOnly: flags.has("--core-only"),
		});
	} catch (error) { console.error("[plugin-setup]", error); process.exitCode = 1; }
}
