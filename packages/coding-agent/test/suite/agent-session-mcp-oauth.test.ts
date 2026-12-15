import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_NAME } from "../../src/config.ts";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import type { ExtensionAPI, ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { runMcpCommand } from "../../src/extensions/mcp/cli.ts";
import type { McpConnect, McpOAuthConfig, McpServerEntry } from "../../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../../src/extensions/mcp/index.ts";
import { McpOAuthCredentialStore } from "../../src/extensions/mcp/oauth.ts";
import { createDefaultTransport } from "../../src/extensions/mcp/runtime.ts";
import type { McpManagerView } from "../../src/extensions/mcp/ui.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "./harness.ts";
import { startOAuthMcpServer } from "./mcp-oauth-server.ts";

describe("AgentSession MCP OAuth", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function setup(
		browser: "follow" | "paste",
		oauth?: McpOAuthConfig,
		options?: {
			connect?: McpConnect;
			idleTimeoutSeconds?: number;
			url?: string;
			shared?: {
				server: Awaited<ReturnType<typeof startOAuthMcpServer>>;
				backend: InMemoryAuthStorageBackend;
			};
		},
	) {
		const server = options?.shared?.server ?? (await startOAuthMcpServer());
		if (!options?.shared) cleanups.push(server.close);
		const backend = options?.shared?.backend ?? new InMemoryAuthStorageBackend();
		const entry: McpServerEntry = {
			name: "issues",
			config: {
				url: options?.url ?? server.url,
				exposure: "direct",
				...(options?.connect ? { connect: options.connect } : {}),
				...(options?.idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds: options.idleTimeoutSeconds } : {}),
				...(oauth ? { oauth } : {}),
			},
			source: "test",
		};
		const notifications: string[] = [];
		const opened: URL[] = [];
		let redirectLocation: Promise<string> | undefined;
		const harness: Harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					credentials: new McpOAuthCredentialStore(backend),
					openUrl: (url) => {
						opened.push(new URL(url));
						if (browser === "follow") {
							// The browser follows the authorization redirect to the loopback callback.
							void fetch(url);
						} else {
							// The browser cannot reach the callback; the user pastes the redirect URL.
							redirectLocation = fetch(url, { redirect: "manual" }).then(
								(response) => response.headers.get("location") ?? "",
							);
						}
					},
				}),
			],
		});
		cleanups.push(() => harness.cleanup());
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				notify: (message) => notifications.push(message),
				// The paste prompt waits until sign-in completes unless the user pastes the redirect URL.
				input: (_title, _placeholder, opts) =>
					browser === "paste"
						? Promise.resolve(redirectLocation)
						: new Promise((resolve) =>
								opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true }),
							),
			}),
		});
		return { harness, server, notifications, backend, opened };
	}

	async function callWhoami(harness: Harness): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp__issues__whoami", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const before = harness.session.messages.length;
		await harness.session.prompt("who am i");
		const result = harness.session.messages
			.slice(before)
			.find((message): message is ToolResultMessage => message.role === "toolResult");
		if (!result) throw new Error("no tool result");
		return result;
	}

	it("signs in through the browser, refreshes expired tokens, and signs out", async () => {
		const { harness, server, notifications, backend } = await setup("follow");

		await harness.session.prompt("/mcp");
		// Startup problems are reported once, pointing to /mcp.
		expect(notifications).toContain("MCP servers need attention:\n  issues: needs sign-in\nRun /mcp to fix.");
		expect(notifications.at(-1)).toBe("issues: needs sign-in, run /mcp login issues (direct)");

		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(server.log).toEqual(["401 none", "register", "token code"]);
		expect(backend.withLock((current) => ({ result: current }))).toContain('"access_token": "access-1"');

		expect(getMessageText(await callWhoami(harness))).toBe("token access-1");

		// An expired access token is refreshed without user interaction.
		server.expireAccessTokens();
		expect(getMessageText(await callWhoami(harness))).toBe("token access-2");
		expect(server.log.slice(-3)).toEqual(["401 access-1", "token refresh", "call access-2"]);

		// A token past its expiry is refreshed before the request, without a 401 round trip.
		backend.withLock((current) => {
			const states = JSON.parse(current ?? "{}") as Record<string, { tokensExpireAt?: number }>;
			for (const state of Object.values(states)) state.tokensExpireAt = Date.now() - 1_000;
			return { result: undefined, next: JSON.stringify(states) };
		});
		expect(getMessageText(await callWhoami(harness))).toBe("token access-3");
		expect(server.log.slice(-2)).toEqual(["token refresh", "call access-3"]);

		await harness.session.prompt("/mcp logout issues");
		expect(notifications.at(-1)).toBe('Signed out of MCP server "issues".');
		const result = await callWhoami(harness);
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toBe('MCP server "issues" requires sign-in. Run /mcp to sign in.');
	});

	it("accepts a pasted redirect URL when the browser cannot reach the callback", async () => {
		const { harness, server, notifications } = await setup("paste");

		await harness.session.prompt("/mcp login");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(getMessageText(await callWhoami(harness))).toBe(`token access-1`);
		expect(server.log).toContain("token code");
	});

	/** Emit session_shutdown like quitting does; resolves to how long the handlers took. */
	async function shutdown(harness: Harness): Promise<number> {
		const start = Date.now();
		await emitSessionShutdownEvent(harness.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
		return Date.now() - start;
	}

	// #10565
	for (const path of ["/.well-known/oauth-authorization-server", "/token"]) {
		it(`cancels a sign-in waiting on ${path} when the session shuts down`, async () => {
			const { harness, server, notifications } = await setup("follow");
			server.stall.add(path);
			const login = harness.session.prompt("/mcp login issues");
			await vi.waitFor(() => expect(server.stalled).toHaveLength(1), { timeout: 5_000 });

			// Shutdown waits for the sign-in to clean up, which aborting makes immediate.
			expect(await shutdown(harness)).toBeLessThan(2_000);
			await login;
			// The request is aborted instead of left open, and the ended session reports nothing.
			await vi.waitFor(() => expect(server.stalled[0]?.request.socket.destroyed).toBe(true));
			expect(notifications.filter((message) => message.startsWith("Sign-in"))).toEqual([]);
		});
	}

	// #10565
	it("closes the session without refreshing an expiring token", async () => {
		const { harness, server, notifications, backend } = await setup("follow");
		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		// Still accepted, but close enough to expiry that the next request would refresh it first.
		backend.withLock((current) => {
			const states = JSON.parse(current ?? "{}") as Record<string, { tokensExpireAt?: number }>;
			for (const state of Object.values(states)) state.tokensExpireAt = Date.now() + 10_000;
			return { result: undefined, next: JSON.stringify(states) };
		});
		server.stall.add("/token");

		expect(await shutdown(harness)).toBeLessThan(2_000);
		expect(server.stalled).toEqual([]);
		expect(server.deletes).toEqual(["access-1"]);
	});

	async function freePort(): Promise<number> {
		return new Promise<number>((resolve) => {
			const probe = createServer().listen(0, "127.0.0.1", () => {
				const address = probe.address() as AddressInfo;
				probe.close(() => resolve(address.port));
			});
		});
	}

	it("uses the configured callback URL and scope", async () => {
		const callbackUrl = `http://localhost:${await freePort()}/callback`;
		const { harness, notifications, opened } = await setup("follow", { callbackUrl, scope: "issues:read" });

		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(opened[0].searchParams.get("redirect_uri")).toBe(callbackUrl);
		expect(opened[0].searchParams.get("scope")).toBe("issues:read");
		expect(getMessageText(await callWhoami(harness))).toBe("token access-1");
	});

	// #10226
	it("registers with the configured client name", async () => {
		const { harness, server, notifications } = await setup("follow", { clientName: "Claude Code" });
		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(server.registrations.map((metadata) => metadata.client_name)).toEqual(["Claude Code"]);

		const fallback = await setup("follow");
		await fallback.harness.session.prompt("/mcp login issues");
		// Li renames APP_NAME, so the dynamic registration default must follow the running app, not a hardcoded "pi".
		expect(fallback.server.registrations.map((metadata) => metadata.client_name)).toEqual([APP_NAME]);
		// OpenID Connect servers reject the loopback redirect URI of a `web` client (#10493).
		expect(fallback.server.registrations.map((metadata) => metadata.application_type)).toEqual(["native"]);
	});

	it("adds the listening port to a callback URL without one", async () => {
		const { harness, notifications, opened } = await setup("follow", { callbackUrl: "http://127.0.0.1/oauth/done" });
		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(opened[0].searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/done$/);

		const port = await freePort();
		const fixed = await setup("follow", { callbackUrl: "http://127.0.0.1/oauth/done", callbackPort: port });
		await fixed.harness.session.prompt("/mcp login issues");
		expect(fixed.opened[0].searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/oauth/done`);
	});

	it("gives up on pi mcp login after --timeout, also while the authorization server hangs", async () => {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-login-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { issues: { url: server.url } } }));
		const login = async () => {
			const output: string[] = [];
			const exitCode = await runMcpCommand(["login", "issues", "--timeout", "0.5"], {
				cwd: agentDir,
				agentDir,
				credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
				// The user never approves in the browser.
				openUrl: () => {},
				log: (line) => output.push(line),
				error: (line) => output.push(line),
			});
			return { exitCode, output };
		};

		const unapproved = await login();
		expect(unapproved.exitCode).toBe(1);
		expect(unapproved.output.at(-1)).toContain("was cancelled or not completed within");

		// #10565
		server.stall.add("/.well-known/oauth-authorization-server");
		const stalled = await login();
		expect(stalled.exitCode).toBe(1);
		expect(stalled.output.at(-1)).toContain("was cancelled or not completed within");
	});

	it("uses credentials from pi mcp login on the next turn", async () => {
		const { harness, server, backend } = await setup("follow");
		const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-login-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { issues: { url: server.url } } }));

		// The agent runs `pi mcp login issues` through bash; the user approves in the browser.
		const output: string[] = [];
		const exitCode = await runMcpCommand(["login", "issues"], {
			cwd: agentDir,
			agentDir,
			credentials: new McpOAuthCredentialStore(backend),
			openUrl: (url) => void fetch(url),
			log: (line) => output.push(line),
			error: (line) => output.push(line),
		});
		expect(exitCode).toBe(0);
		expect(output.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');

		// The session still waits for a sign-in, and reconnects when the next turn starts.
		expect(getMessageText(await callWhoami(harness))).toBe("token access-1");
	});

	it("signs in a lazy server that never connected, through the first 401 challenge", async () => {
		const { harness, server, notifications } = await setup("follow", undefined, { connect: "lazy" });

		await harness.session.prompt("/mcp login issues");

		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(server.log).toEqual(["401 none", "register", "token code"]);
		expect(getMessageText(await callWhoami(harness))).toBe("token access-1");
	});

	it("stops sign-in on a transport failure without storing credentials", async () => {
		const { harness, server, notifications, backend } = await setup("follow", undefined, {
			connect: "lazy",
			url: "http://127.0.0.1:1/mcp",
		});

		await harness.session.prompt("/mcp login issues");

		expect(notifications.at(-1)).toContain("Sign-in failed:");
		expect(server.log).toEqual([]);
		const stored = backend.withLock((current) => ({ result: current }));
		expect(stored ?? "").not.toContain("access_token");
	});

	it("signs out a never-connected server by deleting its credentials without connecting", async () => {
		const first = await setup("follow", undefined, { connect: "lazy" });
		await first.harness.session.prompt("/mcp login issues");
		expect(first.notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');

		// A fresh session over the same server and credential store: nothing has connected yet.
		const second = await setup("follow", undefined, {
			connect: "lazy",
			shared: { server: first.server, backend: first.backend },
		});
		const logLines = second.server.log.length;
		await second.harness.session.prompt("/mcp logout issues");

		expect(second.notifications.at(-1)).toBe('Signed out of MCP server "issues".');
		expect(second.server.log).toHaveLength(logLines);
		const result = await callWhoami(second.harness);
		expect(result.isError).toBe(true);
	});

	it("cancels a gated login attempt without touching the replacement generation", async () => {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const backend = new InMemoryAuthStorageBackend();
		const notifications: string[] = [];
		let api: ExtensionAPI | undefined;
		const transports: string[] = [];
		let starts = 0;
		let activeNow = 0;
		let maxActiveNow = 0;
		let releaseStart!: () => void;
		const startGate = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});
		let markEnteredStart!: () => void;
		const enteredStart = new Promise<void>((resolve) => {
			markEnteredStart = resolve;
		});
		const entry: McpServerEntry = {
			name: "issues",
			config: { url: server.url, exposure: "direct", connect: "lazy" },
			source: "test",
		};
		const harness: Harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				(pi) => {
					api = pi;
				},
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					credentials: new McpOAuthCredentialStore(backend),
					openUrl: () => {},
					createTransport: (transportEntry, cwd, authProvider) => {
						transports.push(transportEntry.name);
						activeNow++;
						maxActiveNow = Math.max(maxActiveNow, activeNow);
						const transport = createDefaultTransport(transportEntry, cwd, authProvider);
						const originalStart = transport.start.bind(transport);
						const originalClose = transport.close.bind(transport);
						transport.start = async () => {
							starts++;
							markEnteredStart();
							if (starts === 1) await startGate;
							return originalStart();
						};
						transport.close = async () => {
							try {
								await originalClose();
							} finally {
								activeNow--;
							}
						};
						return transport;
					},
				}),
			],
		});
		cleanups.push(() => harness.cleanup());
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		if (!api) throw new Error("No extension API");

		// Login A starts its owned attempt and parks inside the gated transport start, at the
		// extension-context level (no prompt loop involved in the replacement/cancel below).
		const login = harness.session.prompt("/mcp login issues");
		void login.catch(() => undefined);
		await enteredStart;
		api.registerMcpServer("issues", { url: server.url, exposure: "direct", connect: "eager" });
		const shuttingDown = emitSessionShutdownEvent(harness.session.extensionRunner, {
			type: "session_shutdown",
			reason: "quit",
		});
		releaseStart();
		await shuttingDown;
		await login.catch(() => undefined);

		// Only login's first transport was ever created or started; the replacement generation
		// never opened one, nothing overlapped, and no credential was stored.
		expect(transports).toEqual(["issues"]);
		expect(starts).toBe(1);
		expect(maxActiveNow).toBeLessThanOrEqual(1);
		expect(server.log).toEqual([]);
		expect(backend.withLock((current) => ({ result: current })) ?? "").not.toContain("access_token");
		expect(notifications.filter((message) => message.startsWith("Sign-in"))).toEqual([]);
	});

	it("signs out an idle server without reconnecting it", async () => {
		const { harness, server, notifications } = await setup("follow", undefined, {
			connect: "eager",
			idleTimeoutSeconds: 2,
		});
		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');

		// Plain status reports idle once the timer evicts the signed-in connection; polling the
		// status never reconnects it.
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline && !notifications.at(-1)?.includes("issues: idle")) {
			await harness.session.prompt("/mcp");
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		expect(notifications.at(-1)).toContain("issues: idle");
		const logBeforeLogout = [...server.log];

		// Sign-out while idle goes through the idle-disconnect path: credentials are deleted and the
		// server lands in needs-auth without any reconnect attempt.
		await harness.session.prompt("/mcp logout issues");
		expect(notifications.at(-1)).toBe('Signed out of MCP server "issues".');
		expect(server.log).toEqual(logBeforeLogout);
		await harness.session.prompt("/mcp");
		expect(notifications.at(-1)).toBe("issues: needs sign-in, run /mcp login issues (direct)");
		expect(server.log).toEqual(logBeforeLogout);

		// Signing in again mints a fresh connection instead of reopening the idle-evicted object.
		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(getMessageText(await callWhoami(harness))).toBe("token access-2");
	});

	it("does not let a cancelled sign-in close a connection a concurrent retry is using", async () => {
		initTheme("dark");
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const backend = new InMemoryAuthStorageBackend();
		const notifications: string[] = [];
		// The manager view is captured per showMcpManager call so the test can press Esc on the
		// sign-in screen, which aborts that sign-in's cancel signal (the TUI login path).
		const views: McpManagerView[] = [];
		const fakeTui = { requestRender: () => {} } as unknown as TUI;
		let starts = 0;
		let created = 0;
		let activeNow = 0;
		let maxActiveNow = 0;
		const closes: number[] = [];
		let releaseRetryStart!: () => void;
		const retryStartGate = new Promise<void>((resolve) => {
			releaseRetryStart = resolve;
		});
		let markEnteredRetryStart!: () => void;
		const enteredRetryStart = new Promise<void>((resolve) => {
			markEnteredRetryStart = resolve;
		});
		const entry: McpServerEntry = {
			name: "issues",
			config: { url: server.url, exposure: "direct", connect: "lazy" },
			source: "test",
		};
		const harness: Harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					credentials: new McpOAuthCredentialStore(backend),
					openUrl: (url) => {
						void fetch(url).catch(() => undefined);
					},
					createTransport: (transportEntry, cwd, authProvider) => {
						const index = created++;
						activeNow++;
						maxActiveNow = Math.max(maxActiveNow, activeNow);
						const transport = createDefaultTransport(transportEntry, cwd, authProvider);
						const originalStart = transport.start.bind(transport);
						const originalClose = transport.close.bind(transport);
						transport.start = async () => {
							starts++;
							if (starts === 3) {
								markEnteredRetryStart();
								await retryStartGate;
							}
							return originalStart();
						};
						transport.close = async () => {
							closes.push(index);
							try {
								await originalClose();
							} finally {
								activeNow--;
							}
						};
						return transport;
					},
				}),
			],
		});
		cleanups.push(() => harness.cleanup());
		cleanups.push(() => releaseRetryStart());
		const custom = (async (
			factory: (
				tui: TUI,
				uiTheme: typeof theme,
				keybindings: KeybindingsManager,
				done: () => void,
			) => McpManagerView,
		) => {
			let finish!: () => void;
			const finished = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const view = factory(fakeTui, theme, new KeybindingsManager(), () => finish());
			views.push(view);
			await finished;
			return undefined;
		}) as ExtensionUIContext["custom"];
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message), custom }),
		});

		// First sign-in completes (initial connect plus the post-sign-in reconnect).
		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(starts).toBe(2);
		expect(views).toHaveLength(1);

		// A reconnect retry starts and parks inside transport #3's gated start (login used #1 and #2). The retry bumps the
		// server generation and owns server.retry/server.ready, so the sign-in below joins this
		// attempt instead of owning it.
		const retrying = harness.session.prompt("/mcp reconnect issues");
		void retrying.catch(() => undefined);
		await enteredRetryStart;

		// A second sign-in joins the retry's in-flight attempt (attempt, generation and connection
		// identity all still match), then the user cancels it with Esc on the sign-in screen.
		const signingIn = harness.session.prompt("/mcp login issues");
		void signingIn.catch(() => undefined);
		await vi.waitFor(() => expect(views).toHaveLength(2), { timeout: 5_000 });
		expect(stripAnsi(views[1].render(80).join("\n"))).toContain("Contacting the authorization server");
		views[1].handleInput("\x1b");
		await signingIn;

		// The cancellation is reported, but the retry's transport was not discarded: the first
		// transport was closed by the initial connect's cleanup and the second by the retry
		// dropping its old client; the retry's transport is still the single active transport,
		// and no new token was issued.
		expect(notifications).toContain("Sign-in cancelled.");
		expect(closes).toEqual([0, 1]);
		expect(activeNow).toBe(1);
		expect(maxActiveNow).toBe(1);
		expect(server.log.filter((line) => line === "token code")).toHaveLength(1);

		// The retry completes on its own transport and the connection serves calls with the
		// previously stored credential.
		releaseRetryStart();
		await retrying;
		expect(notifications.at(-1)).toContain('Reconnected to MCP server "issues" (connected');
		expect(starts).toBe(3);
		expect(closes).toEqual([0, 1]);
		expect(getMessageText(await callWhoami(harness))).toBe("token access-1");
	});

	it("completes a sign-in held at the prompt across an idle eviction on a fresh connection object", async () => {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const backend = new InMemoryAuthStorageBackend();
		const notifications: string[] = [];
		let created = 0;
		let starts = 0;
		let activeNow = 0;
		let maxActiveNow = 0;
		const closes: number[] = [];
		// The eviction's transport close is held open so the sign-in prompt is provably released
		// while the eviction is still in flight (trace A), not merely after it.
		let releaseEvictClose!: () => void;
		const evictCloseGate = new Promise<void>((resolve) => {
			releaseEvictClose = resolve;
		});
		let markEnteredEvictClose!: () => void;
		const enteredEvictClose = new Promise<void>((resolve) => {
			markEnteredEvictClose = resolve;
		});
		// The second sign-in's redirect prompt parks on this gate until the test releases it.
		let releasePrompt!: () => void;
		const promptGate = new Promise<void>((resolve) => {
			releasePrompt = resolve;
		});
		let markPromptEntered!: () => void;
		const promptEntered = new Promise<void>((resolve) => {
			markPromptEntered = resolve;
		});
		let inputCalls = 0;
		let redirectLocation: Promise<string> = Promise.resolve("");
		const entry: McpServerEntry = {
			name: "issues",
			config: { url: server.url, exposure: "direct", connect: "eager", idleTimeoutSeconds: 5 },
			source: "test",
		};
		const harness: Harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					credentials: new McpOAuthCredentialStore(backend),
					openUrl: (url) => {
						redirectLocation = fetch(url, { redirect: "manual" }).then(
							(response) => response.headers.get("location") ?? "",
						);
					},
					createTransport: (transportEntry, cwd, authProvider) => {
						const index = created++;
						activeNow++;
						maxActiveNow = Math.max(maxActiveNow, activeNow);
						const transport = createDefaultTransport(transportEntry, cwd, authProvider);
						const originalStart = transport.start.bind(transport);
						const originalClose = transport.close.bind(transport);
						transport.start = async () => {
							starts++;
							return originalStart();
						};
						let closeCounted = false;
						transport.close = async () => {
							const firstClose = !closeCounted;
							closeCounted = true;
							if (firstClose) closes.push(index);
							try {
								// Transport #2 is the signed-in connection the idle timer evicts.
								if (firstClose && index === 1) {
									markEnteredEvictClose();
									await evictCloseGate;
								}
								await originalClose();
							} finally {
								if (firstClose) activeNow--;
							}
						};
						return transport;
					},
				}),
			],
		});
		cleanups.push(() => harness.cleanup());
		// Release both gates on the failure path too, or shutdown deadlocks behind them.
		cleanups.push(() => {
			releasePrompt();
			releaseEvictClose();
		});
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({
				notify: (message) => notifications.push(message),
				input: async (_title, _placeholder, _opts) => {
					inputCalls++;
					if (inputCalls === 2) {
						markPromptEntered();
						await promptGate;
					}
					return redirectLocation;
				},
			}),
		});

		// First sign-in completes; its post-login reconnect is transport #2, now idle-armed.
		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		expect(created).toBe(2);
		expect(getMessageText(await callWhoami(harness))).toBe("token access-1");

		// Credentials are revoked, so the next sign-in must go through the browser prompt again.
		backend.withLock(() => ({ result: undefined, next: "{}" }));

		// The second sign-in parks at the redirect prompt. Meanwhile the idle timer evicts the
		// signed-in connection: state lands on idle/idleEvicted and its transport close is gated.
		let loginSettled = false;
		const signingIn = harness.session.prompt("/mcp login issues");
		void signingIn.then(
			() => {
				loginSettled = true;
			},
			() => {
				loginSettled = true;
			},
		);
		await promptEntered;
		await enteredEvictClose;
		expect(loginSettled).toBe(false);
		expect(created).toBe(2);

		// Release the prompt while the eviction close is still gated: the OAuth code exchange
		// completes, and completion must wait out the eviction, then mint a fresh connection
		// object instead of reopening the idle-evicted one.
		releasePrompt();
		await vi.waitFor(() => expect(server.log.filter((line) => line === "token code")).toHaveLength(2), {
			timeout: 5_000,
		});
		expect(created).toBe(2);
		releaseEvictClose();
		await signingIn;

		expect(notifications.filter((m) => m === 'Signed in to MCP server "issues" (1 tools).')).toHaveLength(2);
		expect(created).toBe(3);
		expect(starts).toBe(3);
		expect(closes).toEqual([0, 1]);
		expect(maxActiveNow).toBe(1);
		expect(getMessageText(await callWhoami(harness))).toBe("token access-2");
	});

	it("reports not-started, connected and idle rows in plain status", async () => {
		const { harness, server, notifications } = await setup("follow", undefined, {
			connect: "lazy",
			idleTimeoutSeconds: 2,
		});

		// Plain status never connects the lazy server.
		await harness.session.prompt("/mcp");
		expect(notifications.at(-1)).toContain("issues: not started (direct)");
		expect(server.log).toEqual([]);

		await harness.session.prompt("/mcp login issues");
		expect(notifications.at(-1)).toBe('Signed in to MCP server "issues" (1 tools).');
		await harness.session.prompt("/mcp");
		expect(notifications.at(-1)).toContain("issues: connected, 1 tools (direct)");

		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline && !notifications.at(-1)?.includes("issues: idle")) {
			await harness.session.prompt("/mcp");
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		expect(notifications.at(-1)).toContain("issues: idle, reconnects on next call, 1 tools (direct)");
	});

	it("gates login/logout eligibility by config OAuth predicate, with a disabled-server logout path", async () => {
		const server = await startOAuthMcpServer();
		cleanups.push(server.close);
		const backend = new InMemoryAuthStorageBackend();
		const transports: string[] = [];
		async function createSession(entries: McpServerEntry[]) {
			const notifications: string[] = [];
			const harness: Harness = await createHarness({
				initialActiveToolNames: [],
				extensionFactories: [
					createMcpExtension({
						loadConfig: () => ({ servers: entries, errors: [] }),
						credentials: new McpOAuthCredentialStore(backend),
						openUrl: (url) => {
							void fetch(url).catch(() => undefined);
						},
						createTransport: (transportEntry, cwd, authProvider) => {
							transports.push(transportEntry.name);
							return createDefaultTransport(transportEntry, cwd, authProvider);
						},
					}),
				],
			});
			cleanups.push(() => harness.cleanup());
			await harness.session.bindExtensions({
				uiContext: createTestUiContext({
					notify: (message) => notifications.push(message),
					// The browser follows the authorization redirect to the loopback callback; park
					// here until the flow aborts this prompt on completion.
					input: (_title, _placeholder, opts) =>
						new Promise((resolve) =>
							opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true }),
						),
				}),
			});
			return { harness, notifications };
		}
		const oauthEntry = (name: string, enabled = true): McpServerEntry => ({
			name,
			config: { url: server.url, exposure: "direct", connect: "lazy", enabled },
			source: "test",
		});

		// Seed a credential under the disabled server's name+URL in a first session.
		const first = await createSession([oauthEntry("omega-disabled-oauth")]);
		await first.harness.session.prompt("/mcp login omega-disabled-oauth");
		expect(first.notifications.at(-1)).toBe('Signed in to MCP server "omega-disabled-oauth" (1 tools).');
		expect(backend.withLock((current) => ({ result: current })) ?? "").toContain("access_token");
		transports.length = 0;
		const logBefore = [...server.log];

		// Config order is deliberately not alphabetical: plain status keeps it verbatim.
		const second = await createSession([
			oauthEntry("zeta-oauth"),
			{
				name: "alpha-header",
				config: {
					url: "http://127.0.0.1:1/mcp",
					headers: { Authorization: "Bearer x" },
					exposure: "direct",
					connect: "lazy",
				},
				source: "test",
			},
			{
				name: "mid-provider",
				config: {
					url: "http://127.0.0.1:1/mcp",
					auth: { provider: "radius" },
					exposure: "direct",
					connect: "lazy",
				},
				source: "test",
			},
			oauthEntry("omega-disabled-oauth", false),
		]);
		await second.harness.session.prompt("/mcp");
		const statusLines = (second.notifications.at(-1) ?? "").split("\n");
		expect(statusLines.map((line) => line.split(":")[0])).toEqual([
			"zeta-oauth",
			"alpha-header",
			"mid-provider",
			"omega-disabled-oauth",
		]);
		expect(statusLines[0]).toContain(": not started (direct)");
		expect(statusLines[1]).toContain(": not started (direct)");
		expect(statusLines[2]).toContain(": not started (direct)");
		expect(statusLines[3]).toContain(": disabled (direct)");
		expect(transports).toEqual([]);

		// Header-auth and provider-auth servers are not OAuth: login and logout are refused by
		// eligibility before any connection is attempted.
		for (const name of ["alpha-header", "mid-provider"]) {
			await second.harness.session.prompt(`/mcp login ${name}`);
			expect(second.notifications.at(-1)).toBe(
				"No enabled MCP server uses OAuth. Only HTTP servers without an Authorization header do.",
			);
		}
		for (const name of ["alpha-header", "mid-provider"]) {
			await second.harness.session.prompt(`/mcp logout ${name}`);
			expect(second.notifications.at(-1)).toBe(
				"No MCP server uses OAuth. Only HTTP servers without an Authorization header do.",
			);
		}
		expect(transports).toEqual([]);
		expect(server.log).toEqual(logBefore);

		// A disabled OAuth server cannot log in, but logout has its own path: it deletes the
		// stored credential without connecting.
		await second.harness.session.prompt("/mcp login omega-disabled-oauth");
		expect(second.notifications.at(-1)).toBe(
			"No enabled MCP server uses OAuth. Only HTTP servers without an Authorization header do.",
		);
		await second.harness.session.prompt("/mcp logout omega-disabled-oauth");
		expect(second.notifications.at(-1)).toBe('Signed out of MCP server "omega-disabled-oauth".');
		expect(backend.withLock((current) => ({ result: current })) ?? "").not.toContain("access_token");
		expect(transports).toEqual([]);
		expect(server.log).toEqual(logBefore);

		// The genuine OAuth server is eligible and signs in.
		await second.harness.session.prompt("/mcp login zeta-oauth");
		expect(second.notifications.at(-1)).toBe('Signed in to MCP server "zeta-oauth" (1 tools).');
		expect(transports).toEqual(["zeta-oauth", "zeta-oauth"]);
	});
});
