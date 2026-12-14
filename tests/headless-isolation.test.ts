/**
 * Demo pages run model-written markup. They must load in
 * memory (opaque origin), never as a file:// document that can read local
 * files, and requests for schemes other than web/data ones are aborted while
 * they run. The helper's page is reused, so the filter must come off again.
 */
import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import {
	HEADLESS_CHROME_ARGS,
	headlessChromeEnv,
	isIsolatedPageRequestAllowed,
	isPrivateNetworkHost,
	loadIsolatedPage,
} from "../src/agent/subagents/headless.ts";

type RequestHandler = (request: unknown) => void;

function fakePage(opts: { url?: string; setContentError?: Error; resetError?: Error } = {}) {
	const calls: string[] = [];
	const handlers = new Set<RequestHandler>();
	let current = opts.url ?? "about:blank";
	const page = {
		url: () => current,
		goto: async (url: string) => {
			calls.push(`goto ${url}`);
			if (opts.resetError) throw opts.resetError;
			current = url;
			return null;
		},
		setContent: async (html: string, options: { waitUntil?: string }) => {
			calls.push(`setContent ${html} ${options.waitUntil}`);
			if (opts.setContentError) throw opts.setContentError;
		},
		setRequestInterception: async (on: boolean) => {
			calls.push(`interception ${on}`);
		},
		on: (event: string, handler: RequestHandler) => {
			calls.push(`on ${event}`);
			if (event === "request") handlers.add(handler);
			return page;
		},
		off: (event: string, handler: RequestHandler) => {
			calls.push(`off ${event}`);
			if (event === "request") handlers.delete(handler);
			return page;
		},
	};
	/** Send one request through every registered handler; returns what they decided. */
	const request = (url: string) => {
		const decisions: string[] = [];
		const req = {
			url: () => url,
			continue: async () => void decisions.push("continue"),
			abort: async (reason: string) => void decisions.push(`abort ${reason}`),
		};
		for (const handler of handlers) handler(req);
		return decisions;
	};
	return { page: page as unknown as Parameters<typeof loadIsolatedPage>[0], calls, handlers, request };
}

describe("isolated page request filter", () => {
	it("allows web, data, blob and about URLs", () => {
		for (const url of [
			"https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js",
			"http://example.com/x.js",
			"data:image/png;base64,AAAA",
			"blob:null/1b4e28ba-2fa1-11d2-883f-0016d3cca427",
			"about:blank",
		]) {
			assert.equal(isIsolatedPageRequestAllowed(url), true, url);
		}
	});

	it("rejects file and browser-internal URLs, whatever their case", () => {
		for (const url of [
			"file:///etc/passwd",
			"FILE:///Users/someone/.ssh/id_ed25519",
			"file://localhost/C:/Users/someone/auth.json",
			"chrome://settings",
			"devtools://devtools/bundled/inspector.html",
			"chrome-extension://abc/x.js",
			"not a url",
		]) {
			assert.equal(isIsolatedPageRequestAllowed(url), false, url);
		}
	});
});

describe("isPrivateNetworkHost", () => {
	it("blocks IPv4 loopback, private, link-local, and CGNAT ranges while allowing public IPv4", () => {
		for (const host of [
			"127.0.0.1",
			"0.0.0.0",
			"10.0.0.1",
			"172.16.0.1",
			"192.168.1.1",
			"100.64.0.1",
			"100.127.255.254",
			"169.254.169.254",
		]) {
			assert.equal(isPrivateNetworkHost(host), true, host);
		}
		for (const host of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1"]) {
			assert.equal(isPrivateNetworkHost(host), false, host);
		}
	});

	it("blocks IPv6 loopback, ULA, link-local, short-group, and 6to4 while allowing valid global unicast", () => {
		for (const host of [
			"[::1]",
			"[fc00::1]",
			"[fd12:3456::1]",
			"[fe80::1]",
			"[2:1::1]",
			"[3:0::1]",
			"[2002:7f00:1::]",
			"[2002:0a00:0001::1]",
		]) {
			assert.equal(isPrivateNetworkHost(host), true, host);
		}
		for (const host of ["[2606:4700::1]", "[2001:4860:4860::8888]", "[3fff::1]"]) {
			assert.equal(isPrivateNetworkHost(host), false, host);
		}
	});

	it("blocks single-label, .ts.net, .local, and .internal names while allowing public domains", () => {
		for (const host of ["localhost", "redis", "box.ts.net", "nas.local", "host.docker.internal", "app.localhost"]) {
			assert.equal(isPrivateNetworkHost(host), true, host);
		}
		for (const host of ["cdn.jsdelivr.net", "example.com"]) {
			assert.equal(isPrivateNetworkHost(host), false, host);
		}
	});
});

