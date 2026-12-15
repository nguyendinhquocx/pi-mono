import { type JsonRpcRequest, LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { McpServerEntry } from "../src/extensions/mcp/config.ts";
import { createMcpExtension } from "../src/extensions/mcp/index.ts";
import { McpOAuthCredentialStore } from "../src/extensions/mcp/oauth.ts";
import { createDefaultTransport } from "../src/extensions/mcp/runtime.ts";
import { McpManagerView, type McpMenu } from "../src/extensions/mcp/ui.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";
import { startOAuthMcpServer } from "./suite/mcp-oauth-server.ts";

const ESCAPE = "\x1b";
const tui = { requestRender: vi.fn() } as unknown as TUI;

function rendered(view: McpManagerView): string {
	return stripAnsi(view.render(80).join("\n"));
}

describe("MCP manager status screen", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	// #10565
	test("cancels the running operation with the cancel key", () => {
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		const onCancel = vi.fn();
		view.status("Sign in to issues", "Contacting the authorization server…", onCancel);
		expect(rendered(view)).toContain("cancel");
		view.handleInput(ESCAPE);
		expect(onCancel).toHaveBeenCalledOnce();
	});

	test("ignores the cancel key for operations that cannot be cancelled", () => {
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		view.status("Sign in to issues", "Connecting…");
		expect(rendered(view)).not.toContain("cancel");
		view.handleInput(ESCAPE);
	});
});

/** Minimal MCP server over an in-memory transport with a single tool. */
function createFakeTransport() {
	const pair = createInMemoryTransportPair();
	const tools = [{ name: "search", description: "Search.", inputSchema: { type: "object", properties: {} } }];
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		const result =
			request.method === "initialize"
				? {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: {} },
						serverInfo: { name: "fake", version: "1.0.0" },
					}
				: request.method === "tools/list"
					? { tools }
					: { content: [{ type: "text", text: "ok" }] };
		queueMicrotask(() => void pair.server.send({ jsonrpc: "2.0", id: request.id, result }));
	});
	void pair.server.start();
	return pair.client;
}

describe("MCP manager menu", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	// #7629
	test("captures fullscreen viewport keys only while a menu list is shown", async () => {
		const view = new McpManagerView(tui, theme, new KeybindingsManager());
		const items = Array.from({ length: 20 }, (_, index) => ({ value: `server-${index}`, label: `server-${index}` }));
		const result = view.menu(() => ({ title: "MCP servers", items, confirmLabel: "open", cancelLabel: "close" }));
		expect(view.capturesViewportInput).toBe(true);

		view.handleInput("\x1b[6~"); // PageDown
		view.handleInput("\r");
		await expect(result).resolves.toBe("server-12");

		view.status("Sign in to issues", "Connecting…");
		expect(view.capturesViewportInput).toBe(false);
	});
});

