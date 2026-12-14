import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { LibrarySection } from "../components/settings/library-section.tsx";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import type { LibraryStatus, MissingVaultNote } from "../src/core/index.ts";

function installDom() {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	const globals: Record<string, unknown> = {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		CustomEvent: dom.window.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	Object.assign(globalThis, globals);
	return () => {
		for (const [k, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else Reflect.deleteProperty(globalThis, k);
		}
	};
}

let restoreDom: (() => void) | undefined;
let origFetch: typeof globalThis.fetch | undefined;
afterEach(() => {
	restoreDom?.();
	restoreDom = undefined;
	if (origFetch) globalThis.fetch = origFetch;
	origFetch = undefined;
});

function statusPayload(missing: number): LibraryStatus {
	return {
		enabled: true,
		notes: 10,
		waiting: 0,
		missing,
		skipped: 0,
		draining: false,
		extracting: null,
		blocked: null,
		autoExtract: true,
		exclude: [],
		saved: { autoExtract: true },
	};
}

function jsonResponse(data: unknown): Response {
	return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
}

describe("LibrarySection fetch optimization (P5)", () => {
	it("debounces sources-changed, skips unchanged /api/library/missing, and does not double-fetch on deleteMissing", async () => {
		restoreDom = installDom();
		origFetch = globalThis.fetch;

		const calls: Array<{ url: string; method: string }> = [];
		let currentMissing = 1;
		const missingNotes: MissingVaultNote[] = [{ id: "n1", path: "gone.md", missingSince: "2026-01-01T00:00:00.000Z", ideas: 2, onlyFromThisNote: 1 }];

		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method });
			if (url === "/api/library") return jsonResponse(statusPayload(currentMissing));
			if (url === "/api/library/missing" && method === "GET") return jsonResponse({ notes: missingNotes });
			if (url === "/api/library/missing" && method === "DELETE") {
				currentMissing = 0;
				return jsonResponse({ notes: [] });
			}
			throw new Error(`Unexpected fetch: ${method} ${url}`);
		}) as typeof fetch;

		let emitSourcesChanged: ((raw: string) => void) | undefined;
		const connect = (): NotifySource => ({
			onEvent(name, cb) {
				if (name === "sources-changed") emitSourcesChanged = cb;
			},
			onOpen() {},
			close() {},
		});

		const root = createRoot(document.querySelector("#root")!);
		await act(async () => root.render(
			<ServerEventsProvider connect={connect}>
				<LibrarySection />
			</ServerEventsProvider>,
		));

		// Initial mount: 1 status fetch + 1 missing fetch.
		assert.deepEqual(calls, [
			{ url: "/api/library", method: "GET" },
			{ url: "/api/library/missing", method: "GET" },
		]);
		calls.length = 0;

		// Burst of 5 sources-changed events within 250ms -> coalesces into 1 /api/library fetch,
		// and since missing count (1) did not change, 0 /api/library/missing fetches!
		await act(async () => {
			for (let i = 0; i < 5; i++) {
				emitSourcesChanged?.("{}");
			}
			await new Promise((r) => setTimeout(r, 320));
		});
		assert.deepEqual(calls, [{ url: "/api/library", method: "GET" }]);
		calls.length = 0;

		// Clicking Delete -> Confirm triggers only 1 DELETE, no redundant refresh().
		const delBtn = document.querySelector('[data-testid="library-missing-delete"]') as HTMLButtonElement;
		await act(async () => { delBtn.click(); });
		const confirmBtn = document.querySelector('[data-testid="library-missing-confirm"]') as HTMLButtonElement;
		await act(async () => { confirmBtn.click(); });

		assert.deepEqual(calls, [{ url: "/api/library/missing", method: "DELETE" }]);
		assert.equal(document.querySelector('[data-testid="library-missing"]'), null);

		await act(async () => root.unmount());
	});
});
