/**
 * The part of the MCP integration that talks to servers: connections, transports, and OAuth
 * sign-in. It pulls in the MCP client, so index.ts loads it through runtime.lazy.ts only when a
 * server is configured.
 */

import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	type AuthProvider,
	type CallToolResult,
	JSON_RPC_ERROR_CODES,
	type ListResourcesResult,
	type ListResourceTemplatesResult,
	McpAuthRequiredError,
	McpClient,
	McpError,
	McpHttpError,
	type McpRequestOptions,
	McpSessionExpiredError,
	type Tool as McpTool,
	type McpTransport,
	type ReadResourceResult,
	type Resource,
	type ResourceTemplate,
	StdioTransport,
	StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import {
	type McpAuthProvider,
	McpOAuthAuthorizationRequiredError,
	type McpOAuthSettings,
	type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import { VERSION } from "../../config.ts";
import { resolveConfigValueOrThrow, resolveHeadersOrThrow } from "../../core/resolve-config-value.ts";
import { sliceTail } from "../../core/tools/truncate.ts";
import type { McpServerEntry } from "./config.ts";
import type { McpServerLog } from "./log.ts";
import { createMcpAuthProvider, type McpOAuthCredentialStore } from "./oauth.ts";
import { effectiveIdleTimeoutSeconds, usesOAuthConfig } from "./policy.ts";
import type { McpResourceServer } from "./resources.ts";
import type { McpToolCaller } from "./tools.ts";

export { McpSignInCancelledError } from "@earendil-works/pi-mcp/oauth";
export { McpServerLog } from "./log.ts";
export { McpOAuthCredentialStore, signInMcpServer } from "./oauth.ts";

const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2_000;
/** Delays between attempts to connect to an HTTP server that failed with a transient error. */
const CONNECT_RETRY_DELAYS_MS = [250, 1_000];

/**
 * `disconnected`: the connection dropped (for example the stdio server exited); the next call
 * reconnects. `idle`: the transport was closed by the idle timer while tools/instructions
 * metadata is kept; the next call reconnects and rediscovers. Only `close()` is terminal.
 */
type ServerState = "connecting" | "connected" | "disconnected" | "idle" | "needs-auth" | "failed" | "closed";

export type McpTransportFactory = (
	entry: McpServerEntry,
	cwd: string,
	authProvider: AuthProvider | undefined,
) => McpTransport;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Network failures and overloaded or restarting servers, which are worth another attempt. */
function isTransientError(error: unknown): boolean {
	if (error instanceof McpHttpError) {
		return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501);
	}
	return error instanceof TypeError;
}

function signInRequiredMessage(entry: McpServerEntry): string {
	const provider = "url" in entry.config ? entry.config.auth?.provider : undefined;
	return `MCP server "${entry.name}" requires sign-in. Run ${provider ? `/login ${provider}` : "/mcp"} to sign in.`;
}

/**
 * HTTP servers authenticate with OAuth unless the config supplies an `Authorization` header or
 * `auth`. The config-based predicate shared with the `/mcp` manager (see policy.ts); it does not
 * depend on a live connection.
 */
export function usesOAuth(entry: McpServerEntry): boolean {
	return usesOAuthConfig(entry.config);
}

/** `~` and `~/…` (also `~\…` on Windows) name the home directory, like in a shell. */
function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
		return join(homedir(), value.slice(2));
	}
	return value;
}

export function createDefaultTransport(
	entry: McpServerEntry,
	cwd: string,
	authProvider: AuthProvider | undefined,
): McpTransport {
	const { config, name } = entry;
	if ("url" in config) {
		return new StreamableHttpTransport({
			url: config.url,
			headers: resolveHeadersOrThrow(config.headers, `MCP server "${name}"`),
			authProvider,
		});
	}
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(config.env ?? {})) {
		env[key] = resolveConfigValueOrThrow(value, `MCP server "${name}" env "${key}"`);
	}
	return new StdioTransport({
		command: expandHome(config.command),
		args: config.args?.map(expandHome),
		cwd: resolve(cwd, expandHome(config.cwd ?? ".")),
		env,
		stderr: "pipe",
	});
}

