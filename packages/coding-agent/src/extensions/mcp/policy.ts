/**
 * MCP connection policy: pure functions of a server's config, with no I/O, timers, or session
 * state. The MCP extension (index.ts) applies them at session start and on demand; keeping them
 * here makes the precedence rules testable without a transport and reusable by later lifecycle
 * work (idle disconnect) without reopening the config schema.
 *
 * Precedence, as decided for the lazy-connect work:
 * - An explicit `connect` wins over the exposure-derived default. `auto` is eager when any tool
 *   is `direct` — a wildcard `toolExposure` entry counts, because the real tool names are unknown
 *   until the server connects — and lazy otherwise.
 * - An explicit `idleTimeoutSeconds` wins over the `auto` default (300 s without direct tools,
 *   0 with them), including on direct servers. `0` means never idle-disconnect.
 * - OAuth is used by HTTP servers that carry neither `auth.provider` (a pi provider token, not
 *   MCP OAuth) nor a static `Authorization` header.
 */

import type { McpConnect, McpExposure, McpServerConfig } from "../../core/mcp-servers.ts";

/** Exposures the server's tools can have, known from its config before it connects. */
export function configuredExposures(config: McpServerConfig): McpExposure[] {
	return [config.exposure ?? "codemode", ...Object.values(config.toolExposure ?? {})];
}

/**
 * Whether some of the server's tools may be `direct` (declared to the model), including through a
 * wildcard `toolExposure` entry whose matching tool names are not known before connecting.
 */
export function hasDirectExposure(config: McpServerConfig): boolean {
	return configuredExposures(config).includes("direct");
}

/** Whether some of the server's tools are reached through codemode or tool_search. */
export function hasIndirectExposure(config: McpServerConfig): boolean {
	const exposures = configuredExposures(config);
	return exposures.includes("codemode") || exposures.includes("deferred");
}

/** Effective connect policy: explicit `connect`, else eager for direct-capable servers, else lazy. */
export function effectiveConnect(config: McpServerConfig): Exclude<McpConnect, "auto"> {
	if (config.connect === "eager" || config.connect === "lazy") return config.connect;
	return hasDirectExposure(config) ? "eager" : "lazy";
}

/** Effective idle timeout in seconds: explicit value, else 0 for direct-capable servers, else 300. */
export function effectiveIdleTimeoutSeconds(config: McpServerConfig): number {
	if (config.idleTimeoutSeconds !== undefined) return config.idleTimeoutSeconds;
	return hasDirectExposure(config) ? 0 : 300;
}

/**
 * Whether the server authenticates with MCP OAuth: an HTTP server with no `auth.provider` token
 * and no static `Authorization` header (any casing). The single predicate behind `/mcp` sign-in
 * eligibility, whether or not the server has connected yet.
 */
export function usesOAuthConfig(config: McpServerConfig): boolean {
	if (!("url" in config) || config.auth) return false;
	return !Object.keys(config.headers ?? {}).some((header) => header.toLowerCase() === "authorization");
}
