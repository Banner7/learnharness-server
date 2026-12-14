"use client";

import { useCallback, useSyncExternalStore } from "react";

type QueryEntry = {
	mql: MediaQueryList;
	listeners: Set<() => void>;
	notify: () => void;
};

const entries = new Map<string, QueryEntry>();

function subscribeMediaQuery(query: string, listener: () => void): () => void {
	const mql = typeof window !== "undefined" ? window.matchMedia?.(query) ?? null : null;
	if (!mql) return () => {};
	let entry = entries.get(query);
	if (!entry) {
		const listeners = new Set<() => void>();
		const notify = () => {
			for (const cb of listeners) cb();
		};
		entry = { mql, listeners, notify };
		entries.set(query, entry);
	}
	if (entry.listeners.size === 0) {
		entry.mql.addEventListener("change", entry.notify);
	}
	entry.listeners.add(listener);
	return () => {
		entry.listeners.delete(listener);
		if (entry.listeners.size === 0) {
			entry.mql.removeEventListener("change", entry.notify);
			if (entries.get(query) === entry) entries.delete(query);
		}
	};
}

/**
 * Subscribe to a CSS media query with a single shared MediaQueryList listener
 * per query string. Returns `serverFallback` during SSR and initial hydration
 * so server and client first-render agree, then the live `matchMedia` result
 * (falling back to `nonBrowserFallback` when `window.matchMedia` is absent).
 */
export function useMediaQuery<T extends boolean | undefined>(
	query: string,
	serverFallback: T,
	nonBrowserFallback = true,
): boolean | T {
	const subscribe = useCallback(
		(onStoreChange: () => void) => subscribeMediaQuery(query, onStoreChange),
		[query],
	);
	const getSnapshot = useCallback(() => {
		if (typeof window === "undefined") return serverFallback;
		const mql = window.matchMedia?.(query);
		return mql ? mql.matches : nonBrowserFallback;
	}, [query, serverFallback, nonBrowserFallback]);
	const getServerSnapshot = useCallback(() => serverFallback, [serverFallback]);

	return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