/** Servers that do not implement `resources/templates/list` have no templates. */
async function withoutTemplates<T>(list: () => Promise<T>, empty: T): Promise<T> {
	try {
		return await list();
	} catch (error) {
		if (error instanceof McpError && error.code === JSON_RPC_ERROR_CODES.methodNotFound) return empty;
		throw error;
	}
}

function listTemplates(client: McpClient, options: McpRequestOptions = {}): Promise<ResourceTemplate[]> {
	return withoutTemplates(() => client.listResourceTemplates(options), []);
}

/** One configured server. Reconnects lazily when a call finds the connection gone. */
export class McpServerConnection implements McpToolCaller, McpResourceServer {
	readonly entry: McpServerEntry;
	state: ServerState = "connecting";
	error: string | undefined;
	tools: McpTool[] = [];
	/**
	 * Whether the server offers resources, which the resource tools list and read on demand. They are
	 * not listed at connect: listing every resource can take long (a large drive, say).
	 */
	hasResources = false;
	/** Server instructions from `initialize`, describing its tools as a group. */
	instructions: string | undefined;
	/** Last OAuth challenge from the server; sign-in uses its resource metadata URL and scope. */
	challenge: OAuthChallenge | undefined;
	private client: McpClient | undefined;
	private opening: Promise<McpClient> | undefined;
	/** Aborted by `close()`; cancels a connect in progress, including the wait between retries. */
	private readonly shutdown = new AbortController();
	/** Pending idle eviction, counted down to zero leases; `unref`ed so it never holds the process open. */
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	/** Single-flight idle eviction in progress; joiners wait for the old transport to finish closing. */
	private evicting: Promise<void> | undefined;
	/** In-flight leases (requests, refreshes) keeping the connection alive past the idle timeout. */
	private leases = 0;
	/** Leases per client, so a retired client is closed once its last in-flight request finishes. */
	private readonly clientLeases = new Map<McpClient, number>();
	/** Clients detached by the session-expired retry; they take no new requests and close on drain. */
	private readonly retired = new Set<McpClient>();
	/** Drain waiters for retired clients whose leases are still in flight; `close()` waits on them. */
	private readonly retiredDrainers = new Map<McpClient, { promise: Promise<void>; resolve: () => void }>();
	/** Notified when both lease counts reach zero; lets `close()` catch a late retire. */
	private readonly leaseDrainWaiters = new Set<() => void>();
	/** Every transport close started through drop/retire; `close()` waits until this empties. */
	private readonly pendingCloses = new Set<Promise<void>>();
	/**
	 * Refcounted barrier published while a current client is being dropped (reconnect/sign-out):
	 * `getClient()` waits on it instead of opening a new transport beside the closing one, and
	 * sign-out holds it until the auth state lands so no request reconnects mid-sign-out.
	 */
	private closeBarrier: Promise<void> | undefined;
	private closeBarrierResolve: (() => void) | undefined;
	private closeBarrierCount = 0;
	/**
	 * This object was idle-evicted and has not reconnected since. The extension mints a fresh
	 * connection object instead of reusing an evicted one (see `ensureConnected` in index.ts);
	 * sign-out keeps the flag set while landing in `needs-auth`, so the next login/reconnect mints.
	 */
	private idleEvictedFlag = false;
	/** Stderr of the last stdio server that failed to connect. */
	private stderrTail: string | undefined;
	private readonly cwd: string;
	private readonly createTransport: McpTransportFactory;
	private readonly authProvider: McpAuthProvider | undefined;
	private readonly onTools: (connection: McpServerConnection) => void;
	private readonly onChange: ((connection: McpServerConnection) => void) | undefined;
	private readonly log: McpServerLog | undefined;

