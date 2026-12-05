/** File credential reflection and env-first precedence, using throwaway keys. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { externalCliEnv } from "../src/core/auth-env.ts";

// THIS PROCESS'S ENV IS THE TEST SUBJECT — strip any inherited catalog vars
// (a developer shell may export REAL keys; tests use throwaway values only,
// never real secrets). The strip affects only this disposable child process.
for (const varName of [
	"OPENROUTER_API_KEY",
	"TAVILY_API_KEY",
	"BRAVE_API_KEY",
	"GOOGLE_SEARCH_API_KEY",
	"GOOGLE_CSE_ID",
	"OPENAI_API_KEY",
	"FUTURE_PLANS_TOKEN",
	...Object.keys(process.env).filter((name) => name.startsWith("QWEN_TOKEN_PLAN_")),
]) {
	delete process.env[varName];
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-server-keys-"));
const AUTH = path.join(TMP, "config.json");
process.env.LH_CONFIG_FILE = AUTH;

// Existing file credentials: an env-shadowed provider and an opaque var.
fs.writeFileSync(
	AUTH,
	JSON.stringify({ keys: {
		OPENROUTER_API_KEY: "sk-or-v1-filefilefile",
		FUTURE_PLANS_TOKEN: "opaque-plans-token",
		QWEN_TOKEN_PLAN_API_KEY: "scratch-region-global",
		QWEN_TOKEN_PLAN_CN_API_KEY: "scratch-region-china",
	} }),
);
// Real environment values are present before importing the credential seam.
process.env.OPENROUTER_API_KEY = "sk-or-v1-envvalue99";

// Import AFTER env setup so module initialization fills only unset values.
const { initAuthEnv, keyStatuses, keyValue, providerKeyPresent } = await import(
	"../src/server/keys.ts"
);
const { configStore } = await import("../src/store/config.ts");
const { catalogProviders } = await import("../src/server/model-catalog.ts");
const { piEngineForSpec, piModels } = await import("../src/agent/models.ts");
const { normalizeContext } = await import("@earendil-works/pi-ai");

const ENV_OWNED = "sk-or-v1-envvalue99";

after(() => {
	delete process.env.OPENROUTER_API_KEY;
	delete process.env.BRAVE_API_KEY;
	delete process.env.OPENAI_API_KEY;
	fs.rmSync(TMP, { recursive: true, force: true });
});

describe("boot fill-gap + precedence", () => {
	it("env-owned var wins and the file copy is untouched", () => {
		assert.equal(process.env.OPENROUTER_API_KEY, ENV_OWNED);
		assert.equal(configStore.read().config.keys?.OPENROUTER_API_KEY, "sk-or-v1-filefilefile", "file copy untouched");
		assert.equal(externalCliEnv().OPENROUTER_API_KEY, undefined, "external CLIs get an allowlisted environment, not provider keys");
	});

	it("unknown file vars are reflected into the environment", () => {
		assert.equal(process.env.FUTURE_PLANS_TOKEN, "opaque-plans-token", "reflected at boot");
		assert.equal(externalCliEnv().FUTURE_PLANS_TOKEN, undefined, "external CLIs exclude unknown file-only injections too");
		const row = keyStatuses().find((s) => s.id === "FUTURE_PLANS_TOKEN")!;
		assert.equal(row.info, null, "no curated form");
		assert.equal(row.source, "file");
		assert.ok(row.present);
	});

	it("legacy Qwen regional keys still work and a plan key takes precedence on its own route", async () => {
		const regions = [
			{ regional: "QWEN_TOKEN_PLAN_API_KEY", specific: "QWEN_TOKEN_PLAN_TEAM_API_KEY", team: "qwen-token-plan", individual: "qwen-token-plan-individual", original: "scratch-region-global" },
			{ regional: "QWEN_TOKEN_PLAN_CN_API_KEY", specific: "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY", team: "qwen-token-plan-cn", individual: "qwen-token-plan-individual-cn", original: "scratch-region-china" },
		];
		async function checkWire(provider: string, expected: string) {
			const model = piModels().getModels(provider)[0]!;
			const engine = piEngineForSpec({ provider, id: model.id });
			const requests: Request[] = [];
			await engine.streamFn(engine.model, normalizeContext({ messages: [{ role: "user", content: "offline", timestamp: 1 }] }), {
				fetch: async (input, init) => {
					requests.push(new Request(input, init));
					return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
				},
			}).result();
			assert.equal(requests.length, 1);
			assert.equal(requests[0]!.url, `${model.baseUrl}/chat/completions`);
			assert.equal(requests[0]!.headers.get("authorization"), `Bearer ${expected}`);
		}
		for (const { regional, specific, team, individual, original } of regions) {
			assert.equal(process.env[regional], original, "legacy file values reflect at boot without migrating");
			assert.equal(process.env[specific], undefined);
			assert.equal(keyStatuses().find((row) => row.id === regional)?.source, "file");
			for (const id of [team, individual]) {
				assert.equal(providerKeyPresent(id), true);
				assert.equal(catalogProviders().find((row) => row.id === id)?.keyPresent, true);
				await checkWire(id, original);
			}
			try {
				const baseKeys = {
					OPENROUTER_API_KEY: "sk-or-v1-filefilefile",
					FUTURE_PLANS_TOKEN: "opaque-plans-token",
					QWEN_TOKEN_PLAN_API_KEY: "scratch-region-global",
					QWEN_TOKEN_PLAN_CN_API_KEY: "scratch-region-china",
				};
				const writeKeys = (keys: Record<string, string>) => {
					const tmp = `${AUTH}.tmp`;
					fs.writeFileSync(tmp, JSON.stringify({ keys }));
					fs.renameSync(tmp, AUTH);
					initAuthEnv();
				};
				writeKeys({ ...baseKeys, [regional]: "scratch-region-edited", [specific]: "scratch-team-specific" });
				await checkWire(team, "scratch-team-specific");
				await checkWire(individual, "scratch-region-edited");
				writeKeys(baseKeys);
			} finally {
				delete process.env[specific];
			}
		}
	});

	it("keyValue resolves env-first", () => {
		assert.equal(keyValue("OPENROUTER_API_KEY"), ENV_OWNED);
		assert.equal(keyValue("FUTURE_PLANS_TOKEN"), "opaque-plans-token");
		assert.equal(keyValue("BRAVE_API_KEY"), undefined);
	});
});



describe("retired provider ids", () => {
	it("are never present, so admission refuses them instead of failing in the catalog", () => {
		for (const id of ["chatgpt", "github-copilot-subscription", "xai-subscription", "custom"]) assert.equal(providerKeyPresent(id), false, id);
		assert.equal(providerKeyPresent("amazon-bedrock"), true, "registered providers without a plain key stay present");
	});
});

describe("key sync fast path", () => {
	it("still re-syncs after a real-env edit between lookups", () => {
		assert.equal(keyValue("OPENROUTER_API_KEY"), ENV_OWNED);
		process.env.OPENROUTER_API_KEY = "sk-or-v1-envedited00";
		assert.equal(keyValue("OPENROUTER_API_KEY"), "sk-or-v1-envedited00", "real env still wins after an edit");
		delete process.env.OPENROUTER_API_KEY;
		assert.equal(keyValue("OPENROUTER_API_KEY"), "sk-or-v1-filefilefile", "unsetting real env falls back to the config file");
		process.env.OPENROUTER_API_KEY = ENV_OWNED;
	});
});
