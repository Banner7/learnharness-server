import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_FILE } from "../../../config.ts";
import { globMatcher } from "../../core/glob.ts";
import { comparisonPath, guardSourcePath, isWithin, realSourcePath as realOrMissing, resolvePolicy, type ResolvedFileAccessPolicy } from "./file-access.ts";

/**
 * Shared plumbing for the learner-filesystem tools (ls / find / grep) —
 * sources v1 (2026-09-19): the agent locates and reads the learner's files
 * itself, so paths need no UI affordance (user decision: no attachments —
 * the learner references files in messages; the agent finds them).
 *
 * Safety posture (user-locked): READ-ONLY by construction — no shell-out,
 * no user-controlled process args, no mutation APIs anywhere here. The one
 * deliberate scope widening vs pi: relative paths and default roots resolve
 * against the LEARNER'S HOME, not a project cwd — the harness has no
 * meaningful working directory, and "find my notes" should just work.
 * The carve-out: sensitive home locations, dotenv files, and the app's
 * configured credential stores are refused by the resolver and skipped by
 * walks — whatever a tool reads is sent to the model provider. This is
 * path-based defense in depth, not a sandbox or content-redaction system.
 *
 * Ported behaviors (mirroring pi's dist/core/tools/{ls,find,grep}.js): the
 * schemas, descriptions, output formats, and truncation notices are copied
 * verbatim except where semantics differ (home default, no .gitignore —
 * replaced by hard noise exclusions).
 */

/** 50KB — pi's DEFAULT_MAX_BYTES, the output ceiling for every fs tool. */
export const MAX_OUTPUT_BYTES = 50 * 1024;
/** pi's grep line-truncation length (GREP_MAX_LINE_LENGTH). */
export const GREP_MAX_LINE_LENGTH = 500;
/** Wall-clock budget for tree walks (find/grep over a whole home dir). */
export const WALK_TIMEOUT_MS = 10_000;

/**
 * Directory names never entered during walks. node_modules/.git mirror pi's
 * fd/rg defaults; Library/.Trash are the home-root noise the user approved
 * (2026-09-19) — caches, app support, and the trash live under them.
 * Explicit paths (ls/read of ~/Library/…) are NOT filtered — only walks.
 */
const EXCLUDED_DIR_NAMES = new Set(["node_modules", ".git", "Library", ".Trash"]);

/**
 * Home-relative locations the tools never read or walk into: credential
 * stores, keys, other agents' session transcripts and settings, browser
 * profiles. Unlike EXCLUDED_DIR_NAMES these are refused for explicit paths
 * too (resolveSourcePath), not only skipped by walks. Matched
 * case-insensitively, including on case-sensitive filesystems.
 */
const SENSITIVE_HOME_PATHS = [
	".claude",
	".codex",
	".cursor",
	".gemini",
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".config/gcloud",
	".kube",
	".docker",
	".netrc",
	".npmrc",
	".pypirc",
	".git-credentials",
	"Library/Keychains",
	"Library/Cookies",
	"Library/Safari",
	"Library/Application Support/Google/Chrome",
	"Library/Application Support/BraveSoftware",
	"Library/Application Support/Microsoft Edge",
	"Library/Application Support/Firefox",
	".mozilla",
	".config/google-chrome",
	".config/chromium",
	".config/BraveSoftware",
	".config/microsoft-edge",
	"AppData/Local/Google/Chrome",
	"AppData/Local/BraveSoftware",
	"AppData/Local/Microsoft/Edge",
	"AppData/Roaming/Mozilla",
];

/** Templates are deliberately included: their names do not guarantee safe contents. */
const ENV_FILE = /^\.env(\..*)?$/i;
const SUBSCRIPTION_FILES = ["chatgpt-credentials.json", "github-copilot-credentials.json", "xai-credentials.json"];
// Upstream's subscription sign-in wrote these beside auth.json, and 0.1.x read
// keys from auth.json. This build reads neither, but a migrated secrets
// directory can still hold them beside the config file: keep them unreadable.
const CREDENTIAL_TEMP = /^(?:\.auth\.json\.tmp-\d+|(?:chatgpt|github-copilot|xai)-credentials\.json\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp)$/i;
const ATOMIC_TEMP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const LEGACY_CREDENTIAL_FILES = ["auth.json", ...SUBSCRIPTION_FILES];

function computeCredentialFiles(configFile: string): string[] {
	const dir = path.dirname(configFile);
	return [configFile, ...LEGACY_CREDENTIAL_FILES.map((name) => path.join(/* turbopackIgnore: true */ dir, name))];
}

