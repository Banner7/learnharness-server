import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime.js";
import { useMediaQuery } from "../components/use-media-query.ts";
import { SideThreadPopover, useWideSideThread } from "../components/side-thread.tsx";
import { SidebarProvider, useSidebar } from "../components/sidebar.tsx";
import type { SideThreadState } from "../components/use-side-thread.ts";

function installDom(matchesByQuery: Record<string, boolean>) {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	const addCalls: string[] = [];
	const removeCalls: string[] = [];
	const mqlCache = new Map<string, { matches: boolean; listeners: Set<() => void> }>();

	(dom.window as unknown as Record<string, unknown>).matchMedia = (query: string) => {
		let entry = mqlCache.get(query);
		if (!entry) {
			entry = { matches: matchesByQuery[query] ?? true, listeners: new Set() };
			mqlCache.set(query, entry);
		}
		return {
			media: query,
			get matches() { return entry!.matches; },
			addEventListener(_type: string, cb: () => void) {
				addCalls.push(query);
				entry!.listeners.add(cb);
			},
			removeEventListener(_type: string, cb: () => void) {
				removeCalls.push(query);
				entry!.listeners.delete(cb);
			},
		};
	};

	const globals: Record<string, unknown> = {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		DOMRect: class {
			constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
			get left() { return this.x; }
			get top() { return this.y; }
			get right() { return this.x + this.width; }
			get bottom() { return this.y + this.height; }
		},
		MutationObserver: class { observe() {} disconnect() {} },
		localStorage: { getItem: () => null, setItem: () => {} },
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
	Object.assign(globalThis, globals);

	return {
		addCalls,
		removeCalls,
		setMatches(query: string, value: boolean) {
			const entry = mqlCache.get(query);
			if (!entry) return;
			entry.matches = value;
			for (const cb of entry.listeners) cb();
		},
		restore() {
			for (const [k, desc] of saved) {
				if (desc) Object.defineProperty(globalThis, k, desc);
				else Reflect.deleteProperty(globalThis, k);
			}
		},
	};
}

let cleanup: (() => void) | undefined;
afterEach(() => {
	cleanup?.();
	cleanup = undefined;
});

describe("useMediaQuery + useWideSideThread", () => {
	it("deduplicates matchMedia listeners across multiple consumers and cleans up on unmount", async () => {
		const env = installDom({ "(min-width: 900px)": false });
		cleanup = env.restore;

		let first: boolean | undefined;
		let second: boolean | undefined;
		function ConsumerA() {
			first = useWideSideThread();
			return null;
		}
		function ConsumerB() {
			second = useWideSideThread();
			return null;
		}
		const root = createRoot(document.querySelector("#root")!);
		await act(async () => root.render(<><ConsumerA /><ConsumerB /></>));

		assert.equal(first, false);
		assert.equal(second, false);
		assert.equal(env.addCalls.filter((q) => q === "(min-width: 900px)").length, 1);

		await act(async () => {
			env.setMatches("(min-width: 900px)", true);
		});
		assert.equal(first, true);
		assert.equal(second, true);

		await act(async () => root.unmount());
		assert.equal(env.removeCalls.filter((q) => q === "(min-width: 900px)").length, 1);
	});

	it("SideThreadPopover returns null during SSR (unmeasured) and renders phone sheet on narrow viewport", async () => {
		const state: SideThreadState = {
			threadId: "s1",
			segmentId: "seg1",
			messages: [],
			answering: false,
			streamText: "",
			mode: "popover",
			anchor: { kind: "composer" },
		};
		const ssrHtml = renderToString(
			<SideThreadPopover
				state={state}
				chatId="c1"
				composer={() => null}
				onAsk={async () => true}
				onStop={() => {}}
				onExpand={() => {}}
				onFloat={() => {}}
				onClose={() => {}}
			/>,
		);
		assert.equal(ssrHtml, "", "does not flash desktop/panel markup before measurement");

		const env = installDom({ "(min-width: 900px)": false });
		cleanup = env.restore;
		const root = createRoot(document.querySelector("#root")!);
		await act(async () => root.render(
			<SideThreadPopover
				state={state}
				chatId="c1"
				composer={() => null}
				onAsk={async () => true}
				onStop={() => {}}
				onExpand={() => {}}
				onFloat={() => {}}
				onClose={() => {}}
			/>,
		));
		const popover = document.querySelector('[data-testid="side-thread-popover"]');
		assert.ok(popover?.hasAttribute("data-side-sheet"));
		await act(async () => root.unmount());
	});

	it("SidebarProvider resolves narrow desktop=false synchronously on client without hydration mismatch", async () => {
		const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, async prefetch() {} };
		let ssrDesktop: boolean | undefined;
		function Probe() {
			ssrDesktop = useSidebar().desktop;
			return <span data-testid="probe">{String(ssrDesktop)}</span>;
		}
		const ssrHtml = renderToString(
			<AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value="/">
					<SidebarProvider><Probe /></SidebarProvider>
				</PathnameContext.Provider>
			</AppRouterContext.Provider>,
		);
		assert.match(ssrHtml, />true</, "SSR agrees on desktop=true");

		const env = installDom({ "(min-width: 1100px)": false });
		cleanup = env.restore;
		const root = createRoot(document.querySelector("#root")!);
		await act(async () => root.render(
			<AppRouterContext.Provider value={router}>
				<PathnameContext.Provider value="/">
					<SidebarProvider><Probe /></SidebarProvider>
				</PathnameContext.Provider>
			</AppRouterContext.Provider>,
		));
		assert.equal(document.querySelector('[data-testid="probe"]')?.textContent, "false");
		await act(async () => root.unmount());
	});

	it("useMediaQuery handles custom serverFallback", () => {
		let val: boolean | undefined = true;
		function SsrProbe() {
			val = useMediaQuery("(min-width: 900px)", undefined);
			return null;
		}
		renderToString(<SsrProbe />);
		assert.equal(val, undefined);
	});
});
