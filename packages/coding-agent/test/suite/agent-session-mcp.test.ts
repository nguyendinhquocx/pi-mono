import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { SystemMessage, ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { createMcpToolName, type JsonRpcRequest, LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import type { SessionManager } from "../../src/core/session-manager.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import type { McpConnect, McpExposure, McpServerEntry } from "../../src/extensions/mcp/config.ts";
import { createMcpExtension, MCP_SERVERS_SECTION } from "../../src/extensions/mcp/index.ts";
import { createToolSearchExtension } from "../../src/extensions/tool-search/index.ts";
import { TOOL_SEARCH_DESCRIPTION } from "../../src/extensions/tool-search/tool.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import {
	createHarness,
	createTestUiContext,
	getAssistantTexts,
	getMessageText,
	type Harness,
	getToolResult as toolResult,
} from "./harness.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const SERVER_TOOLS = [
	{
		name: "search",
		description: "Search the docs.",
		inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		outputSchema: {
			type: "object",
			properties: { hits: { type: "array", items: { type: "string" } } },
			required: ["hits"],
		},
	},
	{
		name: "fail",
		description: "Always fails.",
		inputSchema: { type: "object", properties: {} },
		annotations: { title: "Fail", destructiveHint: true, readOnlyHint: false, idempotentHint: "yes" },
	},
	{ name: "shot", description: "Returns an image.", inputSchema: { type: "object", properties: {} } },
];

/**
 * Minimal MCP server over an in-memory transport. Records the tool calls it receives.
 * `initializeDelayMs` delays the answer to `initialize`; `Infinity` never answers.
 */
function createFakeServer(
	calls: string[],
	options: {
		listTools?: () => unknown[];
		resources?: boolean;
		instructions?: string;
		initializeDelayMs?: number;
		/** Held until it resolves; the initialize answer (and thus registration) cannot land before it. */
		initializeGate?: Promise<void>;
		onInitializeRequest?: () => void;
	} = {},
) {
	const {
		listTools = () => SERVER_TOOLS,
		resources = false,
		instructions,
		initializeDelayMs = 0,
		initializeGate,
		onInitializeRequest,
	} = options;
	const pair = createInMemoryTransportPair();
	const respond = (request: JsonRpcRequest): unknown => {
		switch (request.method) {
			case "initialize":
				return {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					capabilities: { tools: {}, ...(resources ? { resources: {} } : {}) },
					serverInfo: { name: "docs", version: "1.0.0" },
					...(instructions ? { instructions } : {}),
				};
			case "tools/list":
				return { tools: listTools() };
			case "resources/list":
				return {
					resources: [
						{ uri: "docs://intro", name: "intro", mimeType: "text/markdown", _meta: { x: 1 } },
						// MCP App user interfaces are left out.
						{ uri: "ui://docs/viewer", name: "viewer", mimeType: "text/html;profile=mcp-app" },
					],
				};
			case "resources/templates/list":
				return {
					resourceTemplates: [
						{ uriTemplate: "docs://pages/{slug}", name: "page", icons: [{ src: "data:image/png;base64,AAAA" }] },
					],
				};
			case "resources/read": {
				const { uri } = request.params as { uri: string };
				calls.push(`read:${uri}`);
				return { contents: [{ uri, mimeType: "text/markdown", text: `# ${uri}` }] };
			}
			case "tools/call": {
				const params = request.params as { name: string; arguments?: { query?: string } };
				calls.push(`${params.name}:${JSON.stringify(params.arguments ?? {})}`);
				if (params.name === "search") {
					const hits = [`${params.arguments?.query} guide`, `${params.arguments?.query} faq`];
					return { content: [{ type: "text", text: hits.join("\n") }], structuredContent: { hits } };
				}
				if (params.name === "shot") {
					return { content: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] };
				}
				return { content: [{ type: "text", text: "server exploded" }], isError: true };
			}
			default:
				return {};
		}
	};
	pair.server.onMessage((message) => {
		if (!("id" in message) || !("method" in message)) return;
		const request = message as JsonRpcRequest;
		const send = () => void pair.server.send({ jsonrpc: "2.0", id: request.id, result: respond(request) });
		if (request.method === "initialize") {
			onInitializeRequest?.();
			if (initializeGate) void initializeGate.then(() => send());
			else if (initializeDelayMs === 0) queueMicrotask(send);
			else if (Number.isFinite(initializeDelayMs)) setTimeout(send, initializeDelayMs);
			// Infinity: never answers.
		} else queueMicrotask(send);
	});
	return pair;
}