	constructor(options: {
		entry: McpServerEntry;
		cwd: string;
		createTransport: McpTransportFactory;
		credentials: McpOAuthCredentialStore;
		/** The current token of a pi provider, for servers with `auth.provider`. */
		providerToken?: (provider: string) => Promise<string | undefined>;
		onTools: (connection: McpServerConnection) => void;
		/** Called when `state`, `error`, or `tools` change. */
		onChange?: (connection: McpServerConnection) => void;
		/** Receives the server's log messages (`notifications/message`). */
		log?: McpServerLog;
	}) {
		this.entry = options.entry;
		this.cwd = options.cwd;
		this.createTransport = options.createTransport;
		this.onTools = options.onTools;
		this.onChange = options.onChange;
		this.log = options.log;
		const url = this.oauthUrl;
		const provider = "url" in this.entry.config ? this.entry.config.auth?.provider : undefined;
		this.authProvider = url
			? createMcpAuthProvider({
					serverUrl: url,
					store: options.credentials.forServer(this.entry.name, url),
					settings: () => this.oauthSettings(),
					onChallenge: (challenge) => {
						this.challenge = challenge;
					},
				})
			: provider
				? // Read on every request, so the provider's refreshes apply; MCP stores no copy.
					{ token: async () => options.providerToken?.(provider), settled: async () => {} }
				: undefined;
	}

	get name(): string {
		return this.entry.name;
	}

	private get closed(): boolean {
		return this.shutdown.signal.aborted;
	}