const DEFAULT_CREDENTIAL_FILES: readonly string[] = computeCredentialFiles(CONFIG_FILE);
const DEFAULT_CONFIG_DIR = path.dirname(CONFIG_FILE);
const DEFAULT_CONFIG_BASENAME = path.basename(comparisonPath(CONFIG_FILE));

function credentialFiles(configFile: string): readonly string[] {
	return configFile === CONFIG_FILE ? DEFAULT_CREDENTIAL_FILES : computeCredentialFiles(configFile);
}

function isCredentialTemp(absolute: string, directory: string, configBasename: string): boolean {
	const file = comparisonPath(absolute);
	if (path.relative(comparisonPath(directory), path.dirname(file)) !== "") return false;
	const name = path.basename(file);
	const prefix = `${configBasename}.tmp-`;
	return CREDENTIAL_TEMP.test(name) ||
		(name.toLowerCase().startsWith(prefix.toLowerCase()) && ATOMIC_TEMP_UUID.test(name.slice(prefix.length)));
}

/** App-private directories denied whole: the Claude CLI config dir, and
 *  (on Linux) /proc and /sys, which expose the server process's environment
 *  and kernel state. Provider secrets reach the process as environment
 *  variables (never a mounted env file); the config file itself is denied
 *  below, by name and by realpath. */
const PLATFORM_PROTECTED_DIRS: readonly string[] = process.platform === "linux" ? ["/proc", "/sys"] : [];
let cachedProtectedDirs: { claudeConfigDir: string | undefined; dirs: readonly string[] } | undefined;

function protectedDirectories(): readonly string[] {
	const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
	if (cachedProtectedDirs && cachedProtectedDirs.claudeConfigDir === claudeConfigDir) {
		return cachedProtectedDirs.dirs;
	}
	const dirs = claudeConfigDir
		? [path.resolve(/* turbopackIgnore: true */ claudeConfigDir), ...PLATFORM_PROTECTED_DIRS]
		: PLATFORM_PROTECTED_DIRS;
	cachedProtectedDirs = { claudeConfigDir, dirs };
	return dirs;
}

/** String-only check, also usable with synthetic home/credential locations.
 *  The runtime guard below additionally resolves both sources and protected roots.
 *  Only credentials are app-private denials: learning data remains readable. */
export function isSensitivePath(absolute: string, home: string = os.homedir(), configFile: string = CONFIG_FILE): boolean {
	const file = comparisonPath(absolute);
	const configDir = configFile === CONFIG_FILE ? DEFAULT_CONFIG_DIR : path.dirname(configFile);
	const configBasename = configFile === CONFIG_FILE ? DEFAULT_CONFIG_BASENAME : path.basename(comparisonPath(configFile));
	return ENV_FILE.test(path.basename(file)) ||
		SENSITIVE_HOME_PATHS.some((p) => isWithin(file, path.join(home, p), true)) ||
		protectedDirectories().some((p) => isWithin(file, p)) ||
		credentialFiles(configFile).some((p) => isWithin(file, p)) ||
		isCredentialTemp(file, configDir, configBasename);
}

/** An unrelated inaccessible/broken protected root must not break ordinary
 *  notes. Its named location remains denied; a source's OWN realpath errors
 *  still fail closed in checkedSourcePath, never opening its unchecked alias. */
function protectedRealPath(absolute: string): string {
	try { return realOrMissing(absolute); } catch { return absolute; }
}

/** Expand actual spellings of each protected home location, segment by
 *  segment. On a case-sensitive filesystem .ssh and .SSH can BOTH exist
 *  and lead to different targets; named and canonical denials must agree.
 *  Only list the fixed locations' parent directories, never file contents.
 *  The directory-reader argument lets tests model case-sensitive listings
 *  on any host, without mounting a volume or touching real private paths. */
export function sensitiveHomeLocations(
	home: string,
	readDirectory: (directory: string) => readonly string[] = (directory) => fsSync.readdirSync(/* turbopackIgnore: true */ directory),
): string[] {
	const listings = new Map<string, readonly string[]>();
	const entries = (directory: string): readonly string[] => {
		if (!listings.has(directory)) {
			try { listings.set(directory, readDirectory(directory)); }
			catch { listings.set(directory, []); }
		}
		return listings.get(directory)!;
	};
	return SENSITIVE_HOME_PATHS.flatMap((location) => {
		let candidates = [home];
		for (const segment of location.split("/")) {
			candidates = candidates.flatMap((parent) => {
				const variants = entries(parent).filter((entry) => entry.toLowerCase() === segment.toLowerCase());
				return (variants.length ? variants : [segment]).map((name) => path.join(/* turbopackIgnore: true */ parent, name));
			});
		}
		return candidates;
	});
}

