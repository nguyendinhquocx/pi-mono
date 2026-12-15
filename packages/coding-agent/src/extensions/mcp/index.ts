/**
 * Built-in MCP integration.
 *
 * Connects the servers from `mcp.json` and the servers extensions register with
 * `pi.registerMcpServer()` according to each server's connect policy (policy.ts): `auto` connects
 * eagerly when the server has `direct` tools and lazily otherwise, `eager`/`lazy` override that,
 * and the owner of a restored tool connects eagerly so its declaration survives resume. A server
 * in `mcp.json` takes precedence over a registered server of the same name. Eager connections run
 * in the background: the first prompt waits only for eager servers (and restored owners), while
 * codemode scripts, `tool_search`, and the resource tools connect the servers they need when they
 * run (`ensureConnected`, single-flight). Connections with no request in flight idle-disconnect
 * after the effective `idleTimeoutSeconds` (300s default for indirect servers, 0 for direct):
 * the transport closes, metadata stays, state shows `idle`, and the next use mints a fresh
 * connection and rediscovers tools. Tools are
 * registered as `mcp__<server>__<tool>`. By default (`"exposure": "codemode"`) the tools are only
 * callable from codemode scripts, which keeps MCP tools out of the model's tool declarations and
 * the codemode description: scripts find the tools with `searchTools()` and the server instructions
 * with `describeNamespace()`. The codemode tool is activated for that unless `autoEnableCodemode` is
 * false. `"deferred"` declares the tools to the model once the `tool_search` tool loads them, and
 * activates `tool_search` instead of codemode.
 * `"exposure": "direct"` declares them to the model right away, and `"hidden"` makes them
 * unreachable. `toolExposure` overrides the exposure of single tools. Servers with resources are
 * reached through Codex's `list_mcp_resources`, `list_mcp_resource_templates`, and
 * `read_mcp_resource` tools (resources.ts).
 *
 * Every call runs through pi's tool pipeline, so `tool_call`/`tool_result` hooks and permission
 * extensions apply to MCP tools the same way they do to built-in tools.
 *
 * Problems found at startup (config errors, failed connections, servers that need a sign-in) are
 * reported once. `/mcp` opens a manager to sign in, reconnect, enable or disable servers, and change
 * their exposure; the last two are saved to the `mcp.json` that defines the server, or apply to the
 * current session for registered servers.
 */

import { join, resolve } from "node:path";
import { createMcpToolName, mcpNamespace, mcpServerSummary } from "@earendil-works/pi-mcp";
import type { SelectItem } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import { getAgentDir } from "../../config.ts";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	ToolDefinition,
} from "../../core/extensions/types.ts";
import { isMcpToolName } from "../../core/mcp-servers.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { sliceHead } from "../../core/tools/truncate.ts";
import { openBrowser } from "../../utils/open-browser.ts";
import { CODEMODE_TOOL_NAME } from "../codemode/tool.ts";
import { TOOL_SEARCH_TOOL_NAME } from "../tool-search/tool.ts";
import {
	getMcpToolExposure,
	type LoadedMcpConfig,
	loadMcpConfig,
	type McpExposure,
	type McpServerConfigPatch,
	type McpServerEntry,
	updateMcpServerConfig,
} from "./config.ts";
import type { McpOAuthCredentialStore, McpSignInPrompt } from "./oauth.ts";
import { effectiveConnect, hasDirectExposure, usesOAuthConfig } from "./policy.ts";
import {
	createMcpResourceToolDefinitions,
	LIST_MCP_RESOURCE_TEMPLATES_TOOL,
	LIST_MCP_RESOURCES_TOOL,
	type McpResourceServer,
	READ_MCP_RESOURCE_TOOL,
} from "./resources.ts";
import { loadMcpRuntime } from "./runtime.lazy.ts";
import type * as McpRuntime from "./runtime.ts";
import type { McpServerConnection, McpServerLog, McpTransportFactory } from "./runtime.ts";
import { createMcpToolDefinition, createMcpToolRenderers, type McpToolDetails } from "./tools.ts";
import { type McpMenu, type McpUi, showMcpManager } from "./ui.ts";

export type { McpTransportFactory } from "./runtime.ts";

export interface McpExtensionOptions {
	/** Defaults to reading `mcp.json` from the agent directory and the trusted project. */
	loadConfig?: (ctx: ExtensionContext) => LoadedMcpConfig;
	/** Defaults to stdio and streamable HTTP transports built from the server config. */
	createTransport?: McpTransportFactory;
	/** Defaults to `mcp-auth.json` in the agent directory. */
	credentials?: McpOAuthCredentialStore;
	/** File server log messages are appended to. Defaults to `mcp.log` in the agent directory. */
	logPath?: string;
	/** Opens the OAuth authorization URL. Defaults to the platform browser. */
	openUrl?: (url: string) => void;
	/**
	 * Saves `/mcp` changes to the server's config file: its project `override` when set, else its
	 * `source`. Defaults to editing that `mcp.json`.
	 */
	updateConfig?: (entry: McpServerEntry, patch: McpServerConfigPatch) => void;
	/**
	 * How long the first prompt waits for servers with `direct` tools that are still connecting at
	 * startup, in milliseconds. Their tools become available when they connect. Other servers are
	 * waited for when a script or search needs them. Default: 10000.
	 */
	startupWaitMs?: number;
}

const DEFAULT_STARTUP_WAIT_MS = 10_000;

const RESOURCE_TOOL_NAMES: ReadonlySet<string> = new Set([
	LIST_MCP_RESOURCES_TOOL,
	LIST_MCP_RESOURCE_TEMPLATES_TOOL,
	READ_MCP_RESOURCE_TOOL,
]);

/** A configured server. Disabled servers have no connection. */
interface McpServer {
	entry: McpServerEntry;
	connection?: McpServerConnection;
	/** For servers extensions registered: the config as registered, to detect re-registrations. */
	registeredConfig?: string;
	/** Result of the last `/mcp` action that failed, shown in the manager. */
	message?: string;
	/** Identifies the current connection attempt; disabling or replacing it invalidates earlier work. */
	attempt?: symbol;
	/** Settles when the connection started for the server connected or failed. */
	ready?: Promise<void>;
	/** Cleanup of a detached connection; a replacement waits for it before opening a transport. */
	closing?: Promise<void>;
	/**
	 * Whether a connect attempt has been started this session. Lazy servers stay false until first
	 * use; global discovery only connects servers that are not discovered yet (or are connecting),
	 * so an idle server with cached metadata is not revived by a search.
	 */
	discovered?: boolean;
	/** Whether the latest connect attempt is still in flight. */
	connecting?: boolean;
	/** In-flight reconnect attempt shared by concurrent callers, so a retry happens once. */
	retry?: Promise<string | undefined>;
	/**
	 * Monotonic generation bumped whenever a new connection attempt begins on this server object
	 * (start or reconnect). Sign-in cancellation compares it so discarding an owned attempt can
	 * never close a later retry's connection; `attempt` alone cannot serve, since reconnects on
	 * the same connection must keep that connection's registration callbacks current.
	 */
	generation?: number;
	/** Whether the startup warning for a lazy server with direct tools was shown. */
	lazyDirectWarned?: boolean;
}