describe("AgentSession MCP integration", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(
		exposure: McpExposure,
		listTools?: () => unknown[],
		options: {
			autoEnableCodemode?: boolean;
			builtInTools?: string[];
			/** `--tools` and `--exclude-tools`. */
			allowedToolNames?: string[];
			excludedToolNames?: string[];
			/** Session to continue. */
			sessionManager?: SessionManager;
			/** Whether to wait for `mcp__docs__search` to register. Default: true. */
			waitForTools?: boolean;
			extensionFactories?: ExtensionFactory[];
			toolExposure?: Record<string, McpExposure>;
			/** Connect policy for the fixture server. Default: `eager`, so legacy exposure/activation tests keep their connect-at-start timing; lazy tests pass `auto`/`lazy` explicitly. */
			connect?: McpConnect;
			resources?: boolean;
			withoutToolSearch?: boolean;
			description?: string;
			instructions?: string;
		} = {},
	) {
		const {
			builtInTools,
			allowedToolNames,
			excludedToolNames,
			sessionManager,
			waitForTools = true,
			extensionFactories = [],
			toolExposure,
			connect = "eager",
			resources,
			withoutToolSearch,
			description,
			instructions,
			...configOptions
		} = options;
		const calls: string[] = [];
		const notifications: string[] = [];
		const servers: ReturnType<typeof createFakeServer>["server"][] = [];
		const entry: McpServerEntry = {
			name: "docs",
			config: {
				url: "http://unused.invalid",
				exposure,
				connect,
				...(toolExposure ? { toolExposure } : {}),
				...(description ? { description } : {}),
			},
			source: "test",
		};
		// `builtInTools` are the built-in tools active at the start. The MCP extension activates codemode
		// or tool_search.
		const harness = await createHarness({
			initialActiveToolNames: allowedToolNames ?? builtInTools ?? [],
			allowedToolNames,
			excludedToolNames,
			sessionManager,
			extensionFactories: [
				...extensionFactories,
				createCodemodeExtension(),
				...(withoutToolSearch ? [] : [createToolSearchExtension()]),
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [], ...configOptions }),
					createTransport: () => {
						const pair = createFakeServer(calls, { listTools, resources, instructions });
						servers.push(pair.server);
						void pair.server.start();
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		// The first prompt waits only for servers with direct tools; wait for the others here.
		if (waitForTools) {
			await vi.waitFor(() =>
				expect(harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
			);
		}
		return { harness, calls, servers, notifications };
	}

	function declaredToolNames(harness: Harness): string[] {
		return harness.session.messages
			.filter((message): message is SystemMessage => message.role === "system")
			.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name));
	}

	/** The `mcp_servers` prompt section as the model currently has it. */
	function serversSection(harness: Harness): string | null | undefined {
		let section: string | null | undefined;
		for (const message of harness.session.messages) {
			if (message.role === "system" && message.sections && MCP_SERVERS_SECTION in message.sections) {
				section = message.sections[MCP_SERVERS_SECTION];
			}
		}
		return section;
	}

	function nestedToolNames(harness: Harness): string[] {
		return harness.session.getCallableToolNames();
	}

	it("keeps MCP tools when --tools names no MCP tool", async () => {
		for (const exposure of ["codemode", "deferred"] as const) {
			const { harness } = await setup(exposure, undefined, {
				allowedToolNames: ["read", "codemode"],
				resources: true,
			});
			expect(harness.session.getActiveToolNames()).toEqual(["read", "codemode"]);
			expect(nestedToolNames(harness)).toEqual(
				expect.arrayContaining(["mcp__docs__search", "mcp__docs__fail", "list_mcp_resources", "read_mcp_resource"]),
			);
			expect(harness.session.getAllTools().map((tool) => tool.name)).not.toContain("bash");
		}

		// A direct MCP tool stays registered but is declared only when --tools names it.
		const { harness } = await setup("codemode", undefined, {
			allowedToolNames: ["codemode"],
			toolExposure: { fail: "direct" },
		});
		await vi.waitFor(() =>
			expect(harness.session.getAllTools().map((tool) => tool.name)).toContain("mcp__docs__fail"),
		);
		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
	});

	it("removes MCP tools with --no-tools", async () => {
		// The first prompt waits for servers with direct tools, so their tools would be registered by then.
		const { harness, servers } = await setup("direct", undefined, { allowedToolNames: [], waitForTools: false });
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("go");

		expect(servers).toHaveLength(1);
		expect(harness.session.getAllTools()).toEqual([]);
		expect(harness.session.getActiveToolNames()).toEqual([]);
	});

	it("does not declare unnamed MCP tools restored from the transcript", async () => {
		const first = await setup("direct");
		first.harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await first.harness.session.prompt("first");
		await first.harness.session.prompt("second");
		expect(declaredToolNames(first.harness)).toContain("mcp__docs__search");

		// Like `pi --tools read,codemode -c` followed by /tree.
		const second = await setup("direct", undefined, {
			allowedToolNames: ["read", "codemode"],
			sessionManager: first.harness.sessionManager,
		});
		const firstAssistant = second.harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!firstAssistant) throw new Error("No assistant entry");
		await second.harness.session.navigateTree(firstAssistant.id);

		// The transcript's loadout is restored without the MCP tools it declared.
		expect(second.harness.session.getActiveToolNames()).toEqual([]);
		expect(second.harness.session.getAllTools().map((tool) => tool.name)).toContain("mcp__docs__search");
	});

	it("lets tool_search declare unnamed MCP tools when --tools names it", async () => {
		const { harness } = await setup("deferred", undefined, { allowedToolNames: ["tool_search"] });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("loaded"),
		]);
		await harness.session.prompt("load");

		expect(harness.session.getActiveToolNames()).toEqual(["tool_search", "mcp__docs__search"]);
	});

	it("filters MCP tools by the mcp__ entries of --tools", async () => {
		const { harness } = await setup("codemode", undefined, {
			allowedToolNames: ["codemode", "mcp__docs__s*"],
			resources: true,
			toolExposure: { shot: "direct" },
		});
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toEqual(["codemode", "mcp__docs__shot"]));
		const registered = harness.session.getAllTools().map((tool) => tool.name);
		expect(registered).toEqual(expect.arrayContaining(["mcp__docs__search", "mcp__docs__shot"]));
		expect(registered).not.toContain("mcp__docs__fail");
		expect(registered).not.toContain("list_mcp_resources");
	});

	it("removes MCP tools matching --exclude-tools patterns", async () => {
		const { harness } = await setup("codemode", undefined, {
			allowedToolNames: ["codemode"],
			excludedToolNames: ["mcp__docs__f*"],
		});
		const registered = harness.session.getAllTools().map((tool) => tool.name);
		expect(registered).toContain("mcp__docs__search");
		expect(registered).not.toContain("mcp__docs__fail");
	});

	it("exposes codemode-only MCP tools through codemode and hides them from the model", async () => {
		const { harness, calls } = await setup("codemode");
		const searchName = createMcpToolName("docs", "search");
		// MCP tools resolve to their CallToolResult, errors included.
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const [a, b] = await Promise.allSettled([
								tools.${searchName}({ query: "mcp" }),
								tools.${searchName}({ query: "pi" }),
							]);
							const failure = await tools.mcp__docs__fail({});
							const shot = await tools.mcp__docs__shot({});
							image(shot.content[0]);
							text(JSON.stringify({
								hits: [...a.value.structuredContent.hits, ...b.value.structuredContent.hits],
								failed: failure.isError,
								failure: failure.content[0].text,
								found: ALL_TOOLS.filter((tool) => tool.name.includes("search")).map((tool) => tool.name),
							}));
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("search the docs");

		// Exec was activated for the codemode-exposed server; MCP tools are never declared.
		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(declaredToolNames(harness)).toEqual(["codemode"]);
		expect(nestedToolNames(harness)).toEqual([searchName, "mcp__docs__fail", "mcp__docs__shot"]);
		// The description lists neither the server nor its tools; scripts search for them.
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(codemode?.description).not.toContain("mcp__docs");
		expect(codemode?.description).not.toContain("Shared MCP Types:");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		// Output items keep the order the script produced them in; each image follows the path it was saved to.
		const savedPath = /^\[Image saved to (\S+\.png) \(image\/png, \d+B\)\]$/.exec(
			(result.content[1] as { text: string }).text,
		)?.[1];
		expect(savedPath).toBeDefined();
		try {
			expect(readFileSync(savedPath!).toString("base64")).toBe(TINY_PNG_BASE64);
		} finally {
			if (savedPath) rmSync(savedPath, { force: true });
		}
		expect(result.content[2]).toEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
		expect(JSON.parse((result.content[3] as { text: string }).text)).toEqual({
			hits: ["mcp guide", "mcp faq", "pi guide", "pi faq"],
			failed: true,
			failure: "server exploded",
			found: [searchName],
		});
		expect(result.content).toHaveLength(4);
		expect(calls).toEqual(['search:{"query":"mcp"}', 'search:{"query":"pi"}', "fail:{}", "shot:{}"]);
	});

	it("keeps codemode-only MCP tools callable across tree navigation", async () => {
		const { harness } = await setup("codemode");
		const searchName = createMcpToolName("docs", "search");
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(nestedToolNames(harness)).toContain(searchName);

		const firstAssistant = harness.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		if (!firstAssistant) throw new Error("No assistant entry");
		await harness.session.navigateTree(firstAssistant.id);

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(nestedToolNames(harness)).toContain(searchName);
	});

	// Regression: #10239.
	it.each([false, true])("routes tools whose names differ only in - and _ (reverse: %s)", async (reverse) => {
		const tools = [
			{ name: "read-file", description: "dashed", inputSchema: { type: "object", properties: {} } },
			{ name: "read_file", description: "underscored", inputSchema: { type: "object", properties: {} } },
		];
		if (reverse) tools.reverse();
		const { harness, calls } = await setup("codemode", () => [...tools, ...SERVER_TOOLS]);
		const code = `for (const query of ["dashed", "underscored"]) await tools[(await searchTools(query))[0].name]({});`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(calls).toEqual(["read-file:{}", "read_file:{}"]);
	});

	it("rejects direct model calls to codemode-only MCP tools", async () => {
		const { harness, calls } = await setup("codemode");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall(createMcpToolName("docs", "search"), { query: "x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "mcp__docs__search");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toBe("Tool mcp__docs__search not found");
		expect(calls).toEqual([]);
	});

	it("declares directly exposed MCP tools to the model", async () => {
		const { harness } = await setup("direct");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", { query: "direct" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(declaredToolNames(harness)).toEqual(["mcp__docs__search", "mcp__docs__fail", "mcp__docs__shot"]);
		expect(harness.session.getActiveToolNames()).not.toContain("codemode");
		// Boolean annotation hints are passed on for permission extensions.
		const annotations = new Map(harness.session.getAllTools().map((tool) => [tool.name, tool.annotations]));
		expect(annotations.get("mcp__docs__fail")).toEqual({ destructiveHint: true, readOnlyHint: false });
		expect(annotations.get("mcp__docs__search")).toBeUndefined();
		const result = toolResult(harness, "mcp__docs__search");
		expect(getMessageText(result)).toBe("direct guide\ndirect faq");
	});

	it.each(["direct", "codemode"] as const)(
		"withdraws and restores %s MCP tools the server changes",
		async (exposure) => {
			let tools = SERVER_TOOLS;
			const { harness, servers } = await setup(exposure, () => tools);
			harness.setResponses([fauxAssistantMessage("ready")]);
			await harness.session.prompt("start");
			// Direct tools are declared to the model, codemode tools are only callable from codemode.
			const reachable = () =>
				exposure === "direct" ? harness.session.getActiveToolNames() : nestedToolNames(harness);
			const listChanged = async () => {
				await servers[0].send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
				await new Promise((resolve) => setTimeout(resolve, 10));
			};
			expect(reachable()).toContain("mcp__docs__fail");

			tools = SERVER_TOOLS.filter((tool) => tool.name !== "fail");
			await listChanged();
			expect(reachable()).not.toContain("mcp__docs__fail");
			expect(reachable()).toContain("mcp__docs__search");
			const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
			expect(codemode?.description ?? "").not.toContain("mcp__docs__fail");

			tools = SERVER_TOOLS;
			await listChanged();
			expect(reachable()).toContain("mcp__docs__fail");
		},
	);

	it("lists and reads resources with Codex's resource tools", async () => {
		const { harness, calls } = await setup("direct", undefined, { resources: true });
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("list_mcp_resources", {}),
					fauxToolCall("list_mcp_resource_templates", { server: "docs" }),
					fauxToolCall("read_mcp_resource", { server: "docs", uri: "docs://pages/setup" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("read_mcp_resource", { server: "nope", uri: "docs://x" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("read");

		// The resource tools take the exposure of the servers they reach.
		expect(harness.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]),
		);
		expect(JSON.parse(getMessageText(toolResult(harness, "list_mcp_resources")))).toEqual({
			resources: [{ server: "docs", uri: "docs://intro", name: "intro", mimeType: "text/markdown" }],
		});
		expect(JSON.parse(getMessageText(toolResult(harness, "list_mcp_resource_templates")))).toEqual({
			server: "docs",
			resourceTemplates: [{ server: "docs", uriTemplate: "docs://pages/{slug}", name: "page" }],
		});
		const results = harness.session.messages.filter(
			(message): message is ToolResultMessage =>
				message.role === "toolResult" && message.toolName === "read_mcp_resource",
		);
		expect(getMessageText(results[0])).toBe("# docs://pages/setup");
		expect(results[1].isError).toBe(true);
		expect(getMessageText(results[1])).toBe('MCP server "nope" has no resources. Servers with resources: docs');
		expect(calls).toEqual(["read:docs://pages/setup"]);
		const annotations = harness.session.getAllTools().find((tool) => tool.name === "read_mcp_resource");
		expect(annotations?.annotations).toEqual({ readOnlyHint: true });
	});

	it("makes the resource tools callable from codemode for codemode servers", async () => {
		const { harness, calls } = await setup("codemode", undefined, { resources: true });
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const listed = await tools.list_mcp_resources({ server: "docs" });
const read = await tools.read_mcp_resource({ server: "docs", uri: listed.resources[0].uri });
return { uris: listed.resources.map((r) => r.uri), text: read.contents[0].text };`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("read");

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual({
			uris: ["docs://intro"],
			text: "# docs://intro",
		});
		expect(calls).toEqual(["read:docs://intro"]);
	});

	it("applies per-tool exposure overrides", async () => {
		const { harness } = await setup("hidden", undefined, { toolExposure: { search: "direct", "s*": "codemode" } });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		// `search` is declared, `shot` is only callable from codemode, `fail` keeps the server's `hidden`.
		expect(declaredToolNames(harness)).toEqual(["codemode", "mcp__docs__search"]);
		expect(nestedToolNames(harness)).toEqual(["mcp__docs__search", "mcp__docs__shot"]);
		const codemode = harness.session.agent.state.tools.find((tool) => tool.name === "codemode");
		expect(codemode?.description).not.toContain("mcp__docs__shot");
		expect(codemode?.description).not.toContain("mcp__docs__fail");
	});

	it("describes the server with its configured description and returns its instructions to scripts", async () => {
		const { harness } = await setup("codemode", undefined, {
			description: "Search the product docs",
			instructions: "Always search before reading.",
			builtInTools: ["tool_search"],
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const docs = await describeNamespace("mcp__docs");
const aliases = await Promise.all(["docs", "mcp__docs"].map((name) => describeNamespace(name)));
return { docs, sameForAliases: aliases.every((alias) => JSON.stringify(alias) === JSON.stringify(docs)), none: await describeNamespace("mcp__nope") };`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		// The instructions stay out of every tool description.
		const description = (name: string) =>
			harness.session.agent.state.tools.find((tool) => tool.name === name)?.description ?? "";
		expect(description("codemode")).not.toContain("mcp__docs");
		expect(description("tool_search")).toBe(TOOL_SEARCH_DESCRIPTION);
		for (const name of ["codemode", "tool_search"]) expect(description(name)).not.toContain("Always search");
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual({
			docs: {
				name: "mcp__docs",
				description: "Search the product docs",
				instructions: "Always search before reading.",
				tools: ["mcp__docs__search", "mcp__docs__fail", "mcp__docs__shot"],
			},
			sameForAliases: true,
		});
		// The system prompt lists the server with its configured description rather than its instructions.
		expect(serversSection(harness)).toContain("- mcp__docs (codemode): Search the product docs");
	});

	it("lists servers by the first line of their instructions without a configured description", async () => {
		const { harness } = await setup("deferred", undefined, { instructions: "Docs search.\nLong guidance." });
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("go");

		const section = serversSection(harness);
		expect(section).toContain("- mcp__docs (tool_search): Docs search.\n");
		expect(section).not.toContain("Long guidance");
	});

	it("does not activate codemode when autoEnableCodemode is false", async () => {
		const { harness, notifications } = await setup("codemode", undefined, { autoEnableCodemode: false });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual([]);
		expect(nestedToolNames(harness)).toContain("mcp__docs__search");
		expect(notifications).toEqual([
			"MCP tools are only reachable from the codemode or tool_search tool, but neither is active (autoEnableCodemode is false); they cannot be called.",
		]);
	});

	it("treats codemode MCP tools as reachable through an active tool_search", async () => {
		const { harness, notifications } = await setup("codemode", undefined, {
			autoEnableCodemode: false,
			builtInTools: ["tool_search"],
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", { query: "loaded" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(harness.session.getActiveToolNames()).toEqual(["tool_search", "mcp__docs__search"]);
		expect(getMessageText(toolResult(harness, "mcp__docs__search"))).toBe("loaded guide\nloaded faq");
		expect(notifications).toEqual([]);
	});

	it("reaches deferred MCP tools through codemode when tool_search is not available", async () => {
		const { harness, notifications } = await setup("deferred", undefined, {
			builtInTools: ["codemode"],
			withoutToolSearch: true,
		});
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
		expect(nestedToolNames(harness)).toContain("mcp__docs__search");
		expect(notifications).toEqual([]);
	});

	it("warns when deferred MCP tools have neither tool_search nor codemode", async () => {
		const { harness, notifications } = await setup("deferred", undefined, { withoutToolSearch: true });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual([]);
		expect(notifications).toEqual([
			"MCP tools are only reachable from the codemode or tool_search tool, but neither is active; they cannot be called.",
		]);
	});

	it("does not warn about unreachable MCP tools inside a subagent-tab child", async () => {
		process.env.PI_SUBAGENT_TAB_ID = "test-child";
		try {
			const { harness, notifications } = await setup("deferred", undefined, { withoutToolSearch: true });
			harness.setResponses([fauxAssistantMessage("ready")]);
			await harness.session.prompt("start");

			expect(harness.session.getActiveToolNames()).toEqual([]);
			expect(notifications).toEqual([]);
		} finally {
			delete process.env.PI_SUBAGENT_TAB_ID;
		}
	});

	it("tells scripts what directly exposed MCP tools resolve to", async () => {
		const { harness } = await setup("direct");
		harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "codemode"]);
		const search = harness.session.agent.state.tools.find((tool) => tool.name === "mcp__docs__search");
		const fail = harness.session.agent.state.tools.find((tool) => tool.name === "mcp__docs__fail");
		expect(search?.description).toContain(
			"Codemode: `tools.mcp__docs__search(args)` resolves to `{ content, structuredContent?: { hits }, isError? }`.",
		);
		expect(fail?.description).toContain(
			"Codemode: `tools.mcp__docs__fail(args)` resolves to `{ content, structuredContent?, isError? }`.",
		);
	});

	it("activates another extension's codemode tool when it reaches other tools", async () => {
		const otherExec: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "codemode",
				label: "codemode",
				description: "Another extension's codemode tool.",
				parameters: Type.Object({}),
				defaultActive: false,
				reachesTools: () => "all",
				execute: async () => ({ content: [], details: undefined }),
			});
		};
		const { harness } = await setup("codemode", undefined, { extensionFactories: [otherExec] });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual(["codemode"]);
	});

	it("does not activate another extension's tool named codemode", async () => {
		// Registered first, so it wins over the codemode extension's codemode.
		const otherExec: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "codemode",
				label: "codemode",
				description: "Another extension's codemode tool.",
				parameters: Type.Object({}),
				defaultActive: false,
				execute: async () => ({ content: [], details: undefined }),
			});
		};
		const { harness } = await setup("codemode", undefined, { extensionFactories: [otherExec] });
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(harness.session.getActiveToolNames()).toEqual([]);
	});

	/** A server named `slow` whose answer to `initialize` takes `initializeDelayMs`, without waiting for it. */
	async function setupSlow(
		config: {
			exposure?: McpExposure;
			toolExposure?: Record<string, McpExposure>;
			connect?: McpConnect;
			name?: string;
			instructions?: string;
		},
		initializeDelayMs: number,
		startupWaitMs?: number,
	) {
		const calls: string[] = [];
		const notifications: string[] = [];
		const { name = "slow", instructions, ...serverConfig } = config;
		const entry: McpServerEntry = { name, config: { url: "http://unused.invalid", ...serverConfig }, source: "test" };
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: [entry], errors: [] }),
					createTransport: () => {
						const pair = createFakeServer(calls, { initializeDelayMs, instructions });
						void pair.server.start();
						return pair.client;
					},
					...(startupWaitMs === undefined ? {} : { startupWaitMs }),
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		return { harness, calls, notifications };
	}

	it("does not hold the first prompt for codemode servers that are still connecting", async () => {
		// The server never answers `initialize`.
		const { harness } = await setupSlow({}, Number.POSITIVE_INFINITY);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(getAssistantTexts(harness)).toEqual(["ready"]);
		// Codemode is activated from the config, before the server connects.
		expect(declaredToolNames(harness)).toEqual(["codemode"]);
	});

	it("keeps the codemode description unchanged when the server connects", async () => {
		const { harness } = await setupSlow({ connect: "eager" }, 20);
		const description = () => harness.session.agent.state.tools.find((tool) => tool.name === "codemode")?.description;
		const before = description();
		expect(before).toBeDefined();
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search"));
		expect(description()).toBe(before);
	});

	it("lists a server before it connects and appends its summary with the next prompt", async () => {
		const { harness } = await setupSlow({ instructions: "Slow docs.\nMore.", connect: "eager" }, 300);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

		await harness.session.prompt("first");
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__slow__search"));
		await harness.session.prompt("second");

		const systemMessages = harness.session.messages.filter(
			(message): message is SystemMessage => message.role === "system",
		);
		// The first request lists the server by name; its summary follows as an appended patch.
		expect(systemMessages).toHaveLength(2);
		expect(systemMessages[0].sections?.[MCP_SERVERS_SECTION]).toContain("- mcp__slow (codemode)\n");
		expect(systemMessages[1].sections).toEqual({
			[MCP_SERVERS_SECTION]: expect.stringContaining("- mcp__slow (codemode): Slow docs."),
		});
		expect(harness.session.messages.indexOf(systemMessages[1])).toBeGreaterThan(
			harness.session.messages.findIndex((message) => message.role === "assistant"),
		);
	});

	it("waits for servers with direct tools before listing the servers", async () => {
		const { harness } = await setupSlow(
			{ exposure: "direct", toolExposure: { shot: "codemode" }, instructions: "Slow docs." },
			30,
		);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(serversSection(harness)).toContain("- mcp__slow (codemode): Slow docs.");
	});

	it("leaves servers with only direct tools out of the servers section", async () => {
		const { harness } = await setupSlow({ exposure: "direct" }, 0);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(serversSection(harness)).toBeUndefined();
	});

	it("waits for the servers a codemode script names", async () => {
		const { harness, calls } = await setupSlow({}, 30);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return (await tools.mcp__slow__search({ query: "q" })).structuredContent;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		expect(JSON.parse(getMessageText(result).split("\n").at(-1) ?? "")).toEqual({ hits: ["q guide", "q faq"] });
		expect(calls).toEqual(['search:{"query":"q"}']);
	});

	it("waits for servers whose script identifiers differ from their names", async () => {
		const { harness, calls } = await setupSlow({ name: "slow-docs" }, 30);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `await tools.mcp__slow_docs__search({ query: "q" });
const names = ["slow-docs", "slow_docs", "mcp__slow-docs", "mcp__slow_docs"];
return [...new Set(await Promise.all(names.map(async (name) => (await describeNamespace(name))?.name)))];`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(toolResult(harness, "codemode").isError).toBe(false);
		expect(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1)).toBe('["mcp__slow_docs"]');
		expect(calls).toEqual(['search:{"query":"q"}']);
	});

	it("does not wait for servers a codemode script does not name", async () => {
		const { harness } = await setupSlow({}, Number.POSITIVE_INFINITY);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return 1 + 1;" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1)).toBe("2");
	});

	it("waits for servers before tool_search searches", async () => {
		const { harness } = await setupSlow({ exposure: "deferred" }, 30);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("mcp__slow__search", { query: "late" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getMessageText(toolResult(harness, "mcp__slow__search"))).toBe("late guide\nlate faq");
	});

	it("holds the first prompt for servers with direct tools", async () => {
		const { harness } = await setupSlow({ exposure: "direct" }, 30);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(declaredToolNames(harness)).toContain("mcp__slow__search");
	});

	it("holds the first prompt for servers with direct tools only up to startupWaitMs", async () => {
		const { harness, notifications } = await setupSlow({ exposure: "direct" }, Number.POSITIVE_INFINITY, 20);
		harness.setResponses([fauxAssistantMessage("ready")]);

		await harness.session.prompt("start");

		expect(getAssistantTexts(harness)).toEqual(["ready"]);
		// The resource tools register up front with the server's direct exposure; the slow server's
		// own tools are not declared yet.
		expect(harness.session.getActiveToolNames()).toEqual([
			"list_mcp_resources",
			"list_mcp_resource_templates",
			"read_mcp_resource",
		]);
		expect(notifications).toEqual(["MCP servers are still connecting; their tools become available once connected."]);
	});

	it("does not let codemode call itself or inactive direct tools", async () => {
		const { harness } = await setup("direct");
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");
		harness.session.setActiveToolsByName(["codemode", "mcp__docs__search"]);

		expect(nestedToolNames(harness)).toEqual(["mcp__docs__search"]);
	});

	it("finds tools from scripts with searchTools() and describeTool()", async () => {
		const { harness, calls } = await setup("codemode");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `
							const [match] = await searchTools("search the docs", { limit: 1 });
							const none = await searchTools("docs", { namespace: "mcp__other" });
							const declaration = await describeTool(match.name);
							const result = await tools[match.name]({ query: "found" });
							text(JSON.stringify({
								name: match.name,
								sameAsAllTools: ALL_TOOLS.find((tool) => tool.name === match.name).description === match.description,
								none: none.length,
								declared: declaration.includes("codemode tool declaration:"),
								missing: (await describeTool("nope")) === undefined,
								hits: result.structuredContent.hits,
							}));
						`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		const result = toolResult(harness, "codemode");
		expect(result.isError).toBe(false);
		expect(JSON.parse((result.content[1] as { text: string }).text)).toEqual({
			name: "mcp__docs__search",
			sameAsAllTools: true,
			none: 0,
			declared: true,
			missing: true,
			hits: ["found guide", "found faq"],
		});
		expect(calls).toEqual(['search:{"query":"found"}']);
	});

	it("activates tool_search for deferred MCP tools and keeps loaded tools declared on the branch", async () => {
		// No built-in tools are active; the MCP extension activates tool_search, not codemode.
		const { harness, calls } = await setup("deferred");
		const searchName = createMcpToolName("docs", "search");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall(searchName, { query: "loaded" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("find a docs tool");

		expect(harness.session.getActiveToolNames()).toEqual(["tool_search", searchName]);
		// The description does not depend on the connected servers.
		const toolSearch = harness.session.agent.state.tools.find((tool) => tool.name === "tool_search");
		expect(toolSearch?.description).toBe(TOOL_SEARCH_DESCRIPTION);

		const search = toolResult(harness, "tool_search");
		expect(getMessageText(search)).toBe(
			`Loaded 1 tool. They are available from your next call:\n- ${searchName}: Search the docs.`,
		);
		// Only the loaded tool is added; earlier declarations are not repeated.
		const loadMessages = harness.session.messages.filter(
			(message): message is SystemMessage =>
				message.role === "system" && (message.toolsAdded ?? []).some((tool) => tool.name === searchName),
		);
		expect(loadMessages).toHaveLength(1);
		expect(loadMessages[0].toolsAdded?.map((tool) => tool.name)).toEqual([searchName]);
		expect(getMessageText(toolResult(harness, searchName))).toBe("loaded guide\nloaded faq");
		expect(calls).toEqual(['search:{"query":"loaded"}']);

		// Loads are recorded in the transcript: navigating back before the load drops the tool,
		// navigating to a later entry restores it.
		const branch = harness.sessionManager.getBranch();
		const firstUser = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
		const last = branch.at(-1);
		if (!firstUser || !last) throw new Error("Missing entries");
		await harness.session.navigateTree(firstUser.id);
		expect(harness.session.getActiveToolNames()).not.toContain(searchName);
		await harness.session.navigateTree(last.id);
		expect(harness.session.getActiveToolNames()).toContain(searchName);
	});

	it("finds nothing to load when every matching tool is already declared", async () => {
		const { harness } = await setup("direct", undefined, { builtInTools: ["tool_search"] });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "docs" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(getMessageText(toolResult(harness, "tool_search"))).toBe("No matching tools found.");
	});
});

describe("AgentSession MCP servers registered by extensions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** `configured` are the mcp.json servers; `plugins` register servers through the extension API. */
	async function setup(plugins: ExtensionFactory | ExtensionFactory[], configured: McpServerEntry[] = []) {
		const connected: McpServerEntry[] = [];
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				...(Array.isArray(plugins) ? plugins : [plugins]),
				createCodemodeExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: configured, errors: [] }),
					createTransport: (entry) => {
						connected.push(entry);
						const pair = createFakeServer([]);
						void pair.server.start();
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
		// `/reload` emits session_start only to bound extensions.
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		return { harness, connected };
	}

	it("connects servers registered while extensions load", async () => {
		const { harness, connected } = await setup((pi) => {
			pi.registerMcpServer("plugin", { url: "http://plugin.invalid", exposure: "direct" });
		});
		harness.setResponses([fauxAssistantMessage("ready")]);
		await harness.session.prompt("start");

		expect(connected.map((entry) => [entry.name, entry.scope])).toEqual([["plugin", "extension"]]);
		expect(harness.session.getActiveToolNames()).toContain("mcp__plugin__search");
	});

	it("connects and disconnects servers registered during the session", async () => {
		let api: ExtensionAPI | undefined;
		const { harness, connected } = await setup((pi) => {
			api = pi;
		});
		if (!api) throw new Error("No extension API");
		const pi = api;

		pi.registerMcpServer("late", { url: "http://late.invalid", connect: "eager" });
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__late__search"));
		expect(connected.map((entry) => entry.name)).toEqual(["late"]);
		// Codemode-exposed tools need the codemode tool, which is activated for them.
		expect(harness.session.getActiveToolNames()).toContain("codemode");

		pi.unregisterMcpServer("late");
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).not.toContain("mcp__late__search"));
	});

	// "my_docs" shares the namespace of "my-docs" (#10239).
	it.each(["my-docs", "my_docs"])("prefers the mcp.json server over a registered %s", async (name) => {
		const configured: McpServerEntry = {
			name: "my-docs",
			config: { url: "http://config.invalid", connect: "eager" },
			source: "mcp.json",
		};
		const { connected } = await setup(
			(pi) => {
				pi.registerMcpServer(name, { url: "http://plugin.invalid" });
			},
			[configured],
		);
		await vi.waitFor(() => expect(connected).toEqual([configured]));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(connected).toEqual([configured]);
	});

	it("rejects names another extension registered", async () => {
		const errors: string[] = [];
		await setup([
			(pi) => {
				pi.registerMcpServer("taken", { url: "http://x.invalid" });
				// Registering again replaces the extension's own registration.
				pi.registerMcpServer("taken", { url: "http://y.invalid" });
				pi.registerMcpServer("my-server", { url: "http://x.invalid" });
			},
			(pi) => {
				for (const name of ["taken", "my_server"]) {
					try {
						pi.registerMcpServer(name, { url: "http://z.invalid" });
					} catch (caught) {
						errors.push(String(caught));
					}
				}
			},
		]);
		expect(errors).toEqual([
			expect.stringMatching(/MCP server "taken" is already registered by extension/),
			// Names that differ only in - and _ share a namespace (#10239).
			'Error: MCP server "my_server" conflicts with registered server "my-server"',
		]);
	});

	it("reports registered servers when no extension connects them", async () => {
		const harness = await createHarness({
			extensionFactories: [(pi) => pi.registerMcpServer("orphan", { url: "http://orphan.invalid" })],
		});
		harnesses.push(harness);
		const errors: string[] = [];
		await harness.session.bindExtensions({ onError: (error) => errors.push(error.error) });

		expect(errors).toEqual([expect.stringContaining('MCP server "orphan" is registered, but no loaded extension')]);
	});
});

