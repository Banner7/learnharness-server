import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import type { GraphChain, GraphNode } from "../src/core/contracts.ts";
import { subscribe } from "../src/core/events.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-slice2-"));
const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-slice2-vault-"));
process.env.LH_DATA_DIR = root;
process.env.LH_CONFIG_FILE = path.join(root, "config.json");
process.env.LH_VAULT_DIR = vaultDir;
fs.writeFileSync(process.env.LH_CONFIG_FILE, "{}\n");

const { stores } = await import("../src/server/stores.ts");
const { recoverStaleJobs, setJobRespawn } = await import("../src/server/jobs.ts");
const { syncVault } = await import("../src/server/vault.ts");
const { missingVaultNotes } = await import("../src/server/library.ts");
const { pruneDetachedNodes } = await import("../src/core/graph-deletion.ts");
const { PUT: putLibrarySettings } = await import("../app/api/library/settings/route.ts");
const { DELETE: deleteMissing } = await import("../app/api/library/missing/route.ts");

function resetWorkspace(): void {
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(process.env.LH_CONFIG_FILE!, "{}\n");
	fs.rmSync(vaultDir, { recursive: true, force: true });
	fs.mkdirSync(vaultDir, { recursive: true });
	const chatCache = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("lh.chatSummaryCache")];
	chatCache?.clear();
	const vaultState = (globalThis as Record<symbol, { hashCache: Map<string, unknown> } | undefined>)[Symbol.for("lh.vaultState")];
	vaultState?.hashCache.clear();
}

beforeEach(() => {
	resetWorkspace();
});

after(() => {
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(vaultDir, { recursive: true, force: true });
});

describe("C4 + P7: chat summary cache", () => {
	it("anchors summaryCache on globalThis, clones summary.settings, and does not cache null on summarize failure", () => {
		const chat = stores.chatStore.createChat("Test Chat");
		stores.chatStore.saveSettings(chat.id, {
			model: { provider: "openai", id: "gpt-5" },
			thinkingLevel: "high",
		});

		const cache = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("lh.chatSummaryCache")];
		assert.ok(cache instanceof Map);
		assert.equal(cache.has(chat.id), true);

		const first = stores.chatStore.listChats();
		assert.equal(first.length, 1);
		first[0]!.settings!.thinkingLevel = "low";
		first[0]!.settings!.model!.id = "mutated-model";

		const second = stores.chatStore.listChats();
		assert.equal(second[0]!.settings?.thinkingLevel, "high");
		assert.equal(second[0]!.settings?.model?.id, "gpt-5");

		// Corrupt messages so summarize() throws and returns null.
		const chatPath = path.join(root, "chats", `${chat.id}.json`);
		const raw = JSON.parse(fs.readFileSync(chatPath, "utf-8")) as Record<string, unknown>;
		raw.messages = null;
		fs.writeFileSync(chatPath, JSON.stringify(raw));

		const failed = stores.chatStore.listChats();
		assert.equal(failed.length, 0);
		assert.equal(cache.has(chat.id), false, "failed summarize() must not cache null");
	});
});

describe("C4: recoverStaleJobs unprojectable chat fallback", () => {
	it("falls back to memoized getChat() when chatId is absent from listChats()", () => {
		const chat = stores.chatStore.createChat("Unprojectable");
		const chatPath = path.join(root, "chats", `${chat.id}.json`);
		const raw = JSON.parse(fs.readFileSync(chatPath, "utf-8")) as Record<string, unknown>;
		raw.messages = null;
		fs.writeFileSync(chatPath, JSON.stringify(raw));

		assert.equal(stores.chatStore.listChats().length, 0);
		assert.notEqual(stores.chatStore.getChat(chat.id), null);

		const job = stores.jobStore.createJob({
			kind: "research",
			chatId: chat.id,
			toolCallId: "tc_unproj_1",
			activity: "running",
		});

		const respawned: string[] = [];
		setJobRespawn((id) => respawned.push(id));

		// Reset throttle timestamp on globalThis jobs state if present.
		const jobsSym = Object.getOwnPropertySymbols(globalThis).find((s) => String(s).includes("jobs"));
		if (jobsSym) {
			const jState = (globalThis as Record<symbol, { lastSweepAt?: number }>)[jobsSym];
			if (jState) jState.lastSweepAt = 0;
		}

		recoverStaleJobs();
		assert.deepEqual(respawned, [job.id]);
	});
});

describe("C5 + P7: vault coordination state and single readSources per scan", () => {
	it("anchors vaultState and libraryState on globalThis and reads sources once per scanOnce", async () => {
		const notePath = path.join(vaultDir, "skip", "Note.md");
		fs.mkdirSync(path.dirname(notePath), { recursive: true });
		fs.writeFileSync(notePath, "# Note\n");

		let readCount = 0;
		const origReadSources = stores.graphStore.readSources.bind(stores.graphStore);
		stores.graphStore.readSources = () => {
			readCount++;
			return origReadSources();
		};
		try {
			await syncVault();
			assert.equal(readCount, 1, "scanOnce should read sources.json once, not twice");
		} finally {
			stores.graphStore.readSources = origReadSources;
		}

		assert.ok((globalThis as Record<symbol, unknown>)[Symbol.for("lh.vaultState")]);

		const res = await putLibrarySettings(new Request("http://localhost/api/library/settings", {
			method: "PUT",
			body: JSON.stringify({ exclude: ["skip/"] }),
		}));
		assert.equal(res.status, 200);
		assert.ok((globalThis as Record<symbol, unknown>)[Symbol.for("lh.libraryState")]);
		const body = await res.json() as { skipped: number; notes: number };
		assert.equal(body.skipped, 1);
		assert.equal(body.notes, 0);
	});
});

