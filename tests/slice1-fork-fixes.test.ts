import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { normalizeContext, type Api, type Model, type StreamFunction } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-slice1-"));
const CONFIG_FILE = path.join(TMP, "config.json");
process.env.LH_CONFIG_FILE = CONFIG_FILE;
process.env.LH_AUTH_FILE = path.join(TMP, "legacy-auth.json");
process.env.LH_CUSTOM_PROVIDERS = "[]";

const warnings: string[] = [];
const origWarn = console.warn;
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
const { configStore } = await import("../src/store/config.ts");
console.warn = origWarn;

const { parseServerConfig } = await import("../src/core/server-config.ts");
const {
	customProviderIds,
	customProviderPresent,
	customProviders,
	serializedCustomStream,
} = await import("../src/agent/custom-providers.ts");
const { piModels } = await import("../src/agent/models.ts");
const { initAuthEnv, keyStatuses, providerKeyPresent } = await import("../src/server/keys.ts");
const { catalogContextLimits, catalogProviders } = await import("../src/server/model-catalog.ts");
const { browserAccessFailure } = await import("../src/server/web-access.ts");
const { createPluginDocumentRoute } = await import("../src/server/plugin-transport.ts");
const { matchGlob } = await import("../src/agent/tools/fs-shared.ts");

let tick = 0;
function writeConfig(value: unknown) {
	fs.writeFileSync(CONFIG_FILE, JSON.stringify(value));
	const t = new Date(Date.UTC(2026, 0, 1) + ++tick * 1000);
	fs.utimesSync(CONFIG_FILE, t, t);
}

after(() => {
	delete process.env.LH_AUTH_FILE;
	delete process.env.LH_CUSTOM_PROVIDERS;
	delete process.env.BAD_ENV_SECRET_NL;
	delete process.env.BAD_ENV_SECRET_EMPTY;
	delete process.env.CUSTOM_OPENAI_API_KEY;
	fs.rmSync(TMP, { recursive: true, force: true });
});