const EXPOSURE_DESCRIPTIONS: Record<Exclude<McpExposure, "hidden">, string> = {
	codemode: "called from codemode scripts, which find them with searchTools()",
	deferred: "not declared until tool_search loads them, then called directly; no codemode needed",
	direct: "declared to the model like built-in tools",
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function firstLine(text: string): string {
	return text.split("\n", 1)[0] ?? "";
}

function isEnabled(server: Pick<McpServer, "entry">): boolean {
	return server.entry.config.enabled !== false;
}

function exposureOf(entry: McpServerEntry): McpExposure {
	return entry.config.exposure ?? "codemode";
}

/** Exposures the server's tools can have, known from its config before it connects. */
function configuredExposures(entry: McpServerEntry): Set<McpExposure> {
	return new Set([exposureOf(entry), ...Object.values(entry.config.toolExposure ?? {})]);
}

/** Whether some of the server's tools are reached through codemode or tool_search. */
function hasIndirectTools(entry: McpServerEntry): boolean {
	const exposures = configuredExposures(entry);
	return exposures.has("codemode") || exposures.has("deferred");
}

/** Name of the system prompt section that lists the servers whose tools are not declared. */
export const MCP_SERVERS_SECTION = "mcp_servers";
/** Characters of a server description in the section, as Codex allows for deferred namespaces. */
const MAX_SERVER_DESCRIPTION_CHARS = 250;
/**
 * Characters of the whole section. Descriptions shrink to fit; when the server lines alone do not
 * fit, the last servers are left out and counted in a closing line.
 */
export const MAX_SERVERS_SECTION_CHARS = 4096;

/** The section's first line. It explains only the ways of reaching tools that the listed servers use. */
function serversSectionIntro(reaches: ReadonlySet<string>): string {
	let intro = "MCP servers whose tools are not declared to you.";
	if (reaches.has("codemode")) intro += " Call the tools of `codemode` servers from codemode scripts.";
	if (reaches.has("tool_search")) intro += " Load the tools of `tool_search` servers with `tool_search`.";
	return intro;
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return max <= 1 ? "" : `${sliceHead(text, max - 1).trimEnd()}…`;
}

/** What the `mcp_servers` section needs of a server. */
export interface McpServerListing {
	entry: McpServerEntry;
	connection?: { instructions?: string };
}

/**
 * The `mcp_servers` section: every enabled server with codemode or deferred tools, with how its
 * tools are reached and a one-line summary. The model learns of the servers from it, since neither
 * codemode nor tool_search lists them. Undefined when there are no such servers.
 */
export function renderServersSection(servers: readonly McpServerListing[]): string | undefined {
	const listed = servers
		.filter((server) => isEnabled(server) && hasIndirectTools(server.entry))
		.sort((a, b) => a.entry.name.localeCompare(b.entry.name));
	if (listed.length === 0) return undefined;
	const reaches = listed.map((server) =>
		configuredExposures(server.entry).has("codemode") ? "codemode" : "tool_search",
	);
	const intro = serversSectionIntro(new Set(reaches));
	const heads = listed.map((server, index) => `- ${mcpNamespace(server.entry.name)} (${reaches[index]})`);
	const omitted = (count: number) =>
		count > 0 ? [`- … ${count} more server${count === 1 ? "" : "s"}; find their tools with searchTools()`] : [];
	// Characters of the intro, the first `kept` server lines without descriptions, and the omission line.
	const size = (kept: number) => [intro, ...heads.slice(0, kept), ...omitted(listed.length - kept)].join("\n").length;
	let kept = listed.length;
	while (kept > 0 && size(kept) > MAX_SERVERS_SECTION_CHARS) kept--;
	// Each description also takes a ": " separator.
	const perServer =
		kept === 0
			? 0
			: Math.min(MAX_SERVER_DESCRIPTION_CHARS, Math.floor((MAX_SERVERS_SECTION_CHARS - size(kept)) / kept) - 2);
	const lines = listed.slice(0, kept).map((server, index) => {
		const summary =
			perServer > 0
				? truncate(mcpServerSummary(server.entry.config.description, server.connection?.instructions), perServer)
				: "";
		return summary ? `${heads[index]}: ${summary}` : heads[index];
	});
	return [intro, ...lines, ...omitted(listed.length - kept)].join("\n");
}

/**
 * Whether a call that reaches `reach` (see `ToolDefinition.reachesTools`) needs the server: it
 * reaches every tool, or one of its words names the server's namespace at a word boundary. A
 * plain substring match would conflate prefix-sharing servers (`foo` and `foo_bar` both match
 * `mcp__foo_bar__search`); the boundary keeps `mcp__foo` out while still matching the namespace
 * inside a longer identifier.
 */
function reachesServer(reach: "all" | readonly string[], server: string): boolean {
	if (reach === "all") return true;
	const namespace = mcpNamespace(server);
	return reach.some(
		(word) =>
			word === namespace ||
			word.startsWith(`${namespace}__`) ||
			word.includes(`__${namespace}__`) ||
			word.endsWith(`__${namespace}`),
	);
}

/** Short state for lists and the startup report. `withError` appends the first line of a failure. */
function describeState(server: McpServer, withError = true): string {
	if (!isEnabled(server)) return "disabled";
	const connection = server.connection;
	if (!connection) return server.connecting ? "starting" : "not started";
	switch (connection.state) {
		case "needs-auth":
			return "needs sign-in";
		case "failed":
			return withError ? `failed: ${firstLine(connection.error ?? "unknown error")}` : "failed";
		case "connected": {
			const { tools, hasResources } = connection;
			return `connected · ${tools.length} tool${tools.length === 1 ? "" : "s"}${hasResources ? " · resources" : ""}`;
		}
		case "idle": {
			const { tools, hasResources } = connection;
			return `idle · ${tools.length} tool${tools.length === 1 ? "" : "s"}${hasResources ? " · resources" : ""}`;
		}
		case "connecting":
			return "connecting…";
		default:
			return connection.state;
	}
}

/** Servers that need the user first. */
function attentionRank(server: McpServer): number {
	if (!isEnabled(server)) return 5;
	// A lazy server that simply has not been needed yet is healthy, like a connected one.
	if (!server.connection && !server.discovered) return 4;
	switch (server.connection?.state) {
		case "needs-auth":
			return 0;
		case "failed":
			return 1;
		case "disconnected":
			return 2;
		case "connected":
		case "idle":
			return 4;
		default:
			return 3;
	}
}

function describeTransport(entry: McpServerEntry): string {
	const { config } = entry;
	if ("url" in config) return config.url;
	return [config.command, ...(config.args ?? [])].join(" ");
}

const MCP_USAGE = "Usage: /mcp, /mcp login [server], /mcp logout [server], /mcp reconnect [server]";

export function createMcpExtension(options: McpExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		let servers: McpServer[] = [];
		/** Servers from `mcp.json`, which take precedence over registered servers of the same name. */
		let configuredEntries: McpServerEntry[] = [];
		let configErrors: string[] = [];
		/** The trusted project's `mcp.json`, where `/mcp` saves project overrides of global servers. */
		let projectConfig: string | undefined;
		/** Registered servers that `mcp.json` overrides, shown in `/mcp`. */
		let overridden: string[] = [];
		let autoEnableCodemode = true;
		/** Whether the "codemode tools unreachable" warning was shown since the session started. */
		let warnedUnreachable = false;
		let pending: Promise<unknown> | undefined;
		/** Whether a prompt already waited for the startup connections since the session started. */
		let waitedForStartup = false;
		/** Owner connects kicked off by a branch switch, including any wait on a closing generation. */
		let treeConnects: Promise<void> | undefined;
		const startupWaitMs = options.startupWaitMs ?? DEFAULT_STARTUP_WAIT_MS;
		/** Working directory of the session, for stdio servers. */
		let sessionCwd = process.cwd();
		let credentials = options.credentials;
		/** The session's model registry, which resolves `auth.provider` tokens. */
		let modelRegistry: ModelRegistry | undefined;
		let serverLog: McpServerLog | undefined;
		const openUrl = options.openUrl ?? openBrowser;
		const updateConfig =
			options.updateConfig ??
			((entry, patch) =>
				updateMcpServerConfig(entry.override ?? entry.source, entry.name, patch, {
					override: entry.override !== undefined,
				}));

		/**
		 * Lifetime of the current session: aborted on session_shutdown, and before the first session_start
		 * (registrations before that are read on session_start). Work captures `session.signal` when it
		 * starts and drops late results once it aborted, for example a runtime load that resolves after
		 * shutdown. Work that outlives the command that started it also stops on the signal and is
		 * registered with `track`, so shutdown can wait for its cleanup.
		 */
		let session = new AbortController();
		session.abort();
		/** Work registered with `track`: manager actions opening or closing connections, and sign-ins. */
		const backgroundActions = new Set<Promise<void>>();
		const track = <T>(work: Promise<T>): Promise<T> => {
			const task = work.then(
				() => undefined,
				() => undefined,
			);
			backgroundActions.add(task);
			void task.finally(() => backgroundActions.delete(task));
			return work;
		};
		const listeners = new Set<() => void>();
		const emitChange = () => {
			for (const listener of listeners) listener();
		};
		const subscribe = (listener: () => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		};

		const connections = () => servers.flatMap((server) => (server.connection ? [server.connection] : []));
		const findServer = (name: string) => servers.find((server) => server.entry.name === name);

		/**
		 * Latest cleanup chain per server name, across generations: unregistering and re-registering
		 * (or a chain of replacements) must keep waiting for every earlier generation's transport to
		 * close, even after the old server object left `servers`. Entries drop out once settled.
		 */
		const cleanups = new Map<string, Promise<void>>();
		const chainCleanup = (name: string, cleanup: Promise<unknown>): Promise<void> => {
			const chained = Promise.all([cleanups.get(name), cleanup]).then(() => undefined);
			cleanups.set(name, chained);
			void chained.finally(() => {
				if (cleanups.get(name) === chained) cleanups.delete(name);
			});
			return chained;
		};
		/** Cleanup for one detached generation: its transport close, in-flight attempt, and prior chain. */
		const generationCleanup = (server: McpServer): Promise<void> =>
			Promise.all([server.connection?.close(), server.ready, server.closing]).then(() => undefined);

		/** Servers extensions registered, except names `mcp.json` defines, which take precedence. */
		const registeredServers = (): { servers: McpServer[]; overridden: string[] } => {
			const registered: McpServer[] = [];
			const overriddenNames: string[] = [];
			for (const { name, config, extensionPath } of pi.getMcpServers()) {
				const configured = configuredEntries.find((entry) => mcpNamespace(entry.name) === mcpNamespace(name));
				if (configured) {
					overriddenNames.push(
						`"${name}" registered by ${extensionPath} is overridden by "${configured.name}" in ${configured.source}`,
					);
					continue;
				}
				registered.push({
					entry: { name, config, source: extensionPath, scope: "extension" },
					registeredConfig: JSON.stringify(config),
				});
			}
			return { servers: registered, overridden: overriddenNames };
		};

		const getCredentials = (runtime: typeof McpRuntime): McpOAuthCredentialStore => {
			credentials ??= new runtime.McpOAuthCredentialStore();
			return credentials;
		};

		const getServerLog = (runtime: typeof McpRuntime): McpServerLog => {
			serverLog ??= new runtime.McpServerLog(options.logPath ?? join(getAgentDir(), "mcp.log"));
			return serverLog;
		};

		/** pi tool name to the `<server>\0<tool>` it was assigned to, so names stay unique and stable. */
		const toolOwners = new Map<string, string>();
		/** Tool names currently offered by each server. */
		const serverTools = new Map<string, Set<string>>();
		/**
		 * Direct tool names a server withdrew while they were active. When the server offers them
		 * again they register past the first-request cutoff, where core leaves new tools inactive;
		 * naming them again here restores exactly the declaration that was withdrawn.
		 */
		const withdrawnDirectTools = new Map<string, Set<string>>();
		/** Last definition registered under each tool name, to re-register withdrawn tools as hidden. */
		const definitions = new Map<string, ToolDefinition<TSchema, McpToolDetails>>();

		/**
		 * Restored tool names and their durable namespace owners, read from core at session start,
		 * reload, and branch switch. Owners of restored names connect eagerly (and are waited for)
		 * so a deferred tool loaded before resume/reload keeps its declaration; ownership is never
		 * reversed from sanitized tool names.
		 */
		let restoredNames = new Set<string>();
		let restoredOwners = new Map<string, string>();
		const refreshRestoredOwners = () => {
			restoredNames = new Set();
			restoredOwners = new Map();
			try {
				const restored = pi.getRestoredToolOwners();
				restoredNames = new Set(restored.names);
				for (const [name, owner] of Object.entries(restored.owners)) restoredOwners.set(name, owner);
			} catch {
				// No restored loadout to honor (or no accessor); discovery resolves owners later.
			}
		};
		/** Enabled servers owning a restored tool; with no recorded owner, every enabled candidate. */
		const restoredOwnerServers = (): McpServer[] => {
			const namespaces = new Set(restoredOwners.values());
			const owners = servers.filter(
				(server) => isEnabled(server) && namespaces.has(mcpNamespace(server.entry.name)),
			);
			const unresolved = [...restoredNames].some(
				(name) => isMcpToolName(name) && !RESOURCE_TOOL_NAMES.has(name) && !restoredOwners.has(name),
			);
			return unresolved ? servers.filter(isEnabled) : owners;
		};
		const isRestoredOwner = (server: McpServer): boolean => restoredOwnerServers().includes(server);
		/** Whether policy connects this server at session start (or on enable/exposure change). */
		const shouldConnectEagerly = (server: McpServer): boolean =>
			isEnabled(server) && (effectiveConnect(server.entry.config) === "eager" || isRestoredOwner(server));

		// A resumed session renders calls to MCP tools before their server connected, if it ever does.
		pi.registerToolRenderer((toolName, next) => {
			const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
			return next() ?? (match ? createMcpToolRenderers(`${match[1]}/${match[2]}`) : undefined);
		});

		const registerTools = (connection: McpServerConnection) => {
			const activeBefore = new Set(pi.getActiveTools());
			const firstDiscovery = !serverTools.has(connection.entry.name);
			let deactivatedNames = new Set<string>();
			try {
				deactivatedNames = new Set(pi.getRestoredToolOwners().deactivatedNames ?? []);
			} catch {
				// No accessor: fall back to core's own registration activation.
			}
			const server = connection.entry.name;
			const entry = findServer(server)?.entry ?? connection.entry;
			const description = entry.config.description?.trim();
			const namespace = {
				name: mcpNamespace(server),
				// `describeNamespace("docs")` finds `mcp__docs`.
				aliases: [server],
				...(description ? { description } : {}),
				...(connection.instructions ? { instructions: connection.instructions } : {}),
			};
			const previous = serverTools.get(server) ?? new Set<string>();
			const current = new Set<string>();
			// Like Codex, all tools whose names sanitize to the same name get the hash suffix, so which
			// one would keep the plain name does not depend on the order of the list.
			const plain = [...new Set(connection.tools.map((tool) => tool.name))].map((tool) =>
				createMcpToolName(server, tool),
			);
			const assignName = (tool: string, owner: string) => {
				const name = createMcpToolName(server, tool, (candidate) => {
					const existing = toolOwners.get(candidate);
					return (
						(existing !== undefined && existing !== owner) ||
						current.has(candidate) ||
						plain.indexOf(candidate) !== plain.lastIndexOf(candidate)
					);
				});
				toolOwners.set(name, owner);
				current.add(name);
				return name;
			};
			for (const tool of connection.tools) {
				const definition = createMcpToolDefinition({
					server,
					tool,
					name: assignName(tool.name, `${server}\0${tool.name}`),
					exposure: getMcpToolExposure(entry.config, tool.name),
					namespace,
					timeoutMs: connection.timeoutMs,
					getClient: async () => {
						// A prepared call can outlive this definition's connection while the readiness
						// hook waits for a disable/re-enable. Resolve the replacement at execution time.
						// Idle invariant: reconnect + rediscovery complete BEFORE the final availability
						// check, even for a call prepared before the server idled out — a tool the server
						// withdrew while idle must never reach it. Bounded re-resolve loop: if the server
						// object is replaced mid-ensure, or ensure does not land `connected`, loop and
						// re-ensure the current object instead of falling through to a client whose tool
						// list was never rediscovered; a settled `needs-auth` throws the sign-in error
						// here rather than letting the runtime reopen behind this check.
						for (let iteration = 0; iteration < 3; iteration++) {
							const current = findServer(server);
							if (!current || !isEnabled(current)) throw new Error(`MCP server "${server}" is disabled.`);
							await ensureConnected(current);
							const refreshed = findServer(server);
							if (!refreshed || !isEnabled(refreshed)) throw new Error(`MCP server "${server}" is disabled.`);
							if (refreshed !== current) continue;
							const client = refreshed.connection;
							if (!client) continue;
							if (getMcpToolExposure(refreshed.entry.config, tool.name) === "hidden") {
								throw new Error(`MCP tool "${server}/${tool.name}" is no longer available.`);
							}
							if (client.state === "connected") {
								if (!client.tools.some((offered) => offered.name === tool.name)) {
									throw new Error(`MCP tool "${server}/${tool.name}" is no longer available.`);
								}
								return client;
							}
							if (client.state === "needs-auth") {
								const provider =
									"url" in refreshed.entry.config ? refreshed.entry.config.auth?.provider : undefined;
								throw new Error(
									`MCP server "${server}" requires sign-in. Run ${provider ? `/login ${provider}` : "/mcp"} to sign in.`,
								);
							}
						}
						throw new Error(`MCP server "${server}" is still starting.`);
					},
					readableResources: () => resourceServers().some((current) => current.name === server),
				});
				definitions.set(definition.name, definition);
				pi.registerTool(definition);
			}
			serverTools.set(server, current);
			// Tools cannot be unregistered, so tools the server dropped are re-registered as hidden. When
			// the server offers them again they are registered with their configured exposure above.
			for (const name of previous) {
				const definition = definitions.get(name);
				if (!current.has(name) && definition) pi.registerTool({ ...definition, exposure: "hidden" });
			}
			const withdrawn = withdrawnDirectTools.get(server) ?? new Set<string>();
			const active = new Set(pi.getActiveTools());
			let restoredActive = false;
			for (const name of current) {
				// First discovery of this server may land past core's first-request cutoff (a lazy
				// direct server connected by discovery): its direct tools are declared by naming
				// them, still subject to core's allowlist/exposure filters in the loadout.
				if (
					definitions.get(name)?.exposure === "direct" &&
					!deactivatedNames.has(name) &&
					(firstDiscovery || withdrawn.delete(name)) &&
					!active.has(name)
				) {
					active.add(name);
					restoredActive = true;
				}
			}
			for (const name of previous) {
				if (!current.has(name) && activeBefore.has(name)) withdrawn.add(name);
			}
			withdrawnDirectTools.set(server, withdrawn);
			if (restoredActive) pi.setActiveTools([...active]);
			syncResourceTools();
		};

		/** Make a disabled server's tools unreachable. */
		const hideTools = (server: string) => {
			for (const name of serverTools.get(server) ?? []) {
				const definition = definitions.get(name);
				if (definition) pi.registerTool({ ...definition, exposure: "hidden" });
			}
			serverTools.set(server, new Set());
			syncResourceTools();
		};

		/** Enabled servers with resources whose exposure is not `hidden`, which the resource tools reach. */
		const serversWithResources = (): McpServer[] =>
			servers.filter(
				(server) => server.connection?.hasResources && isEnabled(server) && exposureOf(server.entry) !== "hidden",
			);
		/**
		 * A resource server that re-resolves the connection right before every request: a snapshot
		 * taken at listing time may idle-evict (or be replaced) while sibling servers are still
		 * connecting, and the captured object must never reopen its own transport —
		 * `ensureConnected` mints a fresh connection object for an evicted server instead.
		 */
		const asResourceServer = (server: McpServer): McpResourceServer => {
			const delegate = async (signal?: AbortSignal): Promise<McpServerConnection> => {
				await ensureConnected(server, signal);
				if (!servers.includes(server) || !isEnabled(server))
					throw new Error(`MCP server "${server.entry.name}" is unavailable.`);
				const current = server.connection;
				if (!current) throw new Error(`MCP server "${server.entry.name}" is still starting.`);
				return current;
			};
			return {
				get name() {
					return server.entry.name;
				},
				get timeoutMs() {
					return server.connection?.timeoutMs ?? (server.entry.config.timeout ?? 60) * 1000;
				},
				resourcesPage: async (cursor, options) => (await delegate(options.signal)).resourcesPage(cursor, options),
				resourceTemplatesPage: async (cursor, options) =>
					(await delegate(options.signal)).resourceTemplatesPage(cursor, options),
				allResources: async (options) => (await delegate(options.signal)).allResources(options),
				allResourceTemplates: async (options) => (await delegate(options.signal)).allResourceTemplates(options),
				readResource: async (uri, options) => (await delegate(options.signal)).readResource(uri, options),
			};
		};
		const resourceServers = (): McpResourceServer[] => serversWithResources().map(asResourceServer);

		/** Connect one named server for a resource call; it must then actually offer resources. */
		const ensureResourceServer = async (name: string, signal?: AbortSignal) => {
			const server = findServer(name);
			if (!server || !isEnabled(server) || exposureOf(server.entry) === "hidden") return undefined;
			await ensureConnected(server, signal);
			return server.connection?.hasResources ? asResourceServer(server) : undefined;
		};
		/** Connect every enabled non-hidden candidate for an unscoped resource listing. */
		const ensureAllResourceServers = async (signal?: AbortSignal) => {
			const candidates = servers.filter((server) => isEnabled(server) && exposureOf(server.entry) !== "hidden");
			await Promise.all(candidates.map((server) => ensureConnected(server, signal)));
		};

		/** Exposure the resource tools were last registered with; undefined until a server has resources. */
		let resourceToolsExposure: McpExposure | undefined;
		/**
		 * Register the resource tools with the widest exposure of the servers they reach: `direct` when
		 * one of them is direct, and so on. Exposure is the widest among servers already known to have
		 * resources and candidates not yet successfully connected (pending, failed, or undiscovered),
		 * so a first resource call can route and connect at execute time; the tools hide only once
		 * every candidate connected without resources.
		 */
		const syncResourceTools = () => {
			const candidates = servers.filter((server) => {
				if (!isEnabled(server) || exposureOf(server.entry) === "hidden") return false;
				const connection = server.connection;
				return !connection || connection.state !== "connected" || connection.hasResources;
			});
			const exposure = (["direct", "codemode", "deferred"] as const).find((candidate) =>
				candidates.some((server) => exposureOf(server.entry) === candidate),
			);
			const next = exposure ?? "hidden";
			if (next === resourceToolsExposure || (resourceToolsExposure === undefined && next === "hidden")) return;
			const wasDirect = resourceToolsExposure === "direct";
			resourceToolsExposure = next;
			const resourceDefinitions = createMcpResourceToolDefinitions({
				exposure: next,
				servers: resourceServers,
				ensureServer: ensureResourceServer,
				ensureServers: ensureAllResourceServers,
			});
			for (const definition of resourceDefinitions) pi.registerTool(definition);
			if (wasDirect) {
				const names = new Set(resourceDefinitions.map((definition) => definition.name));
				pi.setActiveTools(pi.getActiveTools().filter((name) => !names.has(name)));
			}
		};

		/**
		 * Tools that are not declared to the model are reached through the codemode tool (scripts call
		 * them) or the tool_search tool (it declares them). Either reaches every such tool. Activate the
		 * one the tools' exposure asks for: codemode for `codemode` unless `autoEnableCodemode` is false,
		 * tool_search for `deferred`.
		 */
		const ensureDiscoveryActive = (ctx: ExtensionContext) => {
			// From the config, so the tool is active before the servers connect. Resource tools share
			// their server's exposure.
			const exposures = new Set<McpExposure>();
			for (const server of servers) {
				if (isEnabled(server)) for (const exposure of configuredExposures(server.entry)) exposures.add(exposure);
			}
			const needsCodemode = exposures.has("codemode");
			const needsToolSearch = exposures.has("deferred");
			if (!needsCodemode && !needsToolSearch) return;
			// Only a tool of these names that declares `reachesTools` can reach MCP tools; another
			// extension's tool of the same name without it is never activated.
			const tools = pi.getAllTools();
			const hasReachingTool = (name: string) => tools.some((tool) => tool.name === name && tool.reachesTools);
			const hasCodemode = hasReachingTool(CODEMODE_TOOL_NAME);
			const hasToolSearch = hasReachingTool(TOOL_SEARCH_TOOL_NAME);
			const active = pi.getActiveTools();
			const activate: string[] = [];
			if (needsCodemode && hasCodemode && autoEnableCodemode && !active.includes(CODEMODE_TOOL_NAME)) {
				activate.push(CODEMODE_TOOL_NAME);
			}
			if (needsToolSearch && hasToolSearch && !active.includes(TOOL_SEARCH_TOOL_NAME)) {
				activate.push(TOOL_SEARCH_TOOL_NAME);
			}
			if (activate.length > 0) pi.setActiveTools([...active, ...activate]);
			const reachable = [...active, ...activate];
			if (hasCodemode && reachable.includes(CODEMODE_TOOL_NAME)) return;
			if (hasToolSearch && reachable.includes(TOOL_SEARCH_TOOL_NAME)) return;
			if (warnedUnreachable) return;
			// Subagent-tab children run a deliberately restricted toolset (no codemode/tool_search
			// by design); the warning is unactionable noise there. Main sessions keep it.
			if (process.env.PI_SUBAGENT_TAB_ID) return;
			warnedUnreachable = true;
			const reason = needsCodemode && hasCodemode && !autoEnableCodemode ? " (autoEnableCodemode is false)" : "";
			ctx.ui.notify(
				`MCP tools are only reachable from the codemode or tool_search tool, but neither is active${reason}; they cannot be called.`,
				"warning",
			);
		};

		/**
		 * Stored tokens of servers waiting for a sign-in, as they were when the sign-in was needed.
		 * `pi mcp login` in another process (for example run by the agent) changes them.
		 */
		const tokensAtSignIn = new Map<McpServerConnection, string>();
		const storedTokens = (connection: McpServerConnection): string => {
			const url = connection.oauthUrl;
			return url && credentials ? JSON.stringify(credentials.tokens(connection.name, url) ?? null) : "null";
		};
		const onConnectionChange = (connection: McpServerConnection) => {
			if (connection.state !== "needs-auth") tokensAtSignIn.delete(connection);
			else if (!tokensAtSignIn.has(connection)) tokensAtSignIn.set(connection, storedTokens(connection));
			emitChange();
		};
		/** Reconnect servers that need a sign-in when their credentials were stored since. */
		const reconnectSignedIn = async (ctx: ExtensionContext) => {
			const signedIn = [...tokensAtSignIn].filter(([connection, tokens]) => storedTokens(connection) !== tokens);
			if (signedIn.length === 0) return;
			for (const [connection] of signedIn) tokensAtSignIn.delete(connection);
			// Bump generations before reconnecting so a cancelling sign-in that owned the failed
			// attempt cannot discard these new connections.
			for (const [connection] of signedIn) {
				const server = findServer(connection.name);
				if (server) server.generation = (server.generation ?? 0) + 1;
			}
			await Promise.allSettled(
				signedIn.map(async ([connection]) => {
					// An idle-evicted object reconnects by minting a fresh connection, never by
					// reopening itself.
					const server = connection.idleEvicted ? findServer(connection.name) : undefined;
					if (server) await ensureConnected(server);
					else await connection.reconnect();
				}),
			);
			// Tools registering now are past the first-request cutoff, so core leaves them inactive;
			// a direct tool of a server that just signed in again is declared by naming it here.
			const active = new Set(pi.getActiveTools());
			let changed = false;
			for (const [connection] of signedIn) {
				for (const toolName of serverTools.get(connection.name) ?? []) {
					if (
						pi.getAllTools().find((tool) => tool.name === toolName)?.exposure === "direct" &&
						!active.has(toolName)
					) {
						active.add(toolName);
						changed = true;
					}
				}
			}
			if (changed) pi.setActiveTools([...active]);
			ensureDiscoveryActive(ctx);
		};

		/** Create the server's connection, loading the MCP runtime on first use. */
		const createConnection = async (
			server: McpServer,
			isCurrent: () => boolean,
		): Promise<McpServerConnection | undefined> => {
			const runtime = await loadMcpRuntime();
			if (!isCurrent()) return undefined;
			const connection = new runtime.McpServerConnection({
				entry: server.entry,
				cwd: sessionCwd,
				createTransport: options.createTransport ?? runtime.createDefaultTransport,
				credentials: getCredentials(runtime),
				providerToken: async (provider) => modelRegistry?.getApiKeyForProvider(provider),
				log: getServerLog(runtime),
				onTools: (connection) => {
					if (isCurrent()) registerTools(connection);
				},
				onChange: (connection) => {
					if (isCurrent()) onConnectionChange(connection);
					else tokensAtSignIn.delete(connection);
				},
			});
			server.connection = connection;
			emitChange();
			return connection;
		};

		/**
		 * Connect the server in the background. `server.ready` settles when it connected or failed;
		 * failures show in its state. It starts after `after`, unless disabled, replaced, or shut down
		 * meanwhile. The returned promise rejects when the MCP runtime cannot be loaded.
		 */
		const startConnection = (server: McpServer, after?: Promise<unknown>): Promise<void> => {
			const { signal } = session;
			const attempt = Symbol();
			server.attempt = attempt;
			server.generation = (server.generation ?? 0) + 1;
			server.discovered = true;
			server.connecting = true;
			const isCurrent = () =>
				!signal.aborted && server.attempt === attempt && isEnabled(server) && servers.includes(server);
			const ready = (async () => {
				await after;
				if (!isCurrent()) return;
				const connection = await createConnection(server, isCurrent);
				if (!connection || !isCurrent()) return;
				await connection.getClient().catch(() => undefined);
			})();
			const settled = ready.catch(() => undefined);
			server.ready = settled;
			void settled.then(() => {
				if (server.ready === settled) server.connecting = false;
			});
			return ready;
		};

		/**
		 * Await a promise unless the caller's signal aborts first. Returns whether the promise actually
		 * settled: an aborted waiter must not treat the work as done (closing ownership stays put).
		 */
		const settleWithin = async (promise: Promise<unknown>, signal?: AbortSignal): Promise<boolean> => {
			if (!signal) {
				await promise.catch(() => undefined);
				return true;
			}
			if (signal.aborted) return false;
			let onAbort: (() => void) | undefined;
			const settled = await Promise.race([
				promise.then(
					() => true,
					() => true,
				),
				new Promise<boolean>((resolve) => {
					onAbort = () => resolve(false);
					signal.addEventListener("abort", onAbort, { once: true });
				}),
			]);
			if (onAbort) signal.removeEventListener("abort", onAbort);
			return settled;
		};

		/**
		 * Connect the server on demand, single-flight: concurrent callers join the in-flight attempt
		 * (`server.ready`) instead of opening a second transport, and a closing connection is awaited
		 * before any new transport opens. An idle-evicted connection is discarded through the cleanup
		 * registry and replaced by a freshly minted one. A settled failed/disconnected connection gets
		 * one reconnect attempt. Returns whether the server ended up connected; failures stay visible
		 * in its state.
		 */
		const ensureConnected = async (server: McpServer, signal?: AbortSignal): Promise<boolean> => {
			// Read state through a helper: the connection object is replaced across awaits, so
			// narrowing `server.connection?.state` at one check would go stale at the next.
			const stateNow = () => server.connection?.state;
			for (let iteration = 0; iteration < 3; iteration++) {
				if (!isEnabled(server) || !servers.includes(server) || session.signal.aborted || signal?.aborted)
					return false;
				if (server.closing) {
					const closing = server.closing;
					const settled = await settleWithin(closing, signal);
					if (!settled) return false;
					if (server.closing === closing) server.closing = undefined;
					continue;
				}
				if (stateNow() === "idle" || server.connection?.idleEvicted) {
					// Reconnect after idle eviction mints a fresh connection object: the idle one is
					// discarded through the per-name cleanup registry (its close waits out the eviction
					// and any retired clients), and the loop then starts a new connection once that
					// cleanup settles — never a transport beside the closing one.
					const stale = server.connection;
					if (!stale) continue;
					server.connection = undefined;
					server.ready = undefined;
					server.connecting = false;
					const priorClosing = server.closing;
					server.closing = chainCleanup(server.entry.name, Promise.all([stale.close(), priorClosing]));
					continue;
				}
				if (stateNow() === "connected") {
					server.discovered = true;
					return true;
				}
				if (server.ready) {
					const readyAtWait = server.ready;
					await settleWithin(readyAtWait, signal);
					if (signal?.aborted || session.signal.aborted) return false;
					// Another caller started the next attempt while this one settled; join that
					// attempt instead of starting a second retry behind it.
					if (server.ready !== readyAtWait) continue;
					if (stateNow() === "connected") {
						server.discovered = true;
						return true;
					}
					if (stateNow() === "needs-auth") return false;
					if (!isEnabled(server) || !servers.includes(server)) return false;
					// An abort that landed while waiting must not fall through into a fresh retry.
					if (session.signal.aborted || signal?.aborted) return false;
					// Settled without connecting: fall through to one reconnect/start below.
				} else if (!server.connection) {
					try {
						await settleWithin(
							startConnection(server).catch(() => undefined),
							signal,
						);
					} catch {
						return false;
					}
					return stateNow() === "connected";
				}
				server.discovered = true;
				if (server.connection) {
					const failure = await reconnect(server);
					if (signal?.aborted || session.signal.aborted) return false;
					return failure === undefined && stateNow() === "connected";
				}
				try {
					await settleWithin(
						startConnection(server).catch(() => undefined),
						signal,
					);
				} catch {
					return false;
				}
				return stateNow() === "connected";
			}
			return stateNow() === "connected";
		};

		/**
		 * One message for everything that needs the user after startup, or only for `only`, servers
		 * that connected later.
		 */
		const reportProblems = (ctx: ExtensionContext, only?: readonly McpServer[]) => {
			const lines = only ? [] : configErrors.map((error) => `config: ${error}`);
			for (const server of only ?? servers) {
				const state = server.connection?.state;
				if (state === "needs-auth" || state === "failed")
					lines.push(`${server.entry.name}: ${describeState(server)}`);
			}
			if (lines.length === 0) return;
			ctx.ui.notify(
				`MCP servers need attention:\n${lines.map((line) => `  ${line}`).join("\n")}\nRun /mcp to fix.`,
				"warning",
			);
		};

		/**
		 * Save a config change; returns an error message when the file could not be updated. Changes to
		 * registered servers only apply to the current session. `inProject` adds a project override.
		 */
		const saveConfig = (server: McpServer, patch: McpServerConfigPatch, inProject = false): string | undefined => {
			const override = inProject ? projectConfig : server.entry.override;
			const entry = override ? { ...server.entry, override } : server.entry;
			if (entry.scope !== "extension") {
				try {
					updateConfig(entry, patch);
				} catch (error) {
					return `Could not update ${entry.override ?? entry.source}: ${errorMessage(error)}`;
				}
			}
			server.entry = { ...entry, config: { ...entry.config, ...patch } };
			return undefined;
		};

		/** Sign in, then reconnect. Returns an error message on failure. `cancel` or the session's end stops the sign-in. */
		const signIn = async (
			server: McpServer,
			prompt: McpSignInPrompt,
			cancel?: AbortSignal,
		): Promise<string | undefined> => {
			if (!usesOAuthConfig(server.entry.config)) return `MCP server "${server.entry.name}" does not use OAuth.`;
			const url = "url" in server.entry.config ? server.entry.config.url : undefined;
			if (!url) return `MCP server "${server.entry.name}" does not use OAuth.`;
			let connection = server.connection;
			// An idle-evicted object counts as owned when this sign-in triggers the mint: its attempt
			// is only installed after the old cleanup settles, so it is re-captured after the ensure.
			let ownedAttempt = !connection && !server.ready && !server.connecting;
			const mintFromIdle = connection?.state === "idle" || connection?.idleEvicted === true;
			const attemptBeforeEnsure = server.attempt;
			let loginAttempt: symbol | undefined;
			let loginGeneration: number | undefined;
			if (
				!connection ||
				connection.state === "connecting" ||
				connection.state === "disconnected" ||
				connection.state === "idle" ||
				connection.idleEvicted ||
				connection.state === "failed"
			) {
				// Sign-in is an explicit action, so it may connect first: an unauthenticated server
				// answers here with the needs-auth challenge the flow below consumes. Capture the
				// attempt identity synchronously: a disable/re-enable or replacement during the wait
				// installs a different attempt that this cancellation must not touch.
				const ensuring = ensureConnected(server, cancel);
				loginAttempt = server.attempt;
				loginGeneration = server.generation ?? 0;
				await ensuring;
				connection = server.connection;
				if (mintFromIdle && server.attempt !== attemptBeforeEnsure) {
					// The mint this ensure waited for installed a new attempt during the wait; own it
					// so a cancellation discards it instead of leaving it running behind the flow.
					loginAttempt = server.attempt;
					loginGeneration = server.generation ?? 0;
					ownedAttempt = true;
				}
			}
			if (cancel?.aborted || session.signal.aborted) {
				if (
					ownedAttempt &&
					loginAttempt !== undefined &&
					server.attempt === loginAttempt &&
					(server.generation ?? 0) === loginGeneration &&
					server.connection === connection
				) {
					// This sign-in started the attempt and it is still the current one, so cancelling
					// discards the half-open connection through the cleanup registry (later connects
					// wait on it) instead of leaving it running behind the cancelled flow. An attempt
					// another caller started is shared and keeps running for them.
					const owned = connection;
					const ownedReady = server.ready;
					server.attempt = undefined;
					server.connection = undefined;
					server.ready = undefined;
					server.retry = undefined;
					server.connecting = false;
					server.discovered = false;
					server.closing = chainCleanup(
						server.entry.name,
						Promise.all([owned?.close().catch(() => undefined), ownedReady]),
					);
					await server.closing;
				}
				return "Sign-in cancelled.";
			}
			const state = connection?.state;
			if (!connection || !connection.oauthUrl || (state !== "connected" && state !== "needs-auth")) {
				// Only a live connection or an auth challenge may continue the flow; a transport or
				// config failure stops here, with no half-written credential stored.
				return connection?.error
					? `Sign-in failed: ${connection.error}`
					: `MCP server "${server.entry.name}" could not connect for sign-in.`;
			}
			const runtime = await loadMcpRuntime();
			const signal = cancel ? AbortSignal.any([session.signal, cancel]) : session.signal;
			try {
				await track(
					runtime.signInMcpServer({
						serverUrl: url,
						store: getCredentials(runtime).forServer(server.entry.name, url),
						settings: connection.oauthSettings(),
						challenge: connection.challenge,
						prompt,
						signal,
					}),
				);
			} catch (error) {
				if (error instanceof runtime.McpSignInCancelledError) return "Sign-in cancelled.";
				return `Sign-in failed: ${errorMessage(error)}`;
			}
			// The challenge that asked for this sign-in (for example for more scope) is answered.
			connection.challenge = undefined;
			// Reconnect through the coordinator, not the captured object: the flow may have outlived
			// an idle eviction (or a replacement), and reconnecting must mint a fresh connection
			// object rather than reopening the evicted one.
			const reconnectFailure = await reconnect(server);
			if (reconnectFailure) return `Signed in, but ${reconnectFailure}`;
			return undefined;
		};

		const signOut = async (server: McpServer): Promise<boolean> => {
			if (!usesOAuthConfig(server.entry.config)) return false;
			const url = "url" in server.entry.config ? server.entry.config.url : undefined;
			if (!url) return false;
			const removed = getCredentials(await loadMcpRuntime()).remove(server.entry.name, url);
			// A server that never connected has nothing to disconnect: deleting the stored
			// credential is the whole sign-out, and must not connect it.
			const connection = server.connection;
			if (connection) await connection.signOut();
			return removed;
		};

		const reconnect = async (server: McpServer): Promise<string | undefined> => {
			if (!isEnabled(server)) return `MCP server "${server.entry.name}" is disabled.`;
			const connection = server.connection;
			if (!connection) {
				// Never connected (lazy not-started/idle): reconnecting is connecting.
				const connected = await ensureConnected(server);
				if (connected) return undefined;
				return server.connection?.error ?? `MCP server "${server.entry.name}" did not connect.`;
			}
			if (connection.state === "idle" || connection.idleEvicted) {
				// After idle eviction, reconnecting mints a fresh connection (see ensureConnected),
				// never reuses the idle-evicted object.
				const connected = await ensureConnected(server);
				if (connected) return undefined;
				return server.connection?.error ?? `MCP server "${server.entry.name}" did not connect.`;
			}
			if (server.retry) return server.retry;
			// Bump the generation for the new attempt: an earlier owner's cancellation guard
			// compares it, so it must not discard this retry's connection. (`attempt` stays put:
			// this connection's registration callbacks captured it at creation.)
			server.generation = (server.generation ?? 0) + 1;
			const previous = server.ready;
			server.connecting = true;
			const ready = (async () => {
				await previous;
				await connection.reconnect();
			})();
			const settled = ready.catch(() => undefined);
			server.ready = settled;
			void settled.then(() => {
				if (server.ready === settled) server.connecting = false;
			});
			const task = ready.then(
				() => undefined,
				(error: unknown) => errorMessage(error),
			);
			server.retry = task;
			try {
				return await task;
			} finally {
				if (server.retry === task) server.retry = undefined;
			}
		};

		/** Returns an error message when the config could not be saved; connection errors show in the state. */
		const setEnabled = async (
			server: McpServer,
			enabled: boolean,
			inProject = false,
		): Promise<string | undefined> => {
			const failed = saveConfig(server, { enabled }, inProject);
			if (failed) return failed;
			if (!enabled) {
				const connection = server.connection;
				server.attempt = undefined;
				server.connection = undefined;
				server.discovered = false;
				server.connecting = false;
				if (connection || server.closing) {
					// A reconnect may already have detached its old client while awaiting transport
					// shutdown. Closing the connection alone does not wait for that reconnect.
					const priorClosing = server.closing;
					server.closing = chainCleanup(
						server.entry.name,
						Promise.all([connection?.close(), server.ready, priorClosing]),
					);
				}
				const closing = server.closing;
				hideTools(server.entry.name);
				emitChange();
				try {
					await closing;
				} finally {
					if (server.closing === closing) server.closing = undefined;
				}
				return undefined;
			}
			// Enabling connects right away only when policy is eager (or the server owns a restored
			// tool); a lazy server waits for first use, discovery, or the Connect action.
			if (shouldConnectEagerly(server)) await ensureConnected(server);
			else syncResourceTools();
			return undefined;
		};

		const setExposure = async (server: McpServer, exposure: McpExposure): Promise<string | undefined> => {
			const failed = saveConfig(server, { exposure });
			if (failed) return failed;
			if (server.connection?.state === "connected") registerTools(server.connection);
			// Switching to direct (under `auto`) makes the server eager: connect and register now.
			// An explicit lazy `connect` still wins and waits for demand.
			if (shouldConnectEagerly(server)) await ensureConnected(server);
			syncResourceTools();
			// Tools no longer exposed directly leave the declared set; direct tools are activated on registration.
			const indirect = new Set(
				pi
					.getAllTools()
					.filter((tool) => tool.exposure !== "direct")
					.map((tool) => tool.name),
			);
			const tools = serverTools.get(server.entry.name) ?? new Set<string>();
			pi.setActiveTools(pi.getActiveTools().filter((name) => !tools.has(name) || !indirect.has(name)));
			emitChange();
			return undefined;
		};

		// ---------------------------------------------------------------------------------------
		// Manager (`/mcp` in the TUI)
		// ---------------------------------------------------------------------------------------

		const notices = () => [
			...configErrors.map((error) => `config: ${error}`),
			...overridden.map((line) => `overridden: ${line}`),
		];

		const serversMenu = (): McpMenu => ({
			title: "MCP servers",
			error: notices().join("\n") || undefined,
			items: [...servers]
				.sort((a, b) => attentionRank(a) - attentionRank(b) || a.entry.name.localeCompare(b.entry.name))
				.map((server) => ({
					value: server.entry.name,
					label: server.entry.name,
					description: `${describeState(server)} · ${exposureOf(server.entry)} · ${server.entry.override ? "global, project override" : (server.entry.scope ?? server.entry.source)}`,
				})),
			empty: `No MCP servers configured. Add them to ${resolve(getAgentDir(), "mcp.json")} or .pi/mcp.json.`,
			confirmLabel: "manage",
			cancelLabel: "close",
		});

		const serverMenu = (name: string): McpMenu => {
			const server = findServer(name);
			if (!server) {
				return {
					title: name,
					items: [],
					empty: "This server is no longer configured.",
					confirmLabel: "",
					cancelLabel: "back",
				};
			}
			const { entry, connection } = server;
			const saved =
				entry.scope === "extension"
					? "for this session"
					: entry.override
						? "saved to the project mcp.json"
						: entry.scope
							? `saved to the ${entry.scope} mcp.json`
							: "saved to mcp.json";
			// Global servers without an override can be turned on or off for the trusted project alone.
			const inProject = entry.scope === "global" && !entry.override && projectConfig !== undefined;
			const inProjectSaved = "saved to the project mcp.json";
			const items: SelectItem[] = [];
			if (!isEnabled(server)) {
				items.push({ value: "enable", label: "Enable", description: saved });
				if (inProject) {
					items.push({ value: "enable-project", label: "Enable in this project", description: inProjectSaved });
				}
			} else {
				const state = connection?.state;
				const oauth = usesOAuthConfig(entry.config);
				if (
					oauth &&
					(state === "needs-auth" ||
						state === "disconnected" ||
						state === "idle" ||
						state === "failed" ||
						!connection)
				)
					items.push({ value: "signin", label: "Sign in", description: "opens the browser" });
				if (!connection || state === "idle")
					items.push({ value: "connect", label: "Connect", description: "connects this server" });
				if (state === "connected" && connection) {
					items.push({ value: "tools", label: "Tools", description: `${connection.tools.length} offered` });
				} else if (!connection || state === "idle") {
					items.push({ value: "tools", label: "Tools", description: "connects, then lists tools" });
				}
				if (
					state === "failed" ||
					state === "disconnected" ||
					state === "connected" ||
					state === "idle" ||
					state === "needs-auth"
				) {
					items.push({ value: "reconnect", label: "Reconnect" });
				}
				if (oauth && (connection?.oauthUrl !== undefined || !connection)) {
					items.push({ value: "signout", label: "Sign out", description: "deletes the stored credentials" });
				}
				items.push({ value: "exposure", label: "Exposure", description: exposureOf(entry) });
				items.push({ value: "disable", label: "Disable", description: saved });
				if (inProject) {
					items.push({ value: "disable-project", label: "Disable in this project", description: inProjectSaved });
				}
			}
			const details = [
				describeTransport(entry),
				`${entry.scope ?? "config"}: ${entry.source}`,
				...(entry.override ? [`project override: ${entry.override}`] : []),
				`State: ${describeState(server, false)}`,
			];
			const error = [server.message, connection?.state === "connected" ? undefined : connection?.error]
				.filter((line): line is string => line !== undefined)
				.join("\n");
			return {
				title: `MCP server ${name}`,
				details: details.join("\n"),
				error: error || undefined,
				items,
				selected: items[0]?.value,
				confirmLabel: "select",
				cancelLabel: "back",
			};
		};

		const showTools = async (ui: McpUi, server: McpServer) => {
			const exposure = exposureOf(server.entry);
			const overridden = Object.keys(server.entry.config.toolExposure ?? {}).length > 0;
			await ui.menu(() => ({
				title: `Tools of ${server.entry.name}`,
				details: `Exposure ${exposure}: ${exposure === "hidden" ? "unreachable" : EXPOSURE_DESCRIPTIONS[exposure]}${overridden ? "\nSome tools override it with toolExposure." : ""}`,
				items: (server.connection?.tools ?? []).map((tool) => {
					const toolExposure = getMcpToolExposure(server.entry.config, tool.name);
					const description = firstLine(tool.description ?? "");
					return {
						value: tool.name,
						label: tool.name,
						description: toolExposure === exposure ? description : `[${toolExposure}] ${description}`,
					};
				}),
				empty: "The server offers no tools.",
				confirmLabel: "back",
				cancelLabel: "back",
			}));
		};

		const chooseExposure = async (ui: McpUi, server: McpServer): Promise<string | undefined> => {
			const current = exposureOf(server.entry);
			const choice = await ui.menu(() => ({
				title: `Exposure of ${server.entry.name}`,
				details:
					server.entry.scope === "extension"
						? `Applies to this session; the server is registered by ${server.entry.source}.`
						: `Saved to ${server.entry.override ?? server.entry.source}.`,
				items: (Object.keys(EXPOSURE_DESCRIPTIONS) as (keyof typeof EXPOSURE_DESCRIPTIONS)[]).map((exposure) => ({
					value: exposure,
					label: `${exposure === current ? "✓ " : "  "}${exposure}`,
					description: EXPOSURE_DESCRIPTIONS[exposure],
				})),
				selected: current,
				confirmLabel: "save",
				cancelLabel: "back",
			}));
			if (!choice || choice === current) return undefined;
			return setExposure(server, choice as McpExposure);
		};

		/** Sign in with the manager view's sign-in screen, which shows the URL with a copy key and cancels with Esc. */
		const signInWithUi = (ui: McpUi, server: McpServer): Promise<string | undefined> => {
			const title = `Sign in to ${server.entry.name}`;
			const cancel = new AbortController();
			const status = (message: string) => ui.status(title, message, () => cancel.abort());
			let authorizationUrl = "";
			status("Contacting the authorization server…");
			return signIn(
				server,
				{
					showAuthorizationUrl: (url) => {
						authorizationUrl = url.href;
						openUrl(url.href);
					},
					promptForRedirectUrl: async (signal) => {
						const value = await ui.redirectUrl(title, authorizationUrl, signal);
						status("Connecting…");
						return value;
					},
				},
				cancel.signal,
			);
		};

		/** Keep the subscribed menu usable while a connection opens or closes. */
		const runInBackground = (
			ctx: ExtensionContext,
			server: McpServer,
			operation: () => Promise<string | undefined>,
		) => {
			const ready = operation();
			const attempt = server.attempt;
			const { signal } = session;
			const finish = (message: string | undefined) => {
				if (signal.aborted || server.attempt !== attempt || !servers.includes(server)) return;
				server.message = message;
				ensureDiscoveryActive(ctx);
				emitChange();
			};
			void track(ready.then(finish, (error: unknown) => finish(errorMessage(error))));
		};

		const runAction = async (ui: McpUi, ctx: ExtensionContext, server: McpServer, action: string) => {
			const { signal } = session;
			let message: string | undefined;
			switch (action) {
				case "signin":
					message = await signInWithUi(ui, server);
					break;
				case "connect":
					// Explicit connect for a not-started (or idle) server; failures show in its state.
					runInBackground(ctx, server, async () => {
						await ensureConnected(server, ctx.signal);
						return undefined;
					});
					break;
				case "reconnect":
					// Connection state and error already report failures, including required sign-ins.
					runInBackground(ctx, server, async () => {
						await reconnect(server);
						return undefined;
					});
					break;
				case "signout":
					await signOut(server);
					break;
				case "tools":
					await ensureConnected(server, ctx.signal);
					await showTools(ui, server);
					break;
				case "exposure":
					message = await chooseExposure(ui, server);
					break;
				case "enable":
				case "disable":
				case "enable-project":
				case "disable-project": {
					const enable = action.startsWith("enable");
					runInBackground(ctx, server, () => setEnabled(server, enable, action.endsWith("-project")));
					break;
				}
			}
			// The session ended meanwhile (for example during a sign-in), which made ctx stale.
			if (signal.aborted) return;
			server.message = message;
			ensureDiscoveryActive(ctx);
			emitChange();
		};
		const manage = async (ui: McpUi, ctx: ExtensionContext) => {
			for (;;) {
				const name = await ui.menu(serversMenu, subscribe);
				if (!name) return;
				for (;;) {
					const action = await ui.menu(() => serverMenu(name), subscribe);
					const server = findServer(name);
					if (!action || !server) break;
					await runAction(ui, ctx, server, action);
				}
			}
		};

		// ---------------------------------------------------------------------------------------
		// Subcommands and plain status (no TUI)
		// ---------------------------------------------------------------------------------------

		const formatStatus = (): string => {
			if (servers.length === 0 && configErrors.length === 0 && overridden.length === 0) {
				return `No MCP servers configured. Add them to ${resolve(getAgentDir(), "mcp.json")} or .pi/mcp.json.`;
			}
			const lines = servers.map((server) => {
				const { name } = server.entry;
				const exposure = exposureOf(server.entry);
				const connection = server.connection;
				if (connection?.state === "needs-auth")
					return `${name}: needs sign-in, run /mcp login ${name} (${exposure})`;
				const tools =
					connection?.state === "connected" || connection?.state === "idle"
						? `, ${connection.tools.length} tools`
						: "";
				const state = !isEnabled(server)
					? "disabled"
					: connection?.state === "disconnected"
						? "disconnected, reconnects on next call"
						: connection?.state === "idle"
							? "idle, reconnects on next call"
							: (connection?.state ?? (server.connecting ? "starting" : "not started"));
				const error =
					connection?.error && connection.state !== "connected"
						? `\n    ${connection.error.split("\n").join("\n    ")}`
						: "";
				return `${name}: ${state}${tools} (${exposure})${error}`;
			});
			for (const error of configErrors) lines.push(`config error: ${error}`);
			for (const line of overridden) lines.push(`overridden: ${line}`);
			return lines.join("\n");
		};

		/** Resolve the server for a subcommand, asking when the name is omitted and ambiguous. */
		const pickServer = async (
			name: string | undefined,
			ctx: ExtensionCommandContext,
			options: { eligible: (server: McpServer) => boolean; preferred: (server: McpServer) => boolean; none: string },
		): Promise<McpServer | undefined> => {
			if (name) {
				const server = findServer(name);
				if (!server) ctx.ui.notify(`No MCP server named "${name}".`, "error");
				else if (!options.eligible(server)) ctx.ui.notify(options.none, "error");
				return server && options.eligible(server) ? server : undefined;
			}
			const candidates = servers.filter(options.eligible);
			if (candidates.length === 0) {
				ctx.ui.notify(options.none, "info");
				return undefined;
			}
			const preferred = candidates.filter(options.preferred);
			if (candidates.length === 1) return candidates[0];
			if (preferred.length === 1) return preferred[0];
			const choice = await ctx.ui.select(
				"MCP server",
				candidates.map((server) => server.entry.name),
			);
			return candidates.find((server) => server.entry.name === choice);
		};

		const usesOAuth = (server: McpServer) => usesOAuthConfig(server.entry.config);
		const oauthPick = {
			eligible: (server: McpServer) => isEnabled(server) && usesOAuth(server),
			preferred: (server: McpServer) => server.connection?.state === "needs-auth",
			none: "No enabled MCP server uses OAuth. Only HTTP servers without an Authorization header do.",
		};
		// Logout only deletes stored credentials, so a disabled server may still be picked for it.
		const logoutPick = {
			eligible: usesOAuth,
			preferred: oauthPick.preferred,
			none: "No MCP server uses OAuth. Only HTTP servers without an Authorization header do.",
		};

		const loginCommand = async (server: McpServer, ctx: ExtensionCommandContext) => {
			const { name } = server.entry;
			if (!ctx.hasUI) {
				ctx.ui.notify(`Signing in to MCP server "${name}" requires interactive mode.`, "error");
				return;
			}
			const { signal } = session;
			let failure: string | undefined;
			if (ctx.mode === "tui") {
				await showMcpManager(ctx, async (ui) => {
					failure = await signInWithUi(ui, server);
				});
			} else {
				failure = await signIn(server, {
					showAuthorizationUrl: (url) => {
						ctx.ui.notify(`Sign in to MCP server "${name}" in your browser:\n${url.href}`, "info");
						openUrl(url.href);
					},
					promptForRedirectUrl: (signal) =>
						ctx.ui.input(
							`Waiting for sign-in to "${name}". If the browser cannot reach this machine, paste the URL it was redirected to.`,
							"http://127.0.0.1:.../callback?code=...",
							{ signal },
						),
				});
			}
			// The session ended meanwhile, which cancelled the sign-in and made ctx stale.
			if (signal.aborted) return;
			if (failure) {
				ctx.ui.notify(failure, failure === "Sign-in cancelled." ? "info" : "error");
				return;
			}
			ensureDiscoveryActive(ctx);
			ctx.ui.notify(`Signed in to MCP server "${name}" (${server.connection?.tools.length ?? 0} tools).`, "info");
		};

		pi.on("session_start", (_event, ctx) => {
			const loaded = (options.loadConfig ?? defaultLoadConfig)(ctx);
			configErrors = loaded.errors;
			projectConfig = loaded.projectConfig;
			autoEnableCodemode = loaded.autoEnableCodemode ?? true;
			warnedUnreachable = false;
			waitedForStartup = false;
			treeConnects = undefined;
			sessionCwd = ctx.cwd;
			modelRegistry = ctx.modelRegistry;
			session = new AbortController();
			const { signal } = session;
			configuredEntries = loaded.servers;
			const registered = registeredServers();
			overridden = registered.overridden;
			servers = [...loaded.servers.map((entry) => ({ entry })), ...registered.servers];
			emitChange();
			refreshRestoredOwners();
			// Codemode or tool_search is activated from the config: the first prompt does not wait for
			// servers whose tools are not declared to the model, and scripts or searches wait for them.
			ensureDiscoveryActive(ctx);
			syncResourceTools();
			for (const server of servers) {
				if (
					isEnabled(server) &&
					effectiveConnect(server.entry.config) === "lazy" &&
					hasDirectExposure(server.entry.config) &&
					!server.lazyDirectWarned
				) {
					server.lazyDirectWarned = true;
					ctx.ui.notify(
						`MCP server "${server.entry.name}" has direct tools but connect: "lazy": its tools register only after discovery or Connect, not before the first prompt.`,
						"warning",
					);
				}
			}
			const enabled = servers.filter(isEnabled);
			if (enabled.length === 0) {
				reportProblems(ctx);
				return;
			}
			// Only eager servers (policy, plus owners of restored tools) connect at startup. Lazy
			// servers spawn no process and load no runtime until first use; config errors above are
			// still reported even when nothing connects eagerly.
			const eagerServers = enabled.filter(shouldConnectEagerly);
			if (eagerServers.length === 0) {
				reportProblems(ctx);
				return;
			}
			// The MCP client loads only now, so sessions without eager servers never pay for it.
			// Waiting one event loop turn lets the first render happen before loading and connecting.
			const runtime = new Promise((resolve) => setImmediate(resolve)).then(() => loadMcpRuntime());
			pending = Promise.all(eagerServers.map((server) => startConnection(server, runtime)))
				.then(() => {
					if (!signal.aborted) reportProblems(ctx);
				})
				.catch((error: unknown) => {
					// The session may have been disposed meanwhile, which makes ctx stale.
					try {
						ctx.ui.notify(`MCP failed to load: ${errorMessage(error)}`, "error");
					} catch {}
				});
		});

		// The first prompt waits for servers whose tools are declared to the model, so they are declared
		// in its first request, but not indefinitely: a slow or hanging server must not hold up the
		// prompt. Other servers are waited for when a script or search needs them (below).
		const waitForDirectServers = async (ctx: ExtensionContext) => {
			if (waitedForStartup) return;
			waitedForStartup = true;
			// The existing direct wait, plus restored owners: eager indirection alone does not hold
			// the first prompt (its tools are not declared), but a restored tool must be.
			const ready = servers.flatMap((server) =>
				isEnabled(server) &&
				server.ready &&
				((effectiveConnect(server.entry.config) === "eager" && hasDirectExposure(server.entry.config)) ||
					isRestoredOwner(server))
					? [server.ready]
					: [],
			);
			const pendingOps = treeConnects ? [treeConnects] : [];
			if (ready.length === 0 && pendingOps.length === 0) return;
			let timer: NodeJS.Timeout | undefined;
			const finished = await Promise.race([
				Promise.all([...ready, ...pendingOps]).then(() => true),
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => resolve(false), startupWaitMs);
				}),
			]);
			clearTimeout(timer);
			if (!finished) {
				ctx.ui.notify("MCP servers are still connecting; their tools become available once connected.", "info");
			}
		};

		// Every prompt lists the servers in the `mcp_servers` section as they are when it starts. Pi
		// appends the section to the conversation when it changed, for example after a server connected.
		pi.on("before_agent_start", async (event, ctx) => {
			await waitForDirectServers(ctx);
			const { sections } = event.systemPromptOptions;
			const section = renderServersSection(servers);
			if (section) sections[MCP_SERVERS_SECTION] = section;
			else delete sections[MCP_SERVERS_SECTION];
		});

		// A tool that reaches other tools (`reachesTools`) connects the servers it may reach before it
		// runs, so their tools are registered before the call snapshots them: a codemode script for
		// the servers it names (every candidate when no namespace can be derived, e.g. a name built
		// from variables), global discovery for every not-yet-discovered server, and tool_search for
		// every server. Resource tools carry no namespace in their outer input, so they connect at
		// execute time with the real arguments instead. Direct MCP calls connect only their own
		// server, including a reconnect still closing its old transport.
		pi.on("tool_call", async (event, ctx) => {
			const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
			if (!tool) return;
			const enabled = servers.filter(isEnabled);
			if (enabled.length === 0) return;
			let waiting: McpServer[] = [];
			const reach = tool.reachesTools?.(event.input);
			if (reach !== undefined) {
				if (reach === "all") {
					waiting = enabled.filter((server) => !server.discovered || server.connecting);
				} else {
					const matched = enabled.filter((server) => reachesServer(reach, server.entry.name));
					// Per-access reach: any access that cannot be resolved statically (a computed
					// bracket name, or `tools` used as a value — alias/destructuring) may reach a
					// server the static words never named, so it forces the conservative fallback
					// even when another access matched statically. Resource-tool accesses are
					// resolved: they route at execute time by their real `server` argument.
					const rawCode = (event.input as Record<string, unknown>).code;
					const code = typeof rawCode === "string" ? rawCode : "";
					const accesses = [...code.matchAll(/\btools\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*([^\]]*)\])/g)];
					// Only a plain quoted literal with no escapes is statically resolvable; an escaped
					// (`"mcp__b\\u0061r__search"`) or concatenated/template bracket resolves at runtime
					// to a name the source words never spell out, so it stays unresolved.
					const isStaticLiteralBracket = (expr: string) => /^["'][^"'\\]*["']\s*$/.test(expr.trim());
					const isResourceBracket = (expr: string) =>
						/^["'](?:list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)["']\s*$/.test(expr.trim());
					const hasDynamicBracket = accesses.some(
						([, , bracket]) => bracket !== undefined && !isStaticLiteralBracket(bracket),
					);
					// An identifier escape (`tools.mcp__b\\u0061r__search`, or an escaped root
					// `to\\u006fls`) resolves at runtime to a name the source never spells out — the
					// regex stops at the backslash, and an escaped root yields no access at all.
					// Any backslash in a script with tool accesses, or an identifier escape in a
					// script that mentions MCP at all, is unresolved (conservative fallback: an escape
					// in an unrelated string/comment may over-connect, which is accepted).
					const hasEscapedAccess = accesses.length > 0 && code.includes("\\");
					// No identifiable tools access at all (escaped root `to\\u006fls`, code-point escape
					// `to\\u{6f}ls`, or a computed global root like `globalThis["to"+"ols"]`) yet the
					// script still mentions an MCP namespace or matched one statically: the call may
					// reach any server, so it is unresolved. Over-connecting here is the accepted
					// conservative trade; a fully dynamic script with neither an `mcp__` literal nor a
					// recognizable tools access remains a documented limitation.
					const mentionsMcpWithoutAccess = accesses.length === 0 && (code.includes("mcp__") || matched.length > 0);
					// Signals that some access path cannot be proven static, even if another access
					// matched statically: a computed global root, a computed bracket on an object
					// other than the literal `tools` identifier, a name assembled by concatenation
					// around an `mcp__` literal, or eval/Function. Any of these forces the
					// conservative fallback (connect every candidate before the snapshot). A script
					// with neither an `mcp__` literal nor any recognizable access shape remains the
					// documented fully-dynamic limitation — these signals make no claim about it.
					const mentionsMcp = code.includes("mcp__") || matched.length > 0;
					// `globalThis` anywhere (alias assignments included, not just member/bracket
					// access), Reflect member access, and `.join(` name assembly are all unproven
					// access paths when the script mentions MCP at all. Over-connecting for an
					// unrelated globalThis/Reflect/join mention is the accepted conservative cost.
					const hasGlobalThisToken = mentionsMcp && /\bglobalThis\b/.test(code);
					const hasReflectAccess = mentionsMcp && /\bReflect\s*\./.test(code);
					const hasJoinWithMcp = code.includes("mcp__") && code.includes(".join(");
					const hasComputedNonToolsBracket =
						code.includes("mcp__") &&
						[...code.matchAll(/([A-Za-z_$][\w$]*)\s*\[\s*([^\]]*)\]/g)].some(
							([, object, expr]) => object !== "tools" && !isStaticLiteralBracket(expr),
						);
					const hasMcpConcatenation =
						/"[^"]*mcp__[^"]*"\s*\+/.test(code) ||
						/'[^']*mcp__[^']*'\s*\+/.test(code) ||
						/\+\s*"[^"]*mcp__/.test(code) ||
						/\+\s*'[^']*mcp__/.test(code);
					const hasEvalOrFunction = /\b(?:eval|Function)\s*\(/.test(code);
					const hasUnprovenSignal =
						hasGlobalThisToken ||
						hasReflectAccess ||
						hasJoinWithMcp ||
						hasComputedNonToolsBracket ||
						hasMcpConcatenation ||
						hasEvalOrFunction;
					const toolsWordCount = (code.match(/\btools\b/g) ?? []).length;
					const dynamicUnresolved =
						hasDynamicBracket ||
						hasEscapedAccess ||
						mentionsMcpWithoutAccess ||
						hasUnprovenSignal ||
						toolsWordCount > accesses.length;
					const onlyResourceAccess =
						accesses.length > 0 &&
						accesses.every(([, prop, bracket]) =>
							prop ? RESOURCE_TOOL_NAMES.has(prop) : bracket ? isResourceBracket(bracket) : false,
						);
					if (dynamicUnresolved) {
						waiting = enabled;
					} else if (matched.length > 0) {
						waiting = matched;
					} else if (!onlyResourceAccess && code.includes("mcp__")) {
						waiting = enabled;
					}
				}
			} else if (RESOURCE_TOOL_NAMES.has(tool.name)) {
				waiting = [];
			} else {
				const owner = toolOwners.get(event.toolName)?.split("\0", 1)[0];
				waiting = enabled.filter((server) => server.entry.name === owner);
			}
			await Promise.all(waiting.map((server) => ensureConnected(server, ctx.signal)));
		});

		// Pick up sign-ins done outside the session, such as `pi mcp login` run by the agent.
		pi.on("turn_start", async (_event, ctx) => {
			if (tokensAtSignIn.size > 0) await reconnectSignedIn(ctx);
		});

		// Servers registered or unregistered during the session connect or disconnect right away.
		pi.on("mcp_servers_change", async (_event, ctx) => {
			const { signal } = session;
			if (signal.aborted) return;
			const registered = registeredServers();
			overridden = registered.overridden;
			const next = new Map(registered.servers.map((server) => [server.entry.name, server]));
			// Unregistered servers and re-registered ones with a new config are dropped; the latter come back below.
			const removed = servers.filter(
				(server) =>
					server.entry.scope === "extension" &&
					next.get(server.entry.name)?.registeredConfig !== server.registeredConfig,
			);
			servers = servers.filter((server) => !removed.includes(server));
			for (const server of removed) hideTools(server.entry.name);
			const added = registered.servers.filter((server) => !findServer(server.entry.name));
			// A replacement must not open its transport while the old one is still closing: chain
			// every removed generation into the per-name cleanup registry and attach the pending
			// chain to the new server before publishing it, so every connect path waits first —
			// including replacements registered in a later event after an unregister.
			for (const server of removed) chainCleanup(server.entry.name, generationCleanup(server));
			for (const server of added) {
				const pending = cleanups.get(server.entry.name);
				if (pending) server.closing = pending;
			}
			servers.push(...added);
			emitChange();
			refreshRestoredOwners();
			ensureDiscoveryActive(ctx);
			syncResourceTools();
			await Promise.all(removed.map((server) => server.connection?.close()));
			// Newly registered servers connect right away only when policy is eager (or they own a
			// restored tool); lazy ones wait for first use, discovery, or Connect.
			const connecting = added.filter(shouldConnectEagerly);
			if (signal.aborted || connecting.length === 0) return;
			try {
				await Promise.all(connecting.map((server) => ensureConnected(server)));
				if (signal.aborted) {
					await Promise.all(connecting.map((server) => server.connection?.close()));
					return;
				}
			} catch (error) {
				ctx.ui.notify(`MCP failed to load: ${errorMessage(error)}`, "error");
				return;
			}
			if (signal.aborted) return;
			reportProblems(ctx, connecting);
		});

		// Branch switch restores tools again after session_start already fired. Reconnect the owners
		// of the newly restored names in the background, and let the next prompt wait for them
		// (bounded, like startup); a registration landing after that wait still activates via
		// core's restored-name anchor.
		pi.on("session_tree", async (_event, ctx) => {
			refreshRestoredOwners();
			const owners = restoredOwnerServers();
			if (owners.length === 0) return;
			waitedForStartup = false;
			const operation = Promise.allSettled(owners.map((server) => ensureConnected(server, ctx.signal))).then(
				() => undefined,
			);
			treeConnects = treeConnects ? Promise.all([treeConnects, operation]).then(() => undefined) : operation;
		});

		pi.on("session_shutdown", async () => {
			session.abort();
			const closing = connections();
			// Snapshot in-flight attempts too: a reconnect/sign-out dropping a client holds no
			// reference in `connections()` once detached, and its transport close must still land
			// before shutdown returns.
			const pendingAttempts = servers.flatMap((server) =>
				[server.ready, server.closing].filter((attempt): attempt is Promise<void> => attempt !== undefined),
			);
			const pendingCleanups = [...cleanups.values()];
			servers = [];
			emitChange();
			await Promise.all([
				...backgroundActions,
				...pendingAttempts,
				...closing.map((connection) => connection.close()),
				...pendingCleanups,
			]);
		});

		pi.registerCommand("mcp", {
			description: "Manage MCP servers: sign in, reconnect, enable or disable, and change exposure",
			getArgumentCompletions: (prefix) => {
				const [action, server, ...rest] = prefix.trimStart().split(/\s+/);
				if (rest.length > 0) return null;
				if (server === undefined) {
					return ["login", "logout", "reconnect"]
						.filter((item) => item.startsWith(action ?? ""))
						.map((item) => ({ value: `${item} `, label: item }));
				}
				if (action !== "login" && action !== "logout" && action !== "reconnect") return null;
				const items = servers
					.filter((candidate) => {
						if (action === "reconnect") return isEnabled(candidate);
						if (action === "login") return isEnabled(candidate) && usesOAuth(candidate);
						return usesOAuth(candidate);
					})
					.filter((candidate) => candidate.entry.name.startsWith(server))
					.map((candidate) => ({
						value: `${action} ${candidate.entry.name}`,
						label: candidate.entry.name,
						description: describeState(candidate),
					}));
				return items.length > 0 ? items : null;
			},
			handler: async (args, ctx) => {
				const [action, name, ...extra] = args.trim().split(/\s+/).filter(Boolean);
				if (action === undefined) {
					if (ctx.mode === "tui") await showMcpManager(ctx, (ui) => manage(ui, ctx));
					else {
						await pending;
						ctx.ui.notify(formatStatus(), "info");
					}
					return;
				}
				if (extra.length > 0) {
					ctx.ui.notify(MCP_USAGE, "warning");
					return;
				}
				await pending;
				switch (action) {
					case "login": {
						const server = await pickServer(name, ctx, oauthPick);
						if (server) await loginCommand(server, ctx);
						return;
					}
					case "logout": {
						const server = await pickServer(name, ctx, logoutPick);
						if (!server) return;
						const removed = await signOut(server);
						ctx.ui.notify(
							removed
								? `Signed out of MCP server "${server.entry.name}".`
								: `No stored credentials for MCP server "${server.entry.name}".`,
							"info",
						);
						return;
					}
					case "reconnect": {
						const server = await pickServer(name, ctx, {
							eligible: (candidate) => isEnabled(candidate),
							preferred: (candidate) =>
								candidate.connection?.state === "failed" || candidate.connection?.state === "disconnected",
							none: "No enabled MCP server to reconnect.",
						});
						if (!server) return;
						const failure = await reconnect(server);
						if (failure) ctx.ui.notify(failure, "error");
						else {
							ensureDiscoveryActive(ctx);
							ctx.ui.notify(
								`Reconnected to MCP server "${server.entry.name}" (${describeState(server)}).`,
								"info",
							);
						}
						return;
					}
					default:
						ctx.ui.notify(MCP_USAGE, "warning");
				}
			},
		});
	};
}

function defaultLoadConfig(ctx: ExtensionContext): LoadedMcpConfig {
	return loadMcpConfig({ agentDir: getAgentDir(), cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
}

export default createMcpExtension();
