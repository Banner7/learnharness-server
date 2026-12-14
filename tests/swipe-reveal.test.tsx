import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { useSwipeReveal } from "../components/use-swipe-reveal.ts";
import { SessionRow } from "../components/sidebar.tsx";
import type { ChatListItem } from "../src/core/index.ts";

function installDom() {
	const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
	const globals: Record<string, unknown> = {
		window: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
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
afterEach(() => {
	restoreDom?.();
	restoreDom = undefined;
});

function pointerEvent(type: string, x: number, y = 0) {
	return {
		type,
		pointerId: 1,
		pointerType: "touch",
		isPrimary: true,
		clientX: x,
		clientY: y,
		currentTarget: {
			setPointerCapture() {},
			hasPointerCapture() { return true; },
			releasePointerCapture() {},
		},
	} as unknown as React.PointerEvent<HTMLDivElement>;
}

describe("useSwipeReveal", () => {
	it("coalesces pointermove via requestAnimationFrame and cancels pending frame on pointerup", async () => {
		restoreDom = installDom();
		const rafQueue = new Map<number, FrameRequestCallback>();
		let nextRafId = 1;
		let canceledId: number | null = null;
		const origRaf = globalThis.requestAnimationFrame;
		const origCaf = globalThis.cancelAnimationFrame;
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			const id = nextRafId++;
			rafQueue.set(id, cb);
			return id;
		}) as typeof requestAnimationFrame;
		globalThis.cancelAnimationFrame = ((id: number) => {
			canceledId = id;
			rafQueue.delete(id);
		}) as typeof cancelAnimationFrame;

		try {
			let api!: ReturnType<typeof useSwipeReveal>;
			let openState = false;
			function Harness({ open }: { open: boolean }) {
				api = useSwipeReveal(open, (next) => { openState = next; });
				return <div />;
			}
			const root = createRoot(document.querySelector("#root")!);
			await act(async () => root.render(<Harness open={false} />));

			await act(async () => {
				api.onPointerDown(pointerEvent("pointerdown", 200));
				api.onPointerMove(pointerEvent("pointermove", 180));
				api.onPointerMove(pointerEvent("pointermove", 150));
				api.onPointerMove(pointerEvent("pointermove", 140));
			});
			// Multiple pointermoves scheduled only ONE rAF.
			assert.equal(rafQueue.size, 1);
			assert.equal(api.offset, 0, "state waits for rAF flush");

			await act(async () => {
				const entry = rafQueue.entries().next().value;
				assert.ok(entry);
				const [id, cb] = entry;
				rafQueue.delete(id);
				cb(16);
			});
			assert.equal(api.offset, -60, "flushes latest coalesced dx (-60)");

			// Schedule another move then immediately pointerup -> cancels pending rAF.
			await act(async () => {
				api.onPointerMove(pointerEvent("pointermove", 130));
			});
			assert.equal(rafQueue.size, 1);
			await act(async () => {
				api.onPointerUp(pointerEvent("pointerup", 130));
			});
			assert.equal(rafQueue.size, 0);
			assert.ok(canceledId !== null);
			assert.equal(openState, true, "snaps open past -40px threshold");

			await act(async () => root.unmount());
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCaf;
		}
	});
});

describe("SessionRow swipe transform", () => {
	it("uses compositor translateX instead of width calc", () => {
		const chat: ChatListItem = {
			id: "c1",
			title: "Swipe row",
			kind: "teach",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-02T00:00:00.000Z",
			messageCount: 1,
			phase: "teach",
			pendingQuestion: false,
			pendingProblem: false,
			busy: false,
			compacting: false,
		};
		const html = renderToStaticMarkup(
			<SessionRow chat={chat} active={false} onOpen={() => {}} swipeOpen={true} onSwipeDelete={() => {}} />,
		);
		assert.match(html, /transform:translateX\(-80px\)/);
		assert.doesNotMatch(html, /calc\(100%/);
		assert.match(html, /transition-\[transform,background-color\]/);
	});
});
