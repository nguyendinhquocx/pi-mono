import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	getCurrentSystemMessage,
	getCurrentTools,
	getLatestToolSelectionSnapshot,
	getTranscriptKnownToolNames,
	hasToolStateDeltas,
	type ImageContent,
	type Message,
	type SystemMessage,
	type TextContent,
	type ToolReference,
	type ToolResultMessage,
	type ToolSelectionSnapshot,
	type Usage,
	type UserMessage,
	uuidv7,
} from "@earendil-works/pi-ai";
import { createHash, type Hash, randomUUID } from "crypto";
import {
	appendFileSync,
	closeSync,
	createReadStream,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from "fs";
import { readdir, stat } from "fs/promises";
import { basename, dirname, join, resolve } from "path";
import { createInterface } from "readline";
import { StringDecoder } from "string_decoder";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.ts";
import { normalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import {
	type BashExecutionMessage,
	type CustomMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	isCustomMessageContent,
	snapshotCustomMessage,
} from "./messages.ts";
import { parseJsonStrict } from "./session-open-lease.ts";
import { fingerprintThroughGuard, guardSnapshotTimeoutMs, TranscriptWriteGuard } from "./transcript-write-guard.ts";
import { addUsageToTotals, createUsageTotals, type UsageTotals } from "./usage-totals.ts";
export const CURRENT_SESSION_VERSION = 3;
const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Every entry type this build can parse and persist. Anything else fails closed. */
export const KNOWN_SESSION_ENTRY_TYPES: ReadonlySet<string> = new Set([
	"message",
	"thinking_level_change",
	"model_change",
	"usage",
	"compaction",
	"branch_summary",
	"custom",
	"label",
	"session_info",
	"custom_message",
	"context_edit",
]);

/**
 * Session file written by a newer release (header version above what this
 * build supports). The file must stay byte-identical: a runtime that cannot
 * understand the format must not repair, migrate, or rewrite it.
 */
/**
 * Strict transcript parse refusal. Carries a stable reason string so reload
 * refusals can quote it instead of crashing or silently skipping lines.
 */
export class SessionTranscriptParseError extends Error {
	readonly reason: string;
	readonly line?: number;

	constructor(reason: string, line?: number) {
		super(
			line === undefined
				? `Invalid session transcript: ${reason}`
				: `Invalid session transcript (line ${line}): ${reason}`,
		);
		this.name = "SessionTranscriptParseError";
		this.reason = reason;
		this.line = line;
	}
}

/** Raised when a mutation is refused because a session-data lock gates writes. */
export type SessionWriteGateCode = "session_data_locked" | "handoff_pending" | "writer_conflict" | "owner_unavailable";
export type SessionWriteGateRefusal = { code: SessionWriteGateCode; message: string };

export class SessionWriteGatedError extends Error {
	readonly code: SessionWriteGateCode;

	constructor(
		message = "session data lock is held; transcript writes are refused",
		code: SessionWriteGateCode = "session_data_locked",
	) {
		super(message);
		this.name = "SessionWriteGatedError";
		this.code = code;
	}
}

export class UnsupportedSessionVersionError extends Error {
	constructor(version: number, filePath: string, appName: string) {
		super(
			`Session was written by a newer ${appName} release (format v${version}; this ${appName} supports up to v${CURRENT_SESSION_VERSION}).\n` +
				`File left untouched: ${filePath}\n` +
				`Open this session with the newer Pi (${appName === "li" ? "pi" : appName}) instead of editing it here.`,
		);
		this.name = "UnsupportedSessionVersionError";
	}
}

/**
 * Typed refusals for the resident-eviction gates (SPEC-2026-12-15 P1).
 * `rewriteRequiresOwnership`: a full-file rewrite was requested without the
 * exclusive ownership+fingerprint pre-acquire the rewrite protocol requires.
 * `forkRequiresGuard`: a direct sync fork of an evicted manager cannot
 * pre-acquire destination ownership, so it refuses before any mutation.
 * `anchorMismatch`: bytes read for rehydration do not match the manager's
 * independent content-hash anchor. `guardLost`: the OS guard was lost after
 * eviction; the manager is read-only until resync. `staleSnapshot`: a
 * scoped snapshot's generation/leaf no longer matches the manager.
 */
export type SessionResidentRefusalCode =
	| "rewriteRequiresOwnership"
	| "forkRequiresGuard"
	| "anchorMismatch"
	| "guardLost"
	| "staleSnapshot";

export class SessionResidentRefusalError extends Error {
	readonly code: SessionResidentRefusalCode;

	constructor(code: SessionResidentRefusalCode, message?: string) {
		super(message ?? code);
		this.name = "SessionResidentRefusalError";
		this.code = code;
	}
}

/**
 * Idle certificate for the single post-compaction eviction trigger. Issued
 * synchronously by AgentSession at the settled point (after refresh and
 * compaction-controller cleanup) and validated by the manager against its
 * current `(sessionId, generation)`; any intervening mutation invalidates it.
 */
export interface EvictionCertificate {
	sessionId: string;
	generation: number;
}

/**
 * Module-private eviction-certificate capability region shared only with
 * AgentSession imports. The SessionManager instance deliberately exposes
 * NO registration/minting method: a caller holding only the manager
 * (e.g. an extension via ctx.sessionManager) cannot mint idle proof.
 * Certificates are one-shot (consumed by a successful eviction).
 * Residual trust note: code that imports this module directly could call
 * these functions — same in-process trust level as importing internals;
 * the gate enforces trigger discipline (settled AgentSession sites only),
 * accidental/direct-append/replay paths, not a sandbox vs malicious code.
 */
const evictionIssuerTokens = new WeakSet<object>();
const evictionIssuersByManager = new WeakMap<SessionManager, object>();
const issuedEvictionCertificates = new WeakSet<EvictionCertificate>();

/** Return (creating on first use) the sole issuer token for `manager`. AgentSession-only intake. */
export function getEvictionIssuer(manager: SessionManager): object {
	let token = evictionIssuersByManager.get(manager);
	if (!token) {
		token = {};
		evictionIssuerTokens.add(token);
		evictionIssuersByManager.set(manager, token);
	}
	return token;
}

/** Mint a one-shot certificate bound to the manager's current generation. Requires that manager's issuer token. */
export function mintEvictionCertificate(manager: SessionManager, issuer: object): EvictionCertificate {
	if (!evictionIssuerTokens.has(issuer) || evictionIssuersByManager.get(manager) !== issuer) {
		throw new Error("eviction certificate issuer is not registered for this session manager");
	}
	const certificate: EvictionCertificate = { sessionId: manager.getSessionId(), generation: manager.getGeneration() };
	issuedEvictionCertificates.add(certificate);
	return certificate;
}

/** Minimum active-path entries that must actually drop before eviction fires (owner decision 2026-12-15). */
export const EVICTION_MINIMUM_DROPPED_ENTRIES = 200;

/** Payload-free descriptor kept for every entry, including dropped ones. */
export interface SessionEntryMetadata {
	id: string;
	parentId: string | null;
	type: string;
	timestamp: string;
	/** Message role for `message` entries (cheap discriminator for resident traversal). */
	role?: string;
}

/**
 * Tool loadout state replayed from the full active branch before eviction.
 * Keyed by `(sessionId, leafId, generation)`; a mismatch means the summary
 * must be rebuilt from the full branch or eviction must be skipped.
 */
export interface ToolStateSummary {
	sessionId: string;
	leafId: string | null;
	generation: number;
	latestSnapshot: ToolSelectionSnapshot | undefined;
	knownNames: string[];
	previouslySelectedNames: string[];
	hasDeltas: boolean;
	currentToolNames: string[];
	/** Whether the branch carries any system message at all (loadout early-exit parity). */
	hasSystemMessages: boolean;
}

/** Full-history usage aggregates maintained incrementally so hot paths never scan entries. */
export interface SessionUsageAggregates {
	userMessages: number;
	assistantMessages: number;
	toolResults: number;
	totalMessages: number;
	toolCalls: number;
	usageTotals: UsageTotals;
	latestCacheHitRate: number | undefined;
}

/** Session contains an entry type this build does not know. Fail closed, keep bytes. */
export class UnknownSessionEntryTypeError extends Error {
	constructor(entryType: string, entryId: string | undefined, filePath: string, appName: string) {
		super(
			`Session contains an entry type this ${appName} does not understand (type "${entryType}"${entryId ? `, id ${entryId}` : ""}).\n` +
				`File left untouched: ${filePath}\n` +
				`Open this session with a runtime that supports this entry type; replaying the raw transcript here could corrupt or leak context.`,
		);
		this.name = "UnknownSessionEntryTypeError";
	}
}

/**
 * Fail-closed format check for session files this build may otherwise modify.
 * Runs before the trailing-newline repair in loadEntriesFromFile so a session
 * from a newer/unknown format is never written to.
 */
function validateSessionFileEntries(entries: FileEntry[], filePath: string): void {
	if (entries.length === 0) return;
	const header = entries[0];
	const version =
		header.type === "session" && typeof (header as { version?: unknown }).version === "number"
			? (header as { version: number }).version
			: 1;
	if (header.type === "session" && version > CURRENT_SESSION_VERSION) {
		throw new UnsupportedSessionVersionError(version, filePath, APP_NAME);
	}
	for (const [index, entry] of entries.entries()) {
		if (index === 0 && entry.type === "session") continue; // header, not an entry
		if (!KNOWN_SESSION_ENTRY_TYPES.has(entry.type)) {
			throw new UnknownSessionEntryTypeError(entry.type, entry.id, filePath, APP_NAME);
		}
		const record = entry as unknown as Record<string, unknown>;
		const message = record.message;
		const needsStrictBoundaryValidation =
			entry.type === "custom_message" ||
			entry.type === "context_edit" ||
			(entry.type === "message" &&
				isPlainObject(message) &&
				(message.role === "custom" || message.role === "hookMessage"));
		if (needsStrictBoundaryValidation) validateStrictEntryFields(record, index + 1, version);
	}
	validateStrictContextEdits(entries.slice(1) as SessionEntry[]);
}

export interface SessionHeader {
	type: "session";
	version?: number; // v1 sessions don't have this
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
}

export interface NewSessionOptions {
	id?: string;
	parentSession?: string;
}

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
	type: "thinking_level_change";
	thinkingLevel: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	provider: string;
	modelId: string;
}

export interface UsageEntry extends SessionEntryBase {
	type: "usage";
	/** Arbitrary usage category, such as "cache_warm". */
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	/** Optional human-readable qualifier for usage notices. */
	note?: string;
}

export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, undefined/false if pi-generated (backward compatible) */
	fromHook?: boolean;
	/** Complete prompt and tool state at this compaction boundary. */
	systemMessage?: SystemMessage;
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
	/** Extension-specific data (not sent to LLM) */
	details?: T;
	/** Usage from the LLM call that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, false if pi-generated */
	fromHook?: boolean;
}

/**
 * Custom entry for extensions to store extension-specific data in the session.
 * Use customType to identify your extension's entries.
 *
 * Purpose: Persist extension state across session reloads. On reload, extensions can
 * scan entries for their customType and reconstruct internal state.
 *
 * Does NOT participate in LLM context (ignored by buildSessionContext).
 * For injecting content into context, see CustomMessageEntry.
 */
export interface CustomEntry<T = unknown> extends SessionEntryBase {
	type: "custom";
	customType: string;
	data?: T;
}

/** Label entry for user-defined bookmarks/markers on entries. */
export interface LabelEntry extends SessionEntryBase {
	type: "label";
	targetId: string;
	label: string | undefined;
}

/** Session metadata entry (e.g., user-defined display name). */
export interface SessionInfoEntry extends SessionEntryBase {
	type: "session_info";
	name?: string;
}

/**
 * Custom message entry for extensions to inject messages into LLM context.
 * Use customType to identify your extension's entries.
 *
 * Unlike CustomEntry, this DOES participate in LLM context.
 * The content is converted to a user message in buildSessionContext().
 * Use details for extension-specific metadata (not sent to LLM).
 *
 * display controls TUI rendering:
 * - false: hidden entirely
 * - true: rendered with distinct styling (different from user messages)
 */
export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: T;
	display: boolean;
}

/** Content that an append-only context edit may replace without changing message metadata. */
export type ContextEditableContent =
	| UserMessage["content"]
	| AssistantMessage["content"]
	| ToolResultMessage["content"]
	| CustomMessage["content"];

/** Append-only change to one earlier entry's contribution to model context. */
export interface ContextEditEntry extends SessionEntryBase {
	type: "context_edit";
	targetId: string;
	/** Null omits the target from model context. A value replaces only its content. */
	replacement: { content: ContextEditableContent } | null;
}

/** Session entry - has id/parentId for tree structure (returned by "read" methods in SessionManager) */
export type SessionEntry =
	| SessionMessageEntry
	| ThinkingLevelChangeEntry
	| ModelChangeEntry
	| UsageEntry
	| CompactionEntry
	| BranchSummaryEntry
	| CustomEntry
	| CustomMessageEntry
	| ContextEditEntry
	| LabelEntry
	| SessionInfoEntry;

/** Raw file entry (includes header) */
export type FileEntry = SessionHeader | SessionEntry;

/** Tree node for getTree() - defensive copy of session structure */
export interface SessionTreeNode {
	entry: SessionEntry;
	children: SessionTreeNode[];
	/** Resolved label for this entry, if any */
	label?: string;
	/** Timestamp of the latest label change for this entry, if any */
	labelTimestamp?: string;
}

export interface ProjectedSessionEntry {
	/** Raw append-only entry that owns this projected contribution. */
	sourceEntry: SessionEntry;
	/** Model-visible messages after context edits. Empty for state-only entries and omissions. */
	messages: AgentMessage[];
}

export interface SessionProjection {
	entries: ProjectedSessionEntry[];
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
}

export interface SessionInfo {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	/** User-defined display name from session_info entries. */
	name?: string;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "buildContextEntries"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
	| "getCodemodeStoreSnapshot"
	| "getUsageAggregates"
>;

function createSessionId(): string {
	return uuidv7();
}

export function assertValidSessionId(id: string): void {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
		throw new Error(
			"Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character",
		);
	}
}

/** Generate a unique short ID (8 hex chars, collision-checked) */
function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8);
		if (!byId.has(id)) return id;
	}
	// Fallback to full UUID if somehow we have collisions
	return randomUUID();
}

/** Migrate v1 → v2: add id/parentId tree structure. Mutates in place. */
function migrateV1ToV2(entries: FileEntry[]): void {
	const ids = new Set<string>();
	let prevId: string | null = null;

	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 2;
			continue;
		}

		entry.id = generateId(ids);
		entry.parentId = prevId;
		prevId = entry.id;

		// Convert firstKeptEntryIndex to firstKeptEntryId for compaction
		if (entry.type === "compaction") {
			const comp = entry as CompactionEntry & { firstKeptEntryIndex?: number };
			if (typeof comp.firstKeptEntryIndex === "number") {
				const targetEntry = entries[comp.firstKeptEntryIndex];
				if (targetEntry && targetEntry.type !== "session") {
					comp.firstKeptEntryId = targetEntry.id;
				}
				delete comp.firstKeptEntryIndex;
			}
		}
	}
}

/** Migrate v2 → v3: rename hookMessage role to custom. Mutates in place. */
function migrateV2ToV3(entries: FileEntry[]): void {
	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 3;
			continue;
		}

		// Update message entries with hookMessage role
		if (entry.type === "message") {
			const msgEntry = entry as SessionMessageEntry;
			if (msgEntry.message && (msgEntry.message as { role: string }).role === "hookMessage") {
				(msgEntry.message as { role: string }).role = "custom";
			}
		}
	}
}

/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	const version = header?.version ?? 1;

	if (version >= CURRENT_SESSION_VERSION) return false;

	if (version < 2) migrateV1ToV2(entries);
	if (version < 3) migrateV2ToV3(entries);

	return true;
}

/** Exported for testing */
export function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}

/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	const lines = content.trim().split("\n");

	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as FileEntry;
			entries.push(entry);
		} catch {
			// Skip malformed lines
		}
	}

	return entries;
}

// ===========================================================================
// Strict transcript parsing + staged in-place reload (session-trim spec)
// ===========================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isUsageLike(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
		if (!isFiniteNumber(value[key])) return false;
	}
	if (value.totalTokens !== undefined && !isFiniteNumber(value.totalTokens)) return false;
	if (value.cost !== undefined) {
		if (!isPlainObject(value.cost)) return false;
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
			if (value.cost[key] !== undefined && !isFiniteNumber(value.cost[key])) return false;
		}
	}
	return true;
}

function isMessageContent(value: unknown): boolean {
	if (typeof value === "string") return true;
	if (!Array.isArray(value)) return false;
	for (let index = 0; index < value.length; index++) {
		if (!Object.hasOwn(value, index)) return false;
		const block = value[index];
		if (!isPlainObject(block) || typeof block.type !== "string") return false;
		if (block.type === "text" && typeof block.text === "string") continue;
		if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") continue;
		if (
			block.type === "toolCall" &&
			typeof block.id === "string" &&
			typeof block.name === "string" &&
			isPlainObject(block.arguments)
		) {
			continue;
		}
		if (
			(block.type === "thinking" || block.type === "redactedThinking") &&
			(typeof block.thinking === "string" || typeof block.data === "string")
		) {
			continue;
		}
		return false;
	}
	return true;
}

/**
 * Shape check for a serialized `DeferredHandle` (packages/ai/src/types.ts):
 * provider/modelId/api/id non-empty strings plus optional finite-number
 * timers (`expiresAt`, `pollAfterMs`); `data` is already JSON by construction.
 */
function isValidDeferredHandle(value: unknown): boolean {
	if (!isPlainObject(value)) return false;
	for (const key of ["provider", "modelId", "api", "id"]) {
		if (typeof value[key] !== "string" || (value[key] as string).length === 0) return false;
	}
	for (const key of ["expiresAt", "pollAfterMs"]) {
		if (value[key] !== undefined && !isFiniteNumber(value[key])) return false;
	}
	return true;
}