/** One snapshot per resolution/walk, not per visited entry. Resolve protected
 *  roots too: a sensitive directory or CONFIG_FILE can itself be a symlink to
 *  a location outside home. Never read credential contents or app records. */
function sourcePathCheck(home = os.homedir()): (absolute: string) => boolean {
	const homeRoots = sensitiveHomeLocations(home).map(protectedRealPath);
	const files = credentialFiles(CONFIG_FILE).map(protectedRealPath);
	const dirs = protectedDirectories().map(protectedRealPath);
	const credentialDir = protectedRealPath(path.dirname(CONFIG_FILE));
	return (absolute) => isSensitivePath(absolute, home) ||
		homeRoots.some((p) => isWithin(absolute, p, true)) ||
		dirs.some((p) => isWithin(absolute, p)) ||
		files.some((p) => isWithin(absolute, p)) || isCredentialTemp(absolute, credentialDir, path.basename(comparisonPath(CONFIG_FILE)));
}

function checkedSourcePath(absolute: string, denied: (absolute: string) => boolean): string {
	const refuse = () => {
		throw new Error(
			`Access denied: ${absolute} is a protected location. Learner file tools cannot open it. ` +
			"Do not paste credentials or private transcripts into chat. Use another source or a manually reviewed, non-sensitive excerpt.",
		);
	};
	if (denied(absolute)) refuse();
	const real = realOrMissing(absolute);
	if (denied(real)) refuse();
	return real;
}

/** Relative/absent → home; leading ~ expands, ~user stays literal. Return
 *  the CHECKED canonical location for IO, not an unchecked symlink alias.
 *  These path checks are not protection against a hostile concurrent OS user. */
export function resolveSourcePath(p?: string, policy?: ResolvedFileAccessPolicy): string {
	const home = os.homedir();
	const resolved = !p ? home : p === "~" || p.startsWith("~/") || p.startsWith(`~${path.sep}`)
		? path.join(home, p.slice(1))
		: path.resolve(home, p);
	return guardSourcePath(checkedSourcePath(resolved, sourcePathCheck(home)), policy);
}

/** Explicit paths retain their HOME meaning. Only an omitted directory in
 * restricted mode selects the union of available roots, never home. */
export function sourceSearchRoots(p?: string, policy: ResolvedFileAccessPolicy = resolvePolicy()): { roots: string[]; notices: string[]; multiRoot: boolean } {
	if (p || !policy.restricted) return { roots: [resolveSourcePath(p, policy)], notices: [], multiRoot: false };
	const notices = policy.unavailable.length ? [`Skipped ${policy.unavailable.length} unavailable allowed folder(s). Check File access settings`] : [];
	const roots: string[] = [];
	let protectedRoots = 0;
	for (const folder of policy.folders) {
		try { roots.push(resolveSourcePath(folder, policy)); }
		catch { protectedRoots++; }
	}
	if (protectedRoots) notices.push(`Skipped ${protectedRoots} protected allowed folder(s); sensitive-location denials cannot be overridden`);
	if (!roots.length) throw new Error("Access denied: no accessible allowed folders. Add or repair folders in Settings → Agent → Tools → File access.");
	return { roots, notices, multiRoot: true };
}