describe("headless Chrome launch hardening", () => {
	it("includes required sandbox and WebRTC flags in HEADLESS_CHROME_ARGS", () => {
		assert.ok(HEADLESS_CHROME_ARGS.includes("--no-sandbox"));
		assert.ok(HEADLESS_CHROME_ARGS.includes("--disable-gpu"));
		assert.ok(HEADLESS_CHROME_ARGS.includes("--disable-dev-shm-usage"));
		assert.ok(HEADLESS_CHROME_ARGS.includes("--webrtc-ip-handling-policy=disable_non_proxied_udp"));
	});

	it("scrubs secrets from headlessChromeEnv while preserving PATH, LANG, HOME, and TMPDIR", () => {
		const env = headlessChromeEnv({
			PATH: "/usr/bin",
			LANG: "en_US.UTF-8",
			ANTHROPIC_API_KEY: "sk-ant-secret",
			LH_GATE_TOKEN: "gate-secret",
			HOME: "/home/user",
			NODE_ENV: "test",
		});
		assert.deepEqual(env, {
			PATH: "/usr/bin",
			HOME: os.tmpdir(),
			TMPDIR: os.tmpdir(),
			LANG: "en_US.UTF-8",
		});
		assert.equal("ANTHROPIC_API_KEY" in env, false);
		assert.equal("LH_GATE_TOKEN" in env, false);
	});
});

describe("loadIsolatedPage", () => {
	it("writes the markup into about:blank with the filter on, never navigating to a file", async () => {
		const fake = fakePage();
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		assert.deepEqual(fake.calls, ["on request", "interception true", "setContent <p>demo</p> load"]);
		assert.ok(!fake.calls.some((call) => call.includes("file:")));
		assert.deepEqual(fake.request("https://cdn.example/lib.js"), ["continue"]);
		assert.deepEqual(fake.request("file:///etc/passwd"), ["abort accessdenied"]);
		await cleanup();
	});

	it("cleanup removes the filter so the reused helper page is left as it was", async () => {
		const fake = fakePage();
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		fake.calls.length = 0;
		await cleanup();
		assert.deepEqual(fake.calls, ["goto about:blank", "interception false", "off request"]);
		await cleanup();
		assert.equal(fake.calls.length, 3, "retirement is idempotent");
		assert.equal(fake.handlers.size, 0);
	});

	it("moves off any other document first, since setContent keeps the current origin", async () => {
		const fake = fakePage({ url: "file:///tmp/previous.html" });
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		assert.deepEqual(fake.calls.slice(0, 3), ["on request", "interception true", "goto about:blank"]);
		assert.ok(fake.calls.indexOf("goto about:blank") < fake.calls.findIndex((call) => call.startsWith("setContent")));
		await cleanup();
	});

	it("cleans up and rethrows when the page fails to load", async () => {
		const fake = fakePage({ setContentError: new Error("Navigation timeout of 30000 ms exceeded") });
		await assert.rejects(loadIsolatedPage(fake.page, "<p>demo</p>"), /Navigation timeout/);
		assert.deepEqual(fake.calls.slice(-3), ["goto about:blank", "interception false", "off request"]);
		assert.equal(fake.handlers.size, 0);
	});

	it("keeps guarding if retirement fails rather than releasing a live document", async () => {
		const fake = fakePage({ resetError: new Error("reset failed") });
		const cleanup = await loadIsolatedPage(fake.page, "<p>demo</p>");
		await assert.rejects(cleanup(), /Could not retire/);
		assert.equal(fake.handlers.size, 1);
		assert.deepEqual(fake.request("file:///canary"), ["abort accessdenied"]);
		assert.ok(!fake.calls.includes("interception false"));
	});
});