function validateStrictEntryFields(entry: Record<string, unknown>, line: number, version: number): void {
	const type = entry.type as string;
	if (version >= 2 && (typeof entry.id !== "string" || entry.id.length === 0)) {
		throw new SessionTranscriptParseError(`${type} entry is missing a string id`, line);
	}
	if (entry.id !== undefined && (typeof entry.id !== "string" || entry.id.length === 0)) {
		throw new SessionTranscriptParseError(`${type} entry id must be a non-empty string`, line);
	}
	if (version >= 2 && entry.parentId !== null && typeof entry.parentId !== "string") {
		throw new SessionTranscriptParseError(`${type} entry parentId must be null or a string`, line);
	}
	if (entry.parentId !== undefined && entry.parentId !== null && typeof entry.parentId !== "string") {
		throw new SessionTranscriptParseError(`${type} entry parentId must be null or a string`, line);
	}
	if (typeof entry.timestamp !== "string") {
		throw new SessionTranscriptParseError(`${type} entry is missing a string timestamp`, line);
	}

	switch (type) {
		case "message": {
			const message = entry.message;
			if (!isPlainObject(message) || typeof message.role !== "string") {
				throw new SessionTranscriptParseError("message entry needs an object message with a role", line);
			}
			if (!isFiniteNumber(message.timestamp)) {
				throw new SessionTranscriptParseError("message needs a numeric timestamp", line);
			}
			if (message.usage !== undefined && !isUsageLike(message.usage)) {
				throw new SessionTranscriptParseError("message usage must be a usage object", line);
			}
			switch (message.role) {
				case "user":
					if (!isMessageContent(message.content)) {
						throw new SessionTranscriptParseError(
							"user message content must be a string or valid content-block array",
							line,
						);
					}
					break;
				case "assistant": {
					// StopReason mirrors packages/ai: "pending" (in-flight) and
					// "deferred" (background poll handle) are valid persisted states.
					const stopReason = String(message.stopReason);
					if (
						typeof message.api !== "string" ||
						typeof message.provider !== "string" ||
						typeof message.model !== "string" ||
						!Array.isArray(message.content) ||
						!isMessageContent(message.content) ||
						!["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"].includes(stopReason) ||
						(stopReason === "deferred" && !isValidDeferredHandle(message.deferred))
					) {
						throw new SessionTranscriptParseError(
							"assistant message has an invalid model, content, or stopReason",
							line,
						);
					}
					break;
				}
				case "toolResult":
					if (
						typeof message.toolCallId !== "string" ||
						typeof message.toolName !== "string" ||
						!Array.isArray(message.content) ||
						!isMessageContent(message.content) ||
						typeof message.isError !== "boolean"
					) {
						throw new SessionTranscriptParseError("toolResult message has invalid required fields", line);
					}
					break;
				case "system":
					if (typeof message.content !== "string") {
						throw new SessionTranscriptParseError("system message content must be a string", line);
					}
					break;
				case "custom":
				case "hookMessage":
					if (
						typeof message.customType !== "string" ||
						!isCustomMessageContent(message.content) ||
						typeof message.display !== "boolean"
					) {
						throw new SessionTranscriptParseError("custom/hook message has invalid required fields", line);
					}
					break;
				case "bashExecution":
					if (
						typeof message.command !== "string" ||
						typeof message.output !== "string" ||
						(message.exitCode !== undefined && !isFiniteNumber(message.exitCode)) ||
						typeof message.cancelled !== "boolean" ||
						typeof message.truncated !== "boolean"
					) {
						throw new SessionTranscriptParseError("bashExecution message has invalid required fields", line);
					}
					break;
				default:
					throw new SessionTranscriptParseError(`unknown message role "${message.role}"`, line);
			}
			break;
		}
		case "thinking_level_change":
			if (typeof entry.thinkingLevel !== "string" || !VALID_THINKING_LEVELS.has(entry.thinkingLevel)) {
				throw new SessionTranscriptParseError("thinking_level_change has an unknown thinkingLevel", line);
			}
			break;
		case "model_change":
			if (typeof entry.provider !== "string" || typeof entry.modelId !== "string") {
				throw new SessionTranscriptParseError("model_change needs string provider and modelId", line);
			}
			break;
		case "usage": {
			if (typeof entry.kind !== "string" || typeof entry.provider !== "string" || typeof entry.model !== "string") {
				throw new SessionTranscriptParseError("usage entry needs string kind/provider/model", line);
			}
			if (!isUsageLike(entry.usage)) {
				throw new SessionTranscriptParseError("usage entry needs a usage object", line);
			}
			break;
		}
		case "compaction": {
			if (version === 1) {
				if (
					(entry.firstKeptEntryIndex !== undefined && !Number.isInteger(entry.firstKeptEntryIndex)) ||
					(entry.firstKeptEntryId !== undefined && typeof entry.firstKeptEntryId !== "string")
				) {
					throw new SessionTranscriptParseError("legacy compaction kept-entry reference is invalid", line);
				}
			} else if (typeof entry.firstKeptEntryId !== "string") {
				throw new SessionTranscriptParseError("compaction needs a string firstKeptEntryId", line);
			}
			if (entry.fromHook !== undefined && typeof entry.fromHook !== "boolean") {
				throw new SessionTranscriptParseError("compaction fromHook must be a boolean", line);
			}
			if (entry.usage !== undefined && !isUsageLike(entry.usage)) {
				throw new SessionTranscriptParseError("compaction usage must be a usage object", line);
			}
			if (typeof entry.summary !== "string") {
				throw new SessionTranscriptParseError("compaction needs a string summary", line);
			}
			if (typeof entry.tokensBefore !== "number") {
				throw new SessionTranscriptParseError("compaction needs a numeric tokensBefore", line);
			}
			break;
		}
		case "branch_summary":
			if (entry.fromHook !== undefined && typeof entry.fromHook !== "boolean") {
				throw new SessionTranscriptParseError("branch_summary fromHook must be a boolean", line);
			}
			if (entry.usage !== undefined && !isUsageLike(entry.usage)) {
				throw new SessionTranscriptParseError("branch_summary usage must be a usage object", line);
			}
			if (typeof entry.fromId !== "string" || typeof entry.summary !== "string") {
				throw new SessionTranscriptParseError("branch_summary needs string fromId and summary", line);
			}
			break;
		case "custom":
			if (typeof entry.customType !== "string") {
				throw new SessionTranscriptParseError("custom entry needs a string customType", line);
			}
			break;
		case "label":
			if (typeof entry.targetId !== "string") {
				throw new SessionTranscriptParseError("label entry needs a string targetId", line);
			}
			break;
		case "session_info":
			if (entry.name !== undefined && typeof entry.name !== "string") {
				throw new SessionTranscriptParseError("session_info name must be a string", line);
			}
			break;
		case "custom_message": {
			if (typeof entry.customType !== "string") {
				throw new SessionTranscriptParseError("custom_message needs a string customType", line);
			}
			const content = entry.content;
			if (!isCustomMessageContent(content)) {
				throw new SessionTranscriptParseError(
					"custom_message content must be a string or text/image block array",
					line,
				);
			}
			if (typeof entry.display !== "boolean") {
				throw new SessionTranscriptParseError("custom_message needs a boolean display", line);
			}
			break;
		}
		case "context_edit": {
			if (typeof entry.targetId !== "string") {
				throw new SessionTranscriptParseError("context_edit needs a string targetId", line);
			}
			const replacement = entry.replacement;
			if (replacement !== null && (!isPlainObject(replacement) || !isMessageContent(replacement.content))) {
				throw new SessionTranscriptParseError(
					"context_edit replacement must be null or contain valid content",
					line,
				);
			}
			break;
		}
		default:
			throw new SessionTranscriptParseError(`unknown entry type "${type}"`, line);
	}
}

function validateStrictHeader(header: Record<string, unknown>): SessionHeader {
	if (header.type !== "session") {
		throw new SessionTranscriptParseError('first line must be a "session" header');
	}
	if (header.id === undefined) {
		throw new SessionTranscriptParseError("session header is missing an id");
	}
	if (typeof header.id !== "string") {
		throw new SessionTranscriptParseError("session header id must be a string");
	}
	if (header.version !== undefined) {
		if (typeof header.version !== "number" || !Number.isInteger(header.version)) {
			throw new SessionTranscriptParseError("session header version must be an integer");
		}
		if (header.version < 1 || header.version > CURRENT_SESSION_VERSION) {
			throw new SessionTranscriptParseError(`unsupported session version ${header.version}`);
		}
	}
	if (typeof header.timestamp !== "string") {
		throw new SessionTranscriptParseError("session header is missing a string timestamp");
	}
	if (typeof header.cwd !== "string") {
		throw new SessionTranscriptParseError("session header is missing a string cwd");
	}
	if (header.parentSession !== undefined && typeof header.parentSession !== "string") {
		throw new SessionTranscriptParseError("session header parentSession must be a string");
	}
	return header as unknown as SessionHeader;
}

/**
 * Parse every entry from raw transcript bytes, refusing instead of repairing.
 *
 * Unlike {@link loadEntriesFromFile} (skips malformed lines, repairs the
 * trailing newline) and {@link SessionManager['_loadEntries']} (may migrate and
 * rewrite the file), this parser refuses: unknown entry types, unknown
 * versions, malformed JSON, duplicate ids, invalid `parentId` shapes, and
 * active-path gaps/cycles/forward edges all fail with a typed reason.
 */
export function parseSessionTranscriptStrict(raw: string): { header: SessionHeader; entries: SessionEntry[] } {
	const withoutTrailingNewline = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
	const lines = withoutTrailingNewline.split("\n");
	if (lines.length === 0 || (lines.length === 1 && lines[0]!.trim() === "")) {
		throw new SessionTranscriptParseError("transcript is empty");
	}

	const headerRecord = parseStrictLine(lines[0]!, 1);
	const header = validateStrictHeader(headerRecord);
	const version = header.version ?? 1;

	const entries: SessionEntry[] = [];
	const idsByLine: string[] = [];
	const seenIds = new Set<string>();
	let previousLegacyId: string | null = null;
	// v1 compaction firstKeptEntryIndex resolution deferred until every entry
	// is parsed so backward targets resolve against the full entry list.
	// Forward targets (index past the compaction itself) are invalid per
	// path semantics — kept context must precede the boundary — and keep
	// the legacy self-reference sentinel instead of resolving.
	const pendingFirstKeptResolutions: Array<{
		record: Record<string, unknown>;
		keptIndex: number;
		ownIndex: number;
	}> = [];
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.trim() === "") {
			throw new SessionTranscriptParseError("blank line inside transcript", i + 1);
		}
		const record = parseStrictLine(line, i + 1);
		if (!isPlainObject(record) || typeof record.type !== "string") {
			throw new SessionTranscriptParseError("entry is missing a string type", i + 1);
		}
		if (!KNOWN_SESSION_ENTRY_TYPES.has(record.type)) {
			throw new SessionTranscriptParseError(`unknown entry type "${record.type}"`, i + 1);
		}
		validateStrictEntryFields(record, i + 1, version);
		if (version === 1) {
			if (record.id === undefined) record.id = `legacy-${i}`;
			if (record.parentId === undefined) record.parentId = previousLegacyId;
			if (record.type === "compaction") {
				if (record.firstKeptEntryId === undefined) {
					const keptIndex = record.firstKeptEntryIndex;
					if (typeof keptIndex === "number") {
						// ownIndex in [headerRecord, ...entries] coordinates: the
						// header occupies 0, prior entries follow, this record is next.
						pendingFirstKeptResolutions.push({ record, keptIndex, ownIndex: entries.length + 1 });
					}
					// Placeholder self-reference; patched after the loop only for
					// backward targets (forward indices keep the sentinel).
					record.firstKeptEntryId = record.id;
				}
				delete record.firstKeptEntryIndex;
			}
			if (record.type === "message" && isPlainObject(record.message) && record.message.role === "hookMessage") {
				record.message.role = "custom";
			}
		}
		const id = record.id as string;
		if (seenIds.has(id)) {
			throw new SessionTranscriptParseError(`duplicate entry id "${id}"`, i + 1);
		}
		seenIds.add(id);
		idsByLine.push(id);
		entries.push(record as unknown as SessionEntry);
		previousLegacyId = id;
	}
	for (const pending of pendingFirstKeptResolutions) {
		if (pending.keptIndex > pending.ownIndex) continue; // forward: keep sentinel
		const target = [headerRecord, ...entries][pending.keptIndex] as { type?: unknown; id?: unknown } | undefined;
		if (target && target.type !== "session" && typeof target.id === "string") {
			pending.record.firstKeptEntryId = target.id;
		}
	}
	validateStrictContextEdits(entries);
	validateStrictPathResolution(header, entries, idsByLine);
	return { header, entries };
}

/** A context edit targeting a custom message must keep its narrower text/image content contract. */
function validateStrictContextEdits(entries: SessionEntry[]): void {
	const entryById = new Map(entries.map((entry) => [entry.id, entry]));
	for (const [index, entry] of entries.entries()) {
		if (entry.type !== "context_edit" || entry.replacement === null) continue;
		const target = entryById.get(entry.targetId);
		if (!target) continue; // Dangling off-branch references retain existing compatibility.
		const targetMessage = target.type === "message" ? (target.message as unknown) : undefined;
		const customTarget =
			target.type === "custom_message" ||
			(isPlainObject(targetMessage) && (targetMessage.role === "custom" || targetMessage.role === "hookMessage"));
		if (customTarget && !isCustomMessageContent(entry.replacement.content)) {
			throw new SessionTranscriptParseError(
				"context_edit targeting a custom message must contain only text/image content",
				index + 2,
			);
		}
	}
}