/** pi's formatSize idiom (50KB prints as "50.0KB"). */
export function formatSize(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

/** Cap output to MAX_OUTPUT_BYTES on whole lines, pi's truncateHead idiom. */
export function capOutput(lines: string[]): { content: string; truncated: boolean } {
	const out: string[] = [];
	for (const line of lines) {
		const candidate = [...out, line].join("\n");
		if (Buffer.byteLength(candidate, "utf-8") > MAX_OUTPUT_BYTES) {
			return { content: out.join("\n"), truncated: true };
		}
		out.push(line);
	}
	return { content: out.join("\n"), truncated: false };
}

/** Expand top-level brace alternatives: '*.{ts,tsx}' → ['*.ts', '*.tsx'].
 *  Nested braces are out of scope (pi's fd handles them; models rarely
 *  emit them — a non-expanding literal match is the graceful fallback). */
export function expandBraces(pattern: string): string[] {
	const open = pattern.indexOf("{");
	if (open === -1) return [pattern];
	const close = pattern.indexOf("}", open);
	if (close === -1) return [pattern];
	const before = pattern.slice(0, open);
	const after = pattern.slice(close + 1);
	const alts: string[] = [];
	for (const alt of pattern.slice(open + 1, close).split(",")) {
		alts.push(...expandBraces(before + alt + after));
	}
	return alts;
}

const GLOB_CACHE_MAX = 128;
type CompiledGlobAlt = { basename: boolean; match: (value: string) => boolean };
const globCache = new Map<string, readonly CompiledGlobAlt[]>();

function compiledGlobAlts(pattern: string): readonly CompiledGlobAlt[] {
	const cached = globCache.get(pattern);
	if (cached) return cached;
	const compiled: CompiledGlobAlt[] = expandBraces(pattern).map((alt) => {
		if (!alt.includes("/")) {
			return { basename: true, match: globMatcher(alt) };
		}
		let effective = alt;
		if (!effective.startsWith("/") && !effective.startsWith("**/") && effective !== "**") {
			effective = `**/${effective}`;
		}
		if (effective.startsWith("/")) effective = effective.slice(1);
		return { basename: false, match: globMatcher(effective) };
	});
	if (globCache.size >= GLOB_CACHE_MAX) {
		const oldest = globCache.keys().next().value;
		if (oldest !== undefined) globCache.delete(oldest);
	}
	globCache.set(pattern, compiled);
	return compiled;
}

/**
 * pi/fd's matching rule: a pattern with no slash matches against the
 * BASENAME at any depth; one with a slash matches the relative path, with
 * an implied leading "**-slash" prefix unless it is itself anchored (see
 * the code below — the literal sequence cannot appear in this comment
 * because it terminates block comments).
 */
export function matchGlob(relativePath: string, pattern: string): boolean {
	const posix = relativePath.split(path.sep).join("/");
	const basename = posix.split("/").pop() ?? posix;
	for (const alt of compiledGlobAlts(pattern)) {
		if (alt.match(alt.basename ? basename : posix)) return true;
	}
	return false;
}

/**
 * Depth-first walk under `root`, never entering EXCLUDED_DIR_NAMES or
 * sensitive locations (isSensitivePath).
 * `visit` receives absolute file paths; returning true STOPS the walk
 * (find's result limit). The deadline bounds a home-dir walk to
 * WALK_TIMEOUT_MS — partial results are the graceful degradation.
 */
export async function walkFiles(
	root: string,
	visit: (filePath: string) => boolean | Promise<boolean>,
	signal?: AbortSignal,
	options: { policy?: ResolvedFileAccessPolicy; deadline?: number } = {},
): Promise<{ timedOut: boolean; aborted: boolean }> {
	const deadline = options.deadline ?? Date.now() + WALK_TIMEOUT_MS;
	let timedOut = false;
	let aborted = false;
	if (signal?.aborted) return { timedOut: false, aborted: true };
	const denied = sourcePathCheck();
	// A caller may supply an alias of home as its root. Start from the real
	// root and compare descendants against the same canonical protected roots.
	const realRoot = guardSourcePath(checkedSourcePath(path.resolve(root), denied), options.policy);

	const walkDir = async (dir: string): Promise<boolean> => {
		if (Date.now() > deadline) {
			timedOut = true;
			return true; // stop
		}
		if (signal?.aborted) {
			aborted = true;
			return true; // stop — abort yields partial results, not a throw
		}
		let entries: import("node:fs").Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return false; // unreadable dir (permissions): skip, keep walking
		}
		for (const entry of entries) {
			if (Date.now() > deadline) {
				timedOut = true;
				return true;
			}
			if (signal?.aborted) {
				aborted = true;
				return true;
			}
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (EXCLUDED_DIR_NAMES.has(entry.name) || denied(full)) continue;
				if (await walkDir(full)) return true;
			} else if (entry.isFile()) {
				if (denied(full)) continue;
				if (await visit(full)) return true;
			}
			// symlinks/other: not followed (pi's fd doesn't follow either)
		}
		return false;
	};

	await walkDir(realRoot);
	return { timedOut, aborted };
}

/** True if the first 8KB chunk contains a NUL byte — pi/rg's binary skip. */
export async function isBinaryFile(filePath: string): Promise<boolean> {
	const handle = await fs.open(filePath, "r");
	try {
		const buf = Buffer.alloc(8192);
		const { bytesRead } = await handle.read(buf, 0, 8192, 0);
		return buf.subarray(0, bytesRead).includes(0);
	} finally {
		await handle.close();
	}
}

/** pi's GREP_MAX_LINE_LENGTH line truncation (no mid-word care, hard cap). */
export function truncateGrepLine(line: string): { text: string; wasTruncated: boolean } {
	if (line.length <= GREP_MAX_LINE_LENGTH) return { text: line, wasTruncated: false };
	return { text: `${line.slice(0, GREP_MAX_LINE_LENGTH)}… [truncated]`, wasTruncated: true };
}