	get timeoutMs(): number {
		return (this.entry.config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
	}

	/** Server URL when the server authenticates with OAuth. */
	get oauthUrl(): string | undefined {
		return usesOAuth(this.entry) && "url" in this.entry.config ? this.entry.config.url : undefined;
	}

	oauthSettings(): McpOAuthSettings {
		const oauth = "url" in this.entry.config ? this.entry.config.oauth : undefined;
		if (!oauth) return {};
		return {
			clientId: oauth.clientId,
			clientSecret:
				oauth.clientSecret === undefined
					? undefined
					: resolveConfigValueOrThrow(oauth.clientSecret, `MCP server "${this.entry.name}" oauth.clientSecret`),
			callbackPort: oauth.callbackPort,
			callbackUrl: oauth.callbackUrl,
			scope: oauth.scope,
			clientName: oauth.clientName,
			clientRegistration: oauth.clientRegistration,
			authServerMetadataUrl: oauth.authServerMetadataUrl ? new URL(oauth.authServerMetadataUrl) : undefined,
		};
	}

	/** Whether this object was idle-evicted and has not successfully reconnected since. */
	get idleEvicted(): boolean {
		return this.idleEvictedFlag;
	}

	getClient(): Promise<McpClient> {
		if (this.closed) return Promise.reject(new Error(`MCP server "${this.entry.name}" is shut down`));
		// A request arriving while an idle eviction is closing the old transport waits for that close
		// to finish, then reconnects single-flight; never open a new transport beside the closing one.
		if (this.evicting)
			return this.evicting.then(
				() => this.getClient(),
				() => this.getClient(),
			);
		if (this.closeBarrier) return this.closeBarrier.then(() => this.getClient());
		// An idle-evicted object never reopens itself: the coordinator mints a fresh connection
		// object (createConnection) instead. Every production request path re-resolves through
		// `ensureConnected` first, so reaching this guard means a captured stale object was used.
		if (this.idleEvictedFlag) {
			return Promise.reject(
				new Error(`MCP server "${this.entry.name}" was idle-evicted; a fresh connection must be created.`),
			);
		}
		if (this.client?.connectionState === "connected") return Promise.resolve(this.client);
		this.opening ??= this.open().finally(() => {
			this.opening = undefined;
		});
		return this.opening;
	}

	callTool(name: string, args: Record<string, unknown>, options: McpRequestOptions): Promise<CallToolResult> {
		return this.withClient((client) => client.callTool(name, args, options));
	}

	readResource(uri: string, options: McpRequestOptions): Promise<ReadResourceResult> {
		return this.withClient((client) => client.readResource(uri, options), true);
	}

	resourcesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourcesResult> {
		return this.withClient((client) => client.listResourcesPage(cursor, options), true);
	}

	resourceTemplatesPage(cursor: string | undefined, options: McpRequestOptions): Promise<ListResourceTemplatesResult> {
		return this.withClient(
			(client) =>
				withoutTemplates(() => client.listResourceTemplatesPage(cursor, options), { resourceTemplates: [] }),
			true,
		);
	}

	allResources(options: McpRequestOptions): Promise<Resource[]> {
		return this.withClient((client) => client.listResources(options), true);
	}

	allResourceTemplates(options: McpRequestOptions): Promise<ResourceTemplate[]> {
		return this.withClient((client) => listTemplates(client, options), true);
	}

	/** Effective idle timeout: an explicit `idleTimeoutSeconds` wins; else 300s indirect, 0 direct. */
	get idleTimeoutMs(): number {
		return effectiveIdleTimeoutSeconds(this.entry.config) * 1000;
	}

	/**
	 * Run a request, reconnecting when needed. `readOnly` requests are retried once after a transient
	 * HTTP error; tool calls are not, since they may have run. The whole run — connect and retries
	 * included — holds a lease, so the idle timer cannot evict the connection under it; the lease
	 * releases in `finally` and the idle countdown starts from there.
	 */
	private async withClient<T>(run: (client: McpClient) => Promise<T>, readOnly = false): Promise<T> {
		this.acquireLease();
		try {
			for (let attempt = 1; ; attempt++) {
				const client = await this.getClient();
				this.acquireClientLease(client);
				try {
					return await run(client);
				} catch (error) {
					if (readOnly && attempt === 1 && error instanceof McpHttpError && isTransientError(error)) {
						await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_DELAYS_MS[0]));
						continue;
					}
					if (error instanceof McpSessionExpiredError && attempt === 1) {
						// The server no longer knows the session (restart, deploy), so it did not run the request.
						// Retry once on a new session. The old client is retired, not closed yet: closing would
						// fail its other in-flight calls, which instead get the same 404 and retry the same way.
						// It takes no new requests and closes once its last lease drains (see retireClient).
						this.retireClient(client);
						continue;
					}
					if (!this.needsSignIn(error)) throw error;
					await this.dropClient(client);
					this.markNeedsAuth();
					throw new Error(signInRequiredMessage(this.entry));
				} finally {
					this.releaseClientLease(client);
				}
			}
		} finally {
			this.releaseLease();
		}
	}

	/** Connect again with fresh credentials, for example after signing in. */
	async reconnect(): Promise<void> {
		await this.opening?.catch(() => undefined);
		if (this.evicting) await this.evicting.catch(() => undefined);
		if (this.client) await this.dropClient(this.client);
		await this.getClient();
	}

	/**
	 * Disconnect after the stored credentials were removed. An idle connection goes through the same
	 * idle-disconnect path (joining any eviction in flight) instead of a second close. The close
	 * barrier is held until the auth state lands, so no concurrent request reconnects in between.
	 */
	async signOut(): Promise<void> {
		const release = this.acquireCloseBarrier();
		try {
			await this.opening?.catch(() => undefined);
			if (this.evicting) await this.evicting.catch(() => undefined);
			this.clearIdleTimer();
			if (this.client) await this.dropClient(this.client);
			if (!this.closed) this.markNeedsAuth();
		} finally {
			release();
		}
	}

	/** Hold the close barrier (refcounted); the returned release drops one hold. */
	private acquireCloseBarrier(): () => void {
		if (this.closeBarrierCount === 0) {
			this.closeBarrier = new Promise<void>((resolve) => {
				this.closeBarrierResolve = resolve;
			});
		}
		this.closeBarrierCount++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.closeBarrierCount--;
			if (this.closeBarrierCount === 0) {
				const resolve = this.closeBarrierResolve;
				this.closeBarrier = undefined;
				this.closeBarrierResolve = undefined;
				resolve?.();
			}
		};
	}

	/**
	 * Non-terminal idle disconnect: detach the client and close its transport, keep the
	 * tools/instructions/resources metadata, and land in `idle` — not `disconnected`, and never
	 * aborting the one-shot shutdown controller. The next request reconnects and rediscovers;
	 * callers that mint a fresh connection object (the extension) discard this one afterwards.
	 * Single-flight: concurrent callers join the same eviction.
	 */
	disconnectIdle(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (!this.evicting) {
			const eviction = this.evictNow();
			// Publish before any completion can clear it: a no-client eviction settles synchronously
			// through `evictNow`'s finally, so the identity-checked clear must land after this assign.
			this.evicting = eviction;
			const clearIfSame = () => {
				if (this.evicting === eviction) this.evicting = undefined;
			};
			void eviction.then(clearIfSame, clearIfSame);
		}
		return this.evicting;
	}

	private async evictNow(): Promise<void> {
		try {
			this.clearIdleTimer();
			// A connect in flight may still land a client to detach; a failed one leaves its state alone.
			if (this.opening) await this.opening.catch(() => undefined);
			if (this.closed) return;
			const client = this.client;
			if (!client) return;
			this.clearIdleTimer();
			// Detach before closing: the client's own onClose then fences itself out as stale.
			this.client = undefined;
			this.state = "idle";
			this.idleEvictedFlag = true;
			this.error = undefined;
			this.changed();
			await client.close().catch(() => undefined);
		} finally {
			this.evicting = undefined;
			// A reconnect that raced the eviction installed a new client while `evicting` blocked the
			// timer; start its countdown now if it is lease-free.
			this.scheduleIdleIfFree();
		}
	}

	private acquireLease(): void {
		this.leases++;
		this.clearIdleTimer();
	}

	private releaseLease(): void {
		this.leases = Math.max(0, this.leases - 1);
		if (this.leases === 0 && this.clientLeases.size === 0) {
			for (const notify of [...this.leaseDrainWaiters]) notify();
		}
		this.scheduleIdleIfFree();
	}

	/** Resolves once no lease of any kind is held (a request still in flight may retire late). */
	private waitForLeasesDrain(): Promise<void> {
		if (this.leases === 0 && this.clientLeases.size === 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const notify = () => {
				this.leaseDrainWaiters.delete(notify);
				resolve();
			};
			this.leaseDrainWaiters.add(notify);
		});
	}

	private acquireClientLease(client: McpClient): void {
		this.clientLeases.set(client, (this.clientLeases.get(client) ?? 0) + 1);
	}

	private releaseClientLease(client: McpClient): void {
		const remaining = (this.clientLeases.get(client) ?? 0) - 1;
		if (remaining > 0) {
			this.clientLeases.set(client, remaining);
			return;
		}
		this.clientLeases.delete(client);
		const drainer = this.retiredDrainers.get(client);
		if (drainer) {
			this.retiredDrainers.delete(client);
			drainer.resolve();
		}
		if (this.retired.delete(client)) void this.closeRetired(client);
	}

	/** Resolves when every lease on a retired client has released (its close then starts). */
	private waitRetiredDrain(client: McpClient): Promise<void> {
		let drainer = this.retiredDrainers.get(client);
		if (!drainer) {
			let resolve!: () => void;
			const promise = new Promise<void>((done) => {
				resolve = done;
			});
			drainer = { promise, resolve };
			this.retiredDrainers.set(client, drainer);
		}
		return drainer.promise;
	}

	/** Retire a client: no new requests, and it closes as soon as its in-flight leases drain. */
	private retireClient(client: McpClient): void {
		if (this.client === client) this.client = undefined;
		this.retired.add(client);
		if (!this.clientLeases.has(client)) {
			this.retired.delete(client);
			void this.closeRetired(client);
		}
	}

	private closeRetired(client: McpClient): Promise<void> {
		return this.trackTransportClose(client);
	}

	/** Start a transport close and register it so `close()` can wait for it even after detach. */
	private trackTransportClose(client: McpClient): Promise<void> {
		const closing = client.close().catch(() => undefined);
		this.pendingCloses.add(closing);
		void closing.finally(() => this.pendingCloses.delete(closing));
		return closing;
	}

	/**
	 * (Re)start the idle countdown, but only a connected, lease-free, non-evicting connection with a
	 * positive timeout gets one. Called after every successful connect and every lease release, so
	 * discovery-only, manual, and eager connects idle out even without a preceding request.
	 */
	private scheduleIdleIfFree(): void {
		this.clearIdleTimer();
		if (this.closed || this.evicting || this.leases > 0) return;
		if (this.state !== "connected" || !this.client) return;
		const timeoutMs = this.idleTimeoutMs;
		if (timeoutMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			void this.disconnectIdle().catch(() => undefined);
		}, timeoutMs);
		this.idleTimer.unref?.();
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}

	/** OAuth servers that still reject the request after a refresh need the user to sign in again. */
	private needsSignIn(error: unknown): boolean {
		return (
			error instanceof McpOAuthAuthorizationRequiredError ||
			(this.authProvider !== undefined && error instanceof McpAuthRequiredError)
		);
	}

	private markNeedsAuth(): void {
		this.state = "needs-auth";
		this.error = undefined;
		this.changed();
	}

	private changed(): void {
		this.onChange?.(this);
	}

	private async dropClient(client: McpClient): Promise<void> {
		this.clearIdleTimer();
		const wasCurrent = this.client === client;
		if (wasCurrent) this.client = undefined;
		if (this.retired.has(client)) {
			// A retired client with leases still in flight is never force-closed here: dropping it
			// (e.g. an auth failure on a sibling request) must not cut the others off. It closes
			// when its last lease drains, via the same path as retireClient.
			if (!this.clientLeases.has(client)) {
				this.retired.delete(client);
				await this.closeRetired(client);
			}
			return;
		}
		if (!wasCurrent) {
			await this.trackTransportClose(client);
			return;
		}
		// Detach-to-close window: hold the barrier (published before the close starts) so a
		// concurrent `getClient()` waits here instead of opening beside the closing transport.
		const release = this.acquireCloseBarrier();
		try {
			await this.trackTransportClose(client);
		} finally {
			release();
		}
	}

	private async open(): Promise<McpClient> {
		this.state = "connecting";
		this.changed();
		const retries = "url" in this.entry.config ? CONNECT_RETRY_DELAYS_MS : [];
		for (let attempt = 0; ; attempt++) {
			this.stderrTail = undefined;
			try {
				const client = await this.connectOnce();
				// Every successful connect starts the idle countdown when lease-free — including
				// discovery-only connects that never pass through `withClient`.
				this.scheduleIdleIfFree();
				return client;
			} catch (error) {
				const delay = retries[attempt];
				if (this.closed || delay === undefined || !isTransientError(error)) {
					throw this.connectFailed(error);
				}
				await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
				if (this.closed) throw this.connectFailed(error);
			}
		}
	}

	private async connectOnce(): Promise<McpClient> {
		const client = new McpClient({
			name: "pi",
			version: VERSION,
			requestTimeoutMs: this.timeoutMs,
			roots: [{ uri: pathToFileURL(this.cwd).href, name: basename(this.cwd) }],
		});
		const log = this.log;
		if (log) client.onNotification("notifications/message", (params) => log.write(this.entry.name, params));
		// Closing the client fails its pending initialize or discovery requests and closes the transport.
		// Memoized: a second `client.close()` returns before the first finished closing the transport.
		let closing: Promise<void> | undefined;
		const closeClient = () => {
			closing ??= client.close().catch(() => undefined);
			return closing;
		};
		this.shutdown.signal.addEventListener("abort", closeClient, { once: true });
		let transport: McpTransport | undefined;
		try {
			transport = this.createTransport(this.entry, this.cwd, this.authProvider);
			await client.connect(transport);
			client.onNotification("notifications/tools/list_changed", () => {
				void this.refreshTools(client);
			});
			const stdio = transport instanceof StdioTransport ? transport : undefined;
			client.onClose(() => this.handleClientClose(client, stdio));
			// Servers without the tools capability (prompts or resources only) do not answer tools/list.
			const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
			if (this.closed) throw new Error("shut down while connecting");
			if (client.connectionState !== "connected") throw new Error("connection closed during setup");
			this.client = client;
			this.tools = tools;
			this.hasResources = client.serverCapabilities?.resources !== undefined;
			this.instructions = client.instructions?.trim() || undefined;
			this.idleEvictedFlag = false;
			this.state = "connected";
			this.error = undefined;
			this.onTools(this);
			this.changed();
			return client;
		} catch (error) {
			await closeClient();
			if (transport instanceof StdioTransport) {
				this.stderrTail = sliceTail(transport.stderr.trim(), STDERR_TAIL_CHARS) || undefined;
			}
			throw error;
		} finally {
			this.shutdown.signal.removeEventListener("abort", closeClient);
		}
	}

	private connectFailed(error: unknown): Error {
		if (this.needsSignIn(error) && !this.closed) {
			this.markNeedsAuth();
			return new Error(signInRequiredMessage(this.entry));
		}
		this.state = this.closed ? "closed" : "failed";
		this.error = this.stderrTail ? `${errorMessage(error)}\n${this.stderrTail}` : errorMessage(error);
		this.changed();
		return new Error(`MCP server "${this.entry.name}" failed to connect: ${this.error}`);
	}

	/** The transport dropped. The next call reconnects; until then the status shows why. */
	private handleClientClose(client: McpClient, stdio: StdioTransport | undefined): void {
		if (this.client !== client || this.closed) return;
		this.clearIdleTimer();
		this.client = undefined;
		this.state = "disconnected";
		const stderr = stdio ? sliceTail(stdio.stderr.trim(), STDERR_TAIL_CHARS) : undefined;
		this.error = stderr ? `Connection closed\n${stderr}` : "Connection closed";
		this.changed();
	}

	/**
	 * Refresh after `list_changed`. Chosen fence: the refresh holds a lease like a normal request
	 * (the idle timer cannot fire under it), and completion is fenced by client identity in BOTH
	 * branches — a refresh resolving or rejecting after its client was detached (eviction,
	 * reconnect, retire) must not overwrite the new generation's tools or error state.
	 */
	private async refreshTools(client: McpClient): Promise<void> {
		this.acquireLease();
		this.acquireClientLease(client);
		try {
			const tools = await client.listTools();
			if (this.client !== client || this.closed) return;
			this.tools = tools;
			this.onTools(this);
			this.changed();
		} catch (error) {
			if (this.client !== client || this.closed) return;
			this.error = `Failed to refresh tools: ${errorMessage(error)}`;
			this.changed();
		} finally {
			this.releaseClientLease(client);
			this.releaseLease();
		}
	}

	/**
	 * Resolves once no transport of this server is open, including one that was still connecting,
	 * an idle eviction still closing, and retired clients still draining.
	 */
	async close(): Promise<void> {
		this.clearIdleTimer();
		this.shutdown.abort();
		this.state = "closed";
		this.changed();
		const client = this.client;
		this.client = undefined;
		await Promise.all([
			client ? this.trackTransportClose(client) : undefined,
			this.opening?.catch(() => undefined),
			this.evicting?.catch(() => undefined),
			this.closeBarrier?.catch(() => undefined),
		]);
		// A refresh the server already answered may have rotated the refresh token; exiting before the
		// new tokens are saved would lose the grant. Settled before the drain loop so a request
		// retiring a client during this wait is still caught by the loop below.
		await this.authProvider?.settled();
		// Retired clients close only once their in-flight leases drain — never force-close under a
		// running request. In-flight requests releasing leases during shutdown may retire further
		// clients or start closes; loop until no transport, retired client, or lease remains.
		while (this.retired.size > 0 || this.pendingCloses.size > 0 || this.leases > 0 || this.clientLeases.size > 0) {
			const waits = [...this.retired].map((retired) => {
				if (this.clientLeases.has(retired)) return this.waitRetiredDrain(retired);
				this.retired.delete(retired);
				return this.closeRetired(retired);
			});
			if (this.leases > 0 || this.clientLeases.size > 0) waits.push(this.waitForLeasesDrain());
			await Promise.all([...waits, ...this.pendingCloses]);
		}
	}
}