function parseStrictLine(line: string, lineNo: number): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = parseJsonStrict(line);
	} catch (error) {
		throw new SessionTranscriptParseError(
			`malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
			lineNo,
		);
	}
	if (!isPlainObject(parsed)) {
		throw new SessionTranscriptParseError("line is not a JSON object", lineNo);
	}
	return parsed;
}

/**
 * Active-path validation: walk from the file leaf up by parentId. Every parent
 * must resolve, no cycles, and every parent must appear before its child in
 * the file (no forward edges). Dangling refs are allowed only off the active
 * path (retained off-branch state).
 */
function validateStrictPathResolution(header: SessionHeader, entries: SessionEntry[], idsByLine: string[]): void {
	if (entries.length === 0) return;
	const indexById = new Map<string, number>();
	for (const [index, id] of idsByLine.entries()) {
		indexById.set(id, index);
	}
	const entryById = new Map<string, SessionEntry>();
	for (const entry of entries) entryById.set(entry.id, entry);
	for (const [index, entry] of entries.entries()) {
		if (entry.parentId === null) continue;
		const parentIndex = indexById.get(entry.parentId);
		if (parentIndex !== undefined && parentIndex >= index) {
			throw new SessionTranscriptParseError(`entry "${entry.id}" has a forward edge to parent "${entry.parentId}"`);
		}
	}

	let leaf = entries[entries.length - 1]!;
	const visited = new Set<string>([leaf.id]);
	while (true) {
		const parentId = leaf.parentId;
		if (parentId === null || parentId === undefined) break;
		const parentIndex = indexById.get(parentId);
		if (parentIndex === undefined) {
			throw new SessionTranscriptParseError(
				`active path is broken: entry "${leaf.id}" references missing parent "${parentId}"`,
			);
		}
		if (parentIndex >= indexById.get(leaf.id)!) {
			throw new SessionTranscriptParseError(
				`active path has a forward edge: parent "${parentId}" appears after child "${leaf.id}"`,
			);
		}
		if (visited.has(parentId)) {
			throw new SessionTranscriptParseError(`active path has a cycle at "${parentId}"`);
		}
		visited.add(parentId);
		leaf = entryById.get(parentId)!;
	}
	for (const entry of entries) {
		if (entry.type !== "compaction" || !visited.has(entry.id) || entry.firstKeptEntryId === entry.id) continue;
		const boundaryIndex = indexById.get(entry.id)!;
		const keptIndex = indexById.get(entry.firstKeptEntryId);
		if (keptIndex === undefined || keptIndex >= boundaryIndex || !visited.has(entry.firstKeptEntryId)) {
			throw new SessionTranscriptParseError(
				`active compaction "${entry.id}" has an invalid firstKeptEntryId "${entry.firstKeptEntryId}"`,
			);
		}
	}
	if (typeof header.id !== "string" || header.id.length === 0) {
		throw new SessionTranscriptParseError("session header id is empty");
	}
}

/** Staged in-place reload: parsed entries plus prebuilt indices, not yet committed. */
export interface StagedSessionReload {
	header: SessionHeader;
	entries: FileEntry[];
	byId: Map<string, SessionEntry>;
	labelsById: Map<string, string>;
	labelTimestampsById: Map<string, string>;
	leafId: string | null;
	sessionId: string;
	entryCount: number;
	/** Raw source bytes the stage was parsed from (for provenance checks). */
	raw: string;
}

/** Build a reload stage from strict-parsed entries without touching live state. */
export function buildStagedReload(header: SessionHeader, entries: SessionEntry[], raw: string): StagedSessionReload {
	const byId = new Map<string, SessionEntry>();
	const labelsById = new Map<string, string>();
	const labelTimestampsById = new Map<string, string>();
	let leafId: string | null = null;
	for (const entry of entries) {
		byId.set(entry.id, entry);
		leafId = entry.id;
		if (entry.type === "label") {
			if (entry.label) {
				labelsById.set(entry.targetId, entry.label);
				labelTimestampsById.set(entry.targetId, entry.timestamp);
			} else {
				labelsById.delete(entry.targetId);
				labelTimestampsById.delete(entry.targetId);
			}
		}
	}
	return {
		header,
		entries: [header, ...entries],
		byId,
		labelsById,
		labelTimestampsById,
		leafId,
		sessionId: header.id,
		entryCount: entries.length,
		raw,
	};
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

function buildEntryIndex(entries: SessionEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		index.set(entry.id, entry);
	}
	return index;
}

function buildSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return [];
	}
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries[entries.length - 1];
	if (!leaf) {
		return [];
	}

	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = leaf;
	while (current) {
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

/** Payload-free metadata descriptor for one entry. */
function metadataOf(entry: SessionEntry): SessionEntryMetadata {
	return {
		id: entry.id,
		parentId: entry.parentId,
		type: entry.type,
		timestamp: entry.timestamp,
		...(entry.type === "message" ? { role: entry.message.role } : {}),
	};
}

/**
 * Fold one entry into the full-history usage aggregates. Mirrors the baseline
 * scans in `AgentSession.getSessionStats` and the footer exactly (including
 * the footer-only latest cache-hit rate) so incremental totals stay equal.
 */
function addEntryToUsageAggregates(aggregates: SessionUsageAggregates, entry: SessionEntry): void {
	if (entry.type === "usage") {
		addUsageToTotals(aggregates.usageTotals, entry.usage);
	} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
		addUsageToTotals(aggregates.usageTotals, entry.usage);
	}
	if (entry.type !== "message") return;
	aggregates.totalMessages++;
	const message = entry.message;
	if (message.role === "user") {
		aggregates.userMessages++;
	} else if (message.role === "toolResult") {
		aggregates.toolResults++;
		if (message.usage) addUsageToTotals(aggregates.usageTotals, message.usage);
	} else if (message.role === "assistant") {
		aggregates.assistantMessages++;
		if (Array.isArray(message.content)) {
			aggregates.toolCalls += message.content.filter((c) => c.type === "toolCall").length;
		}
		if (message.usage) {
			addUsageToTotals(aggregates.usageTotals, message.usage);
			const latestPromptTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
			aggregates.latestCacheHitRate =
				latestPromptTokens > 0 ? (message.usage.cacheRead / latestPromptTokens) * 100 : undefined;
		}
	}
}

function getSessionContextSettings(path: SessionEntry[]): Pick<SessionContext, "thinkingLevel" | "model"> {
	let thinkingLevel = "off";
	let model: { provider: string; modelId: string } | null = null;

	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}

	return { thinkingLevel, model };
}

/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		const message = entry.message;
		// Session files are parsed without validation; old versions, forks, or
		// hand-edited files can contain messages with null/missing content.
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (entry.type === "custom_message") {
		return [
			createCustomMessage(entry.customType, entry.content ?? [], entry.display, entry.details, entry.timestamp),
		];
	}
	if (entry.type === "branch_summary" && entry.summary) {
		return [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)];
	}
	if (entry.type === "compaction") {
		const summary = createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp);
		return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
	}
	return [];
}

/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const path = buildSessionPath(entries, leafId, byId);
	let compaction: CompactionEntry | null = null;

	for (const entry of path) {
		if (entry.type === "compaction") {
			compaction = entry;
		}
	}

	if (!compaction) {
		return path;
	}

	const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
	if (compactionIdx < 0) {
		return path;
	}

	const contextEntries: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = path[i];
		if (entry.id === compaction.firstKeptEntryId) {
			foundFirstKept = true;
		}
		if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {
			contextEntries.push(entry);
		}
	}
	contextEntries.push(...path.slice(compactionIdx + 1));
	return contextEntries;
}

/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Handles compaction and branch summaries along the path.
 */
/** Project one entry into model-visible messages, applying its latest context edit if any. */
export function projectContextEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit) return messages;
	const replacement = edit.replacement;
	if (replacement === null) return [];

	return messages.map((message) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text" as const, text: replacement.content }]
				: replacement.content;
		return { ...message, content } as AgentMessage;
	});
}

/** Build provenance-preserving, compaction-aware model context. */
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionProjection {
	const path = buildSessionPath(entries, leafId, byId);
	const { thinkingLevel, model } = getSessionContextSettings(path);
	const contextEntries = buildContextEntries(entries, leafId, byId);
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	const projectedEntries = contextEntries.map(
		(sourceEntry, index): ProjectedSessionEntry => ({
			sourceEntry,
			// buildContextEntries() may retain an older compaction entry because its
			// raw ID lies inside the newest retained range. Only the newest compaction
			// at index zero contributes a checkpoint and summary.
			messages:
				sourceEntry.type === "compaction" && index > 0
					? []
					: projectContextEntry(sourceEntry, edits.get(sourceEntry.id)),
		}),
	);
	return {
		entries: projectedEntries,
		messages: projectedEntries.flatMap((entry) => entry.messages),
		thinkingLevel,
		model,
	};
}

/** Build the finalized model context from the canonical session projection. */
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { messages, thinkingLevel, model } = buildSessionProjection(entries, leafId, byId);
	return { messages, thinkingLevel, model };
}

/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.pi/agent/sessions/.
 */
function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;
const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

class SessionHeaderScanLimitError extends Error {
	constructor(filePath: string) {
		super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
		this.name = "SessionHeaderScanLimitError";
	}
}

function parseSessionEntryLine(line: string): FileEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as FileEntry;
	} catch {
		// Skip malformed lines
		return null;
	}
}

export interface ReadSessionEntriesResult {
	entries: FileEntry[];
	/** True when the file's last line lacks the terminating newline. */
	needsTrailingNewlineRepair: boolean;
	/** Exact decoded text read for this result, so callers can anchor the content hash to the same buffer the entries came from. */
	raw?: string;
	/**
	 * Incremental sha256 over the exact decoded stream of this read. Always
	 * present for a non-empty read, including when `raw` was truncated for
	 * size: callers adopt it as the anchor hash state so giant transcripts
	 * never need a second, racy disk read to establish the anchor.
	 */
	rawHashState?: Hash;
}

/**
 * Read and validate session entries without writing anything. Repairing the
 * trailing newline is a transcript mutation, so callers decide when (and
 * whether) to apply it — the live open path defers it until a session access
 * guard is held; {@link loadEntriesFromFile} applies it immediately for
 * non-live callers (branch/copy) that own their target files.
 */
export function readSessionEntries(filePath: string): ReadSessionEntriesResult {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return { entries: [], needsTrailingNewlineRepair: false };

	const entries: FileEntry[] = [];
	const rawParts: string[] = [];
	// Cap raw accumulation: beyond this only the incremental hash is kept
	// (no second full copy of a giant transcript is materialized).
	const RAW_ACCUMULATION_CAP = 64 * 1024 * 1024;
	let rawLength = 0;
	let rawTruncated = false;
	const rawHashState = createHash("sha256");
	let pending = "";
	const fd = openSync(resolvedFilePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);

		while (true) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;

			const decoded = decoder.write(buffer.subarray(0, bytesRead));
			rawHashState.update(decoded, "utf8");
			if (!rawTruncated) {
				rawLength += decoded.length;
				if (rawLength > RAW_ACCUMULATION_CAP) rawTruncated = true;
				else rawParts.push(decoded);
			}
			pending += decoded;
			let lineStart = 0;
			let newlineIndex = pending.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				const entry = parseSessionEntryLine(pending.slice(lineStart, newlineIndex));
				if (entry) entries.push(entry);
				lineStart = newlineIndex + 1;
				newlineIndex = pending.indexOf("\n", lineStart);
			}
			pending = pending.slice(lineStart);
		}

		const tail = decoder.end();
		rawHashState.update(tail, "utf8");
		if (!rawTruncated && rawLength + tail.length <= RAW_ACCUMULATION_CAP) rawParts.push(tail);
		else rawTruncated = true;
		pending += tail;
		const finalEntry = parseSessionEntryLine(pending);
		if (finalEntry) entries.push(finalEntry);
	} finally {
		closeSync(fd);
	}

	// Validate session header before reporting a repair.
	if (entries.length === 0) return { entries, needsTrailingNewlineRepair: false };
	const header = entries[0];
	if (header.type !== "session" || typeof (header as { id?: unknown }).id !== "string") {
		return { entries: [], needsTrailingNewlineRepair: false };
	}

	// Fail closed on unknown formats BEFORE any repair/write. A session from a
	// newer runtime must stay byte-identical (bytes and mtime) after refusal.
	validateSessionFileEntries(entries, resolvedFilePath);

	return {
		entries,
		needsTrailingNewlineRepair: pending.length > 0,
		raw: rawTruncated ? undefined : rawParts.join(""),
		rawHashState,
	};
}

/**
 * Exported for testing. Pure reader: never writes to the source file
 * (SPEC-2026-12-15 P1 removes the trailing-newline repair side effect;
 * newline repair belongs to the manager that owns the source and runs
 * through its admission-gated mutation path).
 */
export function loadEntriesFromFile(filePath: string): FileEntry[] {
	const resolvedFilePath = normalizePath(filePath);
	const { entries } = readSessionEntries(resolvedFilePath);
	return entries;
}

/**
 * Inspect a physical line while searching for the first parsed session entry.
 * Blank and malformed lines are skipped to match loadEntriesFromFile().
 * Returns undefined to keep scanning, null for a parsed non-header entry, or the header.
 */
function parseSessionHeaderCandidate(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
	return entry;
}

function readSessionHeader(filePath: string): SessionHeader | null {
	const fd = openSync(filePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
		const lineChunks: string[] = [];
		let scannedBytes = 0;

		while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
			const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes);
			const bytesRead = readSync(fd, buffer, 0, readLength, null);
			if (bytesRead === 0) {
				lineChunks.push(decoder.end());
				return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
			}
			scannedBytes += bytesRead;

			const chunk = decoder.write(buffer.subarray(0, bytesRead));
			let lineStart = 0;
			let newlineIndex = chunk.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				lineChunks.push(chunk.slice(lineStart, newlineIndex));
				const header = parseSessionHeaderCandidate(lineChunks.join(""));
				if (header !== undefined) return header;
				lineChunks.length = 0;
				lineStart = newlineIndex + 1;
				newlineIndex = chunk.indexOf("\n", lineStart);
			}
			lineChunks.push(chunk.slice(lineStart));
		}

		// Probe for EOF so a final header without a newline is allowed when it ends
		// exactly at the scan limit. Any additional byte exceeds the bounded scan.
		const probe = Buffer.allocUnsafe(1);
		if (readSync(fd, probe, 0, probe.length, null) === 0) {
			lineChunks.push(decoder.end());
			return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
		}
		throw new SessionHeaderScanLimitError(filePath);
	} finally {
		closeSync(fd);
	}
}

function readSessionHeaderForDiscovery(filePath: string): SessionHeader | null {
	try {
		return readSessionHeader(filePath);
	} catch {
		// Discovery is best-effort: unreadable or oversized files are not sessions,
		// and one corrupt file must not prevent other sessions from being found.
		return null;
	}
}

function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	const cwd = (header as { cwd?: unknown }).cwd;
	return typeof cwd === "string" ? cwd : undefined;
}

function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	return cwd !== undefined && cwd !== "" && pathsEqual(resolvePath(cwd), resolvedCwd);
}

/** Exported for testing */
export function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		const files = readdirSync(resolvedSessionDir)
			.filter((file) => file.endsWith(".jsonl"))
			.map((file) => join(resolvedSessionDir, file))
			.map((path) => ({ path, mtime: statSync(path).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);

		for (const { path } of files) {
			const header = readSessionHeaderForDiscovery(path);
			if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
		}
		return null;
	} catch {
		// Directory access and stat races make recent-session discovery unavailable.
		return null;
	}
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return typeof (message as Message).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function getMessageActivityTime(entry: SessionMessageEntry): number | undefined {
	const message = entry.message;
	if (!isMessageWithContent(message)) return undefined;
	if (message.role !== "user" && message.role !== "assistant") return undefined;

	const msgTimestamp = (message as { timestamp?: number }).timestamp;
	if (typeof msgTimestamp === "number") {
		return msgTimestamp;
	}

	const t = new Date(entry.timestamp).getTime();
	return Number.isNaN(t) ? undefined : t;
}

async function buildSessionInfo(
	filePath: string,
	signal?: AbortSignal,
	fileStats?: Stats,
): Promise<SessionInfo | null> {
	try {
		const stats = fileStats ?? (await stat(filePath));
		let header: SessionHeader | null = null;
		let messageCount = 0;
		let firstMessage = "";
		const allMessages: string[] = [];
		let name: string | undefined;
		let lastActivityTime: number | undefined;

		// No signal for the stream: leaving the loop early stops readline from listening for the stream's
		// errors, so a later abort would destroy it with an 'error' no listener handles (#11956). The loop
		// checks the signal instead, and the stream is destroyed when reading stops, closing its file.
		const stream = createReadStream(filePath, { encoding: "utf8" });
		try {
			const rl = createInterface({ input: stream, crlfDelay: Infinity });
			for await (const line of rl) {
				signal?.throwIfAborted();
				const entry = parseSessionEntryLine(line);
				if (!entry) continue;

				if (!header) {
					if (entry.type !== "session") return null;
					header = entry;
					continue;
				}

				// Extract session name (use latest, including explicit clears)
				if (entry.type === "session_info") {
					name = entry.name?.trim() || undefined;
				}

				if (entry.type !== "message") continue;
				messageCount++;

				const activityTime = getMessageActivityTime(entry);
				if (typeof activityTime === "number") {
					lastActivityTime = Math.max(lastActivityTime ?? 0, activityTime);
				}

				const message = entry.message;
				if (!isMessageWithContent(message)) continue;
				if (message.role !== "user" && message.role !== "assistant") continue;

				const textContent = extractTextContent(message);
				if (!textContent) continue;

				allMessages.push(textContent);
				if (!firstMessage && message.role === "user") {
					firstMessage = textContent;
				}
			}
		} finally {
			stream.destroy();
		}
		// An abort while readline waited for the end of the file, after the last line.
		signal?.throwIfAborted();

		if (!header) return null;

		const cwd = typeof header.cwd === "string" ? header.cwd : "";
		const parentSessionPath = header.parentSession;
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		const modified =
			typeof lastActivityTime === "number" && lastActivityTime > 0
				? new Date(lastActivityTime)
				: !Number.isNaN(headerTime)
					? new Date(headerTime)
					: stats.mtime;

		return {
			path: filePath,
			id: header.id,
			cwd,
			name,
			parentSessionPath,
			created: new Date(header.timestamp),
			modified,
			messageCount,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.join(" "),
		};
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

export type SessionListProgress = (
	loaded: number,
	total: number,
	/** Sessions loaded so far, sorted by activity. Present on periodic updates. */
	partialSessions?: readonly SessionInfo[],
) => void;

const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;
const MAX_CONCURRENT_SESSION_DISCOVERY_LOADS = 64;
const CURRENT_SESSION_LIST_PUBLISH_INTERVAL = 10;
const ALL_SESSION_LIST_PUBLISH_INTERVAL = 100;

interface SessionFileCandidate {
	path: string;
	stats?: Stats;
}

async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	map: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (nextIndex < items.length) {
			signal?.throwIfAborted();
			const index = nextIndex++;
			results[index] = await map(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

function sortSessionInfos(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

function buildSessionInfosWithConcurrency(
	files: SessionFileCandidate[],
	onLoaded: (info: SessionInfo | null, index: number) => void,
	signal?: AbortSignal,
): Promise<(SessionInfo | null)[]> {
	return mapWithConcurrency(
		files,
		MAX_CONCURRENT_SESSION_INFO_LOADS,
		async (file, index) => {
			const info = await buildSessionInfo(file.path, signal, file.stats);
			onLoaded(info, index);
			return info;
		},
		signal,
	);
}

async function listSessionsFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	if (!existsSync(dir)) return [];

	try {
		const dirEntries = await readdir(dir);
		const files = dirEntries
			.filter((file) => file.endsWith(".jsonl"))
			.sort((a, b) => b.localeCompare(a))
			.map((file) => ({ path: join(dir, file) }));
		const total = files.length;
		const partialSessions: SessionInfo[] = [];
		let loaded = 0;
		const results = await buildSessionInfosWithConcurrency(
			files,
			(info) => {
				loaded++;
				if (info) partialSessions.push(info);
				const publishPartial =
					loaded === 1 || loaded % CURRENT_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === files.length;
				onProgress?.(loaded, total, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
			},
			signal,
		);
		return results.filter((info): info is SessionInfo => info !== null);
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

/**
 * Manages conversation sessions as append-only trees stored in JSONL files.
 *
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current leaf.
 * Branching moves the leaf to an earlier entry, allowing new branches without
 * modifying history.
 *
 * Use buildSessionContext() to get the resolved message list for the LLM, which
 * handles compaction summaries and follows the path from root to current leaf.
 */
/**
 * Prove the guard's held handle is the exact file captured by `reservedStat`
 * (Node bigint fstat of the reservation fd, taken before close): volume
 * serial vs `dev`, exact 64-bit file index vs bigint `ino`, creation time
 * (FILETIME ticks vs birthtimeMs, 2ms tolerance for ms truncation), and
 * byte length. Catches a pathname replaced between reservation and guard
 * acquisition — including a same-millisecond empty replacement, whose
 * file index differs.
 */
async function heldIdentityMatchesReserved(
	guard: TranscriptWriteGuard,
	reservedStat: { ino: bigint; dev: bigint; birthtimeMs: bigint; size: bigint },
): Promise<boolean> {
	const stat = await guard.statHeld();
	if (!stat.ok) return false;
	if (BigInt(stat.byteLength) !== reservedStat.size) return false;
	if (BigInt(stat.volumeSerial) !== reservedStat.dev) return false;
	const creationMs = BigInt(stat.creationTimeTicks) / 10000n - 11644473600000n;
	const creationDiff =
		creationMs > reservedStat.birthtimeMs
			? creationMs - reservedStat.birthtimeMs
			: reservedStat.birthtimeMs - creationMs;
	if (creationDiff > 2n) return false;
	const combined = (BigInt(stat.fileIndexHigh) << 32n) | BigInt(stat.fileIndexLow);
	if (combined !== reservedStat.ino) return false;
	return true;
}

export class SessionManager {
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private cwd: string;
	private persist: boolean;
	private flushed: boolean = false;
	private fileEntries: FileEntry[] = [];
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private leafId: string | null = null;
	// ---------------------------------------------------------------------
	// Resident-eviction state (SPEC-2026-12-15 P1). `fileEntries`/`byId` hold
	// only resident payloads after eviction; `metadataById` keeps a payload-
	// free descriptor for every entry so id collision checks, counts, and
	// path traversal stay exact. `droppedIds` is the evicted payload set.
	// ---------------------------------------------------------------------
	private metadataById: Map<string, SessionEntryMetadata> = new Map();
	private droppedIds: Set<string> = new Set();
	/** Monotonic manager-state generation; +1 per successful public mutation (central mutation point). */
	private generation = 0;
	/** Independent content-hash anchor (sha256 hex) of the transcript bytes this manager believes are on disk. */
	private contentAnchor: string | null = null;
	/**
	 * Set on any transcript write failure (partial append/rewrite/flush):
	 * bytes on disk may now diverge from RAM in ways a retry must not
	 * append onto. Blocks every transcript write until a full strict
	 * resync adopts the disk revision (the only clearing path).
	 */
	private transcriptWriteFailed = false;
	/**
	 * Guarded-publish transaction gate (W6-1): while a guarded publish is
	 * between fingerprint/serialize and rewrite+note, central mutations
	 * refuse typed — otherwise an append landing mid-window would be
	 * overwritten by the stale candidate (or its _persist rewrite would
	 * race the exclusive publish). Generation pin is the belt-and-braces
	 * check for mutation paths that do not funnel through _appendEntry.
	 */
	private publishTransactionActive = false;
	/**
	 * Capability token of the active publish transaction (W8-2): only its
	 * holder may complete/end the publish. A JS #private field (W9-1) so
	 * even `any`-typed callers cannot read the token identity off the
	 * manager instance to forge completion.
	 */
	#activePublishToken: { generation: number } | null = null;
	/** Incremental hasher mirroring `contentAnchor` for append-only updates; null when the anchor is unknown/invalidated. */
	private anchorHashState: Hash | null = null;
	/** Ownership state reported by AgentSession's OS guard: eviction requires `guarded`. */
	private ownership: "guarded" | "unguarded" | "guardLost" = "unguarded";
	/** Settings resolved from the full active path, kept valid across eviction. */
	private residentSettings: { thinkingLevel: string; model: { provider: string; modelId: string } | null } | undefined;
	/** Tool-state summary keyed by (sessionId, leafId, generation); rebuilt when the key stops matching. */
	private toolStateSummary: ToolStateSummary | undefined;
	/** Codemode store snapshot for the current leaf branch; invalidated by branch/load mutations. */
	private codemodeSnapshot: { generation: number; leafId: string | null; store: Map<string, unknown> } | undefined;
	/** Full-history usage aggregates, recomputed on loads and updated per append. */
	private usageAggregates: SessionUsageAggregates = {
		userMessages: 0,
		assistantMessages: 0,
		toolResults: 0,
		totalMessages: 0,
		toolCalls: 0,
		usageTotals: createUsageTotals(),
		latestCacheHitRate: undefined,
	};
	/** In-process admission gate installed synchronously by AgentSession locks. */
	private writeGate: (() => string | SessionWriteGateRefusal | undefined) | undefined;
	/**
	 * Startup repairs (empty-header initialization, trailing-newline append,
	 * legacy migration rewrite) detected while loading but NOT yet written. Opening a
	 * session must never mutate transcript bytes: the writes are deferred until
	 * the caller's session access guard has been acquired (or the guard outcome
	 * is a typed refusal, in which case the bytes stay unchanged).
	 */
	private deferredStartupRepair: {
		trailingNewline: boolean;
		migrationRewrite: boolean;
		initializeEmptyFile: boolean;
	} = {
		trailingNewline: false,
		migrationRewrite: false,
		initializeEmptyFile: false,
	};

	/**
	 * Set when the exclusive-guard publish of truncate-class startup repairs
	 * was refused (upgrade/fingerprint/rewrite). While set and truncate
	 * repairs remain pending, the sync `_rewriteFile` fallback is blocked:
	 * holding only a shared guard must not truncate under race (A1).
	 * Cleared by a successful guarded publish or a resync that adopts a
	 * revision needing no truncate-class repair.
	 */
	private truncateRepairPublishRefused = false;

	/**
	 * Startup metadata (model/thinking changes) appended before guarded
	 * ownership existed while startup repairs were pending (C5): entries are
	 * already in the RAM tree with fixed ids/parentIds/order, but their disk
	 * lines are deferred. Replay (in order) happens after guard acquisition
	 * and repairs; while pending, non-metadata appends refuse typed so no
	 * entry can overtake them on disk.
	 */
	private startupMetadataBuffer: SessionEntry[] = [];

	private constructor(
		cwd: string,
		sessionDir: string,
		sessionFile: string | undefined,
		persist: boolean,
		newSessionOptions?: NewSessionOptions,
		preloadedFileEntries?: FileEntry[],
		preloadedNeedsTrailingNewlineRepair?: boolean,
		preloadedRawText?: string,
		preloadedAnchorHashState?: Hash,
	) {
		this.cwd = resolvePath(cwd);
		this.sessionDir = normalizePath(sessionDir);
		this.persist = persist;
		if (persist && this.sessionDir && !existsSync(this.sessionDir)) {
			mkdirSync(this.sessionDir, { recursive: true });
		}

		if (sessionFile) {
			this._setSessionFile(
				sessionFile,
				preloadedFileEntries,
				preloadedNeedsTrailingNewlineRepair,
				preloadedRawText,
				preloadedAnchorHashState,
			);
		} else if (preloadedFileEntries?.length) {
			this._loadEntries(preloadedFileEntries, newSessionOptions, preloadedRawText, preloadedAnchorHashState);
		} else {
			this.newSession(newSessionOptions);
		}
	}

	/** Switch to a different session file (used for resume and branching) */
	setSessionFile(sessionFile: string): void {
		this.#refuseIfGated();
		this._setSessionFile(sessionFile);
	}

	/** True when a startup newline repair and/or migration rewrite is still pending. */
	hasDeferredStartupRepairs(): boolean {
		return (
			this.deferredStartupRepair.trailingNewline ||
			this.deferredStartupRepair.migrationRewrite ||
			this.deferredStartupRepair.initializeEmptyFile
		);
	}

	/** Snapshot of pending startup-repair kinds (degraded-startup classification). */
	getDeferredRepairKinds(): { initializeEmptyFile: boolean; migrationRewrite: boolean; trailingNewline: boolean } {
		return { ...this.deferredStartupRepair };
	}

	/** True when any pending repair rewrites/truncates the transcript (empty init or migration). */
	hasTruncateClassDeferredRepairs(): boolean {
		return this.deferredStartupRepair.initializeEmptyFile || this.deferredStartupRepair.migrationRewrite;
	}

	/**
	 * Serialize the resident entries to a candidate temp file for a guarded
	 * rewrite publish (R15): the caller holds exclusive ownership, has
	 * fingerprinted the transcript through the guard, and publishes this
	 * candidate via the guard helper while still holding it. Returns the
	 * sha256 fingerprint of the candidate bytes. Never touches the
	 * transcript itself.
	 */
	/**
	 * Begin a guarded publish transaction; returns its capability token
	 * (pinning the current generation). Mutations refuse until
	 * {@link endGuardedPublish}; completion requires this exact token.
	 */
	beginGuardedPublish(): { generation: number } {
		if (this.publishTransactionActive) {
			throw new SessionResidentRefusalError("rewriteRequiresOwnership", "guarded publish already in progress");
		}
		this.publishTransactionActive = true;
		this.#activePublishToken = { generation: this.generation };
		return this.#activePublishToken;
	}

	/**
	 * End a guarded publish transaction (success, refusal, or abort).
	 * Requires the active token (W9-2): a wrong/missing token refuses
	 * typed BEFORE any state change — the gate stays active.
	 */
	endGuardedPublish(token: { generation: number }): void {
		if (!this.publishTransactionActive || token !== this.#activePublishToken) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"publish end refused: not the active guarded publish transaction holder",
			);
		}
		this.publishTransactionActive = false;
		this.#activePublishToken = null;
	}

	/** Refuse commit-class mutations while a guarded publish transaction is open. */
	#refuseIfPublishActive(what: string): void {
		if (this.publishTransactionActive) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				`${what} refused while a guarded publish is in progress`,
			);
		}
	}

	/** True when the manager generation moved since the publish token was issued. */
	isPublishGenerationStale(token: { generation: number }): boolean {
		return token.generation !== this.generation;
	}

	/**
	 * Exact serialized bytes of the current resident tree (single source for
	 * candidate creation and the completion divergence check). Serialization
	 * failures (circular/BigInt content mutated through handed-out
	 * references) become typed refusals on BOTH paths (W9-3).
	 */
	#serializeResidentBytes(): string {
		try {
			return this.fileEntries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
		} catch (error) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				`resident state is not serializable (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}

	serializeEntriesToTempFile(tempPath: string): string {
		if (!this.isFullyResident()) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"guarded rewrite candidate refused while history payloads are evicted; resync full residency first",
			);
		}
		const bytes = this.#serializeResidentBytes();
		writeFileSync(tempPath, bytes);
		return createHash("sha256").update(bytes).digest("hex");
	}

	/**
	 * Complete a guarded truncate-class repair publish: the candidate at
	 * `candidatePath` has been published over the transcript by the guard
	 * helper under exclusive ownership. Requires the active transaction
	 * token (W8-2) and re-verifies resident state against the candidate
	 * bytes before stamping anything (W8-1): any divergence — however it
	 * arose (including mutation through entry references handed out by
	 * getters, which bypass the mutation gate) — refuses typed with
	 * anchor/flags/buffer untouched. On success: re-anchors to the
	 * candidate bytes and clears truncate-class (and newline) flags.
	 */
	noteDeferredTruncateRepairsPublished(candidatePath: string, token: { generation: number }): void {
		if (!this.publishTransactionActive || token !== this.#activePublishToken) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"publish completion refused: not the active guarded publish transaction holder",
			);
		}
		const candidateBytes = readFileSync(candidatePath, "utf8");
		const candidateHash = createHash("sha256").update(candidateBytes).digest("hex");
		const currentHash = createHash("sha256").update(this.#serializeResidentBytes()).digest("hex");
		if (candidateHash !== currentHash) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"publish completion refused: resident state diverged from the published candidate",
			);
		}
		this.#resetAnchorFromBytes(candidateBytes);
		this.deferredStartupRepair.initializeEmptyFile = false;
		this.deferredStartupRepair.migrationRewrite = false;
		this.deferredStartupRepair.trailingNewline = false;
		this.truncateRepairPublishRefused = false;
		// Candidate serialized from fileEntries already includes buffered entries.
		this.startupMetadataBuffer = [];
		this.flushed = true;
	}

	/** True while a refused exclusive publish blocks the sync rewrite fallback. */
	isTruncateRepairPublishRefused(): boolean {
		return this.truncateRepairPublishRefused;
	}

	/** Record a refused exclusive publish of truncate-class repairs (blocks the sync rewrite fallback). */
	noteTruncateRepairPublishRefused(): void {
		this.truncateRepairPublishRefused = true;
	}

	/** True when startup metadata entries are buffered awaiting replay to disk. */
	hasBufferedStartupMetadata(): boolean {
		return this.startupMetadataBuffer.length > 0;
	}

	/** Ids of buffered startup metadata entries in replay order (copy). */
	getBufferedStartupMetadataIds(): string[] {
		return this.startupMetadataBuffer.map((e) => e.id);
	}

	/**
	 * Preserve buffered startup metadata across a wholesale disk adoption
	 * (resync/restore): entries absent from the adopted index are re-chained
	 * onto the adopted leaf in buffer order; entries already adopted are
	 * dropped from the buffer (their disk lines exist).
	 */
	/**
	 * Pre-adoption collision gate: every buffered entry whose id already
	 * exists in the adopted index must have identical content. Checked
	 * BEFORE any state is replaced so a refusal leaves the manager
	 * untouched (atomic fail-closed adoption).
	 */
	#assertBufferedMetadataAdoptable(adoptedById: ReadonlyMap<string, SessionEntry>): void {
		for (const entry of this.startupMetadataBuffer) {
			const adopted = adoptedById.get(entry.id);
			if (adopted !== undefined && JSON.stringify(adopted) !== JSON.stringify(entry)) {
				throw new SessionResidentRefusalError(
					"rewriteRequiresOwnership",
					"buffered startup metadata id collides with different adopted disk content",
				);
			}
		}
	}

	#reappendBufferedStartupMetadata(): void {
		if (this.startupMetadataBuffer.length === 0) return;
		const remaining: SessionEntry[] = [];
		for (const entry of this.startupMetadataBuffer) {
			if (this.byId.has(entry.id)) {
				// Adopted disk already carries this id: identical content means
				// it landed (drop from buffer); different content is a foreign
				// collision — refuse typed instead of silently losing ours.
				if (JSON.stringify(this.byId.get(entry.id)) !== JSON.stringify(entry)) {
					throw new SessionResidentRefusalError(
						"rewriteRequiresOwnership",
						"buffered startup metadata id collides with different adopted disk content",
					);
				}
				continue;
			}
			entry.parentId = this.leafId;
			this.fileEntries.push(entry);
			this.byId.set(entry.id, entry);
			this.leafId = entry.id;
			this.metadataById.set(entry.id, metadataOf(entry));
			addEntryToUsageAggregates(this.usageAggregates, entry);
			remaining.push(entry);
		}
		this.startupMetadataBuffer = remaining;
	}

	/**
	 * Apply startup repairs (trailing-newline append, legacy migration rewrite)
	 * that were deferred at open time. Called by AgentSession once the session
	 * access guard outcome is final: under the guard on success, in degraded
	 * (unguarded) mode where normal appends are already unguarded, and never on
	 * blocked paths — a blocked open must leave the transcript bytes unchanged.
	 */
	applyDeferredStartupRepairs(): void {
		// Publish gate first: no early return below may clear flags or
		// otherwise mutate while a guarded publish is active.
		this.#refuseIfPublishActive("repair");
		if (!this.hasDeferredStartupRepairs()) return;
		if (!this.persist || !this.sessionFile) {
			this.deferredStartupRepair.trailingNewline = false;
			this.deferredStartupRepair.migrationRewrite = false;
			this.deferredStartupRepair.initializeEmptyFile = false;
			return;
		}
		if (this.transcriptWriteFailed) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"transcript write previously failed; resync required before repairs",
			);
		}
		// Degraded-startup classification (R15): every startup repair either
		// appends a newline to or truncates/replaces the transcript, so all of
		// them require proven guarded ownership. Unguarded sessions stay
		// degraded with repairs pending; later writes refuse typed at the
		// _persist classification gates instead of repairing under race.
		if (this.ownership !== "guarded") {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"deferred startup repairs refused without guarded ownership; session stays degraded until a guarded open applies them",
			);
		}
		if (this.deferredStartupRepair.initializeEmptyFile) {
			this.#refuseIfGated();
			this.#refuseIfGuardLost();
			// Empty-file bootstrap gate: the file must still be exactly the empty
			// bytes the anchor was taken from; a competitor change refuses typed
			// before any truncate/write.
			if (this.contentAnchor !== null && existsSync(this.sessionFile)) {
				const currentHash = createHash("sha256").update(readFileSync(this.sessionFile)).digest("hex");
				if (currentHash !== this.contentAnchor) {
					throw new SessionResidentRefusalError(
						"anchorMismatch",
						"empty session file changed before initialization rewrite; refusing to overwrite",
					);
				}
			}
			this._rewriteFile();
			this.deferredStartupRepair.initializeEmptyFile = false;
			this.flushed = true;
		}
		if (this.deferredStartupRepair.trailingNewline) {
			this.#refuseIfGated();
			this.#refuseIfGuardLost();
			try {
				appendFileSync(this.sessionFile, "\n");
			} catch (error) {
				this.#markTranscriptWriteFailed();
				throw error;
			}
			this.#appendToAnchor("\n");
			this.deferredStartupRepair.trailingNewline = false;
		}
		if (this.deferredStartupRepair.migrationRewrite) {
			this._rewriteFile();
			this.deferredStartupRepair.migrationRewrite = false;
		}
	}

	private _setSessionFile(
		sessionFile: string,
		preloadedFileEntries?: FileEntry[],
		preloadedNeedsTrailingNewlineRepair?: boolean,
		preloadedRawText?: string,
		preloadedAnchorHashState?: Hash,
	): void {
		this.#refuseIfPublishActive("setSessionFile");
		this.sessionFile = resolvePath(sessionFile);
		if (existsSync(this.sessionFile)) {
			// Opening a transcript must not write to it: the newline repair and
			// migration rewrite are deferred (see applyDeferredStartupRepairs) so a
			// blocked open leaves the bytes exactly as loaded.
			const { entries, needsTrailingNewlineRepair, raw, rawHashState } = preloadedFileEntries
				? {
						entries: preloadedFileEntries,
						raw: preloadedRawText,
						rawHashState: preloadedAnchorHashState,
						// Static open preloads via readSessionEntries; the flag carries the
						// observed pending newline repair so it stays deferred like every
						// other open path instead of being silently dropped.
						needsTrailingNewlineRepair: preloadedNeedsTrailingNewlineRepair ?? false,
					}
				: readSessionEntries(this.sessionFile);
			this.deferredStartupRepair.trailingNewline = needsTrailingNewlineRepair;

			// If the file was empty, keep its new header in memory and defer the
			// rewrite until AgentSession has established the owner/write guard. If it
			// was non-empty but invalid, fail without modifying it.
			if (entries.length === 0) {
				const explicitPath = this.sessionFile;
				if (statSync(explicitPath).size > 0) {
					throw new Error(`Session file is not a valid ${APP_NAME} session: ${explicitPath}`);
				}
				this.deferredStartupRepair.trailingNewline = false;
				this.newSession();
				this.sessionFile = explicitPath;
				this.deferredStartupRepair.initializeEmptyFile = true;
				this.flushed = false;
				// Bootstrap anchor: hash of the raw empty bytes verified under
				// ownership-to-be; the deferred initialize rewrite must fingerprint
				// against this before writing (competitor-changed empty file refuses).
				this.anchorHashState = createHash("sha256");
				this.contentAnchor = this.anchorHashState.copy().digest("hex");
				return;
			}

			this._loadEntries(entries, undefined, raw, rawHashState);
			this.flushed = true;
		} else {
			const explicitPath = this.sessionFile;
			this.newSession();
			this.sessionFile = explicitPath; // preserve explicit path from --session flag
		}
	}

	newSession(options?: NewSessionOptions): string | undefined {
		this.#refuseIfGated();
		this.#refuseIfPublishActive("newSession");
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		this.sessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: options?.parentSession,
		};
		this.fileEntries = [header];
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.flushed = false;
		// Fresh session identity: a previous file's write failure does not
		// carry over (recovery for first-flush failures with no resync target).
		this.transcriptWriteFailed = false;
		this.startupMetadataBuffer = [];
		this.truncateRepairPublishRefused = false;
		this.deferredStartupRepair = { trailingNewline: false, migrationRewrite: false, initializeEmptyFile: false };
		this.#resetResidentState();
		this.#bumpGeneration();

		if (this.persist) {
			const fileTimestamp = timestamp.replace(/[:.]/g, "-");
			this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
		}
		return this.sessionFile;
	}

	/** Clear every resident-eviction structure (used by newSession before a fresh header is installed). */
	#resetResidentState(): void {
		this.metadataById.clear();
		this.droppedIds.clear();
		this.contentAnchor = null;
		this.anchorHashState = null;
		this.residentSettings = undefined;
		this.toolStateSummary = undefined;
		this.codemodeSnapshot = undefined;
		this.usageAggregates = {
			userMessages: 0,
			assistantMessages: 0,
			toolResults: 0,
			totalMessages: 0,
			toolCalls: 0,
			usageTotals: createUsageTotals(),
			latestCacheHitRate: undefined,
		};
	}

	/** Central generation bump; suppressed inside composite mutations (branchWithSummary). */
	#generationSuppressDepth = 0;

	#bumpGeneration(): void {
		if (this.#generationSuppressDepth === 0) this.generation++;
	}

	private _loadEntries(
		entries: FileEntry[],
		options?: NewSessionOptions,
		rawText?: string,
		rawHashState?: Hash,
	): void {
		this.#refuseIfPublishActive("loadEntries");
		const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;

		if (header) {
			this.fileEntries = entries;
			this.sessionId = header.id;

			if (migrateToCurrentVersion(this.fileEntries)) {
				// Deferred: the transcript is rewritten only when the session access
				// guard outcome allows writes (see applyDeferredStartupRepairs).
				this.deferredStartupRepair.migrationRewrite = true;
			}
		} else {
			this.#generationSuppressDepth++;
			try {
				this.newSession(options);
			} finally {
				this.#generationSuppressDepth--;
			}
			this.fileEntries = this.fileEntries.concat(entries);
		}

		this._buildIndex();
		// Anchor from the SAME buffer the entries were parsed from when the
		// loader carried one; a second read could pair revision-A entries
		// with a revision-B anchor if a writer intervened between reads.
		if (rawText !== undefined) {
			this.#resetAnchorFromBytes(rawText);
		} else if (rawHashState) {
			this.anchorHashState = rawHashState;
			this.contentAnchor = rawHashState.copy().digest("hex");
		} else {
			this.#establishAnchorFromDisk();
		}
		this.residentSettings = this.#computeSettingsFromResidentPath();
		this.#bumpGeneration();
	}

	/**
	 * Establish the content-hash anchor from the exact disk bytes backing the
	 * just-loaded resident state. This is the resync-grade load point: the
	 * anchor is never re-derived from an unguarded later read.
	 */
	#establishAnchorFromDisk(): void {
		if (!this.persist || !this.sessionFile || !existsSync(this.sessionFile)) {
			this.contentAnchor = null;
			this.anchorHashState = null;
			return;
		}
		try {
			const bytes = readFileSync(this.sessionFile);
			this.anchorHashState = createHash("sha256").update(bytes);
			this.contentAnchor = this.anchorHashState.copy().digest("hex");
		} catch {
			this.contentAnchor = null;
			this.anchorHashState = null;
		}
	}

	/** Reset the anchor from bytes this manager just wrote in full. */
	#resetAnchorFromBytes(bytesJs: string): void {
		this.anchorHashState = createHash("sha256").update(bytesJs, "utf8");
		this.contentAnchor = this.anchorHashState.copy().digest("hex");
	}

	/** Fold appended bytes into the anchor; invalidate (fail-closed) when the anchor base is unknown. */
	#appendToAnchor(bytesJs: string): void {
		if (!this.anchorHashState) return;
		this.anchorHashState.update(bytesJs, "utf8");
		this.contentAnchor = this.anchorHashState.copy().digest("hex");
	}

	/** Invalidate the anchor after a partial/failed write so later gates fail closed until resync. */
	/** Mark the transcript write-failed (used at every write-failure site). */
	#markTranscriptWriteFailed(): void {
		this.transcriptWriteFailed = true;
		this.#invalidateAnchor();
	}

	#invalidateAnchor(): void {
		this.contentAnchor = null;
		this.anchorHashState = null;
	}

	private _buildIndex(): void {
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.metadataById.clear();
		this.droppedIds.clear();
		this.toolStateSummary = undefined;
		this.codemodeSnapshot = undefined;
		this.usageAggregates = {
			userMessages: 0,
			assistantMessages: 0,
			toolResults: 0,
			totalMessages: 0,
			toolCalls: 0,
			usageTotals: createUsageTotals(),
			latestCacheHitRate: undefined,
		};
		this.leafId = null;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			this.byId.set(entry.id, entry);
			this.metadataById.set(entry.id, metadataOf(entry));
			addEntryToUsageAggregates(this.usageAggregates, entry);
			this.leafId = entry.id;
			if (entry.type === "label") {
				if (entry.label) {
					this.labelsById.set(entry.targetId, entry.label);
					this.labelTimestampsById.set(entry.targetId, entry.timestamp);
				} else {
					this.labelsById.delete(entry.targetId);
					this.labelTimestampsById.delete(entry.targetId);
				}
			}
		}
	}

	private _rewriteFile(): void {
		this.#refuseIfGated();
		this.#refuseIfGuardLost();
		this.#refuseIfPublishActive("rewrite");
		// Hard lock (R1): a full-file rewrite serializes resident entries only.
		// When payloads are dropped that would silently truncate history on
		// disk, so refuse typed before any open/truncate. Callers that truly
		// need a rewrite must pre-acquire ownership and resync full first.
		if (!this.isFullyResident()) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"full transcript rewrite refused while history payloads are evicted; resync full residency under exclusive ownership first",
			);
		}
		// A1: when the exclusive repair publish was refused, the sync rewrite
		// must not fall back to truncating under a merely shared guard.
		if (this.transcriptWriteFailed) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"transcript write previously failed; resync required before any rewrite",
			);
		}
		if (
			this.truncateRepairPublishRefused &&
			(this.deferredStartupRepair.initializeEmptyFile || this.deferredStartupRepair.migrationRewrite)
		) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"exclusive repair publish was refused; sync rewrite fallback blocked until a guarded publish succeeds",
			);
		}
		if (!this.persist || !this.sessionFile) return;
		// Fingerprint gate before any truncate (R15): when an anchor is
		// known, the bytes on disk must still be the anchored revision.
		// A competitor write completed before this rewrite is refused typed
		// here instead of being silently truncated over. (Exclusive fencing
		// during the write itself is provided by AgentSession's guard flows;
		// direct-manager writes get this gate as the sync-caller fence.)
		if (existsSync(this.sessionFile)) {
			if (this.contentAnchor === null) {
				// Unknown anchor (e.g. invalidated by an earlier partial write):
				// a retry must not truncate whatever non-empty revision is on
				// disk now. Resync under guard first to re-establish the anchor.
				// An empty file has no revision to protect, so it may proceed.
				if (statSync(this.sessionFile).size > 0) {
					throw new SessionResidentRefusalError(
						"rewriteRequiresOwnership",
						"content anchor unknown; refusing full rewrite until resync re-establishes the anchored revision",
					);
				}
			} else {
				// Known anchor: fingerprint must match at ANY size — a competitor
				// truncating the transcript to empty is still a revision change.
				const currentHash = createHash("sha256").update(readFileSync(this.sessionFile)).digest("hex");
				if (currentHash !== this.contentAnchor) {
					throw new SessionResidentRefusalError(
						"rewriteRequiresOwnership",
						"transcript changed since the manager content anchor; refusing full rewrite over a newer revision",
					);
				}
			}
		}
		const lines: string[] = [];
		for (const entry of this.fileEntries) lines.push(`${JSON.stringify(entry)}\n`);
		let fd: number | undefined;
		let writeFailure: unknown;
		try {
			fd = openSync(this.sessionFile, "w");
			for (const line of lines) {
				writeFileSync(fd, line);
			}
		} catch (error) {
			writeFailure = error;
		}
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch (error) {
				// Close failure after bytes landed is still a write failure:
				// disk may differ from RAM in ways a retry must not append onto.
				writeFailure ??= error;
			}
		}
		if (writeFailure !== undefined) {
			this.#markTranscriptWriteFailed();
			throw writeFailure;
		}
		this.#resetAnchorFromBytes(lines.join(""));
		// The rewrite serialized all of fileEntries, buffered ones included.
		this.startupMetadataBuffer = [];
		// A full rewrite always ends with a trailing newline, which subsumes any
		// pending newline repair. Keeping the flag pending here would fold a
		// leading "\n" into the next append and produce a blank line that the
		// strict transcript parser refuses (Fix A2).
		this.deferredStartupRepair.trailingNewline = false;
	}

	isPersisted(): boolean {
		return this.persist;
	}

	getCwd(): string {
		return this.cwd;
	}

	getSessionDir(): string {
		return this.sessionDir;
	}

	usesDefaultSessionDir(): boolean {
		return pathsEqual(this.sessionDir, getDefaultSessionDirPath(this.cwd));
	}

	getSessionId(): string {
		return this.sessionId;
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	/**
	 * A new session file is created only once the session contains a user or assistant message.
	 * Setup entries alone (model, thinking level, system prompt) stay in memory so opening and
	 * closing pi without chatting leaves no file behind. Starting at the user message (not the
	 * first assistant reply) keeps the prompt on disk if the first turn never completes (#10000).
	 */
	private _hasConversation(): boolean {
		return this.fileEntries.some(
			(e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"),
		);
	}

	_persist(entry: SessionEntry): void {
		this.#refuseIfGated();
		this.#refuseIfGuardLost();
		// Publish gate first: even the no-op shapes refuse typed while a
		// guarded publish is active (uniform contract for every boundary).
		this.#refuseIfPublishActive("persist");
		if (!this.persist || !this.sessionFile) return;
		// Write-boundary invariant (W6-2): the write-failed latch is enforced
		// here too, not only at _appendEntry callers.
		if (this.transcriptWriteFailed) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"transcript write previously failed; resync required before further writes",
			);
		}

		// Startup-buffer ordering lock (C5/V5 Cách 2): while buffered startup
		// metadata is pending, unguarded non-metadata appends refuse typed.
		// There is deliberately NO direct replay append path (scan-append
		// under a shared guard raced competitors and reset the anchor from
		// unadopted bytes): buffered entries reach disk only via whole-tree
		// publishes that serialize fileEntries (migration rewrite, guarded
		// truncate publish, first flush). Guarded single-line appends are
		// locked at the fold site below for the same reason.
		const isStartupMetadata = entry.type === "model_change" || entry.type === "thinking_level_change";
		if (this.startupMetadataBuffer.length > 0 && this.ownership !== "guarded" && !isStartupMetadata) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"startup metadata pending publish; appends are locked until a whole-tree publish lands them",
			);
		}
		// Buffer startup metadata instead of throwing when startup repairs are
		// pending without guarded ownership: ids/parentIds/order are already
		// fixed in the RAM tree; disk lines replay after guard acquisition.
		// While a buffer is pending, ALL unguarded metadata buffers too
		// (even if repair flags already cleared): appending it directly
		// would overtake the buffered prefix on disk.
		if (
			isStartupMetadata &&
			this.ownership !== "guarded" &&
			(this.startupMetadataBuffer.length > 0 ||
				this.deferredStartupRepair.migrationRewrite ||
				this.deferredStartupRepair.trailingNewline ||
				this.deferredStartupRepair.initializeEmptyFile)
		) {
			this.startupMetadataBuffer.push(entry);
			return;
		}

		if (!this.flushed) {
			if (!this._hasConversation()) return;
			if (this.deferredStartupRepair.initializeEmptyFile) {
				if (this.ownership !== "guarded") {
					throw new SessionResidentRefusalError(
						"rewriteRequiresOwnership",
						"empty-file initialization refused without guarded ownership; degraded session stays read-only for writes",
					);
				}
				this._rewriteFile();
				this.deferredStartupRepair.initializeEmptyFile = false;
				this.flushed = true;
				return;
			}
			const firstFlushLines = this.fileEntries.map((e) => `${JSON.stringify(e)}\n`);
			let fd: number | undefined;
			let writeFailure: unknown;
			try {
				fd = openSync(this.sessionFile, "wx");
				for (const line of firstFlushLines) {
					writeFileSync(fd, line);
				}
			} catch (error) {
				writeFailure = error;
			}
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch (error) {
					writeFailure ??= error;
				}
			}
			if (writeFailure !== undefined) {
				this.#markTranscriptWriteFailed();
				throw writeFailure;
			}
			this.#resetAnchorFromBytes(firstFlushLines.join(""));
			this.deferredStartupRepair.trailingNewline = false;
			this.deferredStartupRepair.migrationRewrite = false;
			// First flush serialized all of fileEntries, buffered ones included.
			this.startupMetadataBuffer = [];
			this.flushed = true;
		} else {
			// A deferred startup migration means the in-memory tree is newer than
			// the on-disk bytes: persist the full migrated tree. The rewrite already
			// includes `entry` (the tree was updated before persist) and always ends
			// with a trailing newline, so nothing else may be appended — folding a
			// prefix here would duplicate the entry or create a blank line the
			// strict transcript parser refuses (Fix A2).
			if (this.deferredStartupRepair.migrationRewrite) {
				if (this.ownership !== "guarded") {
					throw new SessionResidentRefusalError(
						"rewriteRequiresOwnership",
						"migration rewrite refused without guarded ownership; degraded session stays read-only for writes",
					);
				}
				this._rewriteFile();
				this.deferredStartupRepair.migrationRewrite = false;
				return;
			}
			// A pending newline repair without a migration: fold the newline into
			// the first append chunk so the transcript never ends mid-line.
			// Folding mutates the anchored revision, so it also requires guarded
			// ownership (degraded classification); pure appends stay allowed.
			if (this.deferredStartupRepair.trailingNewline && this.ownership !== "guarded") {
				throw new SessionResidentRefusalError(
					"rewriteRequiresOwnership",
					"newline repair fold refused without guarded ownership; degraded session stays read-only for writes",
				);
			}
			if (this.startupMetadataBuffer.length > 0) {
				// Single-line appends cannot overtake buffered startup metadata:
				// only whole-tree publish branches above may proceed (they
				// serialize buffered entries in tree order and clear the buffer).
				throw new SessionResidentRefusalError(
					"rewriteRequiresOwnership",
					"startup metadata pending publish; single-line appends are locked until a whole-tree publish lands them",
				);
			}
			const newlinePrefix = this.deferredStartupRepair.trailingNewline ? "\n" : "";
			const chunk = `${newlinePrefix}${JSON.stringify(entry)}\n`;
			try {
				appendFileSync(this.sessionFile, chunk);
			} catch (error) {
				// Flag stays set and the anchor is invalidated: a retry must
				// fail closed (resync) rather than glue JSON onto the old
				// unterminated line or fold the newline twice.
				this.#markTranscriptWriteFailed();
				throw error;
			}
			// Clear only after the append landed (V4-4, symmetric with replay).
			this.deferredStartupRepair.trailingNewline = false;
			this.#appendToAnchor(chunk);
		}
	}

	/**
	 * Central mutation point for appends. RAM structures (metadata index,
	 * aggregates, resident settings, codemode snapshot) and the generation
	 * counter advance exactly once, only after persist succeeds; a failed
	 * persist rolls the entry back out and leaves generation untouched.
	 * Composite mutations pass `{ bumpGeneration: false }` and bump once at
	 * their own commit point (branchWithSummary).
	 */
	private _appendEntry(entry: SessionEntry, options?: { bumpGeneration?: boolean }): void {
		this.#refuseIfGated();
		this.#refuseIfGuardLost();
		// V5-1: a failed transcript write blocks every later write until a
		// full strict resync adopts the disk revision — appending onto a
		// possibly torn tail would compound the corruption.
		if (this.transcriptWriteFailed) {
			throw new SessionResidentRefusalError(
				"rewriteRequiresOwnership",
				"transcript write previously failed; resync required before further writes",
			);
		}
		this.#refuseIfPublishActive("append");
		const previousLeafId = this.leafId;
		this.fileEntries.push(entry);
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
		try {
			this._persist(entry);
		} catch (error) {
			// Keep memory in line with the file: an entry that was not written must not become the
			// parent of later entries, or the file would hold entries pointing to a missing parent.
			this.fileEntries.pop();
			this.byId.delete(entry.id);
			this.leafId = previousLeafId;
			throw error;
		}
		this.metadataById.set(entry.id, metadataOf(entry));
		addEntryToUsageAggregates(this.usageAggregates, entry);
		this.#applyEntryToResidentSettings(entry);
		if (options?.bumpGeneration !== false) this.#bumpGeneration();
		if (entry.type === "message" && entry.message.role === "system") {
			// System messages feed the tool-state summary; invalidate rather than
			// guess an incremental update. Rebuilt lazily on next read.
			this.toolStateSummary = undefined;
		}
		this.#applyCodemodeEntry(entry);
	}

	/** Collision-checked id generation against resident payloads AND dropped metadata. */
	#generateId(): string {
		return generateId({
			has: (id: string) => this.byId.has(id) || this.metadataById.has(id),
		});
	}

	#applyEntryToResidentSettings(entry: SessionEntry): void {
		if (!this.residentSettings) return;
		if (entry.type === "thinking_level_change") {
			this.residentSettings.thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			this.residentSettings.model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			this.residentSettings.model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}

	/** Fold a codemode-store custom entry into the resident snapshot when one is valid for this branch. */
	#applyCodemodeEntry(entry: SessionEntry): void {
		if (!this.codemodeSnapshot) return;
		if (entry.type !== "custom" || entry.customType !== "codemode-store") return;
		const data = entry.data as { set?: unknown; delete?: unknown } | undefined;
		if (!data || typeof data !== "object") return;
		const deleted = Array.isArray(data.delete) ? data.delete.filter((k): k is string => typeof k === "string") : [];
		for (const key of deleted) this.codemodeSnapshot.store.delete(key);
		if (data.set && typeof data.set === "object" && !Array.isArray(data.set)) {
			for (const [key, value] of Object.entries(data.set as Record<string, unknown>)) {
				this.codemodeSnapshot.store.set(key, value);
			}
		}
		this.codemodeSnapshot.generation = this.generation;
		this.codemodeSnapshot.leafId = this.leafId;
	}

	/** Append a message as child of current leaf, then advance leaf. Returns entry id.
	 * Does not allow writing CompactionSummaryMessage and BranchSummaryMessage directly.
	 * Reason: we want these to be top-level entries in the session, not message session entries,
	 * so it is easier to find them.
	 * These need to be appended via appendCompaction() and appendBranchSummary() methods.
	 */
	appendMessage(message: Message | CustomMessage | BashExecutionMessage): string {
		const role = message.role;
		let persistedMessage: Message | CustomMessage | BashExecutionMessage;
		if (role === "custom") {
			const timestamp = (message as CustomMessage).timestamp;
			if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
				throw new TypeError("Custom message timestamp must be a finite number");
			}
			persistedMessage = { role: "custom", ...snapshotCustomMessage(message), timestamp };
		} else {
			persistedMessage = { ...message, role } as Message | BashExecutionMessage;
		}
		const entry: SessionMessageEntry = {
			type: "message",
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			message: persistedMessage,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			thinkingLevel,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a model change as child of current leaf, then advance leaf. Returns entry id. */
	appendModelChange(provider: string, modelId: string): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			provider,
			modelId,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append model-attributed usage that does not participate in LLM context. Returns the appended entry. */
	appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string): UsageEntry {
		const entry: UsageEntry = {
			type: "usage",
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			kind,
			provider,
			model,
			usage,
			...(note ? { note } : {}),
		};
		this._appendEntry(entry);
		return entry;
	}

	/** Append a compaction summary as child of current leaf, then advance leaf. Returns entry id. */
	appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		const timestamp = new Date().toISOString();
		const messages = this.buildSessionProjection().messages;
		const systemMessage = getCurrentSystemMessage(messages);
		// Compaction checkpoint (SPEC-2026-11-06 r6 C1): the replayed system message
		// carries only the current prompt/tools, and buildContextEntries() drops older
		// system entries from the kept range, so without these two fields the resumed
		// session would lose the recorded selection intent and every `toolsRemoved`
		// evidence — an empty selection could then degrade to `legacy_unknown`, merge
		// current defaults, and resurrect deliberately removed tools.
		const snapshot = getLatestToolSelectionSnapshot(messages);
		const currentToolNames = new Set((systemMessage?.toolsAdded ?? []).map((tool) => tool.name));
		const removedTools = new Map<string, ToolReference>();
		for (const message of messages) {
			if (message.role !== "system") continue;
			for (const tool of message.toolsRemoved ?? []) removedTools.set(tool.name, tool);
		}
		const checkpointRemoved = [...removedTools.values()].filter((tool) => !currentToolNames.has(tool.name));
		const checkpointSystemMessage: SystemMessage | undefined = systemMessage
			? {
					...systemMessage,
					...(snapshot ? { toolSelectionSnapshot: snapshot } : {}),
					...(checkpointRemoved.length > 0 ? { toolsRemoved: checkpointRemoved } : {}),
				}
			: snapshot || checkpointRemoved.length > 0
				? {
						role: "system",
						content: "",
						...(snapshot ? { toolSelectionSnapshot: snapshot } : {}),
						...(checkpointRemoved.length > 0 ? { toolsRemoved: checkpointRemoved } : {}),
						timestamp: new Date(timestamp).getTime(),
					}
				: undefined;
		const id = this.#generateId();
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id,
			parentId: this.leafId,
			timestamp,
			summary,
			firstKeptEntryId: firstKeptEntryId ?? id,
			tokensBefore,
			details,
			usage,
			fromHook,
			...(checkpointSystemMessage
				? { systemMessage: { ...checkpointSystemMessage, timestamp: new Date(timestamp).getTime() } }
				: {}),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a custom entry (for extensions) as child of current leaf, then advance leaf. Returns entry id. */
	appendCustomEntry(customType: string, data?: unknown): string {
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data,
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a session info entry (e.g., display name). Returns entry id. */
	appendSessionInfo(name: string): string {
		const sanitizedName = name.replace(/[\r\n]+/g, " ").trim();
		const entry: SessionInfoEntry = {
			type: "session_info",
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			name: sanitizedName,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Get the current session name from the latest session_info entry, if any. */
	getSessionName(): string | undefined {
		// Walk entries in reverse to find the latest session_info entry.
		// Empty names explicitly clear the session title. Reads fileEntries directly: the footer
		// calls this on every frame, and getEntries() copies the whole session.
		for (let i = this.fileEntries.length - 1; i >= 0; i--) {
			const entry = this.fileEntries[i];
			if (entry.type === "session_info") {
				return entry.name?.trim() || undefined;
			}
		}
		return undefined;
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Extension identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @returns Entry id
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
	): string {
		const snapshot = snapshotCustomMessage<T>({ customType, content, display, details });
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			...snapshot,
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a branch-local edit to an earlier model-visible entry. */
	appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): string {
		let target = this.byId.get(targetId);
		if (!target && this.droppedIds.has(targetId)) {
			// Evicted target: validate branch membership + payload shape on the
			// anchor-checked full snapshot, then append against the resident leaf.
			this.#assertFullAccessAllowed();
			const stage = this.#readFullSnapshot();
			target = stage.byId.get(targetId);
			if (!target) throw new Error(`Entry ${targetId} not found`);
			const snapshotPathIds = new Set<string>();
			let cursor: string | null = this.leafId;
			while (cursor) {
				snapshotPathIds.add(cursor);
				cursor = stage.byId.get(cursor)?.parentId ?? null;
			}
			if (!snapshotPathIds.has(targetId)) {
				throw new Error(`Entry ${targetId} is not on the active branch`);
			}
		} else {
			if (!target) throw new Error(`Entry ${targetId} not found`);
			if (!this.getBranch().some((entry) => entry.id === targetId)) {
				throw new Error(`Entry ${targetId} is not on the active branch`);
			}
		}
		const editable =
			target.type === "custom_message" ||
			(target.type === "message" &&
				(target.message.role === "user" ||
					target.message.role === "assistant" ||
					target.message.role === "toolResult"));
		if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`);

		let normalizedReplacement: ContextEditEntry["replacement"];
		if (replacement === null) {
			normalizedReplacement = null;
		} else {
			if (!isPlainObject(replacement) || !Object.hasOwn(replacement, "content")) {
				throw new TypeError("Context edit replacement must be null or contain content");
			}
			const rawContent = replacement.content;
			if (typeof rawContent !== "string" && !Array.isArray(rawContent)) {
				throw new TypeError("Context edit replacement content must be a string or array");
			}
			let contentSnapshot: unknown;
			try {
				const serialized = JSON.stringify(rawContent);
				if (serialized === undefined) throw new TypeError("content did not serialize");
				contentSnapshot = JSON.parse(serialized);
			} catch {
				throw new TypeError("Context edit replacement content must be JSON-serializable");
			}

			const customTarget = target.type === "custom_message";
			const validContent = customTarget
				? isCustomMessageContent(contentSnapshot)
				: isMessageContent(contentSnapshot);
			if (!validContent) {
				throw new TypeError(
					customTarget
						? "Custom context edit content must be a string or text/image block array"
						: "Context edit replacement content must be a string or valid content-block array",
				);
			}

			const targetRole = target.type === "message" ? target.message.role : "custom";
			const content =
				(targetRole === "assistant" || targetRole === "toolResult") && typeof contentSnapshot === "string"
					? [{ type: "text" as const, text: contentSnapshot }]
					: (contentSnapshot as ContextEditableContent);
			normalizedReplacement = { content };
		}

		const entry: ContextEditEntry = {
			type: "context_edit",
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			replacement: normalizedReplacement,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	// =========================================================================
	// Tree Traversal
	// =========================================================================

	getLeafId(): string | null {
		return this.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		this.#assertFullAccessAllowed();
		const resident = this.leafId ? this.byId.get(this.leafId) : undefined;
		if (resident || this.isFullyResident() || !this.leafId) return resident;
		return this.#readFullSnapshot().byId.get(this.leafId);
	}

	getEntry(id: string): SessionEntry | undefined {
		this.#assertFullAccessAllowed();
		const resident = this.byId.get(id);
		if (resident) return resident;
		if (this.isFullyResident()) return undefined;
		return this.#readFullSnapshot().byId.get(id);
	}

	/**
	 * Get all direct children of an entry.
	 */
	getChildren(parentId: string): SessionEntry[] {
		this.#assertFullAccessAllowed();
		if (this.isFullyResident()) {
			const children: SessionEntry[] = [];
			for (const entry of this.byId.values()) {
				if (entry.parentId === parentId) children.push(entry);
			}
			return children;
		}
		const childIds: string[] = [];
		let anyDropped = false;
		for (const descriptor of this.metadataById.values()) {
			if (descriptor.parentId === parentId) {
				childIds.push(descriptor.id);
				if (this.droppedIds.has(descriptor.id)) anyDropped = true;
			}
		}
		if (!anyDropped) {
			return childIds.flatMap((id) => {
				const entry = this.byId.get(id);
				return entry ? [entry] : [];
			});
		}
		this.#assertFullAccessAllowed();
		const stage = this.#readFullSnapshot();
		return childIds.flatMap((id) => {
			const entry = stage.byId.get(id);
			return entry ? [entry] : [];
		});
	}

	/**
	 * Get the label for an entry, if any.
	 */
	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	/**
	 * Install or clear an in-process write gate. Set synchronously before any
	 * await/native guard acquisition so persistence and all append paths fail
	 * closed throughout the mutation transaction.
	 */
	setWriteGate(gate: (() => string | SessionWriteGateRefusal | undefined) | undefined): void {
		this.writeGate = gate;
	}

	/** Check whether the current write gate refuses new mutations. */
	checkWriteGate(): string | SessionWriteGateRefusal | undefined {
		return this.writeGate?.();
	}

	#refuseIfGated(): void {
		const reason = this.writeGate?.();
		if (typeof reason === "string") throw new SessionWriteGatedError(reason);
		if (reason !== undefined) throw new SessionWriteGatedError(reason.message, reason.code);
	}

	/** Strictly parse candidate bytes and build staged indices without side effects. */
	stageReload(raw: string): StagedSessionReload {
		const { header, entries } = parseSessionTranscriptStrict(raw);
		if ((header.version ?? 1) !== CURRENT_SESSION_VERSION) {
			throw new SessionTranscriptParseError(
				`in-place reload requires a v${CURRENT_SESSION_VERSION} transcript; legacy versions must be migrated before runtime start`,
			);
		}
		return buildStagedReload(header, entries, raw);
	}

	/**
	 * Commit a staged session synchronously, restoring a full snapshot if any
	 * assignment fails. The session file path and persisted identity stay put.
	 */
	commitStagedReload(stage: StagedSessionReload): void {
		this.#refuseIfPublishActive("staged commit");
		const snapshotEntries = this.fileEntries;
		const snapshotById = this.byId;
		const snapshotLabels = this.labelsById;
		const snapshotLabelTimestamps = this.labelTimestampsById;
		const snapshotLeafId = this.leafId;
		const snapshotSessionId = this.sessionId;
		const snapshotFlushed = this.flushed;
		const snapshotMetadata = this.metadataById;
		const snapshotDropped = this.droppedIds;
		const snapshotGeneration = this.generation;
		const snapshotAnchor = this.contentAnchor;
		const snapshotAnchorState = this.anchorHashState?.copy();
		const snapshotSettings = this.residentSettings;
		const snapshotToolSummary = this.toolStateSummary;
		const snapshotCodemode = this.codemodeSnapshot;
		const snapshotAggregates = this.usageAggregates;
		const snapshotWriteFailed = this.transcriptWriteFailed;
		try {
			this.#assertBufferedMetadataAdoptable(stage.byId);
			this.fileEntries = stage.entries;
			this.byId = stage.byId;
			this.labelsById = stage.labelsById;
			this.labelTimestampsById = stage.labelTimestampsById;
			this.leafId = stage.leafId;
			this.sessionId = stage.sessionId;
			this.flushed = true;
			// Derived resident indexes rebuild from the full committed stage;
			// the caller may re-evict afterwards (second trigger).
			this.metadataById = new Map();
			this.droppedIds = new Set();
			this.toolStateSummary = undefined;
			this.codemodeSnapshot = undefined;
			this.usageAggregates = {
				userMessages: 0,
				assistantMessages: 0,
				toolResults: 0,
				totalMessages: 0,
				toolCalls: 0,
				usageTotals: createUsageTotals(),
				latestCacheHitRate: undefined,
			};
			for (const entry of stage.entries) {
				if (entry.type === "session") continue;
				this.metadataById.set(entry.id, metadataOf(entry));
				addEntryToUsageAggregates(this.usageAggregates, entry);
			}
			// Buffered startup metadata survives staged adoption: re-chain
			// entries the committed disk revision does not yet carry.
			this.#reappendBufferedStartupMetadata();
			this.residentSettings = this.#computeSettingsFromResidentPath();
			if (stage.raw) {
				this.#resetAnchorFromBytes(stage.raw);
				// Verified external transcript adopted: write-failure state clears.
				this.transcriptWriteFailed = false;
			} else {
				this.#markTranscriptWriteFailed();
			}
			this.#bumpGeneration();
			// The committed bytes come from an external verified transcript at the
			// current version; any pending startup repairs are already superseded.
			this.deferredStartupRepair.trailingNewline = false;
			this.deferredStartupRepair.migrationRewrite = false;
			this.deferredStartupRepair.initializeEmptyFile = false;
		} catch (error) {
			this.fileEntries = snapshotEntries;
			this.byId = snapshotById;
			this.labelsById = snapshotLabels;
			this.labelTimestampsById = snapshotLabelTimestamps;
			this.leafId = snapshotLeafId;
			this.sessionId = snapshotSessionId;
			this.flushed = snapshotFlushed;
			this.metadataById = snapshotMetadata;
			this.droppedIds = snapshotDropped;
			this.generation = snapshotGeneration;
			this.contentAnchor = snapshotAnchor;
			this.anchorHashState = snapshotAnchorState ?? null;
			this.residentSettings = snapshotSettings;
			this.toolStateSummary = snapshotToolSummary;
			this.codemodeSnapshot = snapshotCodemode;
			this.usageAggregates = snapshotAggregates;
			this.transcriptWriteFailed = snapshotWriteFailed;
			throw error;
		}
	}

	// =========================================================================
	// Resident eviction (SPEC-2026-12-15 P1)
	// =========================================================================

	/** Current manager-state generation; +1 per successful public mutation. */
	getGeneration(): number {
		return this.generation;
	}

	/** True when no entry payload has been dropped (full history resident). */
	isFullyResident(): boolean {
		return this.droppedIds.size === 0;
	}

	/** Ids of entries whose payload was evicted (their metadata stays in the index). */
	getDroppedEntryIds(): string[] {
		return [...this.droppedIds];
	}

	/** Resident-only entry lookup: never rehydrates; undefined for dropped or unknown ids. */
	getResidentEntry(id: string): SessionEntry | undefined {
		return this.byId.get(id);
	}

	/** Independent content-hash anchor of the transcript bytes (sha256 hex), or null when unknown/invalidated. */
	getContentAnchor(): string | null {
		return this.contentAnchor;
	}

	/**
	 * Re-hash the transcript on disk and compare with the anchor. Used at
	 * guard-acquire time to detect a writer that changed the file between
	 * load and guard acquisition; a mismatch triggers resync-adopt instead
	 * of pairing stale resident entries with eviction eligibility.
	 */
	verifyAnchorAgainstDisk(): boolean {
		// Unknown anchor is never "verified": callers must resync (fail-closed).
		if (this.contentAnchor === null) return false;
		if (!this.persist || !this.sessionFile || !existsSync(this.sessionFile)) return false;
		try {
			return createHash("sha256").update(readFileSync(this.sessionFile)).digest("hex") === this.contentAnchor;
		} catch {
			return false;
		}
	}

	/**
	 * Capture an anchor-checked full snapshot stage (detached parsed entries
	 * + raw). Reload pinning calls this BEFORE the exclusive upgrade so the
	 * rollback stage is the pre-replace state, never candidate bytes read
	 * back through a plain handle under the exclusive lock.
	 */
	captureFullSnapshotStage(): StagedSessionReload {
		return this.#readFullSnapshot();
	}

	/** Whether any entry (resident or dropped) exists in the metadata index. */
	hasEntryMetadata(id: string): boolean {
		return this.metadataById.has(id);
	}

	/** Whether the manager is in the post-eviction guard-lost fail-closed state. */
	isGuardLost(): boolean {
		return this.ownership === "guardLost";
	}

	/**
	 * Report guard ownership outcome from AgentSession. `guarded=true` never
	 * clears a guard-lost state by itself; resync is the only way back.
	 */
	setSessionOwnershipGuarded(guarded: boolean): void {
		if (this.ownership === "guardLost") return;
		this.ownership = guarded ? "guarded" : "unguarded";
	}

	/**
	 * Note OS guard loss. After eviction this is the fail-closed `guardLost`
	 * state; before any eviction it degrades to plain unguarded (baseline
	 * append-pure semantics), matching the degraded-startup classification.
	 */
	noteGuardLost(): void {
		this.ownership = this.isFullyResident() ? "unguarded" : "guardLost";
	}

	#refuseIfGuardLost(): void {
		if (this.ownership === "guardLost") {
			throw new SessionResidentRefusalError(
				"guardLost",
				"session OS guard was lost after eviction; writes are refused until guard reacquire + resync",
			);
		}
	}

	#assertFullAccessAllowed(): void {
		this.#refuseIfGuardLost();
	}

	/** Full-history usage aggregates (copy; safe to read on hot paths). */
	getUsageAggregates(): SessionUsageAggregates {
		return {
			userMessages: this.usageAggregates.userMessages,
			assistantMessages: this.usageAggregates.assistantMessages,
			toolResults: this.usageAggregates.toolResults,
			totalMessages: this.usageAggregates.totalMessages,
			toolCalls: this.usageAggregates.toolCalls,
			usageTotals: { ...this.usageAggregates.usageTotals },
			latestCacheHitRate: this.usageAggregates.latestCacheHitRate,
		};
	}

	/** Settings resolved from the full active path; valid across eviction. */
	getResidentSettings(): { thinkingLevel: string; model: { provider: string; modelId: string } | null } | undefined {
		if (!this.residentSettings) {
			if (!this.isFullyResident()) return undefined;
			this.residentSettings = this.#computeSettingsFromResidentPath();
		}
		return this.residentSettings.model
			? { thinkingLevel: this.residentSettings.thinkingLevel, model: { ...this.residentSettings.model } }
			: { thinkingLevel: this.residentSettings.thinkingLevel, model: null };
	}

	#computeSettingsFromResidentPath(): { thinkingLevel: string; model: { provider: string; modelId: string } | null } {
		const payloads: SessionEntry[] = [];
		for (const id of this.#activePathIds() ?? []) {
			const entry = this.byId.get(id);
			if (entry) payloads.push(entry);
		}
		return getSessionContextSettings(payloads);
	}

	/**
	 * Ordered active-path ids from metadata (root→leaf), or undefined when the
	 * chain cannot be verified (missing metadata or a cycle). Never uses the
	 * sparse resident array in free functions.
	 */
	#activePathIds(fromId?: string): string[] | undefined {
		const startId = fromId ?? this.leafId;
		if (!startId) return [];
		const path: string[] = [];
		const seen = new Set<string>();
		let currentId: string | null = startId;
		while (currentId) {
			if (seen.has(currentId)) return undefined;
			seen.add(currentId);
			const descriptor = this.metadataById.get(currentId);
			if (!descriptor) return undefined;
			path.push(currentId);
			currentId = descriptor.parentId;
		}
		path.reverse();
		return path;
	}

	/** Resident payloads on the active path, in path order (dropped payloads skipped). Internal hot-path API. */
	getResidentBranch(fromId?: string): SessionEntry[] {
		const ids = this.#activePathIds(fromId);
		if (!ids) return [];
		const branch: SessionEntry[] = [];
		for (const id of ids) {
			const entry = this.byId.get(id);
			if (entry) branch.push(entry);
		}
		return branch;
	}

	/**
	 * Read + strict-parse the full transcript and verify its bytes hash against
	 * the independent anchor. A same-handle read alone is never treated as a
	 * revision proof. Throws typed refusals; never repairs or writes the file.
	 */
	#readFullSnapshot(): StagedSessionReload {
		if (!this.persist || !this.sessionFile) {
			throw new SessionResidentRefusalError("anchorMismatch", "no persisted transcript to rehydrate from");
		}
		const generationAtRead = this.generation;
		const bytes = readFileSync(this.sessionFile);
		const hash = createHash("sha256").update(bytes).digest("hex");
		if (this.contentAnchor === null || hash !== this.contentAnchor) {
			throw new SessionResidentRefusalError(
				"anchorMismatch",
				"transcript bytes do not match the manager content anchor; refusing to publish snapshot",
			);
		}
		const raw = bytes.toString("utf8");
		const { header, entries } = parseSessionTranscriptStrict(raw);
		if (header.id !== this.sessionId) {
			throw new SessionResidentRefusalError(
				"anchorMismatch",
				"transcript identity does not match the manager session id; refusing to publish snapshot",
			);
		}
		if (generationAtRead !== this.generation) {
			throw new SessionResidentRefusalError("staleSnapshot", "manager changed while reading the full snapshot");
		}
		return buildStagedReload(header, entries, raw);
	}

	/** Full entries for public full-history semantics (resident when full, anchor-checked snapshot when evicted). */
	#fullEntries(): SessionEntry[] {
		if (this.isFullyResident()) {
			return this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
		}
		this.#assertFullAccessAllowed();
		return this.#readFullSnapshot().entries.filter((e): e is SessionEntry => e.type !== "session");
	}

	/** Full active branch from the anchor-checked snapshot (public `getBranch` semantics when evicted). */
	#fullBranch(fromId?: string): SessionEntry[] {
		const stage = this.#readFullSnapshot();
		const path: SessionEntry[] = [];
		const startId = fromId ?? this.leafId;
		let current = startId ? stage.byId.get(startId) : undefined;
		while (current) {
			path.push(current);
			current = current.parentId ? stage.byId.get(current.parentId) : undefined;
		}
		path.reverse();
		return path;
	}

	/**
	 * Restore full residency from the anchor-checked snapshot, preserving the
	 * current leaf. Cold operations (navigate/branch) use this instead of
	 * juggling a detached snapshot across awaits.
	 */
	restoreFullResidency(): boolean {
		this.#refuseIfPublishActive("restoreFullResidency");
		if (this.isFullyResident()) return false;
		this.#assertFullAccessAllowed();
		const stage = this.#readFullSnapshot();
		this.#assertBufferedMetadataAdoptable(stage.byId);
		const preservedLeafId = this.leafId;
		this.fileEntries = [...stage.entries];
		this.byId = stage.byId;
		this.labelsById = stage.labelsById;
		this.labelTimestampsById = stage.labelTimestampsById;
		this.leafId = preservedLeafId;
		this.metadataById = new Map();
		for (const entry of stage.entries) {
			if (entry.type !== "session") this.metadataById.set(entry.id, metadataOf(entry));
		}
		// Buffered startup metadata is not on disk yet: re-chain it onto the
		// adopted tree so adoption never silently drops it.
		this.#reappendBufferedStartupMetadata();
		this.droppedIds.clear();
		this.toolStateSummary = undefined;
		this.codemodeSnapshot = undefined;
		this.residentSettings = this.#computeSettingsFromResidentPath();
		return true;
	}

	/**
	 * Resync after the caller reacquired the OS guard: adopt the on-disk
	 * transcript as truth (strict parse), reset the anchor from those exact
	 * bytes, and return to full residency. The only anchor-reset point.
	 */
	resyncAfterGuardReacquired(): void {
		this.#refuseIfPublishActive("resync");
		if (!this.persist || !this.sessionFile) {
			throw new SessionResidentRefusalError("anchorMismatch", "no persisted transcript to resync from");
		}
		const bytes = readFileSync(this.sessionFile);
		const raw = bytes.toString("utf8");
		const { header, entries } = parseSessionTranscriptStrict(raw);
		if (header.id !== this.sessionId) {
			throw new SessionResidentRefusalError("anchorMismatch", "transcript identity changed during resync");
		}
		// Migrate BEFORE staging/indexing: v1 migration renames every entry
		// id, so indexes or leaf references built from pre-migration ids
		// would dangle. The strict parser already converted
		// firstKeptEntryIndex to a pre-migration id, so remap compaction and
		// preserved-leaf references through the old->new id map (position-
		// based: migration preserves entry order).
		const preMigrationIds = entries.map((e) => e.id);
		// Strict-parsed `entries` exclude the header; migration decides the
		// version from it, so pass [header, ...entries] (same element objects).
		const migrated = migrateToCurrentVersion([header, ...entries]);
		let preservedLeafId = this.leafId;
		if (migrated) {
			const newIdByOldId = new Map<string, string>();
			entries.forEach((entry, index) => {
				const oldId = preMigrationIds[index]!;
				if (oldId && oldId !== entry.id) newIdByOldId.set(oldId, entry.id);
			});
			for (const entry of entries) {
				if (entry.type === "compaction") {
					const remapped = newIdByOldId.get(entry.firstKeptEntryId);
					if (remapped) entry.firstKeptEntryId = remapped;
				}
			}
			if (preservedLeafId) preservedLeafId = newIdByOldId.get(preservedLeafId) ?? preservedLeafId;
		}
		const stage = buildStagedReload(header, entries, raw);
		this.#assertBufferedMetadataAdoptable(stage.byId);
		this.fileEntries = [...stage.entries];
		// Recompute deferred-repair flags from the ADOPTED revision: flags
		// describing the superseded preload must not survive adoption (a
		// stale trailing-newline flag would append a blank line later).
		this.deferredStartupRepair.trailingNewline = raw.length > 0 && !raw.endsWith("\n");
		this.deferredStartupRepair.initializeEmptyFile = false;
		this.deferredStartupRepair.migrationRewrite = migrated;
		if (!this.deferredStartupRepair.migrationRewrite) {
			this.truncateRepairPublishRefused = false;
		}
		this.byId = stage.byId;
		this.labelsById = stage.labelsById;
		this.labelTimestampsById = stage.labelTimestampsById;
		// Preserved leaf only survives adoption when it exists in the adopted
		// index; a v1 re-migration renames ids into a fresh namespace, where
		// the stage leaf (end of the adopted chain) is the consistent choice.
		this.leafId = preservedLeafId && stage.byId.has(preservedLeafId) ? preservedLeafId : stage.leafId;
		this.metadataById = new Map();
		this.usageAggregates = {
			userMessages: 0,
			assistantMessages: 0,
			toolResults: 0,
			totalMessages: 0,
			toolCalls: 0,
			usageTotals: createUsageTotals(),
			latestCacheHitRate: undefined,
		};
		for (const entry of stage.entries) {
			if (entry.type === "session") continue;
			this.metadataById.set(entry.id, metadataOf(entry));
			addEntryToUsageAggregates(this.usageAggregates, entry);
		}
		// Buffered startup metadata is not on disk yet: re-chain it onto the
		// adopted tree so adoption never silently drops it.
		this.#reappendBufferedStartupMetadata();
		this.droppedIds.clear();
		this.toolStateSummary = undefined;
		this.codemodeSnapshot = undefined;
		this.anchorHashState = createHash("sha256").update(bytes);
		this.contentAnchor = this.anchorHashState.copy().digest("hex");
		this.ownership = "guarded";
		// Adopted revision exists on disk: subsequent appends use the append
		// path, not first-flush wx (which would EEXIST on the adopted file).
		this.flushed = true;
		// Disk adoption is the recovery point for write failures (V5-1).
		this.transcriptWriteFailed = false;
		this.residentSettings = this.#computeSettingsFromResidentPath();
		this.#bumpGeneration();
	}

	/**
	 * Resident projection from ordered metadata descriptors + resident payloads
	 * + resident settings. Returns undefined when any required payload is
	 * missing or settings cannot be proven; callers then fall back to a full
	 * snapshot instead of feeding a sparse array to free functions.
	 */
	#buildResidentProjectionWith(
		payloads: ReadonlyMap<string, SessionEntry>,
		settings: { thinkingLevel: string; model: { provider: string; modelId: string } | null },
	): SessionProjection | undefined {
		const pathIds = this.#activePathIds();
		if (!pathIds) return undefined;
		let compactionIdx = -1;
		for (let i = pathIds.length - 1; i >= 0; i--) {
			if (this.metadataById.get(pathIds[i]!)?.type === "compaction") {
				compactionIdx = i;
				break;
			}
		}
		if (compactionIdx < 0) return undefined;
		const compactionId = pathIds[compactionIdx]!;
		const compactionEntry = payloads.get(compactionId);
		if (!compactionEntry || compactionEntry.type !== "compaction") return undefined;
		const contextIds: string[] = [compactionId];
		if (compactionEntry.firstKeptEntryId !== compactionId) {
			const firstKeptIdx = pathIds.indexOf(compactionEntry.firstKeptEntryId);
			if (firstKeptIdx < 0 || firstKeptIdx > compactionIdx) return undefined;
			for (let i = firstKeptIdx; i < compactionIdx; i++) {
				const id = pathIds[i]!;
				const descriptor = this.metadataById.get(id)!;
				if (descriptor.type === "message" && descriptor.role === "system") continue;
				contextIds.push(id);
			}
		}
		contextIds.push(...pathIds.slice(compactionIdx + 1));
		const edits = new Map<string, ContextEditEntry>();
		for (const id of contextIds) {
			const entry = payloads.get(id);
			if (!entry) return undefined;
			if (entry.type === "context_edit") edits.set(entry.targetId, entry);
		}
		const projectedEntries: ProjectedSessionEntry[] = contextIds.map((id, index): ProjectedSessionEntry => {
			const entry = payloads.get(id)!;
			return {
				sourceEntry: entry,
				messages: entry.type === "compaction" && index > 0 ? [] : projectContextEntry(entry, edits.get(id)),
			};
		});
		return {
			entries: projectedEntries,
			messages: projectedEntries.flatMap((entry) => entry.messages),
			thinkingLevel: settings.thinkingLevel,
			model: settings.model ? { ...settings.model } : null,
		};
	}

	#computeToolStateSummary(branch: SessionEntry[]): ToolStateSummary {
		const systemMessages = branch.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
		);
		return {
			sessionId: this.sessionId,
			leafId: this.leafId,
			generation: this.generation,
			latestSnapshot: getLatestToolSelectionSnapshot(systemMessages),
			knownNames: [...getTranscriptKnownToolNames(systemMessages)],
			previouslySelectedNames: [
				...new Set(systemMessages.flatMap((message) => message.toolSelectionSnapshot?.selectedNames ?? [])),
			],
			hasDeltas: hasToolStateDeltas(systemMessages),
			currentToolNames: getCurrentTools(systemMessages).map((tool) => tool.name),
			hasSystemMessages: systemMessages.length > 0,
		};
	}

	/**
	 * Tool-state summary for the current branch, keyed by (sessionId, leafId,
	 * generation). Rebuilt from the full branch when the key no longer matches
	 * (never served stale after a mutation).
	 */
	getToolStateSummary(): ToolStateSummary {
		this.#assertFullAccessAllowed();
		const cached = this.toolStateSummary;
		if (
			cached &&
			cached.sessionId === this.sessionId &&
			cached.leafId === this.leafId &&
			cached.generation === this.generation
		) {
			return cached;
		}
		const branch = this.isFullyResident() ? this.getBranch() : this.#fullBranch();
		this.toolStateSummary = this.#computeToolStateSummary(branch);
		return this.toolStateSummary;
	}

	/**
	 * Codemode store snapshot for the current branch: replayed root→leaf with
	 * delete-before-set per entry, cached at the current generation and
	 * updated incrementally by codemode-store appends. Never re-reads the
	 * full branch on the hot path once valid.
	 */
	getCodemodeStoreSnapshot(): Record<string, unknown> {
		this.#assertFullAccessAllowed();
		const cached = this.codemodeSnapshot;
		if (cached && cached.generation === this.generation && cached.leafId === this.leafId) {
			return Object.fromEntries(cached.store);
		}
		const branch = this.isFullyResident() ? this.getBranch() : this.#fullBranch();
		const store = new Map<string, unknown>();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== "codemode-store") continue;
			const data = entry.data as { set?: unknown; delete?: unknown } | undefined;
			if (!data || typeof data !== "object") continue;
			if (Array.isArray(data.delete)) {
				for (const key of data.delete) if (typeof key === "string") store.delete(key);
			}
			if (data.set && typeof data.set === "object" && !Array.isArray(data.set)) {
				for (const [key, value] of Object.entries(data.set as Record<string, unknown>)) store.set(key, value);
			}
		}
		this.codemodeSnapshot = { generation: this.generation, leafId: this.leafId, store };
		return Object.fromEntries(store);
	}

	/**
	 * Evict summarized active-path payloads after a settled compaction.
	 * Preconditions (fail-open, compact already persisted): persisted +
	 * flushed, no deferred repairs pending, guarded ownership, valid idle
	 * certificate for the current generation, verifiable active path, and at
	 * least {@link EVICTION_MINIMUM_DROPPED_ENTRIES} entries actually dropping.
	 * Parity (source ids, messages, settings) is proven on a candidate before
	 * the synchronous swap; any mismatch keeps the current resident state.
	 * This method performs no file I/O and never writes the transcript.
	 */
	evictSummarizedPrefix(certificate?: EvictionCertificate): {
		evicted: boolean;
		droppedCount: number;
		reason?: string;
	} {
		const fail = (reason: string) => ({ evicted: false, droppedCount: this.droppedIds.size, reason });
		if (this.ownership === "guardLost") return fail("guard-lost");
		if (this.transcriptWriteFailed) return fail("write-failed");
		if (!this.persist) return fail("not-persisted");
		if (!this.flushed) return fail("not-flushed");
		if (this.hasDeferredStartupRepairs()) return fail("deferred-repairs-pending");
		if (this.startupMetadataBuffer.length > 0) return fail("startup-buffer-pending");
		if (this.ownership !== "guarded") return fail("unguarded");
		if (!certificate) return fail("no-certificate");
		if (!issuedEvictionCertificates.has(certificate)) return fail("invalid-certificate");
		if (certificate.sessionId !== this.sessionId || certificate.generation !== this.generation) {
			return fail("stale-certificate");
		}
		const pathIds = this.#activePathIds();
		if (!pathIds || pathIds.length === 0) return fail("path-unverifiable");
		let compactionIdx = -1;
		for (let i = pathIds.length - 1; i >= 0; i--) {
			if (this.metadataById.get(pathIds[i]!)?.type === "compaction") {
				compactionIdx = i;
				break;
			}
		}
		if (compactionIdx < 0) return fail("no-compaction-on-path");
		const compactionId = pathIds[compactionIdx]!;
		const compactionEntry = this.byId.get(compactionId);
		if (!compactionEntry || compactionEntry.type !== "compaction") return fail("compaction-not-resident");
		let firstKeptIdx = compactionIdx;
		if (compactionEntry.firstKeptEntryId !== compactionId) {
			firstKeptIdx = pathIds.indexOf(compactionEntry.firstKeptEntryId);
			if (firstKeptIdx < 0 || firstKeptIdx > compactionIdx) return fail("first-kept-unverifiable");
		}
		const keep = new Set<string>();
		for (let i = firstKeptIdx; i < pathIds.length; i++) keep.add(pathIds[i]!);
		const stateTypes = new Set(["custom", "label", "context_edit", "session_info"]);
		for (const id of pathIds) {
			if (stateTypes.has(this.metadataById.get(id)!.type)) keep.add(id);
		}
		for (const type of ["model_change", "thinking_level_change"]) {
			for (let i = pathIds.length - 1; i >= 0; i--) {
				if (this.metadataById.get(pathIds[i]!)!.type === type) {
					if (i < firstKeptIdx) keep.add(pathIds[i]!);
					break;
				}
			}
		}
		const candidateDropped = pathIds.filter((id) => !keep.has(id));
		// Threshold counts entries this trigger would newly drop
		// (candidate = resident ∩ active-path ∩ complement(keep-set), per
		// the sequential-simulation definition); already-dropped payloads
		// from an earlier round do not count toward a later trigger.
		const newlyDroppable = candidateDropped.filter((id) => !this.droppedIds.has(id));
		if (newlyDroppable.length < EVICTION_MINIMUM_DROPPED_ENTRIES) return fail("below-threshold");

		// Settings + summaries proven from the full path before any swap.
		const settingsCandidate = this.isFullyResident()
			? getSessionContextSettings(
					pathIds.flatMap((id) => {
						const entry = this.byId.get(id);
						return entry ? [entry] : [];
					}),
				)
			: this.residentSettings;
		if (!settingsCandidate) return fail("settings-unverifiable");
		const projectionBefore = this.#buildResidentProjectionWith(new Map(this.byId), settingsCandidate);
		if (!projectionBefore) return fail("parity-unverifiable");
		const candidatePayloads = new Map(this.byId);
		for (const id of candidateDropped) candidatePayloads.delete(id);
		const projectionAfter = this.#buildResidentProjectionWith(candidatePayloads, settingsCandidate);
		if (!projectionAfter) return fail("parity-mismatch");
		if (
			JSON.stringify(projectionAfter.entries.map((e) => e.sourceEntry.id)) !==
				JSON.stringify(projectionBefore.entries.map((e) => e.sourceEntry.id)) ||
			JSON.stringify(projectionAfter.messages) !== JSON.stringify(projectionBefore.messages) ||
			JSON.stringify(projectionAfter.model) !== JSON.stringify(projectionBefore.model) ||
			projectionAfter.thinkingLevel !== projectionBefore.thinkingLevel
		) {
			return fail("parity-mismatch");
		}
		const fullBranchForSummaries = this.isFullyResident()
			? pathIds.flatMap((id) => {
					const entry = this.byId.get(id);
					return entry ? [entry] : [];
				})
			: undefined;
		const toolSummaryCandidate = fullBranchForSummaries
			? this.#computeToolStateSummary(fullBranchForSummaries)
			: this.toolStateSummary;
		if (this.isFullyResident() && !toolSummaryCandidate) return fail("summary-unverifiable");

		// Synchronous swap: no await between parity proof and mutation.
		const dropSet = new Set(candidateDropped);
		for (const id of dropSet) {
			this.byId.delete(id);
			this.droppedIds.add(id);
		}
		this.fileEntries = this.fileEntries.filter((e) => e.type === "session" || !dropSet.has(e.id));
		this.residentSettings = settingsCandidate.model
			? { thinkingLevel: settingsCandidate.thinkingLevel, model: { ...settingsCandidate.model } }
			: { thinkingLevel: settingsCandidate.thinkingLevel, model: null };
		if (toolSummaryCandidate) {
			this.toolStateSummary = { ...toolSummaryCandidate, generation: this.generation, leafId: this.leafId };
		}
		if (fullBranchForSummaries) {
			const store = new Map<string, unknown>();
			for (const entry of fullBranchForSummaries) {
				if (entry.type !== "custom" || entry.customType !== "codemode-store") continue;
				const data = entry.data as { set?: unknown; delete?: unknown } | undefined;
				if (!data || typeof data !== "object") continue;
				if (Array.isArray(data.delete)) {
					for (const key of data.delete) if (typeof key === "string") store.delete(key);
				}
				if (data.set && typeof data.set === "object" && !Array.isArray(data.set)) {
					for (const [key, value] of Object.entries(data.set as Record<string, unknown>)) store.set(key, value);
				}
			}
			this.codemodeSnapshot = { generation: this.generation, leafId: this.leafId, store };
		}
		issuedEvictionCertificates.delete(certificate);
		return { evicted: true, droppedCount: this.droppedIds.size };
	}

	/**
	 * Set or clear a label on an entry.
	 * Labels are user-defined markers for bookmarking/navigation.
	 * Pass undefined or empty string to clear the label.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.byId.has(targetId) && !this.metadataById.has(targetId)) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const entry: LabelEntry = {
			type: "label",
			id: this.#generateId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			label,
		};
		this._appendEntry(entry);
		if (label) {
			this.labelsById.set(targetId, label);
			this.labelTimestampsById.set(targetId, entry.timestamp);
		} else {
			this.labelsById.delete(targetId);
			this.labelTimestampsById.delete(targetId);
		}
		return entry.id;
	}

	/**
	 * Walk from entry to root, returning all entries in path order.
	 * Includes all entry types (messages, compaction, model changes, etc.).
	 * Use buildSessionContext() to get the resolved messages for the LLM.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		if (!this.isFullyResident()) {
			this.#assertFullAccessAllowed();
			return this.#fullBranch(fromId);
		}
		const path: SessionEntry[] = [];
		const startId = fromId ?? this.leafId;
		let current = startId ? this.byId.get(startId) : undefined;
		while (current) {
			path.push(current);
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		path.reverse();
		return path;
	}

	/**
	 * Build the active, compaction-aware entry list for context/rendering.
	 * Uses tree traversal from current leaf.
	 */
	buildContextEntries(): SessionEntry[] {
		if (!this.isFullyResident()) {
			const resident = this.residentSettings
				? this.#buildResidentProjectionWith(new Map(this.byId), this.residentSettings)
				: undefined;
			if (resident) return resident.entries.map((entry) => entry.sourceEntry);
			const stage = this.#readFullSnapshot();
			return buildContextEntries(
				stage.entries.filter((e): e is SessionEntry => e.type !== "session"),
				this.leafId,
				stage.byId,
			);
		}
		return buildContextEntries(this.getEntries(), this.leafId, this.byId);
	}

	/**
	 * Build the session context (what gets sent to the LLM).
	 * Uses tree traversal from current leaf. When evicted, the resident
	 * projection (metadata path + resident payloads + resident settings) is
	 * used and the full snapshot is only a fallback when it cannot be proven.
	 */
	buildSessionProjection(): SessionProjection {
		if (!this.isFullyResident()) {
			const resident = this.residentSettings
				? this.#buildResidentProjectionWith(new Map(this.byId), this.residentSettings)
				: undefined;
			if (resident) return resident;
			const stage = this.#readFullSnapshot();
			return buildSessionProjection(
				stage.entries.filter((e): e is SessionEntry => e.type !== "session"),
				this.leafId,
				stage.byId,
			);
		}
		return buildSessionProjection(this.getEntries(), this.leafId, this.byId);
	}

	buildSessionContext(): SessionContext {
		const { messages, thinkingLevel, model } = this.buildSessionProjection();
		return { messages, thinkingLevel, model };
	}

	/**
	 * Get session header.
	 */
	getHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		return h ? (h as SessionHeader) : null;
	}

	/** Number of session entries (excludes header) across the whole file, including evicted payloads. */
	getEntryCount(): number {
		return this.metadataById.size;
	}

	/**
	 * Get all session entries (excludes header). Returns a shallow copy.
	 * The session is append-only: use appendXXX() to add entries, branch() to
	 * change the leaf pointer. Entries cannot be modified or deleted.
	 */
	getEntries(): SessionEntry[] {
		return this.#fullEntries();
	}

	/**
	 * Get the session as a tree structure. Returns a shallow defensive copy of all entries.
	 * A well-formed session has exactly one root (first entry with parentId === null).
	 * Orphaned entries (broken parent chain) are also returned as roots.
	 */
	getTree(): SessionTreeNode[] {
		const entries = this.getEntries();
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		// Create nodes with resolved labels
		for (const entry of entries) {
			const label = this.labelsById.get(entry.id);
			const labelTimestamp = this.labelTimestampsById.get(entry.id);
			nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
		}

		// Build tree
		for (const entry of entries) {
			const node = nodeMap.get(entry.id)!;
			if (entry.parentId === null || entry.parentId === entry.id) {
				roots.push(node);
			} else {
				const parent = nodeMap.get(entry.parentId);
				if (parent) {
					parent.children.push(node);
				} else {
					// Orphan - treat as root
					roots.push(node);
				}
			}
		}

		// Sort children by timestamp (oldest first, newest at bottom)
		// Use iterative approach to avoid stack overflow on deep trees
		const stack: SessionTreeNode[] = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
			stack.push(...node.children);
		}

		return roots;
	}

	// =========================================================================
	// Branching
	// =========================================================================

	/**
	 * Start a new branch from an earlier entry.
	 * Moves the leaf pointer to the specified entry. The next appendXXX() call
	 * will create a child of that entry, forming a new branch. Existing entries
	 * are not modified or deleted.
	 */
	branch(branchFromId: string): void {
		this.#refuseIfGated();
		this.#refuseIfGuardLost();
		this.#refuseIfPublishActive("branch");
		// Branching to a dropped payload (or anywhere while evicted) is a cold
		// full-restore operation: summaries/settings for the new branch cannot
		// be proven from the resident subset, so restore full residency first.
		if (!this.isFullyResident()) this.restoreFullResidency();
		if (!this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		this.leafId = branchFromId;
		this.codemodeSnapshot = undefined;
		this.#bumpGeneration();
	}

	/**
	 * Reset the leaf pointer to null (before any entries).
	 * The next appendXXX() call will create a new root entry (parentId = null).
	 * Use this when navigating to re-edit the first user message.
	 */
	resetLeaf(): void {
		this.#refuseIfGated();
		this.#refuseIfGuardLost();
		this.#refuseIfPublishActive("resetLeaf");
		if (!this.isFullyResident()) this.restoreFullResidency();
		this.leafId = null;
		this.codemodeSnapshot = undefined;
		this.#bumpGeneration();
	}

	/**
	 * Start a new branch with a summary of the abandoned path.
	 * Same as branch(), but also appends a branch_summary entry that captures
	 * context from the abandoned conversation path.
	 */
	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
	): string {
		this.#refuseIfGated();
		this.#refuseIfGuardLost();
		this.#refuseIfPublishActive("branchWithSummary");
		if (!this.isFullyResident()) this.restoreFullResidency();
		if (branchFromId !== null && !this.byId.has(branchFromId)) {
			throw new Error(`Entry ${branchFromId} not found`);
		}
		const fromId = this.leafId ?? "root";
		this.leafId = branchFromId;
		this.codemodeSnapshot = undefined;
		// The leaf change is a real, surviving mutation even if the summary
		// append below fails: generation advances here, exactly once, and the
		// append itself does not bump again.
		this.#bumpGeneration();
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: this.#generateId(),
			parentId: branchFromId,
			timestamp: new Date().toISOString(),
			fromId,
			summary,
			details,
			usage,
			fromHook,
		};
		this._appendEntry(entry, { bumpGeneration: false });
		return entry.id;
	}

	/**
	 * Pure branch-head computation shared by the sync fork and the guarded
	 * async fork protocol: re-chained label-free path, fresh header, and the
	 * resolved labels on the retained path. Never mutates this manager.
	 */
	#computeBranchHead(leafId: string): {
		header: SessionHeader;
		newSessionId: string;
		newSessionFile: string;
		pathWithoutLabels: SessionEntry[];
		labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }>;
	} {
		const previousSessionFile = this.sessionFile;
		const path = this.getBranch(leafId);
		if (path.length === 0) {
			throw new Error(`Entry ${leafId} not found`);
		}
		const pathWithoutLabels: SessionEntry[] = [];
		const replacementByLabelId = new Map<string, string>();
		const pendingLabelIds: string[] = [];
		let pathParentId: string | null = null;
		for (const entry of path) {
			if (entry.type === "label") {
				pendingLabelIds.push(entry.id);
				continue;
			}
			for (const labelId of pendingLabelIds) {
				replacementByLabelId.set(labelId, entry.id);
			}
			pendingLabelIds.length = 0;
			pathWithoutLabels.push(
				entry.type === "compaction"
					? {
							...entry,
							parentId: pathParentId,
							firstKeptEntryId:
								entry.firstKeptEntryId === entry.id
									? entry.id
									: (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId),
						}
					: { ...entry, parentId: pathParentId },
			);
			pathParentId = entry.id;
		}
		const newSessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(this.getSessionDir(), `${fileTimestamp}_${newSessionId}.jsonl`);
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: this.persist ? previousSessionFile : undefined,
		};
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
		for (const [targetId, label] of this.labelsById) {
			if (pathEntryIds.has(targetId)) {
				labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId)! });
			}
		}
		return { header, newSessionId, newSessionFile, pathWithoutLabels, labelsToWrite };
	}

	/**
	 * Build the persisted fork candidate (header + re-chained path + label
	 * entries) without mutating this manager. Used by the guarded async fork
	 * protocol (R1) so publication can reserve/own/validate the destination
	 * before any state swap.
	 */
	#buildPersistedBranchedCandidate(leafId: string): {
		newSessionId: string;
		newSessionFile: string;
		fileEntries: FileEntry[];
		hasConversation: boolean;
	} {
		const { header, newSessionId, newSessionFile, pathWithoutLabels, labelsToWrite } =
			this.#computeBranchHead(leafId);
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
		const labelEntries: LabelEntry[] = [];
		for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set(pathEntryIds)),
				parentId,
				timestamp: labelTimestamp,
				targetId,
				label,
			};
			pathEntryIds.add(labelEntry.id);
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		const fileEntries: FileEntry[] = [header, ...pathWithoutLabels, ...labelEntries];
		const hasConversation = fileEntries.some(
			(e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"),
		);
		return { newSessionId, newSessionFile, fileEntries, hasConversation };
	}

	/**
	 * Create a new session file containing only the path from root to the specified leaf.
	 * Useful for extracting a single conversation path from a branched session.
	 * Returns the new session file path, or undefined if not persisting.
	 */
	createBranchedSession(leafId: string): string | undefined {
		this.#refuseIfGated();
		this.#refuseIfGuardLost();
		this.#refuseIfPublishActive("fork");
		// Direct sync fork of a persisted manager cannot pre-acquire exclusive
		// ownership of the destination (declared narrow breaking change,
		// SPEC-2026-12-15 R1): refuse typed before any manager mutation,
		// fully resident or evicted alike. Persisted forking goes through
		// the async guarded protocol (forkBranchedSessionGuarded) at the
		// runtime caller; in-memory managers keep this synchronous path.
		if (this.persist) {
			throw new SessionResidentRefusalError(
				"forkRequiresGuard",
				"direct fork of a persisted session requires the guarded fork protocol; use forkBranchedSessionGuarded",
			);
		}
		if (!this.isFullyResident()) {
			throw new SessionResidentRefusalError(
				"forkRequiresGuard",
				"direct fork of an evicted session requires guard pre-acquire; resync full residency first",
			);
		}
		const { header, newSessionId, pathWithoutLabels, labelsToWrite } = this.#computeBranchHead(leafId);
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));

		// In-memory mode: replace current session with the path + labels
		const labelEntries: LabelEntry[] = [];
		let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
		for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set([...pathEntryIds, ...labelEntries.map((e) => e.id)])),
				parentId,
				timestamp: labelTimestamp,
				targetId,
				label,
			};
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
		this.sessionId = newSessionId;
		this._buildIndex();
		this.residentSettings = this.#computeSettingsFromResidentPath();
		this.#bumpGeneration();
		return undefined;
	}

	/**
	 * Guarded async fork protocol (R1) for already-conversed branches: build
	 * the candidate without mutating the source manager, reserve the
	 * destination with wx, pre-acquire exclusive ownership, fingerprint the
	 * reservation through the guard, publish candidate bytes via the guard
	 * helper while holding exclusive, and strictly validate the published
	 * bytes before releasing ownership. Returns the destination path, or
	 * undefined when the branch has no conversation yet (the
	 * pending-initialization transaction for that case is not implemented;
	 * callers fall back to the sync path which creates no file). On any
	 * refusal the reservation is removed only while it still holds exactly
	 * the empty or candidate bytes this call published.
	 */
	static async forkBranchedSessionGuarded(sourceManager: SessionManager, leafId: string): Promise<string | undefined> {
		if (!sourceManager.isPersisted()) return undefined;
		const candidate = sourceManager.#buildPersistedBranchedCandidate(leafId);
		if (!candidate.hasConversation) return undefined;
		const destPath = candidate.newSessionFile;
		const dir = dirname(destPath);
		mkdirSync(dir, { recursive: true });
		const reservationFd = openSync(destPath, "wx");
		// Identity from the reservation fd itself, before close: a pathname
		// stat after close could describe a competitor's replacement file.
		// Failures here still trace the retained reservation path (V4-3).
		let reservedStat: ReturnType<typeof fstatSync>;
		try {
			reservedStat = fstatSync(reservationFd, { bigint: true });
			closeSync(reservationFd);
		} catch (error) {
			try {
				closeSync(reservationFd);
			} catch {
				// Original failure propagates below with the retained path.
			}
			throw new Error(
				`${error instanceof Error ? error.message : String(error)} (destination retained at ${destPath} for manual cleanup)`,
				{ cause: error },
			);
		}
		const emptyFingerprint = createHash("sha256").update("").digest("hex");
		let candidateFingerprint: string | undefined;
		let guard: TranscriptWriteGuard | undefined;
		let identityVerified = false;
		let failure: unknown;
		try {
			const acquired = await TranscriptWriteGuard.acquire(destPath, { mode: "exclusive" });
			if (!acquired.ok) {
				throw new SessionResidentRefusalError(
					"forkRequiresGuard",
					`fork destination ownership refused: ${acquired.message}`,
				);
			}
			guard = acquired.guard;
			// Identity gate (C3): the held handle must be our reserved file.
			// A competitor who replaced the pathname between wx reservation
			// and acquire owns the current file; refuse and keep it untouched
			// (the catch path below also skips rewrite/delete on mismatch).
			identityVerified = await heldIdentityMatchesReserved(guard, reservedStat);
			if (!identityVerified) {
				throw new SessionResidentRefusalError(
					"forkRequiresGuard",
					"fork destination reservation was replaced before ownership acquisition; refusing to publish over a foreign file",
				);
			}
			const snapshotPath = join(dir, `.${basename(destPath)}.fork-fingerprint-${randomUUID()}.tmp`);
			try {
				const observed = await fingerprintThroughGuard(guard, snapshotPath, {
					timeoutMs: guardSnapshotTimeoutMs(0),
				});
				if (!observed.ok || observed.fingerprint !== emptyFingerprint) {
					throw new SessionResidentRefusalError(
						"forkRequiresGuard",
						"fork destination reservation changed before publish; refusing to overwrite",
					);
				}
			} finally {
				rmSync(snapshotPath, { force: true });
			}
			const candidatePath = join(dir, `.${basename(destPath)}.fork-candidate-${randomUUID()}.tmp`);
			const validatePath = join(dir, `.${basename(destPath)}.fork-validate-${randomUUID()}.tmp`);
			try {
				const bytes = candidate.fileEntries
					.map(
						(entry) => `${JSON.stringify(entry)}
`,
					)
					.join("");
				candidateFingerprint = createHash("sha256").update(bytes).digest("hex");
				writeFileSync(candidatePath, bytes);
				const rewritten = await guard.rewrite(candidatePath);
				if (!rewritten.ok) {
					throw new SessionResidentRefusalError("forkRequiresGuard", `fork publish refused: ${rewritten.message}`);
				}
				const published = await fingerprintThroughGuard(guard, validatePath, {
					timeoutMs: guardSnapshotTimeoutMs(Buffer.byteLength(bytes)),
				});
				if (!published.ok || published.fingerprint !== candidateFingerprint) {
					throw new SessionResidentRefusalError(
						"forkRequiresGuard",
						"published fork bytes do not match the candidate fingerprint",
					);
				}
				const parsed = parseSessionTranscriptStrict(readFileSync(validatePath, "utf8"));
				if (parsed.header.id !== candidate.newSessionId) {
					throw new SessionResidentRefusalError(
						"forkRequiresGuard",
						"published fork transcript identity does not match the candidate",
					);
				}
			} finally {
				rmSync(candidatePath, { force: true });
				rmSync(validatePath, { force: true });
			}
		} catch (error) {
			failure = error;
			// While still holding exclusive ownership, reduce the destination
			// to empty reservation bytes so post-release rollback can verify
			// identity+fingerprint before deleting (plain unlink is fenced
			// out under the lock on Windows). Only touch bytes that are still
			// ours (empty reservation or published candidate): a competitor
			// who wrote between wx reservation and acquire owns the current
			// bytes and they must survive this refusal untouched.
			if (guard) {
				const rollbackPath = join(dir, `.${basename(destPath)}.fork-rollback-${randomUUID()}.tmp`);
				const rollbackFpPath = join(dir, `.${basename(destPath)}.fork-rollback-fp-${randomUUID()}.tmp`);
				try {
					const observed = await fingerprintThroughGuard(guard, rollbackFpPath, {
						timeoutMs: guardSnapshotTimeoutMs(0),
					});
					const ours =
						identityVerified &&
						observed.ok &&
						(observed.fingerprint === emptyFingerprint || observed.fingerprint === candidateFingerprint);
					if (ours) {
						writeFileSync(rollbackPath, "");
						await guard.rewrite(rollbackPath);
					}
				} catch {
					// Best effort: the while-held emptying above is fingerprint+identity gated;
					// on failure the artifact is retained fail-closed (V4-3).
				} finally {
					rmSync(rollbackPath, { force: true });
					rmSync(rollbackFpPath, { force: true });
				}
			}
		} finally {
			await guard?.release();
		}
		if (failure !== undefined) {
			// NEVER unlink by pathname after releasing the guard (V4-3): a
			// competitor replacing the path between check and rmSync would
			// lose their file. The reservation artifact (emptied while held
			// when provably ours) stays fail-closed for manual cleanup, and
			// the retained path is traced in the propagated error.
			if (existsSync(destPath)) {
				const retained = ` (destination retained at ${destPath} for manual cleanup)`;
				if (failure instanceof SessionResidentRefusalError) {
					throw new SessionResidentRefusalError(failure.code, `${failure.message}${retained}`);
				}
				throw new Error(`${failure instanceof Error ? failure.message : String(failure)}${retained}`, {
					cause: failure,
				});
			}
			throw failure;
		}
		return destPath;
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in session header)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		return new SessionManager(cwd, dir, undefined, true, options);
	}

	/**
	 * Open a specific session file.
	 * @param path Path to session file
	 * @param sessionDir Optional session directory for /new or /branch. If omitted, derives from file's parent.
	 * @param cwdOverride Optional cwd override instead of the session header cwd.
	 */
	static open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
		const resolvedPath = resolvePath(path);
		let header: SessionHeader | null = null;
		let preloadedFileEntries: FileEntry[] | undefined;
		let preloadedNeedsTrailingNewlineRepair: boolean | undefined;
		let preloadedRawText: string | undefined;
		let preloadedAnchorHashState: Hash | undefined;
		if (cwdOverride === undefined && existsSync(resolvedPath)) {
			try {
				header = readSessionHeader(resolvedPath);
			} catch (error) {
				if (!(error instanceof SessionHeaderScanLimitError)) throw error;
				// The bounded scan is only a discovery optimization. A full load remains
				// authoritative for legacy files with very large headers or prefixes.
				// Read WITHOUT repairing: loadEntriesFromFile would append the newline
				// eagerly, writing to the transcript during open (Fix A1). The repair
				// stays deferred exactly like every other open path.
				const full = readSessionEntries(resolvedPath);
				preloadedFileEntries = full.entries;
				preloadedNeedsTrailingNewlineRepair = full.needsTrailingNewlineRepair;
				preloadedRawText = full.raw;
				preloadedAnchorHashState = full.rawHashState;
				const firstEntry = preloadedFileEntries[0];
				header = firstEntry?.type === "session" ? firstEntry : null;
			}
		}
		const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
		// If no sessionDir provided, derive from file's parent directory
		const dir = sessionDir ? normalizePath(sessionDir) : resolve(resolvedPath, "..");
		return new SessionManager(
			cwd,
			dir,
			resolvedPath,
			true,
			undefined,
			preloadedFileEntries,
			preloadedNeedsTrailingNewlineRepair,
			preloadedRawText,
			preloadedAnchorHashState,
		);
	}

	/**
	 * Continue the most recent session, or create new if none.
	 * @param cwd Working directory
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, getDefaultSessionDirPath(cwd));
		const mostRecent = findMostRecentSession(dir, filterCwd ? cwd : undefined);
		if (mostRecent) {
			return new SessionManager(cwd, dir, mostRecent, true);
		}
		return new SessionManager(cwd, dir, undefined, true);
	}

	/** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
	static inMemory(cwd: string = process.cwd(), options?: NewSessionOptions, entries?: FileEntry[]): SessionManager {
		return new SessionManager(cwd, "", undefined, false, options, entries);
	}

	/**
	 * Fork a session from another project directory into the current project.
	 * Creates a new session in the target cwd with the full history from the source session.
	 * @param sourcePath Path to the source session file
	 * @param targetCwd Target working directory (where the new session will be stored)
	 * @param sessionDir Optional session directory. If omitted, uses default for targetCwd.
	 */
	static async forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string,
		options?: NewSessionOptions,
	): Promise<SessionManager> {
		const resolvedSourcePath = resolvePath(sourcePath);
		const resolvedTargetCwd = resolvePath(targetCwd);
		const sourceEntries = loadEntriesFromFile(resolvedSourcePath);
		if (sourceEntries.length === 0) {
			throw new Error(`Cannot fork: source session file is empty or invalid: ${resolvedSourcePath}`);
		}

		const sourceHeader = sourceEntries.find((e) => e.type === "session") as SessionHeader | undefined;
		if (!sourceHeader) {
			throw new Error(`Cannot fork: source session has no header: ${resolvedSourcePath}`);
		}

		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(resolvedTargetCwd);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		const newSessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(dir, `${fileTimestamp}_${newSessionId}.jsonl`);

		const newHeader: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: resolvedTargetCwd,
			parentSession: resolvedSourcePath,
		};
		const candidateBytes = [
			JSON.stringify(newHeader),
			...sourceEntries.filter((e) => e.type !== "session").map((e) => JSON.stringify(e)),
		]
			.map(
				(line) => `${line}
`,
			)
			.join("");
		const candidateFingerprint = createHash("sha256").update(candidateBytes).digest("hex");
		const emptyFingerprint = createHash("sha256").update("").digest("hex");

		// Guarded publish protocol (C2): wx reservation -> exclusive ownership
		// -> held-handle identity + empty fingerprint -> guard rewrite of the
		// candidate -> fingerprint + strict validation, all before release.
		// Rollback deletes only while identity+fingerprint still prove the
		// destination is our reservation; otherwise the artifact is kept
		// fail-closed and the typed refusal propagates.
		const reservationFd = openSync(newSessionFile, "wx");
		let reservedStat: ReturnType<typeof fstatSync>;
		try {
			reservedStat = fstatSync(reservationFd, { bigint: true });
			closeSync(reservationFd);
		} catch (error) {
			try {
				closeSync(reservationFd);
			} catch {
				// Original failure propagates below with the retained path.
			}
			throw new Error(
				`${error instanceof Error ? error.message : String(error)} (destination retained at ${newSessionFile} for manual cleanup)`,
				{ cause: error },
			);
		}
		let guard: TranscriptWriteGuard | undefined;
		let identityVerified = false;
		let failure: unknown;
		try {
			const acquired = await TranscriptWriteGuard.acquire(newSessionFile, { mode: "exclusive" });
			if (!acquired.ok) {
				throw new SessionResidentRefusalError(
					"forkRequiresGuard",
					`fork destination ownership refused: ${acquired.message}`,
				);
			}
			guard = acquired.guard;
			identityVerified = await heldIdentityMatchesReserved(guard, reservedStat);
			if (!identityVerified) {
				throw new SessionResidentRefusalError(
					"forkRequiresGuard",
					"fork destination reservation was replaced before ownership acquisition; refusing to publish over a foreign file",
				);
			}
			const fingerprintPath = join(dir, `.${basename(newSessionFile)}.forkfrom-fingerprint-${randomUUID()}.tmp`);
			try {
				const observed = await fingerprintThroughGuard(guard, fingerprintPath, {
					timeoutMs: guardSnapshotTimeoutMs(0),
				});
				if (!observed.ok || observed.fingerprint !== emptyFingerprint) {
					throw new SessionResidentRefusalError(
						"forkRequiresGuard",
						"fork destination reservation changed before publish; refusing to overwrite",
					);
				}
			} finally {
				rmSync(fingerprintPath, { force: true });
			}
			const candidatePath = join(dir, `.${basename(newSessionFile)}.forkfrom-candidate-${randomUUID()}.tmp`);
			const validatePath = join(dir, `.${basename(newSessionFile)}.forkfrom-validate-${randomUUID()}.tmp`);
			try {
				writeFileSync(candidatePath, candidateBytes);
				const rewritten = await guard.rewrite(candidatePath);
				if (!rewritten.ok) {
					throw new SessionResidentRefusalError("forkRequiresGuard", `fork publish refused: ${rewritten.message}`);
				}
				const published = await fingerprintThroughGuard(guard, validatePath, {
					timeoutMs: guardSnapshotTimeoutMs(Buffer.byteLength(candidateBytes)),
				});
				if (!published.ok || published.fingerprint !== candidateFingerprint) {
					throw new SessionResidentRefusalError(
						"forkRequiresGuard",
						"published fork bytes do not match the candidate fingerprint",
					);
				}
				const parsed = parseSessionTranscriptStrict(readFileSync(validatePath, "utf8"));
				if (parsed.header.id !== newSessionId) {
					throw new SessionResidentRefusalError(
						"forkRequiresGuard",
						"published fork transcript identity does not match the candidate",
					);
				}
			} finally {
				rmSync(candidatePath, { force: true });
				rmSync(validatePath, { force: true });
			}
		} catch (error) {
			failure = error;
			if (guard && identityVerified) {
				const rollbackPath = join(dir, `.${basename(newSessionFile)}.forkfrom-rollback-${randomUUID()}.tmp`);
				const rollbackFpPath = join(dir, `.${basename(newSessionFile)}.forkfrom-rollback-fp-${randomUUID()}.tmp`);
				try {
					const observed = await fingerprintThroughGuard(guard, rollbackFpPath, {
						timeoutMs: guardSnapshotTimeoutMs(0),
					});
					const ours =
						observed.ok &&
						(observed.fingerprint === emptyFingerprint || observed.fingerprint === candidateFingerprint);
					if (ours) {
						writeFileSync(rollbackPath, "");
						await guard.rewrite(rollbackPath);
					}
				} catch {
					// Best effort; identity+fingerprint gates below still guard deletion.
				} finally {
					rmSync(rollbackPath, { force: true });
					rmSync(rollbackFpPath, { force: true });
				}
			}
		} finally {
			await guard?.release();
		}
		if (failure !== undefined) {
			// NEVER unlink by pathname after releasing the guard (V4-3):
			// keep the reservation artifact fail-closed and trace its path.
			if (existsSync(newSessionFile)) {
				const retained = ` (destination retained at ${newSessionFile} for manual cleanup)`;
				if (failure instanceof SessionResidentRefusalError) {
					throw new SessionResidentRefusalError(failure.code, `${failure.message}${retained}`);
				}
				throw new Error(`${failure instanceof Error ? failure.message : String(failure)}${retained}`, {
					cause: failure,
				});
			}
			throw failure;
		}
		return new SessionManager(resolvedTargetCwd, dir, newSessionFile, true);
	}

	/**
	 * Find an exact session ID without loading transcript bodies.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param id Exact session ID
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static findById(cwd: string, id: string, sessionDir?: string): string | undefined {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, getDefaultSessionDirPath(cwd));
		const resolvedCwd = resolvePath(cwd);

		try {
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".jsonl")) continue;
				const path = join(dir, file);
				const header = readSessionHeaderForDiscovery(path);
				if (header?.id !== id) continue;
				if (filterCwd && !sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd)) continue;
				return path;
			}
		} catch {
			// Exact session discovery is best-effort, matching list().
		}
		return undefined;
	}

	/**
	 * List all sessions for a directory.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, getDefaultSessionDirPath(cwd));
		const resolvedCwd = resolvePath(cwd);
		const includeSession = (session: SessionInfo) => !filterCwd || sessionCwdMatches(session.cwd, resolvedCwd);
		const progress: SessionListProgress | undefined = onProgress
			? (loaded, total, partialSessions) => onProgress(loaded, total, partialSessions?.filter(includeSession))
			: undefined;
		const sessions = (await listSessionsFromDir(dir, progress, signal)).filter(includeSession);
		return sortSessionInfos(sessions);
	}

	/**
	 * List all sessions across all project directories.
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAll(
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
	static async listAll(
		sessionDirOrOnProgress?: string | SessionListProgress,
		onProgressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const customSessionDir =
			typeof sessionDirOrOnProgress === "string" ? normalizePath(sessionDirOrOnProgress) : undefined;
		const progress =
			typeof sessionDirOrOnProgress === "function"
				? sessionDirOrOnProgress
				: typeof onProgressOrSignal === "function"
					? onProgressOrSignal
					: undefined;
		const abortSignal =
			typeof sessionDirOrOnProgress === "string" || typeof onProgressOrSignal === "function"
				? signal
				: (onProgressOrSignal ?? signal);
		abortSignal?.throwIfAborted();
		if (customSessionDir) {
			return sortSessionInfos(await listSessionsFromDir(customSessionDir, progress, abortSignal));
		}

		const sessionsDir = getSessionsDir();

		try {
			if (!existsSync(sessionsDir)) return [];
			const entries = await readdir(sessionsDir, { withFileTypes: true });
			const dirs = entries
				.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
				.map((entry) => join(sessionsDir, entry.name));

			const dirFiles = await mapWithConcurrency(
				dirs,
				MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
				async (dir) => {
					try {
						return (await readdir(dir)).filter((file) => file.endsWith(".jsonl")).map((file) => join(dir, file));
					} catch {
						return [];
					}
				},
				abortSignal,
			);
			const allFiles = dirFiles.flat();
			const candidates = await mapWithConcurrency(
				allFiles,
				MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
				async (path): Promise<SessionFileCandidate> => {
					try {
						return { path, stats: await stat(path) };
					} catch {
						return { path };
					}
				},
				abortSignal,
			);
			candidates.sort(
				(a, b) =>
					(b.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) - (a.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) ||
					basename(b.path).localeCompare(basename(a.path)),
			);

			const totalFiles = candidates.length;
			let loaded = 0;
			let firstCandidateLoaded = false;
			const partialSessions: SessionInfo[] = [];
			const results = await buildSessionInfosWithConcurrency(
				candidates,
				(info, index) => {
					loaded++;
					if (index === 0) firstCandidateLoaded = true;
					if (info) partialSessions.push(info);
					const publishPartial =
						firstCandidateLoaded &&
						(index === 0 || loaded % ALL_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === totalFiles);
					progress?.(loaded, totalFiles, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
				},
				abortSignal,
			);

			return sortSessionInfos(results.filter((info): info is SessionInfo => info !== null));
		} catch {
			abortSignal?.throwIfAborted();
			return [];
		}
	}
}