describe("AgentSession MCP tools after resume and reload", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/**
	 * A deferred `docs` server that answers `initialize` after `initializeDelayMs`; `connected` counts
	 * its connections. `/reload` loads the extensions again.
	 */
	async function setup(
		sessionManager?: SessionManager,
		extensionFactories: ExtensionFactory[] = [],
		initializeDelayMs = 0,
		options?: {
			startupWaitMs?: number;
			initializeGate?: () => Promise<void> | undefined;
			onInitializeRequest?: () => void;
			providerLog?: Array<{ tools: string[] }>;
		},
	) {
		const connected: string[] = [];
		const servers: McpServerEntry[] = [
			{ name: "docs", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" },
		];
		const factories = [
			...extensionFactories,
			...(options?.providerLog
				? [
						(pi: ExtensionAPI) => {
							pi.on("turn_start", () => {
								options.providerLog!.push({ tools: [...pi.getActiveTools()] });
							});
						},
					]
				: []),
			createToolSearchExtension(),
			createMcpExtension({
				loadConfig: () => ({ servers, errors: [] }),
				createTransport: (entry) => {
					connected.push(entry.name);
					const pair = createFakeServer([], {
						initializeDelayMs,
						initializeGate: options?.initializeGate?.(),
						onInitializeRequest: options?.onInitializeRequest,
					});
					void pair.server.start();
					return pair.client;
				},
				...(options?.startupWaitMs === undefined ? {} : { startupWaitMs: options.startupWaitMs }),
			}),
		];
		let extensions = await createTestExtensionsResult(factories);
		const resourceLoader = {
			...createTestResourceLoader(),
			getExtensions: () => extensions,
			reload: async () => {
				extensions = await createTestExtensionsResult(factories);
			},
		};
		const harness = await createHarness({ resourceLoader, sessionManager });
		harnesses.push(harness);
		// `/reload` emits session_start only to bound extensions.
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		return { harness, connected };
	}

	async function loadDocsSearch(harness: Harness) {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("loaded"),
		]);
		await harness.session.prompt("load");
		expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search");
	}

	it("declares tools tool_search loaded again on resume once their server connects", async () => {
		const first = await setup();
		await loadDocsSearch(first.harness);

		// The session restores its tools before the server connects again.
		const second = await setup(first.harness.sessionManager);
		await vi.waitFor(() => expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		second.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp__docs__search", { query: "again" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await second.harness.session.prompt("use it");

		expect(getMessageText(toolResult(second.harness, "mcp__docs__search"))).toBe("again guide\nagain faq");
		const removals = second.harness.session.messages.filter(
			(message) => message.role === "system" && (message.toolsRemoved ?? []).length > 0,
		);
		expect(removals).toEqual([]);
	});

	it.each([
		["drops", ["read"], false],
		["keeps", undefined, true],
	] as const)(
		"%s restored tools when an extension sets the loadout before they register",
		async (_, loadout, kept) => {
			const first = await setup();
			await loadDocsSearch(first.harness);

			// Like plan mode restoring its tools, or an extension adding one to the current loadout.
			const setLoadout: ExtensionFactory = (pi) => {
				pi.on("session_start", () => pi.setActiveTools(loadout ? [...loadout] : [...pi.getActiveTools(), "read"]));
			};
			const second = await setup(first.harness.sessionManager, [setLoadout]);
			if (kept) {
				await vi.waitFor(() => expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
			} else {
				// Dropped from the selection at session_start: the owner is not eager-connected, so
				// nothing spawns and the tool never registers or activates.
				await new Promise((resolve) => setTimeout(resolve, 150));
				expect(second.harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");
				expect(second.connected).toEqual([]);
			}
		},
	);

	// Like extensions that register a loader tool and hide it at session_start: the restore or reload
	// activates the loader as a tool the branch never recorded, and the extension deactivates it again.
	const dropLoader: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: "loader",
			label: "loader",
			description: "Loads the extension's tools.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
		});
		pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "loader")));
	};

	it("keeps restored tools when an extension deactivates only its own tool before they register", async () => {
		const first = await setup(undefined, [dropLoader]);
		await loadDocsSearch(first.harness);
		const second = await setup(first.harness.sessionManager, [dropLoader]);
		await vi.waitFor(() =>
			expect(second.harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
		);
		expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search");
		expect(second.harness.session.getActiveToolNames()).not.toContain("loader");
	});

	it("keeps tools tool_search loaded after /reload when an extension deactivates only its own tool", async () => {
		const { harness, connected } = await setup(undefined, [dropLoader]);
		await loadDocsSearch(harness);
		await harness.session.reload();
		await vi.waitFor(() => expect(connected).toEqual(["docs", "docs"]));
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		expect(harness.session.getActiveToolNames()).not.toContain("loader");
	});

	it("drops pending restored tools when another extension replaces the loadout", async () => {
		const first = await setup(undefined, [dropLoader]);
		await loadDocsSearch(first.harness);

		// Replacing the loadout by dropping a tool owned by another extension (tool_search) is not
		// the own-tool removal the pending restored tool survives: even though the restored MCP
		// tool is still pending registration, the replacement drops it from the selection, so its
		// later registration cannot resurrect it through the restore anchor.
		const replaceLoadout: ExtensionFactory = (pi) => {
			pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "tool_search")));
		};
		const second = await setup(first.harness.sessionManager, [replaceLoadout, dropLoader]);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(second.harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");
	});

	it("activates restored tools that register after the first prompt stopped waiting", async () => {
		const first = await setup();
		await loadDocsSearch(first.harness);

		// The restored owner's initialize is gated by the test: the first prompt's provider request
		// provably completes before registration can land, then releasing the gate activates
		// exactly the restored name via core's restore anchor.
		let releaseInitialize!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseInitialize = resolve;
		});
		let initializeSeen = false;
		const second = await setup(first.harness.sessionManager, [], 0, {
			startupWaitMs: 20,
			initializeGate: () => gate,
			onInitializeRequest: () => {
				initializeSeen = true;
			},
		});
		second.harness.setResponses([fauxAssistantMessage("done")]);
		await second.harness.session.prompt("go");
		expect(initializeSeen).toBe(true);
		expect(second.harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(false);
		expect(second.harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");
		releaseInitialize();
		await vi.waitFor(() => expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		expect(second.connected).toEqual(["docs"]);
	});

	it("activates restored tools after a branch switch while registration is still pending", async () => {
		const first = await setup();
		await loadDocsSearch(first.harness);

		const second = await setup(first.harness.sessionManager, [], 200, { startupWaitMs: 20 });
		const branch = second.harness.sessionManager.getBranch();
		const last = branch.at(-1);
		if (!last) throw new Error("Missing entries");
		// Switch leaf before the restored owner's registration lands; the tie to the restored
		// name survives the switch and activates it when the server finishes connecting.
		await second.harness.session.navigateTree(last.id);
		await vi.waitFor(() => expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
	});

	it("activates restored tools after /reload when registration lands past the wait", async () => {
		let gate: Promise<void> | undefined;
		let releaseInitialize!: () => void;
		let initializeSeen = false;
		const providerLog: Array<{ tools: string[] }> = [];
		const { harness, connected } = await setup(undefined, [], 0, {
			startupWaitMs: 20,
			initializeGate: () => gate,
			onInitializeRequest: () => {
				initializeSeen = true;
			},
			providerLog,
		});
		await loadDocsSearch(harness);

		gate = new Promise<void>((resolve) => {
			releaseInitialize = resolve;
		});
		initializeSeen = false;
		providerLog.length = 0;
		await harness.session.reload();
		// The reloaded session's initialize arrived and is gated: dispatch a prompt now so the
		// provider request provably happens BEFORE registration (recorded at the provider boundary).
		await vi.waitFor(() => expect(initializeSeen).toBe(true));
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("before registration");
		expect(providerLog).toHaveLength(1);
		expect(providerLog[0].tools).not.toContain("mcp__docs__search");
		expect(harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");
		releaseInitialize();
		await vi.waitFor(() => expect(connected).toEqual(["docs", "docs"]));
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		harness.setResponses([fauxAssistantMessage("again")]);
		await harness.session.prompt("after registration");
		expect(providerLog).toHaveLength(2);
		expect(providerLog[1].tools).toContain("mcp__docs__search");
	});

	it("reactivates a restored tool explicitly named again after deactivation", async () => {
		const first = await setup(undefined, [dropLoader]);
		await loadDocsSearch(first.harness);

		let capturedApi: ExtensionAPI | undefined;
		const replaceLoadout: ExtensionFactory = (pi) => {
			capturedApi = pi;
			pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "tool_search")));
		};
		const second = await setup(first.harness.sessionManager, [replaceLoadout, dropLoader], 200);
		// Registration without activation: the explicit reconnect connects the owner, but the
		// deactivated name stays inactive through first discovery.
		await second.harness.session.prompt("/mcp reconnect docs");
		await vi.waitFor(() =>
			expect(second.harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
		);
		expect(second.harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");
		if (!capturedApi) throw new Error("No extension API");
		capturedApi.setActiveTools([...capturedApi.getActiveTools(), "mcp__docs__search"]);
		expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search");
	});

	it("restores a deactivated tool again after switching back to its branch", async () => {
		const first = await setup(undefined, [dropLoader]);
		await loadDocsSearch(first.harness);

		const replaceLoadout: ExtensionFactory = (pi) => {
			pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "tool_search")));
		};
		const second = await setup(first.harness.sessionManager, [replaceLoadout, dropLoader], 200);
		await second.harness.session.prompt("/mcp reconnect docs");
		await vi.waitFor(() =>
			expect(second.harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
		);
		expect(second.harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");

		const branch = second.harness.sessionManager.getBranch();
		const firstUser = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
		const last = branch.at(-1);
		if (!firstUser || !last) throw new Error("Missing entries");
		await second.harness.session.navigateTree(firstUser.id);
		await second.harness.session.navigateTree(last.id);
		// The branch selection is authoritative again: the deactivation from this session's
		// loadout replacement does not carry across the restore.
		expect(second.harness.session.getActiveToolNames()).toContain("mcp__docs__search");
	});

	it("declares tools tool_search loaded again after /reload", async () => {
		const { harness, connected } = await setup();
		await loadDocsSearch(harness);

		await harness.session.reload();

		await vi.waitFor(() => expect(connected).toEqual(["docs", "docs"]));
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
	});
});

