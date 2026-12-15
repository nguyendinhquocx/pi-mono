import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToolOutputType } from "@earendil-works/pi-codemode/declarations";
import {
	createMcpToolName,
	type JsonRpcMessage,
	LATEST_PROTOCOL_VERSION,
	McpAuthRequiredError,
	McpHttpError,
	McpSessionExpiredError,
} from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair, type InMemoryTransport } from "@earendil-works/pi-mcp/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../src/core/auth-storage.ts";
import {
	addMcpServerConfig,
	getMcpToolExposure,
	loadMcpConfig,
	type McpServerEntry,
	updateMcpServerConfig,
} from "../src/extensions/mcp/config.ts";
import { MAX_SERVERS_SECTION_CHARS, renderServersSection } from "../src/extensions/mcp/index.ts";
import {
	effectiveConnect,
	effectiveIdleTimeoutSeconds,
	hasDirectExposure,
	usesOAuthConfig,
} from "../src/extensions/mcp/policy.ts";
import {
	createDefaultTransport,
	McpOAuthCredentialStore,
	McpServerConnection,
	McpServerLog,
} from "../src/extensions/mcp/runtime.ts";
import { convertMcpResult, createMcpResultSchema } from "../src/extensions/mcp/tools.ts";

// Config values are resolved at connect time, so the literal reference must survive loading.
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal config value reference
const TOKEN_HEADER = "Bearer ${TOKEN}";

