import assert from "node:assert/strict";
import { after, it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { LhMessage } from "../src/core/native-messages.ts";
import type { EmissionStats } from "../src/core/graph.ts";

// Real route and app composition, with an isolated synthetic data store and
// no upstream requests. Inference below uses only a locally registered faux
// provider.
const root = mkdtempSync(join(tmpdir(), "lh-extraction-routes-"));
process.env.LH_DATA_DIR = join(root, "data");
process.env.LH_AUTH_FILE = join(root, "auth.json");
writeFileSync(process.env.LH_AUTH_FILE, "{}");
delete process.env.OPENAI_API_KEY;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Unexpected network in extraction route tests"); };
after(() => {
	globalThis.fetch = realFetch;
	rmSync(root, { recursive: true, force: true });
});
const { POST } = await import("../app/api/graph/coverage/extract/route.ts");
const { extraction, sessionCoverage, stores } = await import("../src/server/index.ts");
const { piModels } = await import("../src/agent/models.ts");

function assistant(id: string, text: string): LhMessage {
	return {
		id, role: "assistant", api: "anthropic-messages", provider: "anthropic", model: "fixture",
		content: [{ type: "text", text }], stopReason: "stop", timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

function chat(messages: LhMessage[] = [assistant("a1", "A concept worth extracting.")], kind?: "practice") {
	const record = stores.chatStore.createChat("Synthetic route fixture", kind);
	stores.chatStore.saveMessages(record.id, messages);
	return record.id;
}

function post(rawBody: string) {
	return POST(new Request("http://localhost/api/graph/coverage/extract", {
		method: "POST", headers: { "content-type": "application/json" }, body: rawBody,
	}));
}
const extract = (chatId: string) => post(JSON.stringify({ chatId }));

it("validates JSON body, chat existence, and practice kind (400 / 404)", async () => {
	for (const body of ["{bad json", "null", "[]", '{"chatId":""}']) assert.equal((await post(body)).status, 400);
	assert.equal((await extract("chat_missing_route_test")).status, 404);
	assert.equal((await extract(chat([], "practice"))).status, 400);
});

it("real readiness refusals return typed 503 before any model run; an empty chat is a 200 no-op", async () => {
	stores.settingsStore.writeSettings({ version: 1 });
	const id = chat();
	let response = await extract(id);
	assert.equal(response.status, 503);
	assert.equal((await response.json()).code, "models_not_configured");
	assert.equal(sessionCoverage(id)?.running, false);

	// Even an unavailable model id must surface the missing API key first.
	stores.settingsStore.writeSettings({ version: 1, models: { cheap: { model: { provider: "openai", id: "fixture-not-in-catalog" } } } });
	response = await extract(id);
	assert.equal(response.status, 503);
	const body = await response.json();
	assert.equal(body.code, "provider_key_missing");
	assert.equal(body.provider, "openai");
	assert.equal(sessionCoverage(id)?.running, false);
	assert.equal(stores.chatStore.getChat(id)?.extractions?.length ?? 0, 0);
	assert.equal(stores.graphStore.readCoverage().filter((entry) => entry.chatId === id).length, 0);

	response = await extract(chat([]));
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { started: false });
});

it("real admitted run uses configured chunk size, observes single-flight, and checkpoints each batch", async () => {
	const faux = createFauxCore({});
	const provider = "extraction-fixture";
	const model = { ...faux.getModel(), provider, id: "fixture" };
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const findings = () => fauxAssistantMessage([fauxToolCall("submit_findings", { propositions: [], chains: [] })], { stopReason: "toolUse" });
	const review = () => fauxAssistantMessage([fauxToolCall("submit_review", { links: [] })], { stopReason: "toolUse" });
	faux.setResponses([async () => { await gate; return findings(); }, review, findings, review]);
	piModels().setProvider(createProvider({ id: provider, models: [model], auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } }, api: { stream: faux.streamSimple, streamSimple: faux.streamSimple } }));
	stores.settingsStore.writeSettings({ version: 1, graph: { extractionChunkTokens: 500 }, models: { cheap: { model: { provider, id: model.id } } } });
	// At 500 tokens each message goes in its own job; at factory 4096 both
	// would fit one job. The app must use precisely the saved setting.
	const id = chat([assistant("a1", "First idea. ".repeat(240)), assistant("a2", "Second idea. ".repeat(240))]);
	const originalStart = extraction.startExtraction;
	let done: Promise<EmissionStats> | undefined;
	extraction.startExtraction = async (chatId) => {
		const result = await originalStart(chatId);
		if (result.status === "started") done = result.done;
		return result;
	};
	try {
		const response = await extract(id);
		assert.equal(response.status, 202);
		assert.deepEqual(await response.json(), { started: true });
		assert.equal(sessionCoverage(id)?.running, true);
		assert.equal((await extract(id)).status, 409);
		release();
		assert.ok(done);
		await done;
		assert.equal(sessionCoverage(id)?.running, false);
		assert.equal(sessionCoverage(id)?.lastError, null);
		assert.equal(sessionCoverage(id)?.uncoveredCount, 0);
		assert.equal(stores.chatStore.getChat(id)?.extractions?.length, 2, "one usage record per configured batch");
		const noOp = await extract(id);
		assert.equal(noOp.status, 200);
		assert.deepEqual(await noOp.json(), { started: false });
		assert.equal(stores.chatStore.getChat(id)?.extractions?.length, 2);
	} finally {
		release();
		await done;
		extraction.startExtraction = originalStart;
		piModels().deleteProvider(provider);
	}
});