describe("AgentSession MCP lazy connect", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setupEntries(
		entries: McpServerEntry[],
		options: {
			resources?: boolean;
			allowedToolNames?: string[];
			excludedToolNames?: string[];
			initialActiveToolNames?: string[];
			sessionManager?: SessionManager;
			toolsFor?: (serverName: string) => unknown[];
			onPair?: (pair: ReturnType<typeof createFakeServer>) => void;
		} = {},
	) {
		const spawned: string[] = [];
		const calls: string[] = [];
		const notifications: string[] = [];
		const harness = await createHarness({
			// Undefined unless the test pins a loadout: the harness then uses default tools, which is
			// what enables transcript restore on resume.
			initialActiveToolNames: options.initialActiveToolNames ?? options.allowedToolNames,
			allowedToolNames: options.allowedToolNames,
			excludedToolNames: options.excludedToolNames,
			sessionManager: options.sessionManager,
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: entries, errors: [] }),
					createTransport: (entry) => {
						spawned.push(entry.name);
						const pair = createFakeServer(calls, {
							resources: options.resources,
							listTools: options.toolsFor ? () => options.toolsFor!(entry.name) : undefined,
						});
						void pair.server.start();
						options.onPair?.(pair);
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		return { harness, spawned, calls, notifications };
	}

	const counts = (spawned: string[]): Record<string, number> =>
		Object.fromEntries([...new Set(spawned)].map((name) => [name, spawned.filter((s) => s === name).length]));

	/** Flush event-loop turns (microtasks + immediates) without wall-clock sleeps. */
	const flushTurns = async (turns = 5): Promise<void> => {
		for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
	};

	/**
	 * Records the active tool set at each turn_start — the last point before the provider call,
	 * after before_agent_start barriers have passed. This is a fixture-local proxy for the
	 * declared set (the faux provider ignores onPayload, so before_provider_request never fires
	 * under it), not a general payload capture.
	 */
	const providerRecorder =
		(log: Array<{ tools: string[] }>): ExtensionFactory =>
		(pi) => {
			pi.on("turn_start", () => {
				log.push({ tools: [...pi.getActiveTools()] });
			});
		};

	it("spawns nothing when MCP is never used, then only the named server, then every candidate on discovery", async () => {
		const { harness, spawned } = await setupEntries([
			{ name: "a", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			{ name: "b", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			{ name: "c", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" },
		]);

		harness.setResponses([fauxAssistantMessage("plain")]);
		await harness.session.prompt("hello");
		expect(spawned).toEqual([]);
		expect(harness.session.getAllTools().map((tool) => tool.name)).not.toContain("mcp__a__search");

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return (await tools.mcp__b__search({ query: "q" })).structuredContent.hits;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("use b");
		expect(spawned).toEqual(["b"]);
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"q guide",
			"q faq",
		]);

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const found = await searchTools("search the docs", { limit: 10 }); return found.map((t) => t.name).sort();`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("discover");
		expect(counts(spawned)).toEqual({ a: 1, b: 1, c: 1 });
		const names = JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "[]") as string[];
		expect(names).toEqual(expect.arrayContaining(["mcp__a__search", "mcp__b__search", "mcp__c__search"]));
	});

	it("connects direct servers eagerly, but a lazy direct server only on discovery", async () => {
		const eager = await setupEntries([
			{ name: "d", config: { url: "http://unused.invalid", exposure: "direct" }, source: "test" },
		]);
		await vi.waitFor(() => expect(eager.spawned).toEqual(["d"]));

		const lazy = await setupEntries(
			[{ name: "d", config: { url: "http://unused.invalid", exposure: "direct", connect: "lazy" }, source: "test" }],
			// A direct-only server never activates codemode/tool_search itself; the user opt-in loadout does.
			{ initialActiveToolNames: ["codemode"] },
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(lazy.spawned).toEqual([]);
		expect(lazy.notifications.join("\n")).toContain('has direct tools but connect: "lazy"');

		lazy.harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const [match] = await searchTools("search the docs", { limit: 1 }); return (await tools[match.name]({ query: "lazy" })).structuredContent.hits;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await lazy.harness.session.prompt("discover then call");
		expect(lazy.spawned).toEqual(["d"]);
		expect(JSON.parse(getMessageText(toolResult(lazy.harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"lazy guide",
			"lazy faq",
		]);
	});

	it("routes prefix-sharing servers by namespace boundary", async () => {
		const { harness, spawned } = await setupEntries([
			{ name: "foo", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			{ name: "foo_bar", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return (await tools.mcp__foo_bar__search({ query: "bar" })).structuredContent.hits;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("use foo_bar");
		expect(spawned).toEqual(["foo_bar"]);
	});

	it("connects every candidate for a tool name built from a variable", async () => {
		const { harness, spawned } = await setupEntries([
			{ name: "a", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			{ name: "b", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const s = "b"; return (await tools["mcp__" + s + "__search"]({ query: "dyn" })).structuredContent.hits;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("dynamic");
		// The namespace never appears whole in the source, so the conservative fallback connects
		// every candidate before the snapshot; the call itself resolves to the right server.
		expect(counts(spawned)).toEqual({ a: 1, b: 1 });
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"dyn guide",
			"dyn faq",
		]);
	});

	it("connects a named resource server on first direct and codemode calls", async () => {
		const direct = await setupEntries(
			[
				{
					name: "docs",
					config: { url: "http://unused.invalid", exposure: "direct", connect: "lazy" },
					source: "test",
				},
			],
			{ resources: true },
		);
		direct.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("list_mcp_resources", { server: "docs" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await direct.harness.session.prompt("list");
		expect(direct.spawned).toEqual(["docs"]);
		expect(JSON.parse(getMessageText(toolResult(direct.harness, "list_mcp_resources")))).toEqual({
			server: "docs",
			resources: [{ server: "docs", uri: "docs://intro", name: "intro", mimeType: "text/markdown" }],
		});

		const scripted = await setupEntries(
			[{ name: "docs", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" }],
			{ resources: true },
		);
		scripted.harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const listed = await tools.list_mcp_resources({}); return listed.resources.map((r) => r.uri);`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await scripted.harness.session.prompt("list via script");
		expect(scripted.spawned).toEqual(["docs"]);
		expect(JSON.parse(getMessageText(toolResult(scripted.harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"docs://intro",
		]);
	});

	it("keeps codemode resource routing correct when tools are reached via globalThis", async () => {
		const { harness, spawned } = await setupEntries(
			[
				{ name: "a", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
				{ name: "b", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			],
			{ resources: true },
		);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const listed = await globalThis["to" + "ols"].list_mcp_resources({ server: "a" }); return listed.resources.map((r) => r.uri);`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("list a via globalThis");
		// The resource script names no MCP namespace, so no signal fires and nothing preconnects;
		// the resource execute routes by the real `server` argument and returns only a's listing.
		expect(counts(spawned)).toEqual({ a: 1 });
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"docs://intro",
		]);
	});

	it("reports a friendly error when a lazily connected server has no resources", async () => {
		const { harness, spawned } = await setupEntries([
			{
				name: "docs",
				config: { url: "http://unused.invalid", exposure: "direct", connect: "lazy" },
				source: "test",
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("list_mcp_resources", { server: "docs" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("list");

		expect(spawned).toEqual(["docs"]);
		const result = toolResult(harness, "list_mcp_resources");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toBe('MCP server "docs" has no resources');
	});

	it("shows not-started lazy servers in plain status without connecting them", async () => {
		const { harness, spawned, notifications } = await setupEntries([
			{ name: "docs", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
		]);
		await harness.session.prompt("/mcp");
		expect(notifications.join("\n")).toContain("docs: not started (codemode)");
		expect(spawned).toEqual([]);
	});

	it("keeps a lazy deferred tool declared across branch switches without a new spawn", async () => {
		const { harness, spawned } = await setupEntries([
			{ name: "docs", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" },
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("loaded"),
		]);
		await harness.session.prompt("load");
		expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search");
		expect(spawned).toEqual(["docs"]);

		const branch = harness.sessionManager.getBranch();
		const firstUser = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
		const last = branch.at(-1);
		if (!firstUser || !last) throw new Error("Missing entries");
		await harness.session.navigateTree(firstUser.id);
		expect(harness.session.getActiveToolNames()).not.toContain("mcp__docs__search");
		await harness.session.navigateTree(last.id);
		expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search");
		expect(spawned).toEqual(["docs"]);
	});

	it("connects a lazy server whose tool --tools names explicitly", async () => {
		const { harness, spawned } = await setupEntries(
			[
				{
					name: "docs",
					config: {
						url: "http://unused.invalid",
						exposure: "codemode",
						toolExposure: { search: "direct" },
					},
					source: "test",
				},
			],
			{ allowedToolNames: ["codemode", "mcp__docs__search"] },
		);
		await vi.waitFor(() => expect(harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		expect(spawned).toEqual(["docs"]);
	});

	it("spawns nothing when --tools names no MCP tool, and honors --exclude-tools after discovery", async () => {
		const unnamed = await setupEntries(
			[{ name: "docs", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" }],
			{ allowedToolNames: ["read", "bash"] },
		);
		unnamed.harness.setResponses([fauxAssistantMessage("plain")]);
		await unnamed.harness.session.prompt("hello");
		expect(unnamed.spawned).toEqual([]);

		const excluded = await setupEntries(
			[{ name: "docs", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" }],
			{ allowedToolNames: ["codemode"], excludedToolNames: ["mcp__docs__search"] },
		);
		excluded.harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const found = await searchTools("search the docs", { limit: 5 }); return found.map((t) => t.name);`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await excluded.harness.session.prompt("discover");
		expect(excluded.spawned).toEqual(["docs"]);
		const names = JSON.parse(
			getMessageText(toolResult(excluded.harness, "codemode")).split("\n").at(-1) ?? "[]",
		) as string[];
		expect(names).not.toContain("mcp__docs__search");
	});

	it("routes codemode resource calls by server argument without preconnecting the rest", async () => {
		const { harness, spawned } = await setupEntries(
			[
				{ name: "a", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
				{ name: "b", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			],
			{ resources: true },
		);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const listed = await tools.list_mcp_resources({ server: "a" }); return listed;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("list a only");
		expect(spawned).toEqual(["a"]);
		const listed = JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "{}") as {
			server?: string;
			resources: Array<{ server: string }>;
		};
		expect(listed.server).toBe("a");
		expect(listed.resources.every((r) => r.server === "a")).toBe(true);

		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const listed = await tools.list_mcp_resources({}); return listed.resources.map((r) => r.server).sort();`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("list all");
		expect(counts(spawned)).toEqual({ a: 1, b: 1 });
	});

	it("reconnects only the recorded owner on resume, and every candidate for a legacy transcript without owners", async () => {
		const searchTool = (description: string) => [
			{
				name: "search",
				description,
				inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
			},
		];
		const entries: McpServerEntry[] = [
			{ name: "docs", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" },
			{ name: "other", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" },
		];
		const toolsFor = (serverName: string) =>
			searchTool(serverName === "docs" ? "Search the docs." : "Search the invoices.");
		async function loadOnlyDocs() {
			const first = await setupEntries(entries, { toolsFor });
			first.harness.setResponses([
				fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("loaded"),
			]);
			await first.harness.session.prompt("load");
			expect(first.harness.session.getActiveToolNames()).toContain("mcp__docs__search");
			expect(first.harness.session.getActiveToolNames()).not.toContain("mcp__other__search");
			first.harness.setResponses([fauxAssistantMessage("again")]);
			await first.harness.session.prompt("record selection");
			return first;
		}

		const first = await loadOnlyDocs();
		const resumed = await setupEntries(entries, { toolsFor, sessionManager: first.harness.sessionManager });
		await vi.waitFor(() => expect(resumed.harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		expect(resumed.spawned).toEqual(["docs"]);

		// Legacy transcript: strip the recorded owners, as snapshots written before this contract have none.
		const legacy = await loadOnlyDocs();
		for (const entry of legacy.harness.sessionManager.getEntries()) {
			if (entry.type === "message" && entry.message.role === "system")
				delete entry.message.toolSelectionSnapshot?.toolOwners;
		}
		const resumedLegacy = await setupEntries(entries, { toolsFor, sessionManager: legacy.harness.sessionManager });
		await vi.waitFor(() => expect(resumedLegacy.harness.session.getActiveToolNames()).toContain("mcp__docs__search"));
		// With no recorded owner the candidate set connects, then the registry resolves the owner.
		await vi.waitFor(() => expect(counts(resumedLegacy.spawned)).toEqual({ docs: 1, other: 1 }));
	});

	it("waits for a replaced server's old transport to close before opening the new one", async () => {
		let api: ExtensionAPI | undefined;
		const spawned: string[] = [];
		let releaseClose: (() => void) | undefined;
		let closeGate: Promise<void> | undefined;
		let markEnteredClose: (() => void) | undefined;
		const enteredClose = new Promise<void>((resolve) => {
			markEnteredClose = resolve;
		});
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				(pi) => {
					api = pi;
				},
				createCodemodeExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: [], errors: [] }),
					createTransport: (entry) => {
						spawned.push(entry.name);
						const pair = createFakeServer([]);
						void pair.server.start();
						const originalClose = pair.client.close.bind(pair.client);
						pair.client.close = async () => {
							if (closeGate) {
								markEnteredClose?.();
								await closeGate;
							}
							return originalClose();
						};
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		if (!api) throw new Error("No extension API");

		api.registerMcpServer("late", { url: "http://v1.invalid", connect: "eager" });
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__late__search"));
		expect(spawned).toEqual(["late"]);

		closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		api.registerMcpServer("late", { url: "http://v2.invalid", connect: "eager" });
		await enteredClose;
		// The change handler is parked in the gated close; the replacement transport must not exist yet.
		expect(spawned).toEqual(["late"]);
		releaseClose?.();
		await vi.waitFor(() => expect(spawned).toEqual(["late", "late"]));
	});

	it("connects every candidate when a script mixes a static call with a computed one", async () => {
		const { harness, spawned } = await setupEntries([
			{ name: "foo", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			{ name: "bar", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `await tools.mcp__foo__search({ query: "a" });
const name = "mcp__bar__search";
return (await tools[name]({ query: "b" })).structuredContent.hits;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("mixed");
		// The static access matches only foo, but the computed access may reach bar: the hook must
		// connect every candidate before the snapshot, or the bar call would not be callable.
		expect(counts(spawned)).toEqual({ bar: 1, foo: 1 });
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"b guide",
			"b faq",
		]);
	});

	it("falls back to every candidate for an alias-computed tool name", async () => {
		const { harness, spawned } = await setupEntries([
			{ name: "foo", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			{ name: "bar", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const t = tools;
const name = "mcp__bar__search";
return (await t[name]({ query: "alias" })).structuredContent.hits;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("alias");
		expect(counts(spawned)).toEqual({ bar: 1, foo: 1 });
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"alias guide",
			"alias faq",
		]);
	});

	it("reconnects exactly once after a transport drop for concurrent calls", async () => {
		const pairs: Array<ReturnType<typeof createFakeServer>> = [];
		const { harness, spawned } = await setupEntries(
			[{ name: "docs", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" }],
			{ onPair: (pair) => pairs.push(pair) },
		);
		const callBoth = (queries: [string, string]) => [
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const rs = await Promise.allSettled([
							tools.mcp__docs__search({ query: "${queries[0]}" }),
							tools.mcp__docs__search({ query: "${queries[1]}" }),
						]);
						return rs.map((r) => r.status);`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		];
		harness.setResponses(callBoth(["one", "two"]));
		await harness.session.prompt("first");
		expect(spawned).toEqual(["docs"]);

		await pairs[0].server.close();
		harness.setResponses(callBoth(["three", "four"]));
		await harness.session.prompt("after drop");
		// One reconnect transport serves both calls; no second retry closes the first client.
		expect(spawned).toEqual(["docs", "docs"]);
		expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"fulfilled",
			"fulfilled",
		]);
	});

	async function setupGatedReplacement() {
		let api: ExtensionAPI | undefined;
		const spawned: string[] = [];
		let releaseClose: (() => void) | undefined;
		let closeGate: Promise<void> | undefined;
		let markEnteredClose: (() => void) | undefined;
		let enteredClose: Promise<void> = Promise.resolve();
		let activeNow = 0;
		let maxActiveNow = 0;
		let harnessRef: Harness | undefined;
		let abortArmed = false;
		let markEnteredToolCall: (() => void) | undefined;
		let enteredToolCall: Promise<void> = Promise.resolve();
		// Observer ahead of the MCP extension in the tool_call emit chain: when it runs, the MCP
		// hook is next; arming it schedules the abort for the next macrotask, i.e. after the MCP
		// hook has entered ensureConnected and parked on the gated closing — no sleep involved.
		const toolCallObserver: ExtensionFactory = (pi) => {
			pi.on("tool_call", () => {
				markEnteredToolCall?.();
				if (abortArmed) {
					abortArmed = false;
					setImmediate(() => harnessRef?.session.abort());
				}
			});
		};
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				toolCallObserver,
				(pi) => {
					api = pi;
				},
				createCodemodeExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: [], errors: [] }),
					createTransport: (entry) => {
						spawned.push(entry.name);
						activeNow++;
						maxActiveNow = Math.max(maxActiveNow, activeNow);
						const pair = createFakeServer([]);
						void pair.server.start();
						const originalClose = pair.client.close.bind(pair.client);
						pair.client.close = async () => {
							try {
								if (closeGate) {
									markEnteredClose?.();
									await closeGate;
								}
								await originalClose();
							} finally {
								activeNow--;
							}
						};
						return pair.client;
					},
				}),
			],
		});
		harnessRef = harness;
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		if (!api) throw new Error("No extension API");
		return {
			harness,
			api,
			spawned,
			armAbortOnToolCall: () => {
				abortArmed = true;
				enteredToolCall = new Promise<void>((resolve) => {
					markEnteredToolCall = resolve;
				});
			},
			resetToolCallSignal: () => {
				enteredToolCall = new Promise<void>((resolve) => {
					markEnteredToolCall = resolve;
				});
				return enteredToolCall;
			},
			waitEnteredToolCall: () => enteredToolCall,
			armGate: () => {
				enteredClose = new Promise<void>((resolve) => {
					markEnteredClose = resolve;
				});
				closeGate = new Promise<void>((resolve) => {
					releaseClose = resolve;
				});
			},
			waitEnteredClose: () => enteredClose,
			release: () => {
				const release = releaseClose;
				closeGate = undefined;
				release?.();
			},
			maxActive: () => maxActiveNow,
		};
	}

	it("keeps a gated cleanup across unregister then register of the same name", async () => {
		const gated = await setupGatedReplacement();
		gated.api.registerMcpServer("late", { url: "http://v1.invalid", connect: "eager" });
		await vi.waitFor(() => expect(gated.harness.session.getCallableToolNames()).toContain("mcp__late__search"));
		expect(gated.spawned).toEqual(["late"]);

		gated.armGate();
		gated.api.unregisterMcpServer("late");
		await gated.waitEnteredClose();
		gated.api.registerMcpServer("late", { url: "http://v2.invalid", connect: "eager" });
		// The register handler publishes the new generation (resource tools reappear) before it
		// connects; reaching that point proves the handler ran while cleanup is still gated.
		await vi.waitFor(() =>
			expect(gated.harness.session.getAllTools().some((tool) => tool.name === "list_mcp_resources")).toBe(true),
		);
		// The new generation is published but its transport must wait for the gated cleanup owned
		// by the per-name registry, even though the unregister event already finished.
		expect(gated.spawned).toEqual(["late"]);
		gated.release();
		await vi.waitFor(() => expect(gated.spawned).toEqual(["late", "late"]));
		expect(gated.maxActive()).toBe(1);
	});

	it("does not clear a gated closing when a waiting caller aborts", async () => {
		const gated = await setupGatedReplacement();
		gated.api.registerMcpServer("late", { url: "http://v1.invalid", connect: "eager" });
		await vi.waitFor(() => expect(gated.harness.session.getCallableToolNames()).toContain("mcp__late__search"));

		gated.armGate();
		gated.api.registerMcpServer("late", { url: "http://v2.invalid", connect: "eager" });
		await gated.waitEnteredClose();
		const callLate = () => [
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `return (await tools.mcp__late__search({ query: "z" })).structuredContent.hits;`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		];
		gated.armAbortOnToolCall();
		gated.harness.setResponses(callLate());
		const first = gated.harness.session.prompt("use late");
		// The observer runs ahead of the MCP hook in the same emit; its setImmediate abort lands
		// after the hook has parked on the gated closing (microtasks drain first), deterministically.
		await gated.waitEnteredToolCall();
		expect(gated.spawned).toEqual(["late"]);
		await first.catch(() => undefined);

		const secondEntered = gated.resetToolCallSignal();
		gated.harness.setResponses(callLate());
		const second = gated.harness.session.prompt("use late again");
		await secondEntered;
		await flushTurns(3);
		// The aborted waiter did not surrender cleanup ownership: still one live transport.
		expect(gated.spawned).toEqual(["late"]);
		expect(gated.maxActive()).toBe(1);
		gated.release();
		await second;
		await vi.waitFor(() => expect(gated.spawned).toEqual(["late", "late"]));
		expect(gated.maxActive()).toBe(1);
		expect(JSON.parse(getMessageText(toolResult(gated.harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"z guide",
			"z faq",
		]);
	});

	it("treats escaped, template, and concatenated bracket names as unresolved dynamic reach", async () => {
		const codes = [
			'await tools.mcp__foo__search({ query: "a" }); return (await tools["mcp__b\\u0061r__search"]({ query: "esc" })).structuredContent.hits;',
			'await tools.mcp__foo__search({ query: "a" }); return (await tools.mcp__b\\u0061r__search({ query: "dot" })).structuredContent.hits;',
			'await tools.mcp__foo__search({ query: "a" }); return (await tools[`mcp__bar__search`]({ query: "tpl" })).structuredContent.hits;',
			'await tools.mcp__foo__search({ query: "a" }); return (await tools["mcp__" + "bar__search"]({ query: "cat" })).structuredContent.hits;',
			'const unused = "mcp__foo__search"; return (await to\\u006fls["mcp__" + "bar__search"]({ query: "root" })).structuredContent.hits;',
			'const unused = "mcp__foo__search"; return (await \\x74ools["mcp__bar__search"]({ query: "rootx" })).structuredContent.hits;',
			'const unused = "mcp__foo__search"; return (await to\\u{6f}ls["mcp__" + "bar__search"]({ query: "cp" })).structuredContent.hits;',
			'const unused = "mcp__foo__search"; return (await globalThis["to" + "ols"]["mcp__" + "bar__search"]({ query: "glob" })).structuredContent.hits;',
			'await tools.mcp__foo__search({ query: "a" }); return (await globalThis["to" + "ols"]["mcp__" + "bar__search"]({ query: "mixglob" })).structuredContent.hits;',
			'await tools.mcp__foo__search({ query: "a" }); const g = globalThis; return (await g["to" + "ols"]["mcp__" + "bar__search"]({ query: "aliasg" })).structuredContent.hits;',
			'await tools.mcp__foo__search({ query: "a" }); const g = globalThis; const t = Reflect.get(g, ["to", "ols"].join("")); const name = ["mcp__", "bar__search"].join(""); return (await Reflect.get(t, name)({ query: "join" })).structuredContent.hits;',
		];
		const queries = ["esc", "dot", "tpl", "cat", "root", "rootx", "cp", "glob", "mixglob", "aliasg", "join"];
		for (const [index, code] of codes.entries()) {
			const { harness, spawned } = await setupEntries([
				{ name: "foo", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
				{ name: "bar", config: { url: "http://unused.invalid", exposure: "codemode" }, source: "test" },
			]);
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt(`case ${index}`);
			// The runtime name is bar's, but the source never spells it statically: every candidate
			// connects before the snapshot, and the call resolves to bar.
			expect(counts(spawned)).toEqual({ bar: 1, foo: 1 });
			if (index === 5) {
				// `\x74ools` is not a valid identifier escape in any JS engine (only \uXXXX is), so
				// the script itself cannot run — but the reach fallback still connected every candidate.
				expect(getMessageText(toolResult(harness, "codemode"))).toContain("SyntaxError");
				continue;
			}
			expect(JSON.parse(getMessageText(toolResult(harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
				`${queries[index]} guide`,
				`${queries[index]} faq`,
			]);
		}
	});

	it("dispatches no provider request across gated branch switches until the owner registers", async () => {
		let api: ExtensionAPI | undefined;
		const spawned: string[] = [];
		let releaseClose: (() => void) | undefined;
		let closeGate: Promise<void> | undefined;
		let markEnteredClose: (() => void) | undefined;
		const providerLog: Array<{ tools: string[] }> = [];
		const registerDocs: ExtensionFactory = (pi) => {
			api = pi;
			pi.registerMcpServer("docs", { url: "http://docs.invalid", exposure: "deferred", connect: "eager" });
		};
		const makeHarness = async (sessionManager?: SessionManager) => {
			const harness = await createHarness({
				sessionManager,
				extensionFactories: [
					registerDocs,
					providerRecorder(providerLog),
					createToolSearchExtension(),
					createMcpExtension({
						loadConfig: () => ({ servers: [], errors: [] }),
						createTransport: (entry) => {
							spawned.push(entry.name);
							const pair = createFakeServer([]);
							void pair.server.start();
							const originalClose = pair.client.close.bind(pair.client);
							pair.client.close = async () => {
								if (closeGate) {
									markEnteredClose?.();
									await closeGate;
								}
								return originalClose();
							};
							return pair.client;
						},
					}),
				],
			});
			harnesses.push(harness);
			await harness.session.bindExtensions({ uiContext: createTestUiContext() });
			return harness;
		};

		const first = await makeHarness();
		first.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("loaded"),
		]);
		await first.session.prompt("load");
		first.setResponses([fauxAssistantMessage("again")]);
		await first.session.prompt("record");

		const second = await makeHarness(first.sessionManager);
		await vi.waitFor(() => expect(second.session.getActiveToolNames()).toContain("mcp__docs__search"));
		if (!api) throw new Error("No extension API");

		const enteredClose = new Promise<void>((resolve) => {
			markEnteredClose = resolve;
		});
		closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		api.registerMcpServer("docs", { url: "http://docs2.invalid", exposure: "deferred", connect: "eager" });
		await enteredClose;

		const branch = second.sessionManager.getBranch();
		const firstUser = branch.find((entry) => entry.type === "message" && entry.message.role === "user");
		const last = branch.at(-1);
		if (!firstUser || !last) throw new Error("Missing entries");
		// Two round trips while the replaced generation's close is still gated.
		await second.session.navigateTree(firstUser.id);
		await second.session.navigateTree(last.id);
		await second.session.navigateTree(firstUser.id);
		await second.session.navigateTree(last.id);

		providerLog.length = 0;
		second.setResponses([fauxAssistantMessage("done")]);
		let settled = false;
		const prompting = second.session.prompt("after trees").then(() => {
			settled = true;
		});
		await flushTurns(8);
		// The prompt barrier includes the tree connects, which are parked on the gated close:
		// no provider request can dispatch yet.
		expect(settled).toBe(false);
		// Provider-boundary proof: the recorder sits on turn_start, which fires only
		// when a request is actually dispatched — after draining event-loop turns with the gate
		// held, it must still have seen nothing.
		expect(providerLog).toHaveLength(0);
		expect(spawned).toEqual(["docs", "docs"]);
		releaseClose?.();
		await prompting;
		expect(spawned).toEqual(["docs", "docs", "docs"]);
		// The FIRST provider request dispatched after release already carried the declaration.
		expect(providerLog).toHaveLength(1);
		expect(providerLog[0].tools).toContain("mcp__docs__search");
	});

	it("never loads the builtin mcp extension when it is disabled (--no-mcp)", async () => {
		const first = await setupEntries([
			{ name: "docs", config: { url: "http://unused.invalid", exposure: "deferred" }, source: "test" },
		]);
		first.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("tool_search", { query: "search the docs", limit: 1 })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("loaded"),
		]);
		await first.harness.session.prompt("load");
		first.harness.setResponses([fauxAssistantMessage("again")]);
		await first.harness.session.prompt("record");

		const agentDir = mkdtempSync(join(tmpdir(), "pi-mcp-disabled-"));
		const cwd = mkdtempSync(join(tmpdir(), "pi-mcp-disabled-cwd-"));
		try {
			const spawned: string[] = [];
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				disabledBuiltinExtensions: ["mcp"],
				extensionFactories: [
					{
						name: "mcp",
						builtin: true,
						factory: createMcpExtension({
							loadConfig: () => ({
								servers: [
									{
										name: "docs",
										config: { url: "http://unused.invalid", exposure: "deferred" },
										source: "test",
									},
								],
								errors: [],
							}),
							createTransport: (entry) => {
								spawned.push(entry.name);
								const pair = createFakeServer([]);
								void pair.server.start();
								return pair.client;
							},
						}),
					},
					{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
					{ name: "tool_search", builtin: true, factory: createToolSearchExtension() },
				],
			});
			await loader.reload({ resolveProjectTrust: async () => true });
			expect(loader.getExtensions().extensions.map((extension) => extension.path)).not.toContain("builtin:mcp");

			const harness = await createHarness({ resourceLoader: loader, sessionManager: first.harness.sessionManager });
			harnesses.push(harness);
			await harness.session.bindExtensions({ uiContext: createTestUiContext() });
			harness.setResponses([fauxAssistantMessage("plain")]);
			await harness.session.prompt("hello");
			// The transcript restores an MCP tool name, but with the extension disabled nothing
			// registers or connects.
			expect(spawned).toEqual([]);
			expect(harness.session.getAllTools().map((tool) => tool.name)).not.toContain("mcp__docs__search");
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("AgentSession MCP idle disconnect", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const flushTurns = async (turns = 8): Promise<void> => {
		for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
	};

	/**
	 * Entries-driven harness counting transports per server with create/close events and a
	 * close gate, so eviction races can be held open deterministically. Idle timeouts here are
	 * real 2s timers (the fake-clock proof lives in the runtime tests); `waitForIdle` polls the
	 * active count back to zero.
	 */
	async function setupIdle(
		entries: McpServerEntry[],
		options: {
			toolsFor?: (serverName: string) => unknown[];
			resources?: boolean;
			initializeGateFor?: (serverName: string) => Promise<void> | undefined;
		} = {},
	) {
		const spawned: string[] = [];
		const events: string[] = [];
		const activeByName = new Map<string, { active: number; max: number }>();
		const calls: string[] = [];
		const notifications: string[] = [];
		let activeNow = 0;
		let maxActiveNow = 0;
		let releaseClose: (() => void) | undefined;
		let closeGate: Promise<void> | undefined;
		let markEnteredClose: (() => void) | undefined;
		let enteredClose: Promise<void> = Promise.resolve();
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				createCodemodeExtension(),
				createToolSearchExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: entries, errors: [] }),
					createTransport: (entry) => {
						spawned.push(entry.name);
						events.push(`create:${entry.name}`);
						const byName = activeByName.get(entry.name) ?? { active: 0, max: 0 };
						byName.active++;
						byName.max = Math.max(byName.max, byName.active);
						activeByName.set(entry.name, byName);
						activeNow++;
						maxActiveNow = Math.max(maxActiveNow, activeNow);
						const pair = createFakeServer(calls, {
							listTools: options.toolsFor ? () => options.toolsFor!(entry.name) : undefined,
							resources: options.resources,
							initializeGate: options.initializeGateFor?.(entry.name),
						});
						void pair.server.start();
						const originalClose = pair.client.close.bind(pair.client);
						// The in-memory peer closes back into this transport, so close re-enters once;
						// only the first entry counts.
						let closeCounted = false;
						pair.client.close = async () => {
							const firstClose = !closeCounted;
							closeCounted = true;
							if (firstClose) events.push(`close:${entry.name}`);
							try {
								if (firstClose && closeGate) {
									markEnteredClose?.();
									await closeGate;
								}
								await originalClose();
							} finally {
								if (firstClose) {
									activeNow--;
									byName.active--;
								}
							}
						};
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message) => notifications.push(message) }),
		});
		return {
			harness,
			spawned,
			events,
			calls,
			notifications,
			active: () => activeNow,
			maxActive: () => maxActiveNow,
			maxActiveFor: (name: string) => activeByName.get(name)?.max ?? 0,
			armCloseGate: () => {
				enteredClose = new Promise<void>((resolve) => {
					markEnteredClose = resolve;
				});
				closeGate = new Promise<void>((resolve) => {
					releaseClose = resolve;
				});
			},
			waitEnteredClose: () =>
				Promise.race([
					enteredClose,
					new Promise<never>((_resolve, reject) =>
						setTimeout(() => reject(new Error("idle eviction close was not entered")), 6_000),
					),
				]),
			release: () => {
				const release = releaseClose;
				closeGate = undefined;
				release?.();
			},
			waitForIdle: async () => await vi.waitFor(() => expect(activeNow).toBe(0), { timeout: 6_000, interval: 25 }),
			waitForTools: async () =>
				await vi.waitFor(
					() => expect(harness.session.getAllTools().some((tool) => tool.name === "mcp__docs__search")).toBe(true),
					{ timeout: 6_000, interval: 25 },
				),
		};
	}

	const callSearch = (query: string) => [
		fauxAssistantMessage(
			[
				fauxToolCall("codemode", {
					code: `return (await tools.mcp__docs__search({ query: "${query}" })).structuredContent.hits;`,
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	];

	it("idle-disconnects an eager connection, keeps its tools registered, reports idle, and reconnects on the next call", async () => {
		const idle = await setupIdle([
			{
				name: "docs",
				config: { url: "http://unused.invalid", exposure: "codemode", connect: "eager", idleTimeoutSeconds: 2 },
				source: "test",
			},
		]);
		await idle.waitForTools();
		expect(idle.spawned).toEqual(["docs"]);

		await idle.waitForIdle();
		// Definitions and metadata stay registered while the transport is gone.
		expect(idle.harness.session.getAllTools().map((tool) => tool.name)).toContain("mcp__docs__search");
		await idle.harness.session.prompt("/mcp");
		expect(idle.notifications.at(-1)).toContain("docs: idle");
		expect(idle.spawned).toEqual(["docs"]);

		idle.harness.setResponses(callSearch("back"));
		await idle.harness.session.prompt("use it again");
		expect(idle.spawned).toEqual(["docs", "docs"]);
		expect(idle.maxActive()).toBe(1);
		expect(JSON.parse(getMessageText(toolResult(idle.harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"back guide",
			"back faq",
		]);
	});

	it("idle-disconnects a discovery-only connection; cache discovery does not revive it, a named call reconnects", async () => {
		const idle = await setupIdle([
			{
				name: "docs",
				config: { url: "http://unused.invalid", exposure: "codemode", idleTimeoutSeconds: 2 },
				source: "test",
			},
		]);
		const discover = () => [
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const found = await searchTools("search the docs", { limit: 10 }); return found.map((t) => t.name);`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		];
		idle.harness.setResponses(discover());
		await idle.harness.session.prompt("discover");
		expect(idle.spawned).toEqual(["docs"]);

		await idle.waitForIdle();
		// Discovery in idle state serves the cache and must not drag the server back to life.
		idle.harness.setResponses(discover());
		await idle.harness.session.prompt("discover again");
		expect(idle.spawned).toEqual(["docs"]);
		expect(JSON.parse(getMessageText(toolResult(idle.harness, "codemode")).split("\n").at(-1) ?? "[]")).toContain(
			"mcp__docs__search",
		);

		idle.harness.setResponses(callSearch("named"));
		await idle.harness.session.prompt("call it");
		expect(idle.spawned).toEqual(["docs", "docs"]);
		expect(idle.maxActive()).toBe(1);
	});

	it("idle-disconnects after a manual /mcp reconnect (Connect path) and reports idle", async () => {
		const idle = await setupIdle([
			{
				name: "docs",
				config: { url: "http://unused.invalid", exposure: "codemode", idleTimeoutSeconds: 2 },
				source: "test",
			},
		]);
		expect(idle.spawned).toEqual([]);
		await idle.harness.session.prompt("/mcp reconnect docs");
		expect(idle.notifications.at(-1)).toContain('Reconnected to MCP server "docs"');
		expect(idle.spawned).toEqual(["docs"]);

		await idle.waitForIdle();
		await idle.harness.session.prompt("/mcp");
		expect(idle.notifications.at(-1)).toContain("docs: idle");
		expect(idle.spawned).toEqual(["docs"]);

		idle.harness.setResponses(callSearch("after"));
		await idle.harness.session.prompt("call after idle");
		expect(idle.spawned).toEqual(["docs", "docs"]);
		expect(idle.maxActive()).toBe(1);
	});

	it("never sends a prepared call to a tool the server withdrew while idle", async () => {
		let offered: unknown[] = SERVER_TOOLS;
		const idle = await setupIdle(
			[
				{
					name: "docs",
					config: { url: "http://unused.invalid", exposure: "codemode", connect: "eager", idleTimeoutSeconds: 2 },
					source: "test",
				},
			],
			{ toolsFor: () => offered },
		);
		await idle.waitForTools();
		const prepared = idle.harness.session.getToolDefinition("mcp__docs__search");
		expect(prepared).toBeDefined();

		await idle.waitForIdle();
		const searchesBefore = idle.calls.filter((call) => call.startsWith("search:")).length;
		// The server withdraws the tool while the connection is idle.
		offered = SERVER_TOOLS.filter((tool) => tool.name !== "search");

		// The call prepared against the pre-idle definition reconnects and rediscovers first;
		// the final availability check then refuses it without anything reaching the server.
		await expect(
			prepared!.execute("prepared-1", { query: "q" }, undefined, undefined, undefined as never),
		).rejects.toThrow('MCP tool "docs/search" is no longer available.');
		expect(idle.spawned).toEqual(["docs", "docs"]);
		expect(idle.calls.filter((call) => call.startsWith("search:")).length).toBe(searchesBefore);
		expect(idle.harness.session.getAllTools().find((tool) => tool.name === "mcp__docs__search")?.exposure).toBe(
			"hidden",
		);
	});

	it("makes a request arriving during eviction wait for the close, then reconnects single-flight", async () => {
		const idle = await setupIdle([
			{
				name: "docs",
				config: { url: "http://unused.invalid", exposure: "codemode", connect: "eager", idleTimeoutSeconds: 2 },
				source: "test",
			},
		]);
		await idle.waitForTools();
		idle.armCloseGate();
		try {
			await idle.waitEnteredClose();
			// Eviction is gated mid-close: transport still counted active, no new one may open.
			expect(idle.active()).toBe(1);

			idle.harness.setResponses(callSearch("waited"));
			const prompting = idle.harness.session.prompt("call during eviction");
			await flushTurns();
			expect(idle.spawned).toEqual(["docs"]);

			idle.release();
			await prompting;
			expect(idle.spawned).toEqual(["docs", "docs"]);
			expect(idle.maxActive()).toBe(1);
			expect(JSON.parse(getMessageText(toolResult(idle.harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
				"waited guide",
				"waited faq",
			]);
		} finally {
			idle.release();
		}
	});

	it("waits out an eviction before a replacement transport opens", async () => {
		let api: ExtensionAPI | undefined;
		const spawned: string[] = [];
		let activeNow = 0;
		let maxActiveNow = 0;
		let releaseClose: (() => void) | undefined;
		let closeGate: Promise<void> | undefined;
		let markEnteredClose: (() => void) | undefined;
		let enteredClose: Promise<void> = Promise.resolve();
		const harness = await createHarness({
			initialActiveToolNames: [],
			extensionFactories: [
				(pi) => {
					api = pi;
				},
				createCodemodeExtension(),
				createMcpExtension({
					loadConfig: () => ({ servers: [], errors: [] }),
					createTransport: (entry) => {
						spawned.push(entry.name);
						activeNow++;
						maxActiveNow = Math.max(maxActiveNow, activeNow);
						const pair = createFakeServer([]);
						void pair.server.start();
						const originalClose = pair.client.close.bind(pair.client);
						pair.client.close = async () => {
							try {
								if (closeGate) {
									markEnteredClose?.();
									await closeGate;
								}
								await originalClose();
							} finally {
								activeNow--;
							}
						};
						return pair.client;
					},
				}),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ uiContext: createTestUiContext() });
		if (!api) throw new Error("No extension API");

		api.registerMcpServer("late", { url: "http://v1.invalid", connect: "eager", idleTimeoutSeconds: 2 });
		await vi.waitFor(() => expect(harness.session.getCallableToolNames()).toContain("mcp__late__search"), {
			timeout: 6_000,
			interval: 25,
		});
		enteredClose = new Promise<void>((resolve) => {
			markEnteredClose = resolve;
		});
		closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		try {
			await enteredClose;

			api.registerMcpServer("late", { url: "http://v2.invalid", connect: "eager", idleTimeoutSeconds: 0 });
			await flushTurns();
			// The replacement is published but its transport waits for the gated eviction cleanup.
			expect(spawned).toEqual(["late"]);
			expect(maxActiveNow).toBe(1);

			releaseClose?.();
			await vi.waitFor(() => expect(spawned).toEqual(["late", "late"]), { timeout: 6_000, interval: 25 });
			expect(maxActiveNow).toBe(1);
		} finally {
			releaseClose?.();
		}
	});

	it("reconnects from idle via /mcp reconnect with a fresh transport", async () => {
		const idle = await setupIdle([
			{
				name: "docs",
				config: { url: "http://unused.invalid", exposure: "codemode", connect: "eager", idleTimeoutSeconds: 2 },
				source: "test",
			},
		]);
		await idle.waitForTools();
		await idle.waitForIdle();

		await idle.harness.session.prompt("/mcp reconnect docs");
		expect(idle.notifications.at(-1)).toContain('Reconnected to MCP server "docs"');
		expect(idle.spawned).toEqual(["docs", "docs"]);
		expect(idle.maxActive()).toBe(1);

		idle.harness.setResponses(callSearch("again"));
		await idle.harness.session.prompt("call after reconnect");
		expect(JSON.parse(getMessageText(toolResult(idle.harness, "codemode")).split("\n").at(-1) ?? "")).toEqual([
			"again guide",
			"again faq",
		]);
	});

	it("resource listing mints a fresh connection for a server evicted while a sibling was still connecting", async () => {
		let releaseB!: () => void;
		const bGate = new Promise<void>((resolve) => {
			releaseB = resolve;
		});
		const idle = await setupIdle(
			[
				{
					name: "a",
					config: { url: "http://unused.invalid", exposure: "codemode", idleTimeoutSeconds: 1 },
					source: "test",
				},
				{
					name: "b",
					config: { url: "http://unused.invalid", exposure: "codemode", idleTimeoutSeconds: 0 },
					source: "test",
				},
			],
			{ resources: true, initializeGateFor: (name) => (name === "b" ? bGate : undefined) },
		);
		idle.harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", {
						code: `const listed = await tools.list_mcp_resources({}); return listed.resources.map((r) => r.server);`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const prompting = idle.harness.session.prompt("list all resources");
		try {
			// A connects and idle-evicts while B is still gated in initialize.
			await vi.waitFor(() => expect(idle.events).toContain("close:a"), { timeout: 6_000, interval: 25 });
			expect(idle.spawned).toEqual(["a", "b"]);
			releaseB();
			await prompting;
		} finally {
			releaseB();
		}
		// A was minted fresh (second transport) for its listing request; no name ever overlapped.
		expect(idle.spawned).toEqual(["a", "b", "a"]);
		expect(idle.maxActiveFor("a")).toBe(1);
		expect(idle.maxActiveFor("b")).toBe(1);
		const servers = JSON.parse(
			getMessageText(toolResult(idle.harness, "codemode")).split("\n").at(-1) ?? "[]",
		) as string[];
		expect([...servers].sort()).toEqual(["a", "b"]);
	});

	it("shutdown waits for an eviction in flight", async () => {
		const idle = await setupIdle([
			{
				name: "docs",
				config: { url: "http://unused.invalid", exposure: "codemode", connect: "eager", idleTimeoutSeconds: 2 },
				source: "test",
			},
		]);
		await idle.waitForTools();
		idle.armCloseGate();
		try {
			await idle.waitEnteredClose();

			let settled = false;
			const shuttingDown = emitSessionShutdownEvent(idle.harness.session.extensionRunner, {
				type: "session_shutdown",
				reason: "quit",
			});
			void shuttingDown.then(() => {
				settled = true;
			});
			await flushTurns();
			// The shutdown promise itself is parked on the gated eviction close, not just the transport.
			expect(settled).toBe(false);
			expect(idle.active()).toBe(1);

			idle.release();
			await shuttingDown;
			expect(settled).toBe(true);
			expect(idle.active()).toBe(0);
		} finally {
			idle.release();
		}
	});
});