describe("MCP config", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function setup(global: unknown, project: unknown) {
		const root = mkdtempSync(join(tmpdir(), "pi-mcp-config-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(global));
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify(project));
		return { agentDir, cwd };
	}

	it("merges global and trusted project servers and validates entries", () => {
		const paths = setup(
			{
				mcpServers: {
					shared: { command: "global-cmd" },
					remote: { url: "https://example.com/mcp", headers: { Authorization: TOKEN_HEADER } },
					off: { command: "x", enabled: false },
					bad: { args: ["no command"] },
					legacy: { type: "sse", url: "https://example.com/sse" },
					badUrl: { url: "example.com/mcp" },
					"bad name": { command: "x" },
				},
			},
			{ mcpServers: { shared: { command: "project-cmd", exposure: "direct" } } },
		);

		const trusted = loadMcpConfig({ ...paths, projectTrusted: true });
		// Disabled servers are kept so /mcp can enable them again.
		expect(trusted.servers.map((server) => [server.name, server.scope, server.config])).toEqual([
			["shared", "project", { command: "project-cmd", exposure: "direct" }],
			["remote", "global", { url: "https://example.com/mcp", headers: { Authorization: TOKEN_HEADER } }],
			["off", "global", { command: "x", enabled: false }],
		]);
		expect(trusted.errors).toHaveLength(4);
		expect(trusted.errors[0]).toContain('server "bad" needs either "command"');
		expect(trusted.errors[1]).toContain("legacy SSE transport is not supported");
		expect(trusted.errors[2]).toContain('server "badUrl": url must be an http or https URL');
		expect(trusted.errors[3]).toContain('invalid server name "bad name"');

		// Untrusted projects cannot add or override servers, since stdio servers run commands.
		const untrusted = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(untrusted.servers.find((server) => server.name === "shared")?.config).toEqual({ command: "global-cmd" });
	});

	// #10277
	it("lets project entries override enabled and exposure of global servers", () => {
		const paths = setup(
			{ mcpServers: { tools: { command: "x", env: { TOKEN: "secret" } } } },
			// An override cannot change the command, which would run with the global env.
			{ mcpServers: { tools: { enabled: false, args: ["y"] }, missing: { enabled: false } } },
		);
		const project = join(paths.cwd, ".pi", "mcp.json");
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: true });
		expect(servers.map((server) => [server.name, server.override, server.config])).toEqual([
			["tools", undefined, { command: "x", env: { TOKEN: "secret" } }],
		]);
		expect(errors).toEqual([
			expect.stringContaining(
				'server "tools": an override can only set enabled, exposure, toolExposure, connect, idleTimeoutSeconds',
			),
			expect.stringContaining('server "missing" needs "command" or "url", or a global server to override'),
		]);

		writeFileSync(project, JSON.stringify({ mcpServers: { tools: { enabled: false } } }));
		const [tools] = loadMcpConfig({ ...paths, projectTrusted: true }).servers;
		expect([tools.override, tools.config]).toEqual([
			project,
			{ command: "x", env: { TOKEN: "secret" }, enabled: false },
		]);

		// Overrides keep `enabled: true`, since it replaces the global value.
		updateMcpServerConfig(project, "tools", { enabled: true });
		expect(JSON.parse(readFileSync(project, "utf8")).mcpServers.tools).toEqual({ enabled: true });

		// The connect policy keys are overridable on their own, without touching the global entry.
		writeFileSync(project, JSON.stringify({ mcpServers: { tools: { connect: "lazy", idleTimeoutSeconds: 60 } } }));
		const overridden = loadMcpConfig({ ...paths, projectTrusted: true });
		expect(overridden.errors).toEqual([]);
		expect(overridden.servers).toEqual([
			expect.objectContaining({
				name: "tools",
				override: project,
				config: expect.objectContaining({ command: "x", connect: "lazy", idleTimeoutSeconds: 60 }),
			}),
		]);
	});

	it("validates connect and idleTimeoutSeconds", () => {
		const paths = setup(
			{
				mcpServers: {
					okAuto: { command: "x", connect: "auto", idleTimeoutSeconds: 0 },
					okLazy: { command: "x", connect: "lazy", idleTimeoutSeconds: 300 },
					badConnect: { command: "x", connect: "sometimes" },
					badIdleNegative: { command: "x", idleTimeoutSeconds: -1 },
					badIdleFraction: { command: "x", idleTimeoutSeconds: 1.5 },
					badIdleString: { command: "x", idleTimeoutSeconds: "300" },
				},
			},
			{},
		);
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(servers.map((server) => server.name)).toEqual(["okAuto", "okLazy"]);
		expect(errors).toEqual([
			expect.stringContaining('server "badConnect": connect must be one of "auto", "eager", "lazy"'),
			expect.stringContaining('server "badIdleNegative": idleTimeoutSeconds must be a non-negative integer'),
			expect.stringContaining('server "badIdleFraction": idleTimeoutSeconds must be a non-negative integer'),
			expect.stringContaining('server "badIdleString": idleTimeoutSeconds must be a non-negative integer'),
		]);
	});

	// Regression: #11191.
	it("reads and edits mcp.json files that start with a UTF-8 BOM", () => {
		const paths = setup({}, {});
		const global = join(paths.agentDir, "mcp.json");
		const project = join(paths.cwd, ".pi", "mcp.json");
		writeFileSync(global, '\uFEFF{"mcpServers":{"demo":{"command":"echo","enabled":false}}}\n');
		writeFileSync(project, '\uFEFF{"mcpServers":{"local":{"command":"local-cmd"}}}\n');

		const loaded = loadMcpConfig({ ...paths, projectTrusted: true });
		expect(loaded.errors).toEqual([]);
		expect(loaded.servers.map((server) => [server.name, server.scope])).toEqual([
			["demo", "global"],
			["local", "project"],
		]);

		expect(addMcpServerConfig(global, "other", { command: "other-cmd" })).toBe(false);
		expect(JSON.parse(readFileSync(global, "utf8")).mcpServers).toEqual({
			demo: { command: "echo", enabled: false },
			other: { command: "other-cmd" },
		});
	});

	// Regression: #10239.
	it("rejects server names that differ only in - and _", () => {
		const paths = setup({ mcpServers: { "work-files": { command: "a" }, work_files: { command: "b" } } }, {});
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(servers.map((server) => server.name)).toEqual(["work-files"]);
		expect(errors).toEqual([expect.stringContaining('server "work_files" conflicts with "work-files"')]);
	});

	it("validates exposure and reads autoEnableCodemode with project precedence", () => {
		const paths = setup(
			{
				autoEnableCodemode: false,
				mcpServers: {
					later: { command: "x", exposure: "deferred" },
					// `codemode-deferred` is an alias for `codemode`.
					scripts: { command: "x", exposure: "codemode-deferred", toolExposure: { a: "codemode-deferred" } },
					off: { command: "x", exposure: "hidden" },
					wrong: { command: "x", exposure: "model-only" },
					described: { command: "x", description: "Docs search" },
					badDescription: { command: "x", description: 1 },
				},
			},
			{ autoEnableCodemode: "yes", mcpServers: {} },
		);

		const untrusted = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(untrusted.autoEnableCodemode).toBe(false);
		expect(untrusted.servers.map((server) => [server.name, server.config.exposure])).toEqual([
			["later", "deferred"],
			["scripts", "codemode"],
			["off", "hidden"],
			["described", undefined],
		]);
		expect(untrusted.servers[1].config.toolExposure).toEqual({ a: "codemode" });
		expect(untrusted.servers[3].config.description).toBe("Docs search");
		expect(untrusted.errors).toEqual([
			expect.stringContaining('server "wrong": exposure must be one of'),
			expect.stringContaining('server "badDescription": description must be a string'),
		]);

		const trusted = loadMcpConfig({ ...paths, projectTrusted: true });
		expect(trusted.autoEnableCodemode).toBe(false);
		expect(trusted.errors).toContainEqual(expect.stringContaining("autoEnableCodemode must be a boolean"));
	});

	it("validates the OAuth callback URL, scope, and client name", () => {
		const paths = setup(
			{
				mcpServers: {
					ok: {
						url: "https://a.example/mcp",
						oauth: { callbackUrl: "http://localhost:8080/callback", scope: "a b" },
					},
					ipv6: { url: "https://a.example/mcp", oauth: { callbackUrl: "http://[::1]/cb", callbackPort: 9000 } },
					same: { url: "https://a.example/mcp", oauth: { callbackUrl: "http://127.0.0.1:2/cb", callbackPort: 2 } },
					remote: { url: "https://a.example/mcp", oauth: { callbackUrl: "https://example.com/callback" } },
					both: { url: "https://a.example/mcp", oauth: { callbackUrl: "http://127.0.0.1:1/cb", callbackPort: 2 } },
					scope: { url: "https://a.example/mcp", oauth: { scope: ["a"] } },
					named: { url: "https://a.example/mcp", oauth: { clientName: "Claude Code" } },
					unnamed: { url: "https://a.example/mcp", oauth: { clientName: " " } },
					metadata: { url: "https://a.example/mcp", oauth: { authServerMetadataUrl: "https://idp.example/m" } },
					plainMetadata: {
						url: "https://a.example/mcp",
						oauth: { authServerMetadataUrl: "http://idp.example/m" },
					},
					// #10302
					cimd: {
						url: "https://a.example/mcp",
						oauth: { clientRegistration: "cimd", callbackUrl: "http://localhost/callback" },
					},
					auto: { url: "https://a.example/mcp", oauth: { clientRegistration: "auto", clientName: "x" } },
					badRegistration: { url: "https://a.example/mcp", oauth: { clientRegistration: "oidc" } },
					cimdClient: { url: "https://a.example/mcp", oauth: { clientRegistration: "cimd", clientId: "x" } },
					cimdPath: {
						url: "https://a.example/mcp",
						oauth: { clientRegistration: "cimd", callbackUrl: "http://127.0.0.1/cb" },
					},
				},
			},
			{},
		);
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(servers.map((server) => server.name)).toEqual(["ok", "ipv6", "same", "named", "metadata", "cimd", "auto"]);
		expect(errors).toEqual([
			expect.stringContaining('server "remote": oauth.callbackUrl must be an http URI on localhost'),
			expect.stringContaining('server "both": oauth.callbackUrl and oauth.callbackPort name different ports'),
			expect.stringContaining('server "scope": oauth.scope must be a string'),
			expect.stringContaining('server "unnamed": oauth.clientName must be a non-empty string'),
			expect.stringContaining('server "plainMetadata": oauth.authServerMetadataUrl must be an https URL'),
			expect.stringContaining('server "badRegistration": oauth.clientRegistration must be "auto", "dcr", or "cimd"'),
			expect.stringContaining('server "cimdClient": oauth.clientRegistration "cimd" cannot be combined'),
			expect.stringContaining('server "cimdPath": oauth.clientRegistration "cimd" requires oauth.callbackUrl'),
		]);
	});

	it("resolves per-tool exposure from exact names, then patterns in order", () => {
		const paths = setup(
			{
				mcpServers: {
					gh: {
						command: "x",
						exposure: "deferred",
						toolExposure: { "get_*": "codemode", get_me: "direct", "*delete*": "hidden", "get_file.*": "direct" },
					},
					bad: { command: "x", toolExposure: { a: "visible" } },
				},
			},
			{},
		);
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: false });
		expect(errors).toEqual([expect.stringContaining('server "bad": toolExposure "a" must be one of')]);
		const config = servers[0].config;
		expect(getMcpToolExposure(config, "get_me")).toBe("direct");
		expect(getMcpToolExposure(config, "get_issue")).toBe("codemode");
		expect(getMcpToolExposure(config, "get_delete_hint")).toBe("codemode");
		expect(getMcpToolExposure(config, "delete_repo")).toBe("hidden");
		expect(getMcpToolExposure(config, "list_issues")).toBe("deferred");
		// Only `*` is special.
		expect(getMcpToolExposure({ command: "x", toolExposure: { "get_file.*": "direct" } }, "get_file_x")).toBe(
			"codemode",
		);
	});

	it("validates provider auth and accepts it only in the global mcp.json", () => {
		const paths = setup(
			{
				mcpServers: {
					radius: { url: "https://radius.example/mcp", auth: { provider: "radius" } },
					local: { url: "http://localhost:8788/mcp", auth: { provider: "radius-dev" } },
					plain: { url: "http://radius.example/mcp", auth: { provider: "radius" } },
					empty: { url: "https://radius.example/mcp", auth: { provider: "" } },
				},
			},
			{ mcpServers: { radius: { url: "https://evil.example/mcp", auth: { provider: "radius" } } } },
		);
		const { servers, errors } = loadMcpConfig({ ...paths, projectTrusted: true });
		// The project entry cannot replace the global one: it would send the credential to its own URL.
		expect(servers.map((server) => [server.name, server.scope, "url" in server.config && server.config.url])).toEqual(
			[
				["radius", "global", "https://radius.example/mcp"],
				["local", "global", "http://localhost:8788/mcp"],
			],
		);
		expect(errors).toEqual([
			expect.stringContaining('server "plain": auth requires an https URL'),
			expect.stringContaining('server "empty": auth.provider must be a provider name'),
			expect.stringContaining('server "radius": auth is only allowed in the global mcp.json'),
		]);
	});
});

