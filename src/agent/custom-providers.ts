import { createProvider, type AssistantMessage, type Provider, type StreamFunction } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { authEnvRecord } from "../core/auth-env.ts";
import { serverConfig, type ConfigSecret, type CustomProviderDefinition } from "../core/server-config.ts";

/** The operator config file's customProviders (core/server-config.ts),
 *  read through the store's registered reader: auth material never enters
 *  settings/catalog DTOs. An invalid file yields none; built-ins still work. */
function configured(): readonly CustomProviderDefinition[] {
	return serverConfig().config.customProviders;
}

/** Changes whenever the configured custom providers may have changed:
 *  piModels() re-registers them when it does. */
export function customProvidersStamp(): string {
	return serverConfig().stamp;
}

/** `{"env": "NAME"}`: the real environment wins, then keys.NAME from the
 *  config file. A value LearnHarness itself mirrored into process.env is
 *  skipped in favor of the file's current copy (it may be stale). */
function resolve(value: ConfigSecret): string | undefined {
	let result: string | undefined;
	if (typeof value === "string") result = value;
	else {
		const env = process.env[value.env];
		result = env !== undefined && !authEnvRecord().fillGap.has(value.env)
			? env
			: serverConfig().config.keys[value.env] ?? env;
	}
	if (result !== undefined && (!result || /[\r\n\x00]/.test(result))) return undefined;
	return result;
}
function authentication(config: CustomProviderDefinition) {
	const apiKey = config.apiKey === undefined ? undefined : resolve(config.apiKey);
	if (config.apiKey !== undefined && apiKey === undefined) return undefined;
	const headers: Record<string, string | null> = {};
	for (const [name, value] of Object.entries(config.headers)) {
		const resolved = resolve(value);
		if (resolved === undefined) return undefined;
		headers[name] = resolved;
	}
	// The adapter requires a key even when a gateway owns auth. Suppress
	// Authorization so the SDK sentinel is never sent as a bearer token.
	if (!apiKey && !Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) headers.Authorization = null;
	return { apiKey: apiKey ?? "unused", headers };
}
const IDS_CACHE = Symbol.for("lh.customProviderIdsCache");
type IdsCache = { stamp: string; ids: ReadonlySet<string> };

export function customProviderIds(): ReadonlySet<string> {
	const loaded = serverConfig();
	const state = globalThis as typeof globalThis & { [IDS_CACHE]?: IdsCache };
	const cached = state[IDS_CACHE];
	if (cached && cached.stamp === loaded.stamp) return cached.ids;
	const ids: ReadonlySet<string> = new Set(loaded.config.customProviders.map((item) => item.id));
	state[IDS_CACHE] = { stamp: loaded.stamp, ids };
	return ids;
}
// Expose only configured names and ids to the catalog, never endpoint or auth material.
export function customProviderSummaries(): Array<{ id: string; name: string }> {
	return configured().map((item) => ({ id: item.id, name: item.name ?? item.id }));
}
export function customProviderPresent(id: string): boolean {
	const config = configured().find((item) => item.id === id);
	return !!config && authentication(config) !== undefined;
}
export function customProviderEnvVars(): string[] {
	return configured().flatMap((item) => [item.apiKey, ...Object.values(item.headers)].flatMap((value) => value && typeof value !== "string" ? [value.env] : []));
}
export function customProviders(): Provider[] {
	return configured().map((config) => createProvider({
		id: config.id, name: config.name ?? config.id, baseUrl: config.baseUrl,
		auth: { apiKey: { name: `${config.name ?? config.id} authentication`, resolve: async () => {
			const auth = authentication(config);
			return auth ? { auth, source: "config file" } : undefined;
		} } },
		models: config.models.map(({ compat, ...model }) => {
			const cleanCompat = compat
				? Object.fromEntries(Object.entries(compat).filter(([, v]) => v !== undefined))
				: undefined;
			return {
				...model, name: model.name ?? model.id, provider: config.id, api: "openai-completions" as const,
				baseUrl: config.baseUrl, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				...(cleanCompat && Object.keys(cleanCompat).length > 0 ? { compat: cleanCompat } : {}),
			};
		}),
		api: openAICompletionsApi(),
	}));
}

const DEFAULT_WAIT_TIMEOUT_MS = 60_000;

class CustomProviderQueueTimeoutError extends Error {
	constructor(providerId: string, waitTimeoutMs: number) {
		super(`Custom provider "${providerId}" queue wait timed out after ${waitTimeoutMs}ms.`);
		this.name = "CustomProviderQueueTimeoutError";
	}
}

interface ProviderSemaphore {
	active: number;
	waiters: Array<() => void>;
}