describe("P5: missingVaultNotes provenance cache", () => {
	it("reuses cached provenance counts at the same graphRevision and invalidates on graph write", () => {
		stores.graphStore.upsertSource({
			id: "src_missing",
			filePath: "Gone.md",
			importedAt: "2026-11-01",
			vault: { path: "Gone.md", contentHash: "h1", changedAt: "2026-11-01", missingSince: "2026-11-02" },
		});
		const node = (id: string): GraphNode => ({
			id,
			name: id,
			statement: `${id} stmt`,
			aliases: [],
			createdAt: "2026-11-01",
			provenance: [{ chatId: "src_missing", messageId: "" }],
		});
		stores.graphStore.appendNode(node("n1"));

		let readNodesCount = 0;
		const origReadNodes = stores.graphStore.readNodes.bind(stores.graphStore);
		stores.graphStore.readNodes = () => {
			readNodesCount++;
			return origReadNodes();
		};
		try {
			const first = missingVaultNotes();
			assert.equal(first[0]!.ideas, 1);
			assert.equal(readNodesCount, 1);

			const second = missingVaultNotes();
			assert.equal(second[0]!.ideas, 1);
			assert.equal(readNodesCount, 1, "second call at same graphRevision must hit cache");

			// Advance mtime on nodes.jsonl by appending a second node.
			stores.graphStore.appendNode(node("n2"));
			const third = missingVaultNotes();
			assert.equal(third[0]!.ideas, 2);
			assert.equal(readNodesCount, 2, "graphRevision change must invalidate cache");
		} finally {
			stores.graphStore.readNodes = origReadNodes;
		}
	});
});

describe("C6: DELETE /api/library/missing event emission", () => {
	it("does not emit sources-changed or activity-changed on 409 error, and emits on 200 success", async () => {
		const notePath = path.join(vaultDir, "Present.md");
		fs.writeFileSync(notePath, "# Present\n");
		await syncVault();
		const srcId = stores.graphStore.readSources().find((s) => s.vault?.path === "Present.md")!.id;

		const emitted: string[] = [];
		const unsub = subscribe((event) => {
			if (event.type === "sources-changed" || event.type === "activity-changed") {
				emitted.push(event.type);
			}
		});
		try {
			const failRes = await deleteMissing(new Request("http://localhost/api/library/missing", {
				method: "DELETE",
				body: JSON.stringify({ ids: [srcId] }),
			}));
			assert.equal(failRes.status, 409);
			assert.deepEqual(emitted, [] as string[]);

			fs.rmSync(notePath);
			const okRes = await deleteMissing(new Request("http://localhost/api/library/missing", {
				method: "DELETE",
				body: JSON.stringify({ ids: [srcId] }),
			}));
			assert.equal(okRes.status, 200);
			assert.ok(emitted.includes("sources-changed"));
			assert.ok(emitted.includes("activity-changed"));
		} finally {
			unsub();
		}
	});
});

describe("P6: pruneDetachedNodes batching", () => {
	it("deletes multiple detached nodes, chains, and positions in one rewrite", () => {
		const mkNode = (id: string, chatId?: string): GraphNode => ({
			id,
			name: id,
			statement: `${id} stmt`,
			aliases: [],
			createdAt: "2026-11-01",
			provenance: chatId ? [{ chatId, messageId: "" }] : [],
		});
		const mkChain = (id: string, premises: string[], conclusion: string): GraphChain => ({
			id,
			premises,
			conclusion,
			createdAt: "2026-11-01",
			provenance: [{ chatId: "chat_1", messageId: "" }],
		});

		stores.graphStore.appendNode(mkNode("dead_1"));
		stores.graphStore.appendNode(mkNode("dead_2"));
		stores.graphStore.appendNode(mkNode("alive_1", "chat_1"));
		stores.graphStore.appendChain(mkChain("arg_dead", ["dead_1"], "alive_1"));
		stores.graphStore.appendChain(mkChain("arg_alive", ["alive_1"], "alive_1"));
		stores.graphStore.writePositions({
			dead_1: { x: 1, y: 1 },
			dead_2: { x: 2, y: 2 },
			arg_dead: { x: 3, y: 3 },
			alive_1: { x: 4, y: 4 },
		});

		let rewrites = 0;
		let positionWrites = 0;
		const origRewrite = stores.graphStore.rewriteLedgers.bind(stores.graphStore);
		const origWritePos = stores.graphStore.writePositions.bind(stores.graphStore);
		stores.graphStore.rewriteLedgers = (next) => {
			rewrites++;
			origRewrite(next);
		};
		stores.graphStore.writePositions = (pos) => {
			positionWrites++;
			origWritePos(pos);
		};
		try {
			const removed = pruneDetachedNodes(stores.graphStore, new Set(["dead_1", "dead_2", "alive_1", "missing_id"]));
			assert.equal(removed, 2);
			assert.equal(rewrites, 1, "all detached nodes should be pruned in one rewriteLedgers call");
			assert.equal(positionWrites, 1, "positions should be written once");
		} finally {
			stores.graphStore.rewriteLedgers = origRewrite;
			stores.graphStore.writePositions = origWritePos;
		}

		assert.deepEqual(stores.graphStore.readNodes().map((n) => n.id), ["alive_1"]);
		assert.deepEqual(stores.graphStore.readChains().map((c) => c.id), ["arg_alive"]);
		assert.deepEqual(Object.keys(stores.graphStore.readPositions()), ["alive_1"]);
	});
});