describe("MCP manager menu rows", () => {
	const cleanups: (() => Promise<void> | void)[] = [];
	let originalMenu: McpManagerView["menu"] | undefined;

	afterEach(async () => {
		if (originalMenu) McpManagerView.prototype.menu = originalMenu;
		originalMenu = undefined;
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	// Drives the real `/mcp` manager through the harness in TUI mode: the view is captured from
	// ui.custom, snapshots of every menu build are recorded by wrapping McpManagerView.menu, and
	// selection is driven with the same key sequences a terminal sends.
	test("orders servers by attention and shows config-based OAuth rows per state and config", async () => {
		const oauthServer = await startOAuthMcpServer();
		cleanups.push(oauthServer.close);
		const fakeNames = new Set(["delta-connected", "epsilon-idle", "theta-header-connected"]);
		const entry = (name: string, config: McpServerEntry["config"]): McpServerEntry => ({
			name,
			config,
			source: "test",
		});
		// Config order is deliberately scrambled against the attention ordering.
		const entries: McpServerEntry[] = [
			entry("zeta-oauth", { url: oauthServer.url, exposure: "direct", connect: "lazy" }),
			entry("alpha-header", {
				url: "http://unused.invalid",
				headers: { Authorization: "Bearer x" },
				exposure: "direct",
				connect: "lazy",
			}),
			entry("mid-provider", {
				url: "http://unused.invalid",
				auth: { provider: "radius" },
				exposure: "direct",
				connect: "lazy",
			}),
			entry("beta-needsauth", { url: oauthServer.url, exposure: "direct", connect: "eager" }),
			entry("beta-zneedsauth", { url: oauthServer.url, exposure: "direct", connect: "eager" }),
			entry("gamma-failed", { url: "http://127.0.0.1:1/mcp", exposure: "direct", connect: "eager" }),
			entry("delta-connected", { url: "http://unused.invalid", exposure: "direct", connect: "eager" }),
			entry("theta-header-connected", {
				url: "http://unused.invalid",
				headers: { Authorization: "Bearer x" },
				exposure: "direct",
				connect: "eager",
			}),
			entry("epsilon-idle", {
				url: "http://unused.invalid",
				exposure: "direct",
				connect: "eager",
				idleTimeoutSeconds: 2,
			}),
			entry("iota-stdio", { command: "unused", exposure: "codemode", connect: "lazy" }),
			entry("kappa-lower", {
				url: "http://unused.invalid",
				headers: { authorization: "Bearer x" },
				exposure: "direct",
				connect: "lazy",
			}),
			entry("lambda-apikey", {
				url: "http://unused.invalid",
				headers: { "X-Api-Key": "x" },
				exposure: "direct",
				connect: "lazy",
			}),
			entry("omega-disabled", { url: oauthServer.url, exposure: "direct", connect: "lazy", enabled: false }),
		];
		const menus: McpMenu[] = [];
		originalMenu = McpManagerView.prototype.menu;
		const origin = originalMenu;
		McpManagerView.prototype.menu = function (this: McpManagerView, build, subscribe) {
			// Record inside the wrapped build so subscription rebuilds are captured too, not only
			// the menu() call itself.
			const recording = () => {
				const menu = build();
				menus.push(menu);
				return menu;
			};
			return origin.call(this, recording, subscribe);
		};
		const views: McpManagerView[] = [];
		const fakeTui = { requestRender: () => {} } as unknown as TUI;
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
			views.push(factory(fakeTui, theme, new KeybindingsManager(), () => finish()));
			await finished;
			return undefined;
		}) as ExtensionUIContext["custom"];
		const harness: Harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createMcpExtension({
					loadConfig: () => ({ servers: entries, errors: [] }),
					credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
					createTransport: (transportEntry, cwd, authProvider) =>
						fakeNames.has(transportEntry.name)
							? createFakeTransport()
							: createDefaultTransport(transportEntry, cwd, authProvider),
				}),
			],
		});
		cleanups.push(() => harness.cleanup());
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: createTestUiContext({ custom }),
		});

		const lastServersMenu = () => [...menus].reverse().find((menu) => menu.title === "MCP servers");
		const serverMenuFor = (name: string) => [...menus].reverse().find((menu) => menu.title === `MCP server ${name}`);
		const descriptionOf = (menu: McpMenu, name: string) =>
			menu.items.find((item) => item.value === name)?.description ?? "";

		const prompting = harness.session.prompt("/mcp");
		void prompting.catch(() => undefined);
		await vi.waitFor(() => expect(views).toHaveLength(1), { timeout: 10_000 });
		const view = views[0];
		// Wait until every eager server has landed in its settled state (epsilon has idled out).
		await vi.waitFor(
			() => {
				const menu = lastServersMenu();
				expect(menu).toBeDefined();
				expect(descriptionOf(menu!, "beta-needsauth")).toContain("needs sign-in");
				expect(descriptionOf(menu!, "beta-zneedsauth")).toContain("needs sign-in");
				expect(descriptionOf(menu!, "gamma-failed")).toContain("failed:");
				expect(descriptionOf(menu!, "delta-connected")).toContain("connected");
				expect(descriptionOf(menu!, "epsilon-idle")).toContain("idle");
			},
			{ timeout: 15_000 },
		);

		// Attention ordering: needs-auth, failed, then healthy/not-started/idle by name, disabled last.
		const serversMenu = lastServersMenu()!;
		expect(serversMenu.items.map((item) => item.value)).toEqual([
			"beta-needsauth",
			"beta-zneedsauth",
			"gamma-failed",
			"alpha-header",
			"delta-connected",
			"epsilon-idle",
			"iota-stdio",
			"kappa-lower",
			"lambda-apikey",
			"mid-provider",
			"theta-header-connected",
			"zeta-oauth",
			"omega-disabled",
		]);
		expect(descriptionOf(serversMenu, "alpha-header")).toContain("not started");
		expect(descriptionOf(serversMenu, "delta-connected")).toContain("connected · 1 tool");
		expect(descriptionOf(serversMenu, "epsilon-idle")).toContain("idle · 1 tool");
		expect(descriptionOf(serversMenu, "omega-disabled")).toContain("disabled");

		async function openServerMenu(name: string): Promise<McpMenu> {
			const menu = lastServersMenu()!;
			// Down-key navigation below assumes a fresh menu() starts at index 0 (the highest
			// attention server); fail loudly here instead of timing out if that ever changes.
			expect(menu.items[0]?.value).toBe("beta-needsauth");
			const index = menu.items.findIndex((item) => item.value === name);
			expect(index).toBeGreaterThanOrEqual(0);
			for (let i = 0; i < index; i++) view.handleInput("\x1b[B");
			view.handleInput("\r");
			await vi.waitFor(() => expect(serverMenuFor(name)).toBeDefined(), { timeout: 10_000 });
			return serverMenuFor(name)!;
		}
		async function backToServers(): Promise<void> {
			const before = menus.filter((menu) => menu.title === "MCP servers").length;
			view.handleInput(ESCAPE);
			await vi.waitFor(
				() => expect(menus.filter((menu) => menu.title === "MCP servers").length).toBeGreaterThan(before),
				{ timeout: 10_000 },
			);
		}
		const labelsOf = (menu: McpMenu) => menu.items.map((item) => item.label);

		// Not-started OAuth server: sign-in/out are config-based, offered before any connection.
		let menu = await openServerMenu("zeta-oauth");
		expect(labelsOf(menu)).toEqual(["Sign in", "Connect", "Tools", "Sign out", "Exposure", "Disable"]);
		expect(menu.items.find((item) => item.value === "tools")?.description).toBe("connects, then lists tools");
		expect(menu.details).toContain("State: not started");
		await backToServers();

		// A non-Authorization header does not affect OAuth eligibility.
		menu = await openServerMenu("lambda-apikey");
		expect(labelsOf(menu)).toEqual(["Sign in", "Connect", "Tools", "Sign out", "Exposure", "Disable"]);
		await backToServers();

		// Header-auth (any casing), provider-auth and stdio are not MCP OAuth: no sign-in/out rows.
		for (const name of ["alpha-header", "mid-provider", "kappa-lower", "iota-stdio"]) {
			menu = await openServerMenu(name);
			expect(labelsOf(menu)).toEqual(["Connect", "Tools", "Exposure", "Disable"]);
			await backToServers();
		}

		// Needs-auth (eager OAuth server that answered 401): sign-in first, no Tools row. Two
		// servers lock the rank-0 alphabetical tie-break asserted in the ordering above.
		for (const name of ["beta-needsauth", "beta-zneedsauth"]) {
			menu = await openServerMenu(name);
			expect(labelsOf(menu)).toEqual(["Sign in", "Reconnect", "Sign out", "Exposure", "Disable"]);
			expect(menu.details).toContain("State: needs sign-in");
			await backToServers();
		}

		// Failed transport: sign-in (config is OAuth-shaped) and reconnect, still no Tools.
		menu = await openServerMenu("gamma-failed");
		expect(labelsOf(menu)).toEqual(["Sign in", "Reconnect", "Sign out", "Exposure", "Disable"]);
		await backToServers();

		// Connected: Tools and Reconnect, no Sign in and no Connect.
		menu = await openServerMenu("delta-connected");
		expect(labelsOf(menu)).toEqual(["Tools", "Reconnect", "Sign out", "Exposure", "Disable"]);
		expect(menu.items.find((item) => item.value === "tools")?.description).toBe("1 offered");
		await backToServers();

		// Connected but header-auth: no Sign out either (the predicate is config-based in
		// every state, not just not-started).
		menu = await openServerMenu("theta-header-connected");
		expect(labelsOf(menu)).toEqual(["Tools", "Reconnect", "Exposure", "Disable"]);
		await backToServers();

		// Idle-evicted: sign-in and Connect return, Tools connects first.
		menu = await openServerMenu("epsilon-idle");
		expect(labelsOf(menu)).toEqual(["Sign in", "Connect", "Tools", "Reconnect", "Sign out", "Exposure", "Disable"]);
		expect(menu.items.find((item) => item.value === "tools")?.description).toBe("connects, then lists tools");
		expect(menu.details).toContain("State: idle");
		await backToServers();

		// Disabled: only Enable in the menu (logout keeps its own command path, covered in the
		// OAuth suite).
		menu = await openServerMenu("omega-disabled");
		expect(labelsOf(menu)).toEqual(["Enable"]);
		await backToServers();

		view.handleInput(ESCAPE);
		await prompting;
	});
});