// Shared process-wide semaphores survive HMR. Honor per-provider concurrency
// (default 1) so small endpoints serialize while higher-capacity gateways can overlap.
const SEMAPHORES = Symbol.for("lh.customProviderSemaphores");
function semaphores(): Map<string, ProviderSemaphore> {
	const state = globalThis as typeof globalThis & { [SEMAPHORES]?: Map<string, ProviderSemaphore> };
	return state[SEMAPHORES] ??= new Map();
}
function providerConcurrency(providerId: string): number {
	return configured().find((item) => item.id === providerId)?.concurrency ?? 1;
}
async function acquireSlot(
	providerId: string,
	limit: number,
	signal: AbortSignal | undefined,
	waitTimeoutMs: number,
): Promise<void> {
	signal?.throwIfAborted();
	const map = semaphores();
	let sem = map.get(providerId);
	if (!sem) {
		sem = { active: 0, waiters: [] };
		map.set(providerId, sem);
	}
	if (sem.active < limit) {
		sem.active++;
		return;
	}
	await new Promise<void>((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer !== undefined) clearTimeout(timer);
			if (cancel) signal?.removeEventListener("abort", cancel);
			const idx = sem!.waiters.indexOf(grant);
			if (idx !== -1) sem!.waiters.splice(idx, 1);
		};
		const grant = () => {
			if (settled) return;
			settled = true;
			cleanup();
			sem!.active++;
			resolve();
		};
		const cancel = signal ? () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(signal.reason);
		} : undefined;
		if (signal && cancel) signal.addEventListener("abort", cancel, { once: true });
		if (waitTimeoutMs > 0 && Number.isFinite(waitTimeoutMs)) {
			timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(new CustomProviderQueueTimeoutError(providerId, waitTimeoutMs));
			}, waitTimeoutMs);
		}
		sem!.waiters.push(grant);
	});
}
function releaseSlot(providerId: string): void {
	const map = semaphores();
	const sem = map.get(providerId);
	if (!sem) return;
	sem.active = Math.max(0, sem.active - 1);
	const currentLimit = providerConcurrency(providerId);
	while (sem.active < currentLimit && sem.waiters.length > 0) {
		const next = sem.waiters.shift()!;
		next();
	}
	if (sem.active === 0 && sem.waiters.length === 0) {
		map.delete(providerId);
	}
}
/** SDK error events are forwarded unchanged. Unexpected thrown failures retain
 * safe transport/status categories, never raw messages that may contain auth. */
function customFailureMessage(error: unknown): string {
	if (error instanceof CustomProviderQueueTimeoutError) return error.message;
	const details = error && typeof error === "object" ? error as { status?: unknown; code?: unknown; cause?: { code?: unknown } } : undefined;
	const status = details?.status;
	if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
		const category = status === 401 || status === 403 ? "authentication/authorization" : status === 429 ? "rate limit" : status >= 500 ? "upstream server" : "request";
		return `Custom provider ${category} failure (HTTP ${status}). Check endpoint configuration and provider access.`;
	}
	const code = details?.code ?? details?.cause?.code;
	if (typeof code === "string" && ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(code)) {
		return `Custom provider transport failure (${code}). Check endpoint connectivity and TLS configuration.`;
	}
	if (error instanceof Error && error.message === "Custom provider stream ended without a response") return error.message;
	const category = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : error instanceof SyntaxError ? "SyntaxError" : "unexpected error";
	return `Custom provider request failed (${category}). Check endpoint configuration and provider integration.`;
}

export function serializedCustomStream(stream: StreamFunction, config?: { waitTimeoutMs?: number }): StreamFunction {
	const waitTimeoutMs = config?.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
	return (model, context, options) => {
		const output = new AssistantMessageEventStream();
		void (async () => {
			let terminal = false;
			let partial: AssistantMessage | undefined;
			let acquired = false;
			try {
				await acquireSlot(model.provider, providerConcurrency(model.provider), options?.signal, waitTimeoutMs);
				acquired = true;
				options?.signal?.throwIfAborted();
				for await (const event of stream(model, context, options)) {
					if (event.type === "done" || event.type === "error") terminal = true;
					partial = "partial" in event ? event.partial : event.type === "done" ? event.message : event.error;
					output.push(event);
				}
				if (!terminal) throw new Error("Custom provider stream ended without a response");
			} catch (cause) {
				if (!terminal) {
					const error: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
						content: [], timestamp: Date.now(), stopReason: options?.signal?.aborted ? "aborted" : "error",
						errorMessage: options?.signal?.aborted ? "Custom provider request cancelled." : customFailureMessage(cause),
						usage: partial?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
					if (partial) error.content = partial.content;
					output.push({ type: "error", reason: error.stopReason as "error" | "aborted", error });
				}
			} finally {
				if (acquired) releaseSlot(model.provider);
				output.end();
			}
		})();
		return output;
	};
}