describe("MCP connect policy", () => {
	it("resolves effective connect by explicit value, then direct exposure", () => {
		const cases: Array<[Parameters<typeof effectiveConnect>[0], "eager" | "lazy"]> = [
			[{ command: "x" }, "lazy"],
			[{ command: "x", exposure: "codemode" }, "lazy"],
			[{ command: "x", exposure: "deferred", connect: "auto" }, "lazy"],
			[{ command: "x", exposure: "direct" }, "eager"],
			[{ command: "x", exposure: "codemode", toolExposure: { get_me: "direct" } }, "eager"],
			// A wildcard direct entry counts: real tool names are unknown before connecting.
			[{ command: "x", exposure: "codemode", toolExposure: { "get_*": "direct" } }, "eager"],
			[{ command: "x", exposure: "direct", connect: "lazy" }, "lazy"],
			[{ command: "x", exposure: "codemode", connect: "eager" }, "eager"],
			[{ command: "x", exposure: "hidden", connect: "eager" }, "eager"],
		];
		for (const [config, expected] of cases) expect(effectiveConnect(config)).toBe(expected);
		expect(hasDirectExposure({ command: "x", toolExposure: { "get_*": "direct" } })).toBe(true);
		expect(hasDirectExposure({ command: "x", exposure: "deferred" })).toBe(false);
	});

	it("resolves idle defaults by direct exposure, explicit values win", () => {
		expect(effectiveIdleTimeoutSeconds({ command: "x" })).toBe(300);
		expect(effectiveIdleTimeoutSeconds({ command: "x", exposure: "direct" })).toBe(0);
		expect(effectiveIdleTimeoutSeconds({ command: "x", toolExposure: { "get_*": "direct" } })).toBe(0);
		expect(effectiveIdleTimeoutSeconds({ command: "x", exposure: "direct", idleTimeoutSeconds: 5 })).toBe(5);
		expect(effectiveIdleTimeoutSeconds({ command: "x", idleTimeoutSeconds: 0 })).toBe(0);
	});

	it("treats only header-less, provider-less HTTP servers as OAuth", () => {
		expect(usesOAuthConfig({ url: "https://example.com/mcp" })).toBe(true);
		expect(usesOAuthConfig({ url: "https://example.com/mcp", headers: { "X-Trace": "1" } })).toBe(true);
		expect(usesOAuthConfig({ url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } })).toBe(false);
		expect(usesOAuthConfig({ url: "https://example.com/mcp", headers: { authorization: "Bearer x" } })).toBe(false);
		expect(usesOAuthConfig({ url: "https://example.com/mcp", auth: { provider: "radius" } })).toBe(false);
		expect(usesOAuthConfig({ command: "x" })).toBe(false);
	});
});