describe("Slice 1 fork fixes & optimizations", () => {
	it("D5: configStore does not emit legacy LH_AUTH_FILE / LH_CUSTOM_PROVIDERS warnings", () => {
		assert.equal(warnings.some((w) => w.includes("LH_AUTH_FILE") || w.includes("LH_CUSTOM_PROVIDERS")), false);
	});

	it("P8: configStore anchors cached and logged state on globalThis", () => {
		const state = (globalThis as Record<symbol, { cached?: unknown; logged?: Set<string> } | undefined>)[
			Symbol.for("lh.configStoreState")
		];
		assert.ok(state, "lh.configStoreState should exist on globalThis");
		assert.ok(state.logged instanceof Set);
	});

	it("C1: customProviders omits compat when unspecified and preserves explicit overrides", () => {
		writeConfig({
			customProviders: [
				{
					id: "gateway",
					baseUrl: "https://gateway.example.com/v1",
					concurrency: 4,
					models: [
						{ id: "auto-detect", contextWindow: 128000, maxTokens: 8192 },
						{
							id: "explicit-compat",
							contextWindow: 128000,
							maxTokens: 8192,
							compat: { supportsReasoningEffort: false, maxTokensField: "max_completion_tokens" },
						},
					],
				},
			],
		});
		const models = piModels().getModels("gateway");
		const autoModel = models.find((m) => m.id === "auto-detect")!;
		const explicitModel = models.find((m) => m.id === "explicit-compat")!;
		assert.equal("compat" in autoModel, false, "compat should be omitted when not specified");
		assert.deepEqual(explicitModel.compat, {
			supportsReasoningEffort: false,
			maxTokensField: "max_completion_tokens",
		});
	});

	it("server-config validates customProvider concurrency bounds (1..32)", () => {
		const base = {
			id: "gw",
			baseUrl: "https://gw.example.com/v1",
			models: [{ id: "m", contextWindow: 8192, maxTokens: 1024 }],
		};
		assert.equal(parseServerConfig(JSON.stringify({ customProviders: [{ ...base, concurrency: 32 }] })).customProviders[0]!.concurrency, 32);
		assert.throws(() => parseServerConfig(JSON.stringify({ customProviders: [{ ...base, concurrency: 0 }] })));
		assert.throws(() => parseServerConfig(JSON.stringify({ customProviders: [{ ...base, concurrency: 33 }] })));
	});

	it("P8: customProviderIds returns a memoized ReadonlySet keyed by config stamp", () => {
		const first = customProviderIds();
		const second = customProviderIds();
		assert.ok(first instanceof Set);
		assert.equal(first, second, "same stamp returns same Set instance");
		assert.equal(first.has("gateway"), true);
	});

	it("C2: serializedCustomStream honors provider concurrency > 1 and rejects cleanly on wait timeout", async () => {
		writeConfig({
			customProviders: [
				{
					id: "concurrent-gw",
					baseUrl: "https://gw.example.com/v1",
					concurrency: 2,
					models: [{ id: "m", contextWindow: 8192, maxTokens: 1024 }],
				},
			],
		});

		let active = 0;
		let maxActive = 0;
		const releases: Array<() => void> = [];
		const mockStream: StreamFunction = (model) => {
			const stream = new AssistantMessageEventStream();
			active++;
			if (active > maxActive) maxActive = active;
			const gate = new Promise<void>((resolve) => { releases.push(resolve); });
			void gate.then(() => {
				active--;
				const msg = {
					role: "assistant" as const,
					api: model.api,
					provider: model.provider,
					model: model.id,
					content: [{ type: "text" as const, text: "ok" }],
					timestamp: Date.now(),
					stopReason: "stop" as const,
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end();
			});
			return stream;
		};

		const wrapped = serializedCustomStream(mockStream, { waitTimeoutMs: 40 });
		const model: Model<Api> = {
			id: "m",
			name: "m",
			api: "openai-completions",
			provider: "concurrent-gw",
			baseUrl: "https://gw.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 1024,
		};
		const ctx = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });

		// Start 2 concurrent requests (concurrency = 2): both should enter mockStream immediately.
		const p1 = wrapped(model, ctx).result();
		const p2 = wrapped(model, ctx).result();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(maxActive, 2, "2 requests run concurrently when concurrency is 2");

		// 3rd request waits and hits the 40ms wait timeout cleanly.
		const p3 = wrapped(model, ctx).result();
		const r3 = await p3;
		assert.equal(r3.stopReason, "error");
		assert.match(r3.errorMessage ?? "", /queue wait timed out/i);

		// Release the 2 active requests; slots must be freed in finally.
		releases.splice(0).forEach((fn) => fn());
		const [r1, r2] = await Promise.all([p1, p2]);
		assert.equal(r1.stopReason, "stop");
		assert.equal(r2.stopReason, "stop");

		// A 4th request should now acquire cleanly without timing out.
		const p4 = wrapped(model, ctx).result();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(releases.length, 1);
		releases.pop()!();
		const r4 = await p4;
		assert.equal(r4.stopReason, "stop");
	});

	it("C3: invalid/empty env secrets do not throw on read/presence paths", async () => {
		process.env.BAD_ENV_SECRET_NL = "line1\nline2";
		process.env.BAD_ENV_SECRET_EMPTY = "";
		writeConfig({
			customProviders: [
				{
					id: "bad-nl",
					baseUrl: "https://nl.example.com/v1",
					apiKey: { env: "BAD_ENV_SECRET_NL" },
					models: [{ id: "m", contextWindow: 8192, maxTokens: 1024 }],
				},
				{
					id: "bad-empty",
					baseUrl: "https://empty.example.com/v1",
					apiKey: { env: "BAD_ENV_SECRET_EMPTY" },
					models: [{ id: "m", contextWindow: 8192, maxTokens: 1024 }],
				},
			],
		});

		assert.equal(customProviderPresent("bad-nl"), false);
		assert.equal(customProviderPresent("bad-empty"), false);
		assert.equal(providerKeyPresent("bad-nl"), false);
		assert.equal(providerKeyPresent("bad-empty"), false);
		assert.doesNotThrow(() => catalogProviders());
		assert.doesNotThrow(() => catalogContextLimits());
		const providers = customProviders();
		for (const p of providers) {
			const resolved = await p.auth.apiKey!.resolve({
				ctx: {
					env: async (name) => process.env[name],
					fileExists: async () => false,
				},
				signal: new AbortController().signal,
			});
			assert.equal(resolved, undefined);
		}
	});

	it("D5 & P8: keys sync state is anchored on globalThis and CUSTOM_OPENAI_API_KEY is not treated as a fossil", () => {
		const syncState = (globalThis as Record<symbol, unknown>)[Symbol.for("lh.keysSyncState")];
		assert.ok(syncState, "lh.keysSyncState should exist on globalThis");

		writeConfig({
			keys: { CUSTOM_OPENAI_API_KEY: "sk-custom-openai-12345" },
		});
		initAuthEnv();
		assert.equal(process.env.CUSTOM_OPENAI_API_KEY, "sk-custom-openai-12345");
		const row = keyStatuses().find((s) => s.id === "CUSTOM_OPENAI_API_KEY");
		assert.ok(row?.present);
		assert.notEqual(row.masked, "••••••••");
	});

	it("C6: withSecurityHeaders sets Cache-Control: private, no-store if absent and preserves existing", async () => {
		const validOrigin = "https://lh.example.com";
		const validToken = "a".repeat(64);
		const prevOrigin = process.env.LH_WEB_ORIGIN;
		const prevToken = process.env.LH_WEB_ACCESS_TOKEN;
		process.env.LH_WEB_ORIGIN = validOrigin;
		process.env.LH_WEB_ACCESS_TOKEN = validToken;
		try {
			const route = createPluginDocumentRoute({
				convertDocument: async () => Response.json({ markdown: "ok" }, { headers: { "Cache-Control": "no-store" } }),
			});
			const auth = `Basic ${Buffer.from(`learnharness:${validToken}`).toString("base64")}`;
			const res405 = await route.GET(new Request("https://lh.example.com/api/plugins/p/documents/markdown", {
				method: "GET",
				headers: { host: "lh.example.com", authorization: auth },
			}));
			assert.equal(res405.status, 405);
			assert.equal(res405.headers.get("Cache-Control"), "private, no-store");
			assert.equal(res405.headers.get("X-Frame-Options"), "DENY");

			const res200 = await route.POST(
				new Request("https://lh.example.com/api/plugins/p/documents/markdown", {
					method: "POST",
					headers: { host: "lh.example.com", origin: validOrigin, authorization: auth },
				}),
				{ params: Promise.resolve({ id: "p" }) },
			);
			assert.equal(res200.status, 200);
			assert.equal(res200.headers.get("Cache-Control"), "no-store");
			assert.equal(res200.headers.get("X-Content-Type-Options"), "nosniff");
		} finally {
			if (prevOrigin === undefined) delete process.env.LH_WEB_ORIGIN; else process.env.LH_WEB_ORIGIN = prevOrigin;
			if (prevToken === undefined) delete process.env.LH_WEB_ACCESS_TOKEN; else process.env.LH_WEB_ACCESS_TOKEN = prevToken;
		}
	});

	it("P8: web-access memoizes parsed config and updates when env changes", () => {
		const token = "b".repeat(64);
		const auth = `Basic ${Buffer.from(`learnharness:${token}`).toString("base64")}`;
		const env1 = { LH_WEB_ORIGIN: "https://one.example.com", LH_WEB_ACCESS_TOKEN: token, LH_TAILSCALE_USERS: "alice@example.com" };
		const env2 = { LH_WEB_ORIGIN: "https://two.example.com", LH_WEB_ACCESS_TOKEN: token, LH_TAILSCALE_USERS: "bob@example.com" };

		assert.equal(
			browserAccessFailure(new Headers({ host: "one.example.com", authorization: auth }), "GET", env1, "/"),
			null,
		);
		assert.equal(
			browserAccessFailure(new Headers({ host: "one.example.com", "tailscale-user-login": "alice@example.com" }), "GET", env1, "/"),
			null,
		);
		assert.notEqual(
			browserAccessFailure(new Headers({ host: "one.example.com", authorization: auth }), "GET", env2, "/"),
			null,
		);
		assert.equal(
			browserAccessFailure(new Headers({ host: "two.example.com", "tailscale-user-login": "bob@example.com" }), "GET", env2, "/"),
			null,
		);
	});

	it("P8: matchGlob bounded cache handles >128 distinct patterns without breaking matching", () => {
		for (let i = 0; i < 160; i++) {
			assert.equal(matchGlob(`dir/file-${i}.ts`, `*.ts`), true);
			assert.equal(matchGlob(`dir/file-${i}.ts`, `file-${i}.ts`), true);
			assert.equal(matchGlob(`dir/file-${i}.ts`, `file-${i}.md`), false);
		}
	});
});