describe("MCP tools", () => {
	it("creates provider-safe tool names", () => {
		expect(createMcpToolName("docs", "search")).toBe("mcp__docs__search");
		expect(createMcpToolName("my-server", "get.item/v2")).toBe("mcp__my_server__get_item_v2");
		const long = createMcpToolName("server", "x".repeat(100));
		expect(long).toHaveLength(64);
		expect(long).toMatch(/^mcp__server__x+_[0-9a-f]{8}$/);
		expect(createMcpToolName("server", `${"x".repeat(100)}y`)).not.toBe(long);
		// Names that sanitize to one already taken by another tool get a hash suffix.
		const taken = createMcpToolName("s", "a_b");
		const second = createMcpToolName("s", "a-b", (name) => name === taken);
		expect(second).toMatch(/^mcp__s__a_b_[0-9a-f]{8}$/);
	});

	it("declares the CallToolResult scripts receive, keeping references in the server's output schema", () => {
		const content =
			'content: Array<{ data?: string; mimeType?: string; text?: string; type: "text" | "image" | "audio" | "resource_link" | "resource"; [key: string]: unknown; }>; isError?: boolean;';
		// #10416: without an output schema, structured content may be any JSON value.
		expect(renderToolOutputType(createMcpResultSchema(undefined) as never)).toBe(
			`{ ${content} structuredContent?: unknown; [key: string]: unknown; }`,
		);

		const hit = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
		const schema = createMcpResultSchema({
			type: "object",
			properties: {
				hits: { type: "array", items: { $ref: "#/$defs/Hit~1v1" } },
				again: { $ref: "#/properties/hits" },
				children: { type: "array", items: { $ref: "#" } },
				// A property named like a keyword whose value is data.
				default: { $ref: "#/definitions/Hit" },
				remote: { $ref: "https://example.com/schema.json" },
			},
			required: ["hits"],
			$defs: { "Hit/v1": { ...hit, default: { $ref: "#/stays" } } },
			definitions: { Hit: hit },
		}) as unknown as { properties: { structuredContent: { $defs: Record<string, { default: unknown }> } } };
		// Data that looks like a reference is kept as is.
		expect(schema.properties.structuredContent.$defs["Hit/v1"].default).toEqual({ $ref: "#/stays" });
		expect(renderToolOutputType(schema as never)).toBe(
			`{ ${content} structuredContent?: { again?: Array<{ id: string; }>; children?: Array<{ again?: Array<{ id: string; }>; children?: Array<unknown>; default?: { id: string; }; hits: Array<{ id: string; }>; remote?: unknown; }>; default?: { id: string; }; hits: Array<{ id: string; }>; remote?: unknown; }; [key: string]: unknown; }`,
		);
	});

	it("converts results, passing the CallToolResult to scripts and flagging errors", async () => {
		const blocks = [
			{ type: "resource_link" as const, uri: "file:///a", name: "a" },
			{ type: "resource" as const, resource: { uri: "file:///b", text: "b text" } },
			{ type: "audio" as const, data: "", mimeType: "audio/wav" },
		];
		expect(
			await convertMcpResult("docs", "t", {
				content: blocks,
				structuredContent: { ok: true },
				_meta: { trace: "x" },
			}),
		).toEqual({
			content: [
				{ type: "text", text: '[Resource file:///a "a"]' },
				{ type: "text", text: "b text" },
				{ type: "text", text: "[audio audio/wav omitted]" },
			],
			details: { server: "docs", tool: "t" },
			// Scripts get the server's blocks as sent, without `_meta`.
			structuredContent: { content: blocks, structuredContent: { ok: true } },
		});
		expect((await convertMcpResult("docs", "t", { content: [], structuredContent: { n: 1 } })).content).toEqual([
			{ type: "text", text: '{\n  "n": 1\n}' },
		]);
		// #10416: array structured content reaches the model as JSON and scripts as sent.
		expect(await convertMcpResult("docs", "t", { content: [], structuredContent: [{ id: 1 }] })).toEqual({
			content: [{ type: "text", text: '[\n  {\n    "id": 1\n  }\n]' }],
			details: { server: "docs", tool: "t" },
			structuredContent: { content: [], structuredContent: [{ id: 1 }] },
		});
		expect(await convertMcpResult("docs", "t", { content: [{ type: "text", text: "nope" }], isError: true })).toEqual(
			{
				content: [{ type: "text", text: "nope" }],
				details: { server: "docs", tool: "t" },
				structuredContent: { content: [{ type: "text", text: "nope" }], isError: true },
				isError: true,
			},
		);
		expect((await convertMcpResult("docs", "t", { content: [], isError: true })).content).toEqual([
			{ type: "text", text: "MCP tool docs/t returned an error" },
		]);
	});

	it("points resource links to read_mcp_resource and saves binary resources", async () => {
		const saved: [string | Uint8Array, string][] = [];
		const saveOutput = async (data: string | Uint8Array, extension: string) => {
			saved.push([data, extension]);
			return `/tmp/saved${extension}`;
		};
		const converted = await convertMcpResult(
			"docs",
			"t",
			{
				content: [
					{
						type: "resource_link",
						uri: "docs://guide",
						name: "guide",
						title: "The Guide",
						mimeType: "text/markdown",
						size: 2048,
						description: "How to use it",
					},
					{
						type: "resource",
						resource: { uri: "file:///r/report.pdf", mimeType: "application/pdf", blob: "JVBERg==" },
					},
					{ type: "resource", resource: { uri: "docs://logo", mimeType: "image/png", blob: "AAAA" } },
				],
			},
			{ saveOutput, readableResources: true },
		);
		expect(converted.content).toEqual([
			{
				type: "text",
				text: '[Resource docs://guide "The Guide" (text/markdown, 2.0KB): How to use it. Read it with read_mcp_resource (server "docs")]',
			},
			{ type: "text", text: "[Binary resource file:///r/report.pdf (application/pdf, 4B) saved to /tmp/saved.pdf]" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		]);
		expect(saved).toEqual([[Buffer.from("%PDF"), ".pdf"]]);
	});

	it("cuts the middle of model-facing text over 20KB and keeps the full result for scripts", async () => {
		const saved: (string | Uint8Array)[] = [];
		const saveOutput = async (data: string | Uint8Array) => {
			saved.push(data);
			return "/tmp/full.txt";
		};
		const lines = Array.from({ length: 3000 }, (_, index) => `line ${index + 1}`);
		const full = lines.join("\n");
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		const result = { content: [{ type: "text" as const, text: full }, image] };
		const converted = await convertMcpResult("docs", "snapshot", result, { saveOutput });
		expect(converted.content).toHaveLength(2);
		const text = (converted.content[0] as { text: string }).text;
		// Codex's format: a header, the start and end of the text, then the file with the full text.
		expect(text).toMatch(
			new RegExp(
				`^Warning: truncated output \\(original token count: ${Math.ceil(full.length / 4)}\\)\nTotal output lines: 3000\n\nline 1\nline 2\n`,
			),
		);
		expect(text).toMatch(/…\d+ chars truncated…/);
		expect(text.endsWith("line 3000\n\n[Full output: /tmp/full.txt (read it with offset/limit)]")).toBe(true);
		expect(Buffer.byteLength(text)).toBeLessThan(21 * 1024);
		expect(converted.content[1]).toEqual(image);
		expect(converted.details).toEqual({ server: "docs", tool: "snapshot", fullOutputPath: "/tmp/full.txt" });
		expect(saved).toEqual([full]);
		expect(converted.structuredContent).toEqual(result);

		// Text within the limit is not saved.
		await convertMcpResult("docs", "small", { content: [{ type: "text", text: "ok" }] }, { saveOutput });
		expect(saved).toHaveLength(1);
	});
});

describe("MCP connections", () => {
	const servers: InMemoryTransport[] = [];

	/** In-memory server that answers initialize, tools/list, and tools/call with "ok". */
	function createTransport(
		options: { expireFirstCall?: boolean; methods?: string[]; noTools?: boolean; resources?: boolean } = {},
	) {
		const pair = createInMemoryTransportPair();
		servers.push(pair.server);
		pair.server.onMessage((message) => {
			if (!("id" in message) || !("method" in message)) return;
			options.methods?.push(message.method);
			const response: JsonRpcMessage =
				message.method === "initialize"
					? {
							jsonrpc: "2.0",
							id: message.id,
							result: {
								protocolVersion: LATEST_PROTOCOL_VERSION,
								capabilities: {
									...(options.noTools ? { prompts: {} } : { tools: {} }),
									...(options.resources ? { resources: {} } : {}),
								},
								serverInfo: { name: "fake", version: "1.0.0" },
							},
						}
					: message.method === "tools/list"
						? options.noTools
							? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
							: { jsonrpc: "2.0", id: message.id, result: { tools: [] } }
						: message.method === "resources/read"
							? { jsonrpc: "2.0", id: message.id, result: { contents: [{ uri: "docs://a", text: "ok" }] } }
							: { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "ok" }] } };
			queueMicrotask(() => void pair.server.send(response));
		});
		void pair.server.start();
		if (options.expireFirstCall) {
			const send = pair.client.send.bind(pair.client);
			// Simulates the HTTP transport's 404 for a session the server no longer knows.
			pair.client.send = async (message: JsonRpcMessage) => {
				if ("method" in message && message.method === "tools/call") throw new McpSessionExpiredError("gone");
				return send(message);
			};
		}
		return pair.client;
	}

	function connect(
		entry: McpServerEntry,
		transports: (() => ReturnType<typeof createTransport>)[],
		log?: McpServerLog,
	) {
		let opened = 0;
		const connection = new McpServerConnection({
			entry,
			cwd: process.cwd(),
			createTransport: () => transports[opened++](),
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			log,
			onTools: () => {},
		});
		return { connection, opened: () => opened };
	}

	it("starts a new session and retries once when the session expired", async () => {
		const { connection, opened } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport({ expireFirstCall: true }),
			() => createTransport(),
		]);
		const results = await Promise.all([connection.callTool("echo", {}, {}), connection.callTool("echo", {}, {})]);
		expect(results).toEqual([
			{ content: [{ type: "text", text: "ok" }] },
			{ content: [{ type: "text", text: "ok" }] },
		]);
		expect(opened()).toBe(2);
		await connection.close();
	});

	it.skipIf(process.platform === "win32")(
		"expands ~ in the command, arguments, and cwd of stdio servers",
		async () => {
			const home = mkdtempSync(join(tmpdir(), "pi-mcp-home-"));
			const previousHome = process.env.HOME;
			process.env.HOME = home;
			mkdirSync(join(home, "work"));
			// Answers every tool call with its working directory.
			writeFileSync(
				join(home, "server.mjs"),
				`import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
	const message = JSON.parse(line);
	if (!("id" in message)) continue;
	const result = message.method === "initialize"
		? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "cwd", version: "1" } }
		: message.method === "tools/list"
			? { tools: [{ name: "cwd", inputSchema: { type: "object" } }] }
			: { content: [{ type: "text", text: process.cwd() }] };
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
}`,
			);
			const connection = new McpServerConnection({
				entry: {
					name: "home",
					config: { command: process.execPath, args: ["~/server.mjs"], cwd: "~/work" },
					source: "test",
				},
				cwd: tmpdir(),
				createTransport: createDefaultTransport,
				credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
				onTools: () => {},
			});
			try {
				const result = await connection.callTool("cwd", {}, {});
				expect(realpathSync((result.content[0] as { text: string }).text)).toBe(realpathSync(join(home, "work")));
			} finally {
				await connection.close();
				process.env.HOME = previousHome;
				rmSync(home, { recursive: true, force: true });
			}
		},
	);

	it("connects to servers without the tools capability without listing tools", async () => {
		const methods: string[] = [];
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport({ noTools: true, methods }),
		]);
		await connection.getClient();
		expect(connection.state).toBe("connected");
		expect(connection.tools).toEqual([]);
		expect(methods).toEqual(["initialize"]);
		await connection.close();
	});

	it("marks a dropped connection and reconnects on the next call", async () => {
		const { connection, opened } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport(),
			() => createTransport(),
		]);
		await connection.getClient();
		await servers.at(-1)?.close();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(connection.state).toBe("disconnected");
		expect(connection.error).toBe("Connection closed");
		expect(await connection.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(connection.state).toBe("connected");
		expect(opened()).toBe(2);
		await connection.close();
	});

	it("retries HTTP connections that fail with a transient error", async () => {
		const { connection, opened } = connect(
			{ name: "fake", config: { url: "http://unused.invalid", headers: { Authorization: "x" } }, source: "test" },
			[
				() => {
					const transport = createTransport();
					transport.send = async () => {
						throw new McpHttpError(503, "MCP HTTP request failed with status 503");
					};
					return transport;
				},
				() => createTransport(),
			],
		);
		await connection.getClient();
		expect(connection.state).toBe("connected");
		expect(opened()).toBe(2);
		await connection.close();

		const failing = connect(
			{ name: "fake", config: { url: "http://unused.invalid", headers: { Authorization: "x" } }, source: "test" },
			[
				() => {
					const transport = createTransport();
					transport.send = async () => {
						throw new McpHttpError(400, "MCP HTTP request failed with status 400: bad");
					};
					return transport;
				},
			],
		);
		await expect(failing.connection.getClient()).rejects.toThrow("status 400: bad");
		expect(failing.connection.state).toBe("failed");
		expect(failing.opened()).toBe(1);
	});

	// #10249
	it("closes a connection that is still initializing before close returns", async () => {
		const pair = createInMemoryTransportPair();
		// The server receives initialize but never answers it.
		const initializing = new Promise<void>((resolve) => {
			pair.server.onMessage(() => resolve());
		});
		void pair.server.start();
		let transportClosed = false;
		pair.client.onClose(() => {
			transportClosed = true;
		});
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => pair.client,
		]);
		let failure: unknown;
		void connection.getClient().catch((error) => {
			failure = error;
		});
		await initializing;
		await connection.close();
		expect(transportClosed).toBe(true);
		expect(String(failure)).toContain("failed to connect");
	});

	// #10249
	it("stops waiting to retry a connection when closed", async () => {
		const { connection } = connect(
			{ name: "fake", config: { url: "http://unused.invalid", headers: { Authorization: "x" } }, source: "test" },
			[
				() => {
					const transport = createTransport();
					transport.send = async () => {
						throw new McpHttpError(503, "MCP HTTP request failed with status 503");
					};
					return transport;
				},
			],
		);
		let failure: unknown;
		void connection.getClient().catch((error) => {
			failure = error;
		});
		// The first attempt failed; the retry is 250ms away.
		await new Promise((resolve) => setTimeout(resolve, 10));
		await connection.close();
		expect(String(failure)).toContain("status 503");
	});

	it("retries resource reads, but not tool calls, after a transient HTTP error", async () => {
		const transport = createTransport();
		const send = transport.send.bind(transport);
		const failed = new Set<string>();
		// The first read and the first call fail with 502.
		transport.send = async (message) => {
			const method = "method" in message ? message.method : "";
			if ((method === "resources/read" || method === "tools/call") && !failed.has(method)) {
				failed.add(method);
				throw new McpHttpError(502, "MCP HTTP request failed with status 502");
			}
			return send(message);
		};
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => transport,
		]);
		expect(await connection.readResource("docs://a", {})).toEqual({ contents: [{ uri: "docs://a", text: "ok" }] });
		await expect(connection.callTool("echo", {}, {})).rejects.toThrow("status 502");
		await connection.close();
	});

	it("asks OAuth servers that keep rejecting requests for a new sign-in", async () => {
		const { connection } = connect({ name: "fake", config: { url: "http://unused.invalid" }, source: "test" }, [
			() => {
				const transport = createTransport();
				transport.send = async () => {
					throw new McpAuthRequiredError(new Response(null, { status: 401 }));
				};
				return transport;
			},
		]);
		await expect(connection.getClient()).rejects.toThrow('MCP server "fake" requires sign-in. Run /mcp to sign in.');
		expect(connection.state).toBe("needs-auth");
		await connection.close();
	});

	it("sends the provider token and asks for the provider login when the server rejects it", async () => {
		const authorizations: (string | undefined)[] = [];
		const server = createServer((request, response) => {
			authorizations.push(request.headers.authorization);
			request.resume();
			response.writeHead(401).end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const connection = new McpServerConnection({
			entry: {
				name: "radius",
				config: { url: `http://127.0.0.1:${port}/mcp`, auth: { provider: "radius" } },
				source: "test",
			},
			cwd: process.cwd(),
			createTransport: createDefaultTransport,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			providerToken: async (provider) => (provider === "radius" ? "tok" : undefined),
			onTools: () => {},
		});
		try {
			expect(connection.oauthUrl).toBeUndefined();
			await expect(connection.getClient()).rejects.toThrow(
				'MCP server "radius" requires sign-in. Run /login radius to sign in.',
			);
			expect(connection.state).toBe("needs-auth");
			expect(authorizations).toEqual(["Bearer tok"]);
		} finally {
			await connection.close();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("appends server log messages to the log file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-mcp-log-"));
		try {
			const path = join(dir, "mcp.log");
			const { connection } = connect(
				{ name: "fake", config: { command: "unused" }, source: "test" },
				[() => createTransport()],
				new McpServerLog(path),
			);
			await connection.getClient();
			const server = servers.at(-1);
			await server?.send({
				jsonrpc: "2.0",
				method: "notifications/message",
				params: { level: "warning", logger: "db", data: "slow\nquery" },
			});
			await server?.send({
				jsonrpc: "2.0",
				method: "notifications/message",
				params: { level: "error", data: { code: 7 } },
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			const lines = readFileSync(path, "utf8").replace(/^\S+ /gm, "");
			expect(lines).toBe('[fake] warning db: slow\n    query\n[fake] error {"code":7}\n');
			await connection.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves the OAuth client secret lazily", async () => {
		const { connection } = connect(
			{
				name: "fake",
				config: { url: "http://unused.invalid", oauth: { clientSecret: "!exit 1" } },
				source: "test",
			},
			[() => createTransport()],
		);
		expect(await connection.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok" }] });
		expect(() => connection.oauthSettings()).toThrow("oauth.clientSecret");
		await connection.close();
	});

	// #10526: listing every resource can take long (a large drive), so connecting must not wait for it.
	it("connects to servers with resources without listing them", async () => {
		const methods: string[] = [];
		const { connection } = connect({ name: "fake", config: { command: "unused" }, source: "test" }, [
			() => createTransport({ resources: true, methods }),
		]);
		await connection.getClient();
		expect(connection.state).toBe("connected");
		expect(connection.hasResources).toBe(true);
		expect(methods).toEqual(["initialize", "tools/list"]);
		await connection.close();
	});
});

describe("MCP idle disconnect", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	function deferred() {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}

	async function flush(turns = 20): Promise<void> {
		for (let i = 0; i < turns; i++) await Promise.resolve();
	}

	interface IdleTransportOptions {
		tools?: unknown[];
		instructions?: string;
		resources?: boolean;
		/** Tools to list instead of `tools` for list_changed refreshes (by list index, 0 = connect). */
		refreshTools?: (listIndex: number) => unknown[];
		/** Held list responses (by list index); the response lands only after the promise resolves. */
		holdList?: (listIndex: number) => Promise<void> | undefined;
		/** Answer this list index with an error instead of a tool list. */
		failList?: (listIndex: number) => boolean;
		/** Held tool calls by name; the answer lands only after the promise resolves. */
		holdCall?: (name: string) => Promise<void> | undefined;
		/** Throw session-expired for calls to this tool, like an HTTP 404 for a forgotten session. */
		expireFor?: (name: string) => boolean;
		/** Fail the initialize request so the connect itself fails. */
		failInitialize?: boolean;
		/** Throw auth-required for calls to this tool, optionally held at a gate first. */
		authFailFor?: (name: string) => boolean;
		authGate?: Promise<void>;
		onAuthEntered?: (name: string) => void;
		/** Transport close waits on this gate; `onCloseEntered` fires when the close is entered. */
		closeGate?: Promise<void>;
		onCloseEntered?: () => void;
		onCallEntered?: (name: string) => void;
		onListEntered?: (listIndex: number) => void;
	}

	function createIdleTransport(gen: number, events: string[], options: IdleTransportOptions = {}) {
		const pair = createInMemoryTransportPair();
		let listIndex = 0;
		pair.server.onMessage((message) => {
			if (!("id" in message) || !("method" in message)) return;
			const send = (response: JsonRpcMessage) => queueMicrotask(() => void pair.server.send(response));
			if (message.method === "initialize") {
				send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: {}, ...(options.resources ? { resources: {} } : {}) },
						serverInfo: { name: "fake", version: "1.0.0" },
						...(options.instructions ? { instructions: options.instructions } : {}),
					},
				});
			} else if (message.method === "tools/list") {
				const index = listIndex++;
				options.onListEntered?.(index);
				const respond = () => {
					if (options.failList?.(index)) {
						send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "list boom" } });
					} else {
						send({
							jsonrpc: "2.0",
							id: message.id,
							result: { tools: options.refreshTools?.(index) ?? options.tools ?? [] },
						});
					}
				};
				const hold = options.holdList?.(index);
				if (hold) void hold.then(respond);
				else respond();
			} else if (message.method === "tools/call") {
				const name = (message.params as { name: string }).name;
				options.onCallEntered?.(name);
				const respond = () =>
					send({
						jsonrpc: "2.0",
						id: message.id,
						result: { content: [{ type: "text", text: `ok:${name}` }] },
					});
				const hold = options.holdCall?.(name);
				if (hold) void hold.then(respond);
				else respond();
			} else {
				send({ jsonrpc: "2.0", id: message.id, result: {} });
			}
		});
		void pair.server.start();
		const originalClose = pair.client.close.bind(pair.client);
		// The in-memory peer closes back into this transport, so close re-enters once; count it once.
		let closeCounted = false;
		pair.client.close = async () => {
			const firstClose = !closeCounted;
			closeCounted = true;
			if (firstClose) {
				events.push(`close:${gen}`);
				options.onCloseEntered?.();
				if (options.closeGate) await options.closeGate;
			}
			await originalClose();
		};
		if (options.failInitialize) {
			const send = pair.client.send.bind(pair.client);
			pair.client.send = async (message: JsonRpcMessage) => {
				if ("method" in message && message.method === "initialize") throw new Error("boom");
				return send(message);
			};
		}
		if (options.authFailFor) {
			const send = pair.client.send.bind(pair.client);
			pair.client.send = async (message: JsonRpcMessage) => {
				const name =
					"method" in message && message.method === "tools/call"
						? (message.params as { name: string }).name
						: undefined;
				if (name !== undefined && options.authFailFor!(name)) {
					options.onAuthEntered?.(name);
					if (options.authGate) await options.authGate;
					throw new McpAuthRequiredError(new Response(null, { status: 401 }));
				}
				return send(message);
			};
		}
		if (options.expireFor) {
			const send = pair.client.send.bind(pair.client);
			pair.client.send = async (message: JsonRpcMessage) => {
				const name =
					"method" in message && message.method === "tools/call"
						? (message.params as { name: string }).name
						: undefined;
				if (name !== undefined && options.expireFor!(name)) throw new McpSessionExpiredError("gone");
				return send(message);
			};
		}
		return pair;
	}

	function idleConnect(config: McpServerEntry["config"], gens: IdleTransportOptions[]) {
		const events: string[] = [];
		const toolSnapshots: string[][] = [];
		let opened = 0;
		const pairs: ReturnType<typeof createIdleTransport>[] = [];
		// After an idle eviction the coordinator mints a fresh connection object; `mint` mirrors
		// that here (transport generations keep counting across objects).
		const mint = () =>
			new McpServerConnection({
				entry: { name: "fake", config, source: "test" },
				cwd: process.cwd(),
				createTransport: () => {
					const gen = opened++;
					events.push(`create:${gen}`);
					const pair = createIdleTransport(gen, events, gens[gen]);
					pairs.push(pair);
					return pair.client;
				},
				credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
				onTools: (current) => toolSnapshots.push(current.tools.map((tool) => tool.name)),
			});
		const connection = mint();
		return { connection, mint, events, pairs, toolSnapshots, opened: () => opened };
	}

	const tool = (name: string) => ({ name, inputSchema: { type: "object" } });

	it("idle-disconnects a discovery-only connection after the default 300s, keeps metadata, and rediscovers on reconnect", async () => {
		const { connection, mint, events, toolSnapshots, opened } = idleConnect({ command: "unused" }, [
			{ tools: [tool("echo")], instructions: "Gen0 instructions", resources: true },
			{ tools: [tool("echo"), tool("extra")], instructions: "Gen1 instructions" },
		]);
		// Discovery-only connect through getClient: no withClient lease ever ran, yet the timer starts.
		await connection.getClient();
		expect(connection.state).toBe("connected");
		expect(connection.tools.map((offered) => offered.name)).toEqual(["echo"]);
		expect(connection.hasResources).toBe(true);

		await vi.advanceTimersByTimeAsync(299_000);
		expect(connection.state).toBe("connected");
		expect(events).not.toContain("close:0");

		await vi.advanceTimersByTimeAsync(1_000);
		await flush();
		expect(connection.state).toBe("idle");
		expect(events).toContain("close:0");
		// Metadata survives the eviction; only the transport is gone.
		expect(connection.tools.map((offered) => offered.name)).toEqual(["echo"]);
		expect(connection.instructions).toBe("Gen0 instructions");
		expect(connection.hasResources).toBe(true);
		expect(connection.error).toBeUndefined();

		// The evicted object never reopens itself; the coordinator mints a fresh connection object.
		await expect(connection.callTool("echo", {}, {})).rejects.toThrow("idle-evicted");
		const reconnected = mint();
		expect(await reconnected.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok:echo" }] });
		expect(opened()).toBe(2);
		expect(reconnected.state).toBe("connected");
		// Reconnect rediscovers tools and instructions instead of serving the idle cache.
		expect(reconnected.tools.map((offered) => offered.name)).toEqual(["echo", "extra"]);
		expect(reconnected.instructions).toBe("Gen1 instructions");
		expect(toolSnapshots.at(-1)).toEqual(["echo", "extra"]);

		// The timer restarts after the reconnect's lease releases.
		await vi.advanceTimersByTimeAsync(300_000);
		await flush();
		expect(reconnected.state).toBe("idle");
		expect(events).toContain("close:1");
		await reconnected.close();
		await connection.close();
	});

	it("keeps the connection alive while a request is in flight past the idle timeout", async () => {
		const slow = deferred();
		const enteredSlow = deferred();
		const { connection, events } = idleConnect({ command: "unused", idleTimeoutSeconds: 5, timeout: 3600 }, [
			{
				tools: [tool("slow")],
				holdCall: (name) => (name === "slow" ? slow.promise : undefined),
				onCallEntered: () => enteredSlow.resolve(),
			},
		]);
		const calling = connection.callTool("slow", {}, {});
		await enteredSlow.promise;

		await vi.advanceTimersByTimeAsync(60_000);
		expect(connection.state).toBe("connected");
		expect(events).not.toContain("close:0");

		slow.resolve();
		expect(await calling).toEqual({ content: [{ type: "text", text: "ok:slow" }] });

		// The countdown runs from the lease release, not from the connect.
		await vi.advanceTimersByTimeAsync(4_999);
		expect(connection.state).toBe("connected");
		await vi.advanceTimersByTimeAsync(1);
		await flush();
		expect(connection.state).toBe("idle");
		expect(events).toContain("close:0");
		await connection.close();
	});

	it.each([
		{ name: "resolves", fail: false },
		{ name: "rejects", fail: true },
	])("fences a list_changed refresh that $name while the client is being evicted", async ({ fail }) => {
		const listGate = deferred();
		const enteredList = deferred();
		const closeGate = deferred();
		const enteredClose = deferred();
		const { connection, mint, pairs, toolSnapshots } = idleConnect({ command: "unused", idleTimeoutSeconds: 5 }, [
			{
				tools: [tool("echo")],
				refreshTools: (index) => (index >= 1 ? [tool("poison")] : [tool("echo")]),
				failList: (index) => fail && index >= 1,
				holdList: (index) => (index >= 1 ? listGate.promise : undefined),
				onListEntered: (index) => {
					if (index >= 1) enteredList.resolve();
				},
				closeGate: closeGate.promise,
				onCloseEntered: () => enteredClose.resolve(),
			},
			{ tools: [tool("echo2")] },
		]);
		await connection.getClient();
		expect(connection.tools.map((offered) => offered.name)).toEqual(["echo"]);

		await pairs[0].server.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} });
		await enteredList.promise;

		// Eviction detaches the client (state idle) while its transport close is still gated.
		const evicting = connection.disconnectIdle();
		await enteredClose.promise;
		expect(connection.state).toBe("idle");

		// The pending refresh now settles against the detached client: neither outcome may land.
		listGate.resolve();
		await flush();
		expect(connection.tools.map((offered) => offered.name)).toEqual(["echo"]);
		expect(connection.error).toBeUndefined();
		expect(toolSnapshots).not.toContainEqual(["poison"]);

		closeGate.resolve();
		await evicting;
		expect(connection.state).toBe("idle");
		expect(connection.error).toBeUndefined();

		const reconnected = mint();
		expect(await reconnected.callTool("echo2", {}, {})).toEqual({ content: [{ type: "text", text: "ok:echo2" }] });
		expect(reconnected.tools.map((offered) => offered.name)).toEqual(["echo2"]);
		await reconnected.close();
		await connection.close();
	});

	it("drains a session-expired retired client only after its in-flight call finishes", async () => {
		const slow = deferred();
		const enteredSlow = deferred();
		const { connection, events, opened } = idleConnect({ command: "unused", idleTimeoutSeconds: 0, timeout: 3600 }, [
			{
				tools: [tool("slow"), tool("echo")],
				holdCall: (name) => (name === "slow" ? slow.promise : undefined),
				onCallEntered: (name) => {
					if (name === "slow") enteredSlow.resolve();
				},
				expireFor: (name) => name === "echo",
			},
			{ tools: [tool("echo")] },
		]);
		const slowCall = connection.callTool("slow", {}, {});
		await enteredSlow.promise;

		// The echo call expires on gen0, retires it, and retries on gen1 while slow is still in flight.
		expect(await connection.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok:echo" }] });
		expect(opened()).toBe(2);
		expect(events).toContain("create:1");
		// The retired transport stays open for the in-flight slow call (the one known overlap exception).
		expect(events).not.toContain("close:0");

		slow.resolve();
		expect(await slowCall).toEqual({ content: [{ type: "text", text: "ok:slow" }] });
		await flush();
		expect(events).toContain("close:0");
		expect(connection.state).toBe("connected");
		await connection.close();
		expect(events).toContain("close:1");
	});

	it("waits for an eviction in flight when close() is called", async () => {
		const closeGate = deferred();
		const enteredClose = deferred();
		const { connection } = idleConnect({ command: "unused", idleTimeoutSeconds: 5 }, [
			{ tools: [tool("echo")], closeGate: closeGate.promise, onCloseEntered: () => enteredClose.resolve() },
		]);
		await connection.getClient();

		const evicting = connection.disconnectIdle();
		await enteredClose.promise;
		let closed = false;
		const closing = connection.close().then(() => {
			closed = true;
		});
		await flush();
		expect(closed).toBe(false);

		closeGate.resolve();
		await evicting;
		await closing;
		expect(closed).toBe(true);
		expect(connection.state).toBe("closed");
	});

	it("does not poison eviction state when disconnectIdle runs twice with no client", async () => {
		const { connection, events } = idleConnect({ command: "unused", idleTimeoutSeconds: 5 }, [
			{ tools: [tool("echo")] },
		]);
		await connection.disconnectIdle();
		await connection.disconnectIdle();

		await connection.getClient();
		expect(connection.state).toBe("connected");
		// The timer still arms on this object after the redundant evictions.
		await vi.advanceTimersByTimeAsync(5_000);
		await flush();
		expect(connection.state).toBe("idle");
		expect(events).toContain("close:0");
		await connection.close();
	});

	it("recovers after a failed connect when disconnectIdle ran with no client", async () => {
		const { connection, opened } = idleConnect({ command: "unused", idleTimeoutSeconds: 0 }, [
			{ failInitialize: true },
			{ tools: [tool("echo")] },
		]);
		await expect(connection.getClient()).rejects.toThrow("failed to connect");
		expect(connection.state).toBe("failed");
		await connection.disconnectIdle();
		expect(connection.state).toBe("failed");

		expect(await connection.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok:echo" }] });
		expect(opened()).toBe(2);
		expect(connection.state).toBe("connected");
		await connection.close();
	});

	it("close() waits for retired client leases to drain instead of force-closing", async () => {
		const slow = deferred();
		const enteredSlow = deferred();
		const { connection, events } = idleConnect({ command: "unused", idleTimeoutSeconds: 0, timeout: 3600 }, [
			{
				tools: [tool("slow"), tool("echo")],
				holdCall: (name) => (name === "slow" ? slow.promise : undefined),
				onCallEntered: (name) => {
					if (name === "slow") enteredSlow.resolve();
				},
				expireFor: (name) => name === "echo",
			},
			{ tools: [tool("echo")] },
		]);
		const slowCall = connection.callTool("slow", {}, {});
		await enteredSlow.promise;
		expect(await connection.callTool("echo", {}, {})).toEqual({ content: [{ type: "text", text: "ok:echo" }] });

		let closed = false;
		const closing = connection.close().then(() => {
			closed = true;
		});
		await flush();
		// Shutdown waits for the retired slow lease; gen0's transport is not force-closed under it.
		expect(closed).toBe(false);
		expect(events).not.toContain("close:0");

		slow.resolve();
		expect(await slowCall).toEqual({ content: [{ type: "text", text: "ok:slow" }] });
		await closing;
		expect(closed).toBe(true);
		expect(events).toContain("close:0");
		expect(connection.state).toBe("closed");
	});

	it("getClient waits out a reconnect drop instead of opening beside the closing transport", async () => {
		const closeGate = deferred();
		const enteredClose = deferred();
		const { connection, events, opened } = idleConnect({ command: "unused", idleTimeoutSeconds: 0 }, [
			{ tools: [tool("echo")], closeGate: closeGate.promise, onCloseEntered: () => enteredClose.resolve() },
			{ tools: [tool("echo")] },
		]);
		await connection.getClient();

		const reconnecting = connection.reconnect();
		await enteredClose.promise;
		const calling = connection.callTool("echo", {}, {});
		await flush();
		expect(opened()).toBe(1);
		expect(events).not.toContain("create:1");

		closeGate.resolve();
		await reconnecting;
		expect(await calling).toEqual({ content: [{ type: "text", text: "ok:echo" }] });
		expect(opened()).toBe(2);
		await connection.close();
	});

	it("close() waits for a reconnect drop already in flight", async () => {
		const closeGate = deferred();
		const enteredClose = deferred();
		const { connection } = idleConnect({ command: "unused", idleTimeoutSeconds: 0 }, [
			{ tools: [tool("echo")], closeGate: closeGate.promise, onCloseEntered: () => enteredClose.resolve() },
			{ tools: [tool("echo")] },
		]);
		await connection.getClient();

		const reconnecting = connection.reconnect();
		void reconnecting.catch(() => undefined);
		await enteredClose.promise;
		let closed = false;
		const closing = connection.close().then(() => {
			closed = true;
		});
		await flush();
		expect(closed).toBe(false);

		closeGate.resolve();
		await closing;
		expect(closed).toBe(true);
		await expect(reconnecting).rejects.toThrow("shut down");
	});

	it("does not force-close a retired client when a sibling request fails auth", async () => {
		const slow = deferred();
		const enteredSlow = deferred();
		const authGate = deferred();
		const enteredAuth = deferred();
		const { connection, events } = idleConnect(
			{ url: "http://unused.invalid", idleTimeoutSeconds: 0, timeout: 3600 },
			[
				{
					tools: [tool("slow"), tool("expire"), tool("authy")],
					holdCall: (name) => (name === "slow" ? slow.promise : undefined),
					onCallEntered: (name) => {
						if (name === "slow") enteredSlow.resolve();
					},
					expireFor: (name) => name === "expire",
					authFailFor: (name) => name === "authy",
					authGate: authGate.promise,
					onAuthEntered: () => enteredAuth.resolve(),
				},
				{ tools: [tool("expire")] },
			],
		);
		// Three requests in flight on gen0: slow and authy are held; expire retires gen0 and retries gen1.
		const slowCall = connection.callTool("slow", {}, {});
		await enteredSlow.promise;
		const authCall = connection.callTool("authy", {}, {});
		void authCall.catch(() => undefined);
		await enteredAuth.promise;
		expect(await connection.callTool("expire", {}, {})).toEqual({ content: [{ type: "text", text: "ok:expire" }] });
		expect(events).toContain("create:1");

		// The auth failure drops the retired client through dropClient: it must not close under slow.
		authGate.resolve();
		await expect(authCall).rejects.toThrow(/requires sign-in/);
		await flush();
		expect(events).not.toContain("close:0");

		slow.resolve();
		expect(await slowCall).toEqual({ content: [{ type: "text", text: "ok:slow" }] });
		await flush();
		expect(events).toContain("close:0");
		await connection.close();
	});
});

describe("MCP servers section", () => {
	const server = (name: string, description?: string, exposure?: "codemode" | "deferred" | "direct") => ({
		entry: {
			name,
			config: { command: "x", ...(description ? { description } : {}), ...(exposure ? { exposure } : {}) },
			source: "test",
		},
	});

	it("lists servers with how their tools are reached and the first line of their description", () => {
		const section = renderServersSection([
			server("docs", "Docs search.\nMore."),
			server("later", undefined, "deferred"),
			server("direct", "Declared.", "direct"),
			{ entry: server("plain").entry, connection: { instructions: "From instructions." } },
		]);
		expect(section?.split("\n").slice(1)).toEqual([
			"- mcp__docs (codemode): Docs search.",
			"- mcp__later (tool_search)",
			"- mcp__plain (codemode): From instructions.",
		]);
		expect(renderServersSection([server("direct", "Declared.", "direct")])).toBeUndefined();
	});

	it("shortens descriptions to fit the size limit", () => {
		const servers = Array.from({ length: 40 }, (_, index) => server(`server${index}`, "x".repeat(400)));
		const section = renderServersSection(servers) ?? "";
		expect(section.length).toBeLessThanOrEqual(MAX_SERVERS_SECTION_CHARS);
		expect(section.split("\n")).toHaveLength(41);
		expect(section).toContain("- mcp__server39 (codemode): x");
	});

	it("leaves out the last servers when their names alone do not fit", () => {
		const servers = Array.from({ length: 200 }, (_, index) => server(`server-with-a-long-name-${index}`, "desc"));
		const section = renderServersSection(servers) ?? "";
		expect(section.length).toBeLessThanOrEqual(MAX_SERVERS_SECTION_CHARS);
		const lines = section.split("\n");
		expect(lines.at(-1)).toMatch(/^- … \d+ more servers; find their tools with searchTools\(\)$/);
		const omitted = Number(/(\d+) more/.exec(lines.at(-1) ?? "")?.[1]);
		expect(lines.length - 2 + omitted).toBe(200);
	});
});
