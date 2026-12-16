/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	runToolCall,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	contentText,
	getCurrentSystemMessage,
	getCurrentTools,
	getLatestToolSelectionSnapshot,
	getTranscriptKnownToolNames,
	hasToolStateDeltas,
	retryDelayMs,
	type ToolSelectionSnapshot,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { APP_NAME, getPackageDir, PACKAGE_NAME, VERSION } from "../config.ts";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { resolvePath } from "../utils/paths.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactFailedEvent,
	type SessionDataLeaseInspectionResult,
	type SessionDataLockReleaseResult,
	type SessionDataLockResult,
	type SessionDataRefusalCode,
	type SessionDataReplaceResult,
	type SessionReloadResult,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { type BashExecutionMessage, type CustomMessage, convertToLlm, snapshotCustomMessage } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { NestedToolCallRunner } from "./nested-tool-calls.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	buildSessionProjection,
	buildStagedReload,
	type CompactionEntry,
	type ContextEditEntry,
	getEvictionIssuer,
	getLatestCompactionEntry,
	mintEvictionCertificate,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
	SessionResidentRefusalError,
	type SessionWriteGateRefusal,
	type StagedSessionReload,
} from "./session-manager.ts";
import {
	type CanonicalTranscriptIdentity,
	canonicalTranscriptIdentity,
	fileFingerprint,
	formatClaimRecoveryInspection,
	formatLeaseHolderSummary,
	type LeaseClaimRecord,
	type LeaseRecord,
	parseJsonStrict,
	SessionOpenLeaseRegistry,
} from "./session-open-lease.ts";
import {
	OWNER_HEARTBEAT_INTERVAL_MS,
	OWNER_PROTOCOL_VERSION,
	type OwnerKind,
	resolveOwnerStrictMode,
	SessionOwnerUnavailableError,
} from "./session-owner-protocol.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
} from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import {
	fingerprintThroughGuard,
	guardSnapshotTimeoutMs,
	removeTempBestEffort,
	type TranscriptGuardErrorCode,
	TranscriptWriteGuard,
} from "./transcript-write-guard.ts";
import { combineUsage } from "./usage-totals.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(streamFn: StreamFn, modelRuntime: ModelRuntime): void {
	runtimeStreamFunctions.set(streamFn, modelRuntime);
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; aborted: boolean; error?: string }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "session_data_reloaded"; sessionId: string; fingerprint: string; entryCount: number }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "compaction_queue_error"; error: string }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

/** A prompt a UI surface (e.g. the interactive TUI) held while compaction was active. */
export interface CompactionQueuedPrompt {
	text: string;
	mode: "steer" | "followUp";
}

/**
 * A participant that holds prompts while compaction is active. At a terminal compaction
 * event the session asks each participant to transfer its queue synchronously; returning
 * the items transfers ownership and acknowledges the handoff immediately — the ack never
 * waits for prompt admission or an LLM response.
 */
export interface CompactionQueueParticipant {
	transferQueuedPrompts(): CompactionQueuedPrompt[];
}

/** State of a message held in the deferred compaction queue. */
type DeferredCompactionEntryState = "queued" | "admitting" | "admitted" | "failed";

type DeferredCompactionEntry =
	| { kind: "tui"; state: DeferredCompactionEntryState; text: string; mode: "steer" | "followUp" }
	| {
			kind: "user";
			state: DeferredCompactionEntryState;
			text: string;
			images: ImageContent[] | undefined;
			deliverAs: "steer" | "followUp" | undefined;
			expandPromptTemplates: boolean;
			source: InputSource;
			deliveryId?: number;
	  }
	| {
			kind: "custom";
			state: DeferredCompactionEntryState;
			message: CustomMessage;
			triggerEligible: boolean;
			deliverAs: "steer" | "followUp" | "nextTurn" | undefined;
			deliveryId?: number;
	  };

/** Extra start-run options for initiating delivery tracking, recovery batches, and nextTurn retention. */
interface RunStartOptions {
	/** Delivery id of the external message that initiated this run, when one did. */
	epochInitiatingId?: number;
	/** Lowest sequence boundary to include when a prebuilt batch starts a new epoch. */
	epochStartSeq?: number;
	/** Keep callbacks in the preflight queue until one provider-request cutoff is frozen. */
	recoveryBatch?: boolean;
	/** Do not poll queues at prompt start; items received after a frozen batch cutoff wait later. */
	skipInitialSteeringPoll?: boolean;
	/** Prebuilt starting messages (abort recovery / compaction cancel batch); skips trigger message build + image normalization. */
	startMessages?: AgentMessage[];
	/** Keep `_pendingNextTurnMessages` for the next real user prompt instead of consuming them here. */
	keepNextTurn?: boolean;
}

/**
 * Delivery lifecycle of an external result received through `sendCustomMessage`/`sendUserMessage`.
 * `received` = owned by the session at the API boundary; `accepted` = input/command gates ran once;
 * `queued` = waiting in an Agent/session queue or context buffer; `persisted` = exactly one canonical
 * transcript entry; `included` = content is part of a provider request input snapshot.
 */
type ExternalDeliveryState = "received" | "accepted" | "queued" | "persisted" | "included";

interface ExternalDeliveryRecord {
	id: number;
	kind: "custom" | "user";
	/** Identity-stable canonical message for custom deliveries (same object queued/sent). */
	message?: CustomMessage;
	/** Text (after input-hook transform/expansion) and images for user deliveries. */
	text?: string;
	images?: ImageContent[] | undefined;
	deliverAs?: "steer" | "followUp" | "nextTurn";
	triggerTurn?: boolean;
	/** Whether this delivery may trigger a request, resolved at receipt rather than compaction drain. */
	triggerEligibleAtReceipt: boolean;
	expandPromptTemplates?: boolean;
	source: InputSource;
	state: ExternalDeliveryState;
	/** Request generation whose input snapshot first contained this delivery. */
	includedGeneration?: number;
	/** Input hooks reported `handled`: no prompt exists, never replayed. */
	handled?: boolean;
	/** Canonical transcript entry ID, when persistence has happened. */
	canonicalEntryId?: string;
	/** Set once images went through _normalizePromptImages so retries never re-resize/re-append hints. */
	imagesNormalized?: boolean;
	/** A canonical transcript entry already exists for this delivery; never append a duplicate. */
	persistedOnTranscript?: boolean;
}

interface PreparedCompactionDelivery {
	record?: ExternalDeliveryRecord;
	message?: AgentMessage;
	userTrigger?: BeforeAgentStartTrigger;
	triggerEligible: boolean;
}

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Effective agent directory for the session-open lease registry. */
	agentDir?: string;
	/**
	 * Owner-protocol enforcement: "strict" refuses writes when the lease
	 * registry cannot prove exclusive ownership (required for runtimes that
	 * participate in cross-client ownership: LiX worker, RPC attach, tests).
	 * Also enabled via PI_SESSION_OWNER_STRICT=1. Default keeps the legacy
	 * degrade behavior for plain local TUI usage.
	 */
	writerEnforcement?: "strict";
	/** Declared owner kind recorded on the lease (owner protocol bookkeeping). */
	ownerKind?: OwnerKind;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Admission modes for {@link AgentSession.submitUserTurn} (remote-inject lane). */
export type SubmitUserTurnMode = "prompt" | "steer" | "followUp";

/**
 * Final admission outcome of a submitted turn. `scheduled` is the strongest
 * wire state: preflight passed and the atomic commit marked the run/queue
 * entry. There is deliberately no "started" wire state.
 */
export type AdmissionState = "scheduled" | "steered" | "followUp-queued" | "handled";

export interface SubmitUserTurnInput {
	text: string;
	mode: SubmitUserTurnMode;
	images?: ImageContent[];
	/**
	 * Synchronous live-read fence checked at the admission commit point (same
	 * sync block as the mutation). Return false when the caller's binding /
	 * generation is stale; the turn is then rejected `generation_stale`
	 * before any mutation.
	 */
	admissionFence?: () => boolean;
}

export interface SubmitUserTurnResult {
	admissionState: AdmissionState;
	pendingWork: Record<string, number | boolean>;
}

/** Typed admission refusal for the submitUserTurn lane; `code` is the wire error code. */
export class AdmissionError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "AdmissionError";
		this.code = code;
	}
}

/** @internal Admission-gate options threaded through the prompt path by submitUserTurn. */
export interface PromptAdmissionGateOptions {
	mode: SubmitUserTurnMode;
	rejectSlash: boolean;
}

interface AdmissionGateReservation {
	token: symbol;
	abortEpoch: number;
	release: () => void;
}

interface AdmissionCallContext {
	mode: SubmitUserTurnMode;
	fence?: () => boolean;
	settledPromise?: Promise<void>;
	resolveSettled?: () => void;
	settledError?: unknown;
	settledTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Bounded wait for a nested admission issued from inside a preflight hook.
 * Awaited nesting can never settle (the outer hook waits on it), so the wait
 * expires into `reentrant_not_supported`; a fire-and-forget spawn lets the
 * outer preflight settle first and then proceeds as a fresh request.
 */
const ADMISSION_NESTED_DEADLINE_MS = 6_000;

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
	/** @internal Admission-gate state for submitUserTurn; not part of the public prompt() contract. */
	admissionGate?: PromptAdmissionGateOptions;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

/** Typed synchronous refusal for prompt/queue calls while an in-place trim lock is held. */
export class SessionDataLockedError extends Error {
	readonly code = "session_data_locked" as const;

	constructor() {
		super("Session data is locked for an in-place refresh. Retry after the operation completes.");
		this.name = "SessionDataLockedError";
	}
}

/**
 * Typed refusal when another live process owns the session writer lease at
 * open. Distinct from {@link SessionDataLockedError}: that one is a transient
 * same-process trim lock, while this is a real cross-process conflict whose
 * holder must close before this runtime can own the transcript.
 */
export class SessionOpenWriterConflictError extends Error {
	readonly code = "session_open_writer_conflict" as const;
	readonly holderPid: number | undefined;
	readonly holderOpenedAt: string | undefined;

	constructor(holder?: { pid?: number; opened_at?: string } | null) {
		const pid = typeof holder?.pid === "number" ? holder.pid : undefined;
		const openedAt = typeof holder?.opened_at === "string" ? holder.opened_at : undefined;
		const holderSuffix = pid !== undefined ? ` (PID ${pid}${openedAt ? `, opened ${openedAt}` : ""})` : "";
		super(
			`Session is already owned by another live process${holderSuffix}. ` +
				"Close that tab/process first: opening the same session twice risks losing concurrent in-place edits.",
		);
		this.name = "SessionOpenWriterConflictError";
		this.holderPid = pid;
		this.holderOpenedAt = openedAt;
	}
}

/** Typed refusal while a successor is expected to claim the session lease. */
export class SessionHandoffPendingError extends Error {
	readonly code = "handoff_pending" as const;

	constructor() {
		super("Session handoff is pending. Cancel it or let the successor claim before writing.");
		this.name = "SessionHandoffPendingError";
	}
}

interface HeldSessionDataLock {
	lockId: string;
	pathHash: string;
	guard: TranscriptWriteGuard;
	/** Full pre-replace stage pinned before the exclusive upgrade (evicted managers only); rollback target for reload. */
	pinnedPreviousStage?: StagedSessionReload;
	/** Anchor fingerprint at pin time; post-upgrade locked bytes must match it. */
	pinnedFingerprint?: string;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

function decodeSessionBytesStrict(raw: Buffer): string {
	return new TextDecoder("utf-8", { fatal: true }).decode(raw);
}

function sameToolSelectionSnapshot(a: ToolSelectionSnapshot | undefined, b: ToolSelectionSnapshot): boolean {
	if (!a || a.version !== b.version || a.source !== b.source) return false;
	if (JSON.stringify([...a.selectedNames].sort()) !== JSON.stringify([...b.selectedNames].sort())) return false;
	const owners = (snapshot: ToolSelectionSnapshot): string =>
		JSON.stringify(Object.entries(snapshot.toolOwners ?? {}).sort(([x], [y]) => x.localeCompare(y)));
	return owners(a) === owners(b);
}

function providerVisibleSessionProjection(projection: SessionProjection): string {
	const messages = projection.messages.flatMap((message) => {
		if (message.role !== "system" || !message.toolSelectionSnapshot) return [message];
		const { toolSelectionSnapshot: _snapshot, ...providerVisible } = message;
		const markerOnly =
			providerVisible.content === "" &&
			!providerVisible.sections &&
			!providerVisible.toolsAdded &&
			!providerVisible.toolsRemoved &&
			Object.keys(providerVisible).every((key) => ["role", "content", "timestamp"].includes(key));
		return markerOnly ? [] : [providerVisible as SystemMessage];
	});
	return JSON.stringify({ messages, model: projection.model, thinkingLevel: projection.thinkingLevel });
}

function describeToolSelectionMismatch(
	candidate: ToolSelectionSnapshot | undefined,
	runtime: ToolSelectionSnapshot,
): string {
	if (!candidate) return "candidate has no toolSelectionSnapshot";
	const candidateNames = new Set(candidate.selectedNames);
	const runtimeNames = new Set(runtime.selectedNames);
	const missing = runtime.selectedNames.filter((name) => !candidateNames.has(name));
	const extra = candidate.selectedNames.filter((name) => !runtimeNames.has(name));
	const show = (names: string[]) =>
		`${names.length}: ${names.slice(0, 20).join(", ") || "(none)"}${names.length > 20 ? ", …" : ""}`;
	return `tool selection snapshot differs (source candidate=${candidate.source}, runtime=${runtime.source}; missing=${show(missing)}; extra=${show(extra)})`;
}

/** Map a guard-level failure code to the session-data refusal vocabulary. */
function guardRefusalCode(code: TranscriptGuardErrorCode): SessionDataRefusalCode {
	switch (code) {
		case "writer_conflict":
			return "writer_conflict";
		case "write_guard_uncertain":
			return "write_guard_uncertain";
		case "fingerprint_mismatch":
			return "fingerprint_mismatch";
		default:
			return "write_guard_unavailable";
	}
}

/** Artifact identity from the clean Li build receipt; missing/dirty receipts fail closed. */
function getRuntimeBuildHash(): string {
	try {
		const receiptPath = join(getPackageDir(), "dist", "li-build-receipt.json");
		if (!existsSync(receiptPath)) return "unavailable";
		const receipt = parseJsonStrict(readFileSync(receiptPath, "utf8"));
		if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) return "unavailable";
		const record = receipt as Record<string, unknown>;
		if (
			record.packageName !== PACKAGE_NAME ||
			record.baseVersion !== VERSION ||
			record.gitDirty !== false ||
			record.gitDirtyPathCount !== 0 ||
			record.artifactAlgorithm !== "sha256" ||
			typeof record.artifactHash !== "string" ||
			!/^[a-f0-9]{64}$/.test(record.artifactHash)
		) {
			return "unavailable";
		}
		return record.artifactHash;
	} catch {
		return "unavailable";
	}
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _promptPreflightCount = 0;
	private _agentRunAbortRequested = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Delivery IDs aligned with `_steeringMessages`; undefined marks human/TUI input. */
	private _steeringDeliveryIds: Array<number | undefined> = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Delivery IDs aligned with `_followUpMessages`; undefined marks human/TUI input. */
	private _followUpDeliveryIds: Array<number | undefined> = [];
	/** Queued user messages whose images are normalized when they are delivered. */
	private _queuedMessagesWithImages = new WeakSet<AgentMessage>();
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: AgentMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];
	/**
	 * External results received through `sendCustomMessage`/`sendUserMessage`, keyed by delivery id.
	 * The session owns every delivery at the API boundary, so an abort/Esc cannot lose what was
	 * already received: the abort-recovery coordinator reconciles them into one follow-up request.
	 */
	private readonly _externalDeliveries = new Map<number, ExternalDeliveryRecord>();
	private _externalDeliverySeq = 0;
	/** Message object → delivery id, for identity-stable state transitions and request reconciliation. */
	private readonly _deliveryIdByMessage = new WeakMap<object, number>();
	/** Sequence high-water mark when the active run started; delivery ids above it belong to this run. */
	private _epochStartSeq = 0;
	/** Delivery id of the external message that initiated the active run, when one did. */
	private _epochInitiatingId: number | undefined = undefined;
	private _epochActive = false;
	/** Esc/abort recovery window: from the abort request until the recovery batch freeze. */
	private _abortRecoveryPending = false;
	/** Extension-user admissions in flight while the recovery preflight is still open. */
	private _recoveryRunPreparing = false;
	/** True while the recovery/batch run itself is the active run (cleared at settle). */
	private _recoveryBatchActive = false;
	/** Set by a repeated Esc: the next recovery pass demotes epoch deliveries instead of re-running them. */
	private _escapeDemotePending = false;
	private _recoveryAdmissionCount = 0;
	private _recoveryAdmissionWaiters: Array<() => void> = [];
	/** Monotonic provider-request generation; delivery inclusion is reconciled per generation. */
	private _requestGeneration = 0;
	/** Generations whose request settled normally (assistant response without abort/error). */
	private readonly _settledRequestGenerations = new Set<number>();
	/** Compaction terminal drain batches remaining external entries into one run after Escape. */
	private _deferredCompactionAbortBatch = false;
	/** External entries whose admission gates completed while a newer TUI prompt regained priority. */
	private _pendingCompactionAbortBatchItems: PreparedCompactionDelivery[] = [];
	/** After a frozen compaction batch cutoff, external callbacks use the ordinary Agent queues. */
	private _compactionBatchFrozen = false;
	/**
	 * Extension-originated messages held while compaction is active or its terminal events are
	 * being dispatched. TUI handoff items are prepended at terminal dispatch; extension items
	 * keep FIFO order behind them. Entries are admitted at most once.
	 */
	private _deferredCompactionEntries: DeferredCompactionEntry[] = [];
	/** Depth of the terminal-dispatch barrier covering compaction_end dispatch + queue handoff/drain. */
	private _compactionTerminalBarrierDepth = 0;
	/** Guards the drain loop so re-entrant terminal dispatches leave ordering to the outer drain. */
	private _drainingDeferredCompactionEntries = false;
	/** Deferred items wait here until the prior TUI batch or extension run has settled. */
	private _deferredExtensionsWaitingForTui = false;
	/** UI surfaces (e.g. InteractiveMode) that hand their compaction queue to the session at terminal events. */
	private readonly _compactionQueueParticipants = new Set<CompactionQueueParticipant>();

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	/** True only when the interactive Escape handler cancelled compaction; extension cancellation keeps old drain semantics. */
	private _escCompactionAbortRequested = false;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantMessage: AssistantMessage | undefined;
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _isBeforeSettle = false;
	private _abortDuringBeforeSettle = false;
	private _isEmittingAgentSettled = false;
	private readonly _deferredSettledActions: Array<() => Promise<void>> = [];

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool of that loadout or the next agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	/**
	 * Durable namespace owner per restored tool name, recorded in the selection snapshot (or learned
	 * when the tool registered). Survives the first-run cutoff with `_restoredToolNames`, so a tool
	 * that registers late still activates only under its recorded selection.
	 */
	private _restoredToolOwners = new Map<string, string>();
	/**
	 * Names explicitly dropped from the selection by a loadout change. Late registration must not
	 * resurrect them through restore or first-discovery activation; naming one again clears it.
	 */
	private _deactivatedToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Logical tool selection recorded before registry availability, allowlist, and exposure filters. */
	private _selectedToolNames = new Set<string>();
	/** Whether the selection base comes from the default set or an explicit replacement. */
	private _toolSelectionSource: ToolSelectionSnapshot["source"] = "default";
	/** Selection authority for late tool registration; undefined keeps registration-time defaults. */
	private _lateActivationToolNames: ReadonlySet<string> | undefined;
	/** Whether the restored selection may still absorb current default candidates at late registration. */
	private _lateMergeDefaults = false;
	/** Tool names the restored transcript already mentions; late registrations never re-add these. */
	private _lateKnownToolNames: ReadonlySet<string> = new Set();
	/**
	 * Set by this instance's first provider request (SPEC-2026-11-06 r6 C5). After it, late
	 * default-active registrations no longer self-activate — including on sessions whose restore
	 * never ran (no transcript), where the old `_lateActivationToolNames === undefined` gate would
	 * have kept auto-activating them forever.
	 */
	private _lateRegistrationCutoff = false;
	/** Default-active extension/SDK tool names, including registrations filtered from the active registry. */
	private _registeredDefaultExtensionToolNames: ReadonlySet<string> = new Set();
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	// Set by bindExtensions(): reload() restarts extensions only if the host started them.
	private _extensionsBound = false;

	private _modelRuntime: ModelRuntime;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;
	private _agentDir: string;
	private _leaseRegistry: SessionOpenLeaseRegistry | undefined;
	private _sessionOpenLease: LeaseRecord | undefined;
	private _sessionAccessGuard: TranscriptWriteGuard | undefined;
	/** Sole eviction-certificate issuer token for this manager (module-private capability). */
	private readonly _evictionIssuer: object;
	private _sessionAccessUnguarded = true;
	private _sessionAccessFailure: string | undefined;
	private _ownerStrict = false;
	private _ownerKind: OwnerKind = "tui";
	private _uiPendingCount = 0;
	private _promptAdmissionCount = 0;
	private readonly _promptAdmissionTokens = new Set<symbol>();
	private readonly _promptAdmissionContext = new AsyncLocalStorage<symbol>();
	/**
	 * Shared admission gate (SPEC-2026-12-07 A0): one preflight→commit at a
	 * time for the remote-inject lane. `submitUserTurn` is exclusive — it waits
	 * for every in-flight local preflight and any prior submit. Local
	 * `prompt()` calls keep their historical concurrency (several local
	 * preflights may overlap, #9154) but wait while a submit reservation is
	 * active, so a local keypress can never commit inside a remote preflight.
	 * A nested call from inside an input-hook preflight waits bounded (6 s) for
	 * the outer preflight to settle: fire-and-forget spawns then proceed as
	 * fresh requests, while awaited nesting — which can never settle — expires
	 * into `reentrant_not_supported` instead of deadlocking.
	 */
	private _admissionGateIdleWaiters: Array<() => void> = [];
	private _admissionSubmitReservation: AdmissionGateReservation | undefined;
	private readonly _localAdmissionReservations = new Set<symbol>();
	/**
	 * Await-chain marker for reentrancy: `preflight` (input hooks) applies the
	 * bounded nested wait described above; `command` (extension command
	 * handlers) treats a nested call as a fresh request — handlers routinely
	 * fire-and-forget a prompt and then inspect admission state.
	 */
	private readonly _admissionGateContext = new AsyncLocalStorage<{
		token: symbol;
		kind: "preflight" | "command";
	}>();
	/** Bumped synchronously by signalAbort(); a commit whose captured epoch differs is aborted_before_start. */
	private _admissionAbortEpoch = 0;
	/** In-flight steer/followUp admissions; beginSessionHandoff must refuse while > 0. */
	private _queueAdmissionCount = 0;
	private _handoffAdmissionLocked = false;
	private _pendingHandoffToken: string | undefined;
	private _detachedOwnerLease: LeaseRecord | undefined;
	private _ownerHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
	private _heldSessionDataLock: HeldSessionDataLock | undefined;
	private _sessionDataAdmissionLocked = false;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		this.sessionManager.setWriteGate(() => this._sessionWriteGateRefusal());
		this._evictionIssuer = getEvictionIssuer(this.sessionManager);
		this._installAgentSessionDataAdmissionGuards();
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._agentDir = config.agentDir ?? "";
		this._ownerStrict = resolveOwnerStrictMode(config.writerEnforcement);
		this._ownerKind = config.ownerKind ?? "tui";
		this._modelRuntime = config.modelRuntime;
		if (this._agentDir) {
			const buildHash = getRuntimeBuildHash();
			this._leaseRegistry = SessionOpenLeaseRegistry.open(this._agentDir, { runtime: APP_NAME, buildHash });
			this._acquireSessionOpenLeaseIfNeeded();
		}
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		this._toolSelectionSource = this._usesDefaultTools ? "default" : "explicit";
		if (this._usesDefaultTools) {
			this._selectedToolNames = new Set(
				applyToolModifiers(
					this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
					this._defaultToolModifiers,
				),
			);
		} else if (config.allowedToolNames) {
			// Exact explicit names may be unavailable at startup; keep them in the selection
			// snapshot. Wildcard entries are expanded against registered names in the registry refresh.
			this._selectedToolNames = new Set(config.allowedToolNames.filter((name) => !name.includes("*")));
		}
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installSnapshotMetadataProjection();
		this._installAgentForcedPromptProjection();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		if (this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}
		if (runtimeStreamFunctions.get(this.agent.streamFunction) === this._modelRuntime) {
			return { model, thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && model.id === message.model ? model : undefined;
	}

	/**
	 * Branch for hot paths that only scan latest-of-type/tail state: resident
	 * payloads when evicted (keep-set guarantees the needed entries), full
	 * branch otherwise. Public `getBranch()` keeps full-history semantics.
	 */
	private _hotBranch(): SessionEntry[] {
		return this.sessionManager.isFullyResident()
			? this.sessionManager.getBranch()
			: this.sessionManager.getResidentBranch();
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = this._hotBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		let recorded = getBranchSelection(branch, getModel);
		if (!recorded && !this.sessionManager.isFullyResident()) {
			// The only selection evidence may be a dropped physical assistant
			// response; resident settings were proven from the full path
			// before the swap, so they carry that model without rehydrating.
			recorded = this.sessionManager.getResidentSettings()?.model ?? undefined;
		}
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: (context) => this._beforeToolCall(context, parentId),
					afterToolCall: (context) => this._afterToolCall(context, parentId),
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(model: Model<any>, projection: SessionProjection): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this._hotBranch()).tokens,
			model.contextWindow,
			this.settingsManager.getCompactionSettings(this.model),
		);
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model) || !this._exceedsCompactionThreshold(model, projection)) {
			return { ...context, messages: projection.messages };
		}
		await this._runAutoCompaction("threshold", false);
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			// Request-start boundary for delivery reconciliation: inclusion in this generation only
			// counts as settled when the request settles normally; an aborted or failed generation
			// rejoins the abort-recovery batch.
			this._requestGeneration++;
			const failed = this._failedResponse;
			this._failedResponse = undefined;
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: projection.messages.map((message) => {
						if (message.role !== "system" || !message.toolSelectionSnapshot) return message;
						const { toolSelectionSnapshot: _snapshot, ...rest } = message;
						return rest as SystemMessage;
					}),
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			// Reconcile deliveries in the canonical provider snapshot. Custom-message projection
			// clones messages, so resolve those through their durable entry ID rather than object
			// identity; queued messages not yet persisted are still the same object.
			const projectedEntryIds = new Set(projection.entries.map((entry) => entry.sourceEntry.id));
			for (const record of this._externalDeliveries.values()) {
				const projectedById =
					record.canonicalEntryId !== undefined && projectedEntryIds.has(record.canonicalEntryId);
				const projectedByIdentity = context.messages.some((message) => this._deliveryRecordFor(message) === record);
				if (projectedById || projectedByIdentity) {
					record.state = "included";
					record.includedGeneration = this._requestGeneration;
				}
			}
			const model = previous?.model ?? this.agent.state.model;
			const thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			if (!isVirtualModel(model)) return { ...previous, context, model, thinkingLevel };

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this._hotBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				await this._runAutoCompaction("threshold", false);
				({ previous, context } = await prepare());
			}
			return { ...previous, context, model: route.model, thinkingLevel: route.thinkingLevel };
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const boundary = await this._extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
			},
			(entries) => this._buildBoundaryContext(entries, "turn_end"),
		);
		this._commitBoundaryDrafts(boundary.entries);
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn.context);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			const snapshotEvent = this._toolSelectionSnapshotEvent();
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			const priorMessages = [...(previousSnapshot?.messages ?? [])];
			let snapshotAttached = false;
			if (snapshotEvent && !updateMessage) {
				for (let index = priorMessages.length - 1; index >= 0; index--) {
					const message = priorMessages[index];
					if (message.role !== "system") continue;
					priorMessages[index] = { ...message, toolSelectionSnapshot: snapshotEvent.toolSelectionSnapshot };
					snapshotAttached = true;
					break;
				}
			}
			if (snapshotEvent && !snapshotAttached && !updateMessage) {
				const insertIndex = priorMessages.findIndex((message) => message.role !== "system");
				priorMessages.splice(insertIndex === -1 ? priorMessages.length : insertIndex, 0, snapshotEvent);
			}
			const preparedMessages = [
				...priorMessages,
				...(updateMessage
					? [
							{
								...updateMessage,
								...(snapshotEvent ? { toolSelectionSnapshot: snapshotEvent.toolSelectionSnapshot } : {}),
							},
						]
					: []),
			];
			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: preparedMessages.length > 0 ? preparedMessages : undefined,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		const projection = this._createBoundaryPreviewManager(drafts).buildSessionProjection();
		const pendingMessages = this._getPendingBoundaryMessages();
		const llmMessages = convertToLlm(projection.messages);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end"
					? this.agent.hasQueuedMessages()
					: finalRole === "assistant" && this.agent.hasQueuedMessages()),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	/** Report observer errors without letting a throwing error listener corrupt compaction state. */
	private _reportCompactionObserverError(event: string, error: unknown): void {
		try {
			this._extensionRunner.emitError({
				extensionPath: "<compaction-terminal>",
				event,
				error: error instanceof Error ? error.message : String(error),
			});
		} catch {
			// Error listeners are observers too; one must not create a contradictory terminal outcome.
		}
	}

	/** Emit a terminal compaction event to every listener even if one listener throws. */
	private _emitCompactionEnd(event: Extract<AgentSessionEvent, { type: "compaction_end" }>): void {
		for (const listener of this._eventListeners) {
			try {
				listener(event);
			} catch (error) {
				this._reportCompactionObserverError("compaction_end_listener", error);
			}
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _resolveIdleWaitIfIdle(): void {
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	private async _emitAgentSettled(errorMessage?: string): Promise<void> {
		this._cacheWarmer?.onAgentSettled();
		this._isAgentRunActive = false;
		this._recoveryBatchActive = false;
		this._isEmittingAgentSettled = true;
		try {
			const aborted = this._agentRunAbortRequested;
			const event = {
				type: "agent_settled" as const,
				aborted,
				...(errorMessage !== undefined ? { error: errorMessage } : {}),
			};
			await this._extensionRunner.emit(event);
			// Per-listener isolation: one throwing observer must not starve later
			// listeners (the bridge subscriber included) of the settle signal.
			for (const listener of this._eventListeners) {
				try {
					listener(event);
				} catch (error) {
					this._reportCompactionObserverError("agent_settled_listener", error);
				}
			}
		} catch (error) {
			// Observer failures must never skip the deferred drain below: deferred
			// admissions are owed a settle, not an orphaned promise.
			this._reportCompactionObserverError("agent_settled_listener", error);
		} finally {
			this._isEmittingAgentSettled = false;
		}

		const deferred = this._deferredSettledActions.splice(0);
		if (deferred.length > 0) {
			try {
				for (const action of deferred) await action();
			} finally {
				this._resolveIdleWaitIfIdle();
			}
		}
		// Deferred entries postponed behind a prior TUI/extension run are admitted only after
		// that run settles. The drain acknowledges any newly started extension run at its start.
		if (this._deferredExtensionsWaitingForTui && !this._isAgentRunActive && !this.agent.hasQueuedMessages()) {
			this._deferredExtensionsWaitingForTui = false;
			await this._drainDeferredCompactionEntries();
		}
		// Esc recovery runs after everything the run owned has settled, so the recovery batch is
		// the only active work; compaction-owned queues take precedence and recover via their
		// terminal handoff instead.
		await this._maybeRunAbortRecovery();
		this._resolveIdleWaitIfIdle();
	}

	/** Close the active abort epoch; terminal deliveries are released, pending ones stay owned. */
	private _closeEpoch(): void {
		this._epochActive = false;
		this._epochInitiatingId = undefined;
		if (this._abortRecoveryPending) return;
		// Keep received/accepted/queued deliveries across run boundaries: compaction, a pending
		// queue poll, or the next real prompt may still own them. Only terminal deliveries can
		// be dropped; a later compaction/abort must not lose an older deferred result.
		for (const [id, record] of this._externalDeliveries) {
			if (record.state === "included" || record.state === "persisted" || record.handled) {
				this._externalDeliveries.delete(id);
			}
		}
		this._settledRequestGenerations.clear();
	}

	/**
	 * Esc/abort recovery gate: runs once, after the aborted run has settled and while no
	 * compaction machinery owns queued work. Every external delivery received in the aborted
	 * run's epoch that never reached a settled provider request joins ONE follow-up request.
	 */
	private async _maybeRunAbortRecovery(): Promise<void> {
		if (this._epochActive && !this._abortRecoveryPending) {
			this._closeEpoch();
		}
		if (!this._abortRecoveryPending) return;
		if (
			this._isAgentRunActive ||
			this._isCompactionInProgress() ||
			this._hasDeferredCompactionActivity() ||
			this.isCompacting
		) {
			// Compaction owns the queued work right now (single queue owner); its terminal
			// dispatch drains and then re-enters this gate.
			return;
		}
		await this._runAbortRecovery();
	}

	/** Resolve when every extension-user admission received before the recovery cutoff ran its gates. */
	private _waitForRecoveryAdmissions(): Promise<void> {
		if (this._recoveryAdmissionCount === 0) return Promise.resolve();
		return new Promise<void>((resolve) => this._recoveryAdmissionWaiters.push(resolve));
	}

	private _finishRecoveryAdmission(): void {
		this._recoveryAdmissionCount--;
		if (this._recoveryAdmissionCount !== 0) return;
		const waiters = this._recoveryAdmissionWaiters;
		this._recoveryAdmissionWaiters = [];
		for (const resolve of waiters) resolve();
		// An admission that ends handled/errored may leave no run behind; idle waiters (e.g. a
		// concurrent waitForIdle) must still resolve instead of hanging on the next event.
		this._resolveIdleWaitIfIdle();
	}

	/** Membership of the active abort epoch: the initiating delivery plus everything received after run start. */
	private _collectEpochDeliveries(): ExternalDeliveryRecord[] {
		const records: ExternalDeliveryRecord[] = [];
		for (const record of this._externalDeliveries.values()) {
			const inEpoch = record.id === this._epochInitiatingId || record.id > this._epochStartSeq;
			if (inEpoch) records.push(record);
		}
		return records.sort((a, b) => a.id - b.id);
	}

	/** Whether an Agent-queued message belongs to the active abort epoch (safe to reclaim). */
	private _isEpochDeliveryMessage(message: AgentMessage): boolean {
		if (!this._epochActive) return false;
		const id = this._deliveryIdByMessage.get(message);
		return id !== undefined && (id === this._epochInitiatingId || id > this._epochStartSeq);
	}

	/**
	 * Normalize a recovery/batch start message's images once, after before_agent_start, so the
	 * resize profile follows the model the hook may have selected — the same ordering as the
	 * normal prompt path. The delivery record's text/images absorb the resize hints so later
	 * reconciliations (transcript projection, recovery replay guards) stay consistent.
	 */
	private async _normalizeBatchStartMessage(message: AgentMessage): Promise<void> {
		if (message.role !== "user") return;
		const deliveryId = this._deliveryIdByMessage.get(message);
		if (deliveryId === undefined) return;
		const record = this._externalDeliveries.get(deliveryId);
		if (!record || record.kind !== "user" || !record.images?.length || record.imagesNormalized) return;
		const normalized = await this._normalizePromptImages(record.images);
		record.images = normalized.images;
		record.imagesNormalized = true;
		if (normalized.hints.length > 0) {
			record.text = `${record.text ?? ""}\n\n${normalized.hints.join("\n")}`;
		}
		const content: (TextContent | ImageContent)[] = [{ type: "text", text: record.text ?? "" }];
		if (record.images.length > 0) content.push(...record.images);
		message.content = content;
	}

	/** Repeated-Esc stop: keep the content for the next real user prompt instead of auto-running it. */
	private _demoteRecordToNextTurn(record: ExternalDeliveryRecord): void {
		if (record.kind === "user") {
			const content: (TextContent | ImageContent)[] = [{ type: "text", text: record.text ?? "" }];
			if (record.images?.length) content.push(...record.images);
			this._pendingNextTurnMessages.push({ role: "user", content, timestamp: Date.now() });
		} else if (record.kind === "custom" && record.message) {
			this._pendingNextTurnMessages.push(record.message);
		}
		record.deliverAs = "nextTurn";
		record.handled = true;
	}

	/**
	 * Build one follow-up run that reconciles every delivery of the aborted epoch that never
	 * reached a settled provider request. Trigger-eligible deliveries start the run together with
	 * the no-trigger notifications of the same snapshot, one message per delivery, FIFO order;
	 * a no-trigger-only snapshot just persists what is not on the transcript yet.
	 */
	private async _runAbortRecovery(): Promise<void> {
		const preparedMessages = new Map<number, AgentMessage>();
		let candidates: ExternalDeliveryRecord[] = [];
		while (true) {
			// Keep the window open through input/auth preflight: a callback received while an
			// admission is in flight joins the next snapshot instead of racing a second run.
			while (this._recoveryAdmissionCount > 0) await this._waitForRecoveryAdmissions();
			if (this._isAgentRunActive || this._isCompactionInProgress() || this._hasDeferredCompactionActivity()) return;
			candidates = this._collectEpochDeliveries().filter(
				(record) =>
					!record.handled &&
					record.deliverAs !== "nextTurn" &&
					// Included in a settled generation = delivered; included in an aborted
					// generation = not settled, so it rejoins the batch.
					(record.state !== "included" ||
						(record.includedGeneration !== undefined &&
							!this._settledRequestGenerations.has(record.includedGeneration))),
			);
			const usersToPrepare = candidates.filter(
				(record) => record.kind === "user" && !record.persistedOnTranscript && !preparedMessages.has(record.id),
			);
			if (usersToPrepare.length === 0) break;
			for (const record of usersToPrepare) {
				// Build raw content here; image normalization is deferred to `_prepareRun`'s
				// startMessages branch so the resize profile follows the model selected during
				// before_agent_start, exactly like a normal prompt.
				const content: (TextContent | ImageContent)[] = [{ type: "text", text: record.text ?? "" }];
				if (record.images?.length) content.push(...record.images);
				const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
				this._deliveryIdByMessage.set(message, record.id);
				preparedMessages.set(record.id, message);
			}
		}
		// Reclaim tagged messages of the CURRENT epoch so no epoch item is delivered twice.
		// Deliveries queued before this run's epoch opened stay in the Agent queues: recovery
		// cannot materialize them, so removing them here would silently lose them; the ordinary
		// queue polls deliver them later instead.
		this.agent.takeQueuedMessages((message) => this._isEpochDeliveryMessage(message));
		// Context-only custom messages buffered mid-run are still unacknowledged external results.
		for (let index = this._pendingCustomMessages.length - 1; index >= 0; index--) {
			const message = this._pendingCustomMessages[index];
			if (this._deliveryIdByMessage.has(message)) this._pendingCustomMessages.splice(index, 1);
		}
		if (candidates.length === 0) {
			this._abortRecoveryPending = false;
			this._escapeDemotePending = false;
			this._closeEpoch();
			this._resolveIdleWaitIfIdle();
			return;
		}
		if (this._escapeDemotePending) {
			// Repeated Esc = "really stop": model work stays stopped. No-trigger notifications
			// persist on the transcript; trigger-eligible deliveries are demoted to nextTurn and
			// ride along with the next real user prompt instead of starting another request.
			this._escapeDemotePending = false;
			this._abortRecoveryPending = false;
			for (const record of candidates) {
				if (record.kind === "custom" && record.message && !record.persistedOnTranscript) {
					this._appendCustomMessage(record.message);
				} else if ((record.kind === "user" || record.triggerEligibleAtReceipt) && !record.persistedOnTranscript) {
					this._demoteRecordToNextTurn(record);
				}
			}
			for (const record of candidates) {
				if (record.state === "persisted" || record.handled) this._externalDeliveries.delete(record.id);
			}
			this._closeEpoch();
			this._resolveIdleWaitIfIdle();
			return;
		}
		const hasTrigger = candidates.some((record) => record.kind === "user" || record.triggerEligibleAtReceipt);
		if (!hasTrigger) {
			// No trigger-eligible delivery: cutoff here, persist the pending notifications, never call the model.
			this._abortRecoveryPending = false;
			for (const record of candidates) {
				if (record.kind === "custom" && record.message && !record.persistedOnTranscript) {
					this._appendCustomMessage(record.message);
				}
			}
			for (const record of candidates) {
				if (record.state === "persisted") this._externalDeliveries.delete(record.id);
			}
			this._closeEpoch();
			this._resolveIdleWaitIfIdle();
			return;
		}
		// Freeze the logical request input here. Trigger results and no-trigger notifications
		// each remain separate messages in arrival order; persisted entries stay in projection.
		const startMessages: AgentMessage[] = [];
		for (const record of candidates) {
			if (record.persistedOnTranscript) continue;
			if (record.kind === "custom" && record.message) {
				startMessages.push(record.message);
			} else if (record.kind === "user") {
				const message = preparedMessages.get(record.id);
				if (message) startMessages.push(message);
			}
		}
		const triggerRecord = candidates.find((record) => record.kind === "user" || record.triggerEligibleAtReceipt);
		if (!triggerRecord) {
			this._closeEpoch();
			this._resolveIdleWaitIfIdle();
			return;
		}
		let trigger: BeforeAgentStartTrigger;
		if (triggerRecord.kind === "custom" && triggerRecord.message) {
			trigger = { messageType: "custom", message: triggerRecord.message };
		} else {
			trigger = {
				messageType: "user",
				prompt: triggerRecord.text ?? "",
				images: triggerRecord.images,
			};
		}
		// Keep ownership through `_prepareRun` and before_agent_start. The recovery finalizer
		// opens the logical request cutoff after those async gates and before provider transforms.
		try {
			await this._startRun(trigger, undefined, { startMessages, keepNextTurn: true, recoveryBatch: true });
		} finally {
			this._resolveIdleWaitIfIdle();
		}
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// An abort requested while the run was starting, e.g. during before_agent_start, stops it
		// here. agent_start is awaited before the first request.
		if (event.type === "agent_start" && this._agentRunAbortRequested) this.agent.abort();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const messageText = contentText(event.message.content, "");
			const deliveryId = this._deliveryRecordFor(event.message)?.id;
			// Prefer the external delivery ID when duplicate text is queued; otherwise remove
			// the first matching human/TUI item, never an external item with the same content.
			const steeringIndex = this._steeringMessages.findIndex(
				(text, index) =>
					text === messageText &&
					(deliveryId === undefined
						? this._steeringDeliveryIds[index] === undefined
						: this._steeringDeliveryIds[index] === deliveryId),
			);
			if (steeringIndex !== -1) {
				this._steeringMessages.splice(steeringIndex, 1);
				this._steeringDeliveryIds.splice(steeringIndex, 1);
				this._emitQueueUpdate();
			} else {
				// Check follow-up queue
				const followUpIndex = this._followUpMessages.findIndex(
					(text, index) =>
						text === messageText &&
						(deliveryId === undefined
							? this._followUpDeliveryIds[index] === undefined
							: this._followUpDeliveryIds[index] === deliveryId),
				);
				if (followUpIndex !== -1) {
					this._followUpMessages.splice(followUpIndex, 1);
					this._followUpDeliveryIds.splice(followUpIndex, 1);
					this._emitQueueUpdate();
				}
			}
			// Normalize queued images at delivery, before events and persistence see the message,
			// so they get the same resize as idle prompts with the current model's limits (#11738).
			if (this._queuedMessagesWithImages.has(event.message)) {
				this._queuedMessagesWithImages.delete(event.message);
				await this._normalizeQueuedMessageImages(event.message);
			}
		}

		// Emit to extensions first, then notify public listeners.
		await this._emitExtensionEvent(event);
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			const existingSessionFile = this.sessionManager.getSessionFile();
			if (this.sessionManager.isPersisted() && existingSessionFile && existsSync(existingSessionFile)) {
				// Revalidate before mutating the in-memory tree: a cached OS shared guard
				// alone cannot detect that another process claimed the lease between appends.
				this._acquireSessionOpenLeaseIfNeeded();
				await this._ensureSessionAccessGuard();
			}
			let entryId: string | undefined;
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry — unless abort recovery reconciled this delivery
				// into the request from its existing canonical entry (no duplicate append).
				const deliveryRecord = this._deliveryRecordFor(event.message);
				entryId = deliveryRecord?.persistedOnTranscript
					? undefined
					: this.sessionManager.appendCustomMessageEntry(
							event.message.customType,
							event.message.content,
							event.message.display,
							event.message.details,
						);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				entryId = this.sessionManager.appendMessage(event.message);
			}
			if (entryId) {
				this._entryIdsByMessage.set(event.message, entryId);
				const deliveryRecord = this._deliveryRecordFor(event.message);
				if (deliveryRecord) {
					// Remember the canonical append: recovery must not duplicate transcript entries,
					// and request projection resolves deliveries through this stable entry ID.
					deliveryRecord.state = "persisted";
					deliveryRecord.persistedOnTranscript = true;
					deliveryRecord.canonicalEntryId = entryId;
				}
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere
			this._acquireSessionOpenLeaseIfNeeded();
			await this._ensureSessionAccessGuard();

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._lastAssistantMessage = assistantMsg;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}
				// A request generation settles with its completed assistant message: deliveries
				// first included in a settled generation are final; an aborted or failed generation
				// rejoins the abort-recovery batch.
				if (assistantMsg.stopReason !== "aborted" && assistantMsg.stopReason !== "error") {
					this._settledRequestGenerations.add(this._requestGeneration);
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy, so match it by source entry as well.
		const entryId = this._findPersistedMessageEntryId(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		void this.releaseSessionDataAccess();
		this._disconnectFromAgent();
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether an in-place session refresh currently blocks input and transcript writes. */
	get isSessionDataLocked(): boolean {
		return this._sessionDataAdmissionLocked;
	}

	/**
	 * Whether the session has no active agent run, compaction, branch summary, retry, queued
	 * continuation, or deferred compaction queue work (terminal dispatch + drain included).
	 */
	get isIdle(): boolean {
		return (
			!this._isAgentRunActive &&
			!this.isCompacting &&
			!this._abortRecoveryPending &&
			!this._recoveryRunPreparing &&
			this._recoveryAdmissionCount === 0 &&
			// Agent queues count as pending work (single admission boundary contract): a late
			// callback queued after a recovery cutoff must keep isIdle false until it is delivered.
			!this.agent.hasQueuedMessages() &&
			!this._hasDeferredCompactionActivity()
		);
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt(this._runSystemPromptOptions ?? this._baseSystemPromptOptions);
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	setActiveToolsByName(toolNames: string[], callerExtensionPath?: string): void {
		this._throwIfSessionDataLocked();
		const previousActive = this.getActiveToolNames();
		const previousSelected = new Set(this._selectedToolNames);
		// A replacement drops selected-but-unavailable intent; only an additive
		// change over a non-empty active set preserves it. With an empty active set
		// every() is vacuously true, which would union stale intent into a
		// deliberate replacement (SPEC-2026-11-06 r6 C3).
		const preservesCurrentLoadout =
			previousActive.length > 0 && previousActive.every((name) => toolNames.includes(name));
		// Extensions often add one tool via getActiveTools() + [name]. Preserve selected-but-
		// unavailable restore intent for that additive change; a replacement that drops any
		// currently active tool replaces the old snapshot intent too.
		const deactivatesRestoredTool = previousActive.some(
			(name) => !toolNames.includes(name) && this._restoredToolNames.has(name),
		);
		// An extension removing only its own tools is not a loadout replacement; dropping tools
		// owned by others (or builtins) is, and must also drop restored names still pending
		// registration — they are not in `previousActive` to trip the check above.
		const replacesOtherTools =
			callerExtensionPath !== undefined &&
			previousActive.some(
				(name) =>
					!toolNames.includes(name) && this._toolDefinitions.get(name)?.sourceInfo.path !== callerExtensionPath,
			);
		const unavailableSelection = [
			...new Set([
				...(preservesCurrentLoadout
					? [...this._selectedToolNames].filter((name) => !this._toolRegistry.has(name))
					: []),
				// If an extension only removes its own newly registered tool, preserve other transcript tools
				// still waiting for MCP registration. Replacing a restored tool loadout drops those pending names.
				...(!deactivatesRestoredTool && !replacesOtherTools
					? [...this._pendingToolNames].filter((name) => this._restoredToolNames.has(name))
					: []),
			]),
		];
		for (const name of previousSelected) {
			if (!toolNames.includes(name) && !unavailableSelection.includes(name)) this._deactivatedToolNames.add(name);
		}
		for (const name of toolNames) this._deactivatedToolNames.delete(name);
		this._selectedToolNames = new Set([...toolNames, ...unavailableSelection]);
		if (this._lateActivationToolNames) {
			this._lateActivationToolNames = new Set(this._selectedToolNames);
			this._lateMergeDefaults = false;
		}
		this._pendingToolNames = new Set(
			[...toolNames, ...unavailableSelection].filter((name) => !this._toolRegistry.has(name)),
		);
		this._setActiveTools(toolNames);
		if (deactivatesRestoredTool) this._pendingToolNames.clear();
	}
	private _setActiveTools(toolNames: string[]): void {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._rebuildSystemPrompt(tools.map((tool) => tool.name));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
	 * to tools restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		return this._getToolExposure(name) !== "direct" && this._toolRegistry.has("tool_search");
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => {
			const exposure = this._getToolExposure(tool.name);
			return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
		});
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		// Preserve logical selection intent across registry/exposure filtering, as Li snapshots
		// must remember selected-but-unavailable extension tools for later registration.
		this._selectedToolNames = new Set([...this._selectedToolNames, ...toolNames]);
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout: ToolLoadout = {
				declared: tools,
				callable: this._getCallableTools(new Set(tools.map((tool) => tool.name))),
				registered: [...this._toolRegistry.values()],
				getExposure: (name) => this._getToolExposure(name),
				getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
				getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
			};
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		this._hiddenDeclarations = hidden;
		this.agent.state.tools = declared;
		return declared;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	/**
	 * Strip the transcript-only `toolSelectionSnapshot` metadata from every request so providers
	 * never receive it. Runs after the hidden-declarations and forced-prompt projections.
	 */
	private _installSnapshotMetadataProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			let mutated = false;
			const projected = transformed.flatMap((message) => {
				if (message.role !== "system" || !message.toolSelectionSnapshot) return [message];
				mutated = true;
				const { toolSelectionSnapshot: _snapshot, ...rest } = message;
				const metadataOnly =
					rest.content === "" &&
					!rest.sections &&
					!rest.toolsAdded &&
					!rest.toolsRemoved &&
					Object.keys(rest).every((key) => ["role", "content", "timestamp"].includes(key));
				// A synthetic snapshot-only system entry preserves selection intent on a
				// compacted transcript that no longer has a system message. It is durable
				// metadata, not a provider-visible instruction.
				return metadataOnly ? [] : [rest as SystemMessage];
			});
			return mutated ? projected : transformed;
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Restore the active tool loadout for a resumed session.
	 *
	 * Precedence: an explicit current replacement (`tools` allowlist/replacement or `noTools`) never
	 * reaches this method — the session constructor applies it directly. Otherwise the latest
	 * `toolSelectionSnapshot` is the recorded selection intent and wins over declaration deltas;
	 * legacy transcripts without a snapshot replay the recorded deltas. A default-source selection
	 * merges current default candidates the transcript has never mentioned, so a resumed session
	 * gains newly added default-active tools; an explicit-source selection keeps its recorded names
	 * exactly. A replayed empty selection stays empty, and a legacy transcript with no tool
	 * history at all is unknown state restored to current defaults silently. Modifiers,
	 * `excludeTools`, the allowlist, exposure, and registry availability apply after the base
	 * selection.
	 * @param modifiers `+name`/`-name` entries applied to the resolved loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[] = []): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		this._restoredToolOwners.clear();
		this._deactivatedToolNames.clear();
		const messages = this.sessionManager.buildSessionContext().messages;
		// When evicted, the generation-keyed tool-state summary proven at the
		// eviction swap (or rebuilt from the anchor-checked full branch)
		// supplies exactly the inputs below; a stale summary is never served
		// because getToolStateSummary rebuilds on generation mismatch.
		const summary = this.sessionManager.isFullyResident() ? undefined : this.sessionManager.getToolStateSummary();
		const systemMessages = summary
			? []
			: this.sessionManager
					.getBranch()
					.flatMap((entry) =>
						entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
					);
		const snapshot = summary ? summary.latestSnapshot : getLatestToolSelectionSnapshot(systemMessages);
		const hasCurrentSystemMessage = summary
			? summary.hasSystemMessages
			: getCurrentSystemMessage(systemMessages) !== undefined;
		if (!snapshot && !hasCurrentSystemMessage && messages.length === 0) return;
		this._selectedToolNames = new Set();
		const knownNames = summary ? new Set(summary.knownNames) : getTranscriptKnownToolNames(systemMessages);
		const previouslySelectedNames = summary
			? new Set(summary.previouslySelectedNames)
			: new Set(systemMessages.flatMap((message) => message.toolSelectionSnapshot?.selectedNames ?? []));
		const candidates = this._defaultCandidateNames().filter(
			(name) => !knownNames.has(name) && !previouslySelectedNames.has(name),
		);
		const deltaHistory = summary ? summary.hasDeltas : hasToolStateDeltas(systemMessages);
		const replayedCurrentToolNames = summary
			? summary.currentToolNames
			: getCurrentTools(systemMessages).map((tool) => tool.name);

		let baseNames: string[];
		if (snapshot) {
			this._toolSelectionSource = snapshot.source;
			if (snapshot.source === "explicit") {
				// Recorded explicit selection: keep the names exactly, never merge defaults.
				this._lateMergeDefaults = false;
				baseNames = [...snapshot.selectedNames];
			} else if (snapshot.selectedNames.length > 0) {
				this._lateMergeDefaults = true;
				baseNames = [...snapshot.selectedNames, ...candidates];
			} else if (deltaHistory) {
				// An empty default selection backed by tool history stays empty: the transcript
				// records a real selection that ended empty, so never merge unknown candidates.
				this._lateMergeDefaults = false;
				baseNames = [];
			} else {
				// Without any delta the empty selection only marks default mode, so current
				// defaults apply silently.
				this._lateMergeDefaults = true;
				baseNames = candidates;
			}
		} else {
			// Legacy transcript without a snapshot: replay deltas when present; if there
			// are none, keep the existing conservative default migration but do it silently.
			const replayed = replayedCurrentToolNames;
			if (!deltaHistory) {
				this._lateMergeDefaults = true;
				baseNames = candidates;
			} else if (replayed.length === 0) {
				this._lateMergeDefaults = false;
				baseNames = [];
			} else {
				this._lateMergeDefaults = true;
				baseNames = [...replayed, ...candidates];
			}
		}
		const names = applyToolModifiers(baseNames, modifiers);
		// Keep upstream late-registration semantics for names actually recorded on this branch.
		this._restoredToolNames = new Set(applyToolModifiers(replayedCurrentToolNames, modifiers));
		this._lateActivationToolNames = new Set(names);
		this._lateKnownToolNames = new Set([...knownNames, ...previouslySelectedNames]);
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		// Owners recorded with the selection let an extension reconnect exactly the servers whose
		// tools were restored, without reversing ownership from sanitized tool names.
		for (const [name, owner] of Object.entries(snapshot?.toolOwners ?? {})) {
			if (names.includes(name)) this._restoredToolOwners.set(name, owner);
		}
		this._setActiveTools(names);
	}

	private _defaultCandidateNames(): string[] {
		if (!this._usesDefaultTools) return [];
		const settingNames = applyToolModifiers(
			this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
			this._defaultToolModifiers,
		);
		return [...new Set([...settingNames, ...this._registeredDefaultExtensionToolNames])];
	}

	private _currentToolSelectionSnapshot(): ToolSelectionSnapshot {
		const toolOwners: Record<string, string> = {};
		for (const name of this._selectedToolNames) {
			const owner =
				this._toolDefinitions.get(name)?.definition.namespace?.name ?? this._restoredToolOwners.get(name);
			if (owner) toolOwners[name] = owner;
		}
		return {
			version: 1,
			source: this._toolSelectionSource,
			selectedNames: [...this._selectedToolNames],
			...(Object.keys(toolOwners).length > 0 ? { toolOwners } : {}),
		};
	}

	/**
	 * Restored tool names on the current branch still in the selection, with each name's durable
	 * namespace owner when recorded. Names without an owner are left for the caller to resolve
	 * from the registry after connecting its candidates.
	 */
	getRestoredToolOwners(): { names: string[]; owners: Record<string, string>; deactivatedNames: string[] } {
		// Restored and pending names, plus selected names not registered yet (for example named
		// explicitly via `--tools` on a fresh session), filtered to the live selection and allowlist.
		const candidates = new Set([
			...this._restoredToolNames,
			...this._pendingToolNames,
			...[...this._selectedToolNames].filter((name) => !this._toolRegistry.has(name)),
		]);
		const names = [...candidates].filter((name) => this._selectedToolNames.has(name) && this._isAllowedTool(name));
		const owners: Record<string, string> = {};
		for (const name of names) {
			const owner = this._restoredToolOwners.get(name);
			if (owner) owners[name] = owner;
		}
		return { names, owners, deactivatedNames: [...this._deactivatedToolNames] };
	}

	private _toolSelectionSnapshotEvent(): SystemMessage | undefined {
		const desired = this._currentToolSelectionSnapshot();
		const recorded = getLatestToolSelectionSnapshot(this.sessionManager.buildSessionContext().messages);
		if (
			recorded &&
			recorded.version === desired.version &&
			recorded.source === desired.source &&
			JSON.stringify([...recorded.selectedNames].sort()) === JSON.stringify([...desired.selectedNames].sort())
		) {
			return undefined;
		}
		return { role: "system", content: "", toolSelectionSnapshot: desired, timestamp: Date.now() };
	}

	/** Prepend a pending tool-selection snapshot event when the transcript does not record the current selection. */
	private _injectToolSelectionSnapshot(messages: AgentMessage[]): void {
		const event = this._toolSelectionSnapshotEvent();
		if (!event) return;
		// Reuse a pending system patch when possible: tool deltas and prompt section changes
		// already share this event, so snapshot metadata should not add a redundant system turn.
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role !== "system") continue;
			messages[index] = { ...message, toolSelectionSnapshot: event.toolSelectionSnapshot };
			return;
		}
		messages.push(event);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/**
	 * Start a run from a user or custom message. The session counts as busy from here on, so
	 * messages sent while before_agent_start handlers run are queued into this run instead of
	 * starting another, and an abort requested meanwhile aborts the run as soon as it exists.
	 * @param onStarted Called once the run's messages are prepared, before the first request.
	 */
	private async _startRun(
		trigger: BeforeAgentStartTrigger,
		onStarted?: () => void,
		runOptions?: RunStartOptions,
	): Promise<void> {
		this._isAgentRunActive = true;
		this._agentRunAbortRequested = false;
		if (!this._epochActive) {
			// Abort epoch of this run: every external delivery received from now on — plus the
			// external initiating message — belongs to it until the run settles or Esc recovers.
			// A fresh epoch also disarms a stale repeated-Esc demotion from an earlier abort.
			this._escapeDemotePending = false;
			this._epochActive = true;
			this._epochStartSeq = Math.min(
				this._externalDeliverySeq,
				runOptions?.epochStartSeq ?? this._externalDeliverySeq,
			);
			this._epochInitiatingId = runOptions?.epochInitiatingId;
		}
		let messages: AgentMessage[];
		if (runOptions?.recoveryBatch) {
			this._recoveryRunPreparing = true;
			this._recoveryBatchActive = true;
		}
		try {
			messages = await this._prepareRun(trigger, runOptions);
			if (runOptions?.recoveryBatch) await this._finalizeAbortRecoveryMessages(messages);
		} catch (error) {
			this._isAgentRunActive = false;
			if (runOptions?.recoveryBatch) {
				this._recoveryRunPreparing = false;
				this._recoveryBatchActive = false;
				this._abortRecoveryPending = false;
				for (const record of this._collectEpochDeliveries()) record.handled = true;
				this._closeEpoch();
			}
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			if (!runOptions?.recoveryBatch) {
				// The run already committed (active flag set, ack possibly sent)
				// but preparation failed before the provider call. Still emit the
				// settle exactly once so acked clients are never left waiting on a
				// completion signal, and deferred admissions behind this run drain.
				try {
					await this._emitAgentSettled(error instanceof Error ? error.message : String(error));
				} catch {
					// Settle observers are isolated inside _emitAgentSettled; never
					// mask the original preparation failure.
				}
			}
			this._resolveIdleWaitIfIdle();
			throw error;
		}
		// Messages held while the run was starting go before its starting messages, as they would
		// have while idle. No run exists yet, so they cannot split a tool call from its result.
		this._flushPendingBashMessages();
		this._flushPendingCustomMessages();
		onStarted?.();

		// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
		this._failedResponse = undefined;
		this._recordSelection();
		// Record the selection before the provider request, including when it is empty, so a
		// resume restores the intent instead of guessing it from declaration deltas.
		this._injectToolSelectionSnapshot(messages);
		// The first provider request is the cutoff for same-session registration reconciliation;
		// the snapshot still preserves unavailable selection intent for a later resume.
		this._pendingToolNames.clear();
		this._lateRegistrationCutoff = true;
		if (this._lateActivationToolNames) {
			this._lateActivationToolNames = new Set();
			this._lateMergeDefaults = false;
		}
		try {
			if (runOptions?.recoveryBatch || runOptions?.skipInitialSteeringPoll) {
				this._skipInitialAgentPollAfterRecoveryCutoff();
			}
			await this.agent.prompt(messages);
			while (!this._agentRunAbortRequested) {
				if (await this._handlePostAgentRun()) {
					if (this._agentRunAbortRequested) break;
					await this.agent.continue();
					continue;
				}
				if (this._agentRunAbortRequested || !(await this._runBeforeSettleBoundary())) break;
				if (this._agentRunAbortRequested) break;
				await this.agent.continue();
			}
		} finally {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = undefined;
			this._runSystemPromptOptions = undefined;
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			await this._emitAgentSettled();
		}
	}

	/** Add callbacks received during recovery's before_agent_start preflight before the provider cutoff. */
	private _skipInitialAgentPollAfterRecoveryCutoff(): void {
		// `Agent.skipNextInitialSteeringPoll()` is an @internal workspace seam. Coding-agent's
		// package check resolves Agent's built declaration, which intentionally omits that method.
		const recoveryAgent = this.agent as Agent & { skipNextInitialSteeringPoll(): void };
		recoveryAgent.skipNextInitialSteeringPoll();
	}

	private async _finalizeAbortRecoveryMessages(messages: AgentMessage[]): Promise<void> {
		const includedIds = new Set<number>();
		for (const message of messages) {
			const deliveryId = this._deliveryIdByMessage.get(message);
			if (deliveryId !== undefined) includedIds.add(deliveryId);
		}
		while (true) {
			while (this._recoveryAdmissionCount > 0) await this._waitForRecoveryAdmissions();
			const pending = this._collectEpochDeliveries().filter(
				(record) =>
					!record.handled &&
					record.deliverAs !== "nextTurn" &&
					(record.state !== "included" ||
						(record.includedGeneration !== undefined &&
							!this._settledRequestGenerations.has(record.includedGeneration))),
			);
			const unmaterialized = pending.filter(
				(record) => !record.persistedOnTranscript && !includedIds.has(record.id),
			);
			if (unmaterialized.length === 0) {
				// This is the logical request-input cutoff: after it, callbacks use the ordinary
				// Agent queues and the recovery prompt skips only their initial queue poll.
				this._recoveryRunPreparing = false;
				if (!this._agentRunAbortRequested) this._abortRecoveryPending = false;
				return;
			}
			for (const record of unmaterialized) {
				if (record.kind === "custom" && record.message) {
					messages.push(record.message);
					includedIds.add(record.id);
					continue;
				}
				if (record.kind !== "user" || record.imagesNormalized) continue;
				try {
					const normalized = await this._normalizePromptImages(record.images);
					record.images = normalized.images;
					record.imagesNormalized = true;
					if (normalized.hints.length > 0) {
						record.text = `${record.text ?? ""}\n\n${normalized.hints.join("\n")}`;
					}
					const content: (TextContent | ImageContent)[] = [{ type: "text", text: record.text ?? "" }];
					if (record.images?.length) content.push(...record.images);
					const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
					this._deliveryIdByMessage.set(message, record.id);
					messages.push(message);
					includedIds.add(record.id);
				} catch (error) {
					record.handled = true;
					this._extensionRunner.emitError({
						extensionPath: "sendUserMessage",
						event: "input",
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
	}

	/**
	 * Prepare a run and return its starting messages: compact first when needed, emit
	 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
	 * message followed by pending nextTurn messages (consumed here) and handler messages, with a
	 * system patch first when the prompt changed.
	 */
	private async _prepareRun(trigger: BeforeAgentStartTrigger, runOptions?: RunStartOptions): Promise<AgentMessage[]> {
		// Check if we need to compact before sending (catches aborted responses).
		// The starting message is sent below, so do not call agent.continue() here.
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false);
		}

		const selectedToolsBefore = this._baseSystemPromptOptions.selectedTools;
		const result = await this._extensionRunner.emitBeforeAgentStart(trigger, this._baseSystemPromptOptions);
		// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
		// which updates the live loadout instead. An explicit edit wins; otherwise the live
		// loadout is authoritative, so a setActiveTools() call is not undone here.
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (!handlerEditedTools) result.systemPromptOptions.selectedTools = this.getActiveToolNames();
		else {
			// Handler replacement intent (SPEC-2026-11-06 r6 C2): the edited list
			// replaces the selection, it does not union into it. Reset the recorded
			// intent first so _applyToolLoadout's union lands exactly on the handler's
			// list instead of resurrecting a dropped tool on the next resume.
			const previousSelection = new Set(this._selectedToolNames);
			const replacementNames = new Set(result.systemPromptOptions.selectedTools);
			for (const name of previousSelection) {
				if (!replacementNames.has(name)) this._deactivatedToolNames.add(name);
			}
			for (const name of replacementNames) this._deactivatedToolNames.delete(name);
			this._selectedToolNames = new Set();
			if (this._lateActivationToolNames) {
				this._lateActivationToolNames = new Set(result.systemPromptOptions.selectedTools);
				this._lateMergeDefaults = false;
			}
			// Names the handler dropped that were part of the declared loadout must count as
			// transcript-known: without a removal record a later resume would re-merge them as
			// untouched default candidates and undo the handler's replacement across restarts.
			const dropped = [...previousSelection].filter(
				(name) => !replacementNames.has(name) && this._toolRegistry.has(name),
			);
			if (dropped.length > 0) {
				this.sessionManager.appendMessage({
					role: "system",
					content: "",
					toolsRemoved: dropped.map((name) => ({ name })),
					timestamp: Date.now(),
				});
			}
		}

		const messages: AgentMessage[] = [];
		if (runOptions?.startMessages) {
			// Recovery/batch runs arrive with prebuilt, already-admitted messages: identity and
			// hooks were resolved when the batch was assembled. Image normalization happens NOW,
			// after before_agent_start, so the resize profile follows the model the hook may have
			// selected — mirroring the normal prompt branch below.
			for (const message of runOptions.startMessages) {
				try {
					await this._normalizeBatchStartMessage(message);
				} catch (error) {
					// Image preflight failed for this delivery: surface it once, drop only this
					// message from the batch, and never replay the record.
					const deliveryId = this._deliveryIdByMessage.get(message);
					const record = deliveryId !== undefined ? this._externalDeliveries.get(deliveryId) : undefined;
					if (record) record.handled = true;
					this._extensionRunner.emitError({
						extensionPath: "sendUserMessage",
						event: "input",
						error: error instanceof Error ? error.message : String(error),
					});
					continue;
				}
				messages.push(message);
			}
		} else if (trigger.messageType === "custom") {
			messages.push(trigger.message);
		} else {
			// Normalize images after before_agent_start so extension-driven model selection
			// determines the resize profile used for the request and history.
			const normalized = await this._normalizePromptImages(trigger.images);
			const text =
				normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
			const userMessage: AgentMessage = {
				role: "user",
				content: [{ type: "text", text }, ...normalized.images],
				timestamp: Date.now(),
			};
			if (runOptions?.epochInitiatingId !== undefined) {
				this._deliveryIdByMessage.set(userMessage, runOptions.epochInitiatingId);
			}
			messages.push(userMessage);
		}
		// Inject any pending "nextTurn" messages as context alongside the starting message.
		// Abort-recovery runs keep them: only a real user prompt may consume "nextTurn".
		if (runOptions?.keepNextTurn !== true) {
			messages.push(...this._pendingNextTurnMessages);
			this._pendingNextTurnMessages = [];
		}
		for (const msg of result.messages) {
			messages.push({
				role: "custom",
				...snapshotCustomMessage(msg),
				timestamp: Date.now(),
			});
		}
		const updateMessage = this._preparePromptAndToolLoadout(result.systemPromptOptions);
		this._runSystemPromptOptions = result.systemPromptOptions;
		if (updateMessage) messages.unshift(updateMessage);
		return messages;
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		// The previous low-level Agent run has finished processing the prior deferred item.
		// Admit the next queued entry into this existing run before deciding whether to
		// continue/retry, preserving FIFO order without starting a competing run. A pending
		// compaction-abort batch waits instead: its collector run must not start while this
		// run is still settling (_isAgentRunActive stays true until _emitAgentSettled), and
		// the settled handler re-drains for it.
		if (this._deferredExtensionsWaitingForTui && this._pendingCompactionAbortBatchItems.length === 0) {
			this._deferredExtensionsWaitingForTui = false;
			await this._drainDeferredCompactionEntries();
		}
		const message = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}
		if (!message) return this.agent.hasQueuedMessages();

		if (this._isRetryableError(message) && (await this._prepareRetry(message))) {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = message;
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (message.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: message.errorMessage,
			});
			this._retryAttempt = 0;
		}

		if (await this._checkCompaction(message)) {
			return !this._agentRunAbortRequested;
		}

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	private async _runBeforeSettleBoundary(): Promise<boolean> {
		if (!this._extensionRunner.hasHandlers("agent_before_settle")) return this.agent.hasQueuedMessages();
		this._isBeforeSettle = true;
		this._abortDuringBeforeSettle = false;
		try {
			const result = await this._extensionRunner.emitBoundary(
				{ type: "agent_before_settle", outcome: this._lastActivityOutcome },
				(entries) => this._buildBoundaryContext(entries, "agent_before_settle"),
			);
			this._commitBoundaryDrafts(result.entries);
			this._flushPendingCustomMessages();
			const finalContext = this._buildBoundaryContext([], "agent_before_settle");
			if (this._abortDuringBeforeSettle) return false;
			const shouldContinue = result.continue || this.agent.hasQueuedMessages();
			if (shouldContinue && !finalContext.canContinue) {
				if (result.continue) this._reportInvalidBoundaryContinuation("agent_before_settle");
				return false;
			}
			return shouldContinue;
		} finally {
			this._isBeforeSettle = false;
		}
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._extensionRunner.emitInput(text, images, source, streamingBehavior);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		await this._promptWithRunMode(text, options, "await-run");
	}

	/**
	 * Acquire admission-gate rights for one preflight→commit (see the gate
	 * fields for the local/submit exclusivity split). The reservation captures
	 * the abort epoch at reserve time for the commit check, and release is
	 * idempotent (commit points release early; the finally path is a no-op).
	 */
	private async _acquireAdmissionGate(
		exclusive: boolean,
		ignoreToken?: symbol,
		nestedGate?: { token: symbol; deadlineMs: number },
	): Promise<AdmissionGateReservation> {
		const waitIdle = async (): Promise<void> => {
			if (!nestedGate) {
				await this._waitForAdmissionGateIdle();
				return;
			}
			const remaining = nestedGate.deadlineMs - Date.now();
			if (remaining <= 0) {
				throw new AdmissionError(
					"reentrant_not_supported",
					"Nested prompt() on the same session from within a prompt preflight hook is not supported; send after the outer prompt settles.",
				);
			}
			await Promise.race([
				this._waitForAdmissionGateIdle(),
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, remaining);
					timer.unref?.();
				}),
			]);
		};
		if (nestedGate) {
			while (this._isAdmissionTokenActive(nestedGate.token)) await waitIdle();
		}
		if (exclusive) {
			while (
				this._admissionSubmitReservation ||
				[...this._localAdmissionReservations].some((token) => token !== ignoreToken)
			) {
				await waitIdle();
			}
		} else {
			while (this._admissionSubmitReservation && this._admissionSubmitReservation.token !== ignoreToken) {
				await waitIdle();
			}
		}
		const reservation: AdmissionGateReservation = {
			token: Symbol("admission-gate"),
			abortEpoch: this._admissionAbortEpoch,
			release: () => {},
		};
		let released = false;
		reservation.release = () => {
			if (released) return;
			released = true;
			if (exclusive) {
				if (this._admissionSubmitReservation === reservation) this._admissionSubmitReservation = undefined;
			} else {
				this._localAdmissionReservations.delete(reservation.token);
			}
			this._notifyAdmissionGateIdle();
		};
		if (exclusive) this._admissionSubmitReservation = reservation;
		else this._localAdmissionReservations.add(reservation.token);
		return reservation;
	}

	private _isAdmissionTokenActive(token: symbol): boolean {
		return this._admissionSubmitReservation?.token === token || this._localAdmissionReservations.has(token);
	}

	private _waitForAdmissionGateIdle(): Promise<void> {
		return new Promise<void>((resolve) => {
			this._admissionGateIdleWaiters.push(resolve);
		});
	}

	private _notifyAdmissionGateIdle(): void {
		const waiters = this._admissionGateIdleWaiters.splice(0);
		for (const resolve of waiters) resolve();
	}

	/** Synchronous commit fence for the remote-inject lane: deferred-expiry, generation fence + abort epoch. */
	private _throwIfAdmissionStale(admission: AdmissionCallContext, gate: AdmissionGateReservation): void {
		// Expiry is mutually exclusive with commit: if the bounded settled wait
		// already rejected this caller, the turn must not start/enqueue behind
		// its back (the client would resend and duplicate). Checked first, in
		// the same sync section as the mutation it guards.
		if (admission.settledError) {
			const error = admission.settledError;
			throw error instanceof AdmissionError
				? error
				: new AdmissionError(
						"reentrant_not_supported",
						"Admission deferred behind agent_settled expired before commit.",
					);
		}
		if (admission.fence && !admission.fence()) {
			throw new AdmissionError("generation_stale", "Owner generation changed before the turn committed.");
		}
		if (gate.abortEpoch !== this._admissionAbortEpoch) {
			throw new AdmissionError(
				"aborted_before_start",
				"Abort was signaled before the turn committed; the turn was not started.",
			);
		}
	}

	/**
	 * Synchronous abort signal primitive (no awaits): bumps the admission abort
	 * epoch and signals retry/compaction/branch-summary/agent abort. The bridge
	 * abort lane acks right after this returns; `waitForIdle()` settles apart.
	 */
	signalAbort(fence?: () => boolean): void {
		// Live fence check inside the primitive itself: a stale caller throws
		// before the epoch bump or any signal reaches the session.
		if (fence && !fence()) {
			throw new AdmissionError("generation_stale", "Owner generation changed before the abort signal.");
		}
		this._admissionAbortEpoch++;
		if (this._isAgentRunActive) {
			this._agentRunAbortRequested = true;
		}
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		if (this._isBeforeSettle) this._abortDuringBeforeSettle = true;
		this.agent.abort();
	}

	/**
	 * Submit a user turn through the shared admission gate without awaiting the
	 * run (remote-inject lane, SPEC-2026-12-07 A0/A1). Resolves at the admission
	 * commit with the final `admissionState`; the run/queue entry continues in
	 * the background. Throws {@link AdmissionError} with a wire code for every
	 * definitive refusal (busy, slash, stale, locked, compaction, reentrant,
	 * aborted-before-start).
	 */
	async submitUserTurn(input: SubmitUserTurnInput): Promise<SubmitUserTurnResult> {
		if (this._sessionDataAdmissionLocked) {
			throw new AdmissionError("locked", "Session data is locked for an in-place refresh.");
		}
		if (this._handoffAdmissionLocked || this._detachedOwnerLease) {
			throw new AdmissionError("handoff_pending", "Session handoff is pending; admission is frozen.");
		}
		let disposition: PromptDisposition | undefined;
		const admission: AdmissionCallContext = { mode: input.mode, fence: input.admissionFence };
		try {
			await this._promptWithRunMode(
				input.text,
				{
					images: input.images,
					// The session InputSource union has no remote-inject value; the wire
					// source stays bridge-level and hooks see the loopback lane as "rpc".
					source: "rpc",
					streamingBehavior: input.mode === "prompt" ? undefined : input.mode,
					expandPromptTemplates: true,
					preflightResult: (next) => {
						disposition = next;
					},
					admissionGate: { mode: input.mode, rejectSlash: true },
				},
				"ack-start",
				undefined,
				undefined,
				admission,
			);
		} catch (error) {
			if (error instanceof SessionDataLockedError) {
				throw new AdmissionError("locked", error.message);
			}
			throw error;
		}
		if (admission.settledPromise) await admission.settledPromise;
		if (admission.settledError) {
			const error = admission.settledError;
			if (error instanceof SessionDataLockedError) throw new AdmissionError("locked", error.message);
			throw error;
		}
		if (disposition === undefined) {
			throw new AdmissionError("owner_unavailable", "admission produced no disposition");
		}
		const admissionState: AdmissionState =
			disposition === "started"
				? "scheduled"
				: disposition === "queued"
					? input.mode === "steer"
						? "steered"
						: "followUp-queued"
					: "handled";
		return { admissionState, pendingWork: this._pendingSessionWorkDetails() };
	}

	/**
	 * Prompt admission shared by the public `prompt()` and the deferred compaction queue drain.
	 * `ack-start` resolves once the admitted run has started instead of when it completes, so
	 * the drain can keep queueing further items into the now-active run.
	 *
	 * Every call passes the shared per-session admission gate (A0): reservation →
	 * preflight (held) → commit (released before the run is awaited). A nested call
	 * from inside an input preflight hook waits bounded for the outer preflight to
	 * settle: fire-and-forget spawns proceed as fresh requests once it does, while
	 * awaited nesting (which can never settle) expires into `reentrant_not_supported`.
	 */
	private async _promptWithRunMode(
		text: string,
		options: PromptOptions | undefined,
		runMode: "await-run" | "ack-start",
		deliveryId?: number,
		onAdmissionComplete?: () => void,
		admission?: AdmissionCallContext,
	): Promise<void> {
		const gateContext = this._admissionGateContext.getStore();
		const gateTokenActive =
			gateContext !== undefined &&
			(this._admissionSubmitReservation?.token === gateContext.token ||
				this._localAdmissionReservations.has(gateContext.token));
		// A nested call awaited from an input hook can never settle (deadlock);
		// a fire-and-forget spawn lets the outer preflight settle first. Wait
		// bounded for the outer reservation to release, then proceed as fresh.
		const nestedGate =
			gateContext?.kind === "preflight" && gateTokenActive
				? { token: gateContext.token, deadlineMs: Date.now() + ADMISSION_NESTED_DEADLINE_MS }
				: undefined;
		// Reserve admission before the first await; otherwise a handoff can pass its
		// idle check while this prompt is still validating the cached owner guard.
		// The acquire stays inside the try so a bounded-wait rejection cannot leak
		// the admission count/token.
		const promptAdmissionToken = Symbol("prompt-admission");
		this._promptAdmissionCount++;
		this._promptAdmissionTokens.add(promptAdmissionToken);
		let admissionDeferred = false;
		let gate: AdmissionGateReservation | undefined;
		try {
			gate = await this._acquireAdmissionGate(
				admission !== undefined,
				gateContext?.kind === "command" ? gateContext.token : undefined,
				nestedGate,
			);
			const admissionGate = gate;
			this._throwIfSessionDataLocked();
			await this._ensureSessionAccessGuard();
			this._throwIfSessionDataLocked();
			if (this._isEmittingAgentSettled) {
				admissionDeferred = true;
				if (admission && !admission.settledPromise) {
					admission.settledPromise = new Promise<void>((resolve) => {
						admission.resolveSettled = resolve;
						// Bounded wait: a settled-listener awaiting this submit would
						// otherwise hang forever, because the drain runs only after
						// the emit completes. On expiry the deferred action is
						// skipped (settledError set) and the caller rejects.
						const timer = setTimeout(() => {
							admission.settledError ??= new AdmissionError(
								"reentrant_not_supported",
								"Admission deferred behind agent_settled did not drain within the bounded wait.",
							);
							resolve();
						}, ADMISSION_NESTED_DEADLINE_MS);
						admission.settledTimer = timer;
						timer.unref?.();
					});
				}
				this._deferredSettledActions.push(async () => {
					try {
						if (!admission?.settledError) {
							await this._promptWithRunMode(
								text,
								options,
								admission ? runMode : "await-run",
								deliveryId,
								onAdmissionComplete,
								admission,
							);
						}
					} catch (error) {
						if (admission) admission.settledError = error;
					} finally {
						if (admission?.settledTimer) clearTimeout(admission.settledTimer);
						admission?.resolveSettled?.();
					}
				});
				return;
			}
			const expandPromptTemplates = options?.expandPromptTemplates ?? true;
			const preflightResult = options?.preflightResult;
			// Handle extension commands first (execute immediately, even during streaming)
			// Extension commands manage their own LLM interaction via pi.sendMessage()
			if (expandPromptTemplates && text.startsWith("/") && !admission) {
				const handled = await this._promptAdmissionContext.run(promptAdmissionToken, () =>
					this._admissionGateContext.run({ token: admissionGate.token, kind: "command" }, () =>
						this._tryExecuteExtensionCommand(text),
					),
				);
				if (handled) {
					const deliveryRecord = deliveryId !== undefined ? this._externalDeliveries.get(deliveryId) : undefined;
					if (deliveryRecord) {
						deliveryRecord.state = "accepted";
						deliveryRecord.handled = true;
					}
					onAdmissionComplete?.();
					preflightResult?.("handled");
					return;
				}
			}

			if (this._compactionAbortController !== undefined || this._branchSummaryAbortController !== undefined) {
				if (admission) {
					throw new AdmissionError(
						"compaction_rejected",
						"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
					);
				}
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}

			// Reserve context through async input hooks and auth checks so tree navigation cannot
			// start meanwhile (#9154). _startRun marks the run active synchronously.
			this._promptPreflightCount++;
			let trigger: BeforeAgentStartTrigger | undefined;
			try {
				trigger = await this._admissionGateContext.run(
					{ token: admissionGate.token, kind: "preflight" },
					async () =>
						await this._preparePrompt(
							text,
							options,
							deliveryId,
							admission ? () => this._throwIfAdmissionStale(admission, admissionGate) : undefined,
						),
				);
			} finally {
				this._promptPreflightCount--;
				onAdmissionComplete?.();
			}
			if (trigger) {
				// Admission commit fence: synchronous checks in the same turn as the
				// start call below — no await or external callback between the final
				// check and the mutation (A0/A1). `_startRun` marks the run active
				// synchronously, so the gate is released right after invoking it.
				if (admission) this._throwIfAdmissionStale(admission, admissionGate);
				if (
					deliveryId !== undefined &&
					this._abortRecoveryPending &&
					(this._recoveryRunPreparing || !this._isAgentRunActive)
				) {
					// Esc recovery window: input hooks/command dispatch already ran exactly once
					// above. Hold the admitted extension delivery for the recovery batch instead of
					// starting a competing run. Human prompts (no delivery id) run normally; the
					// recovery gate waits for their run to settle first.
					if (deliveryId !== undefined) {
						const record = this._externalDeliveries.get(deliveryId);
						if (record) {
							record.state = "accepted";
							if (trigger.messageType === "user") {
								record.text = trigger.prompt;
								record.images = trigger.images;
							}
						}
					}
					return;
				}
				if (runMode === "ack-start") {
					const started = this._startDeferredRun(
						trigger,
						admission ? () => {} : () => preflightResult?.("started"),
						deliveryId !== undefined ? { epochInitiatingId: deliveryId } : undefined,
					);
					admissionGate.release();
					if (admission) {
						// Ack at the synchronous commit (B1): _startRun's sync prefix has
						// already marked the run active. Prepare failures after this
						// point belong to the run's event/settle stream, never to a
						// definitive ack error, and are never replayed.
						preflightResult?.("started");
						void started.catch(() => {});
					} else {
						await started;
					}
				} else {
					const running = this._startRun(
						trigger,
						() => preflightResult?.("started"),
						deliveryId !== undefined ? { epochInitiatingId: deliveryId } : undefined,
					);
					admissionGate.release();
					await running;
				}
			}
		} finally {
			gate?.release();
			this._promptAdmissionTokens.delete(promptAdmissionToken);
			this._promptAdmissionCount--;
			if (!admissionDeferred) onAdmissionComplete?.();
		}
	}

	/**
	 * Run input hooks, expand templates, queue while streaming, and validate model and auth.
	 * Returns the run trigger, or undefined when the prompt was handled or queued.
	 */
	private async _preparePrompt(
		text: string,
		options?: PromptOptions,
		deliveryId?: number,
		admissionCommitCheck?: () => void,
	): Promise<BeforeAgentStartTrigger | undefined> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;

		// Emit input event for extension interception (before skill/template expansion)
		const processedInput = await this._runInputHandlers(
			text,
			options?.images,
			options?.source ?? "interactive",
			this.isStreaming ? options?.streamingBehavior : undefined,
		);
		if (!processedInput) {
			const record = deliveryId !== undefined ? this._externalDeliveries.get(deliveryId) : undefined;
			if (record) {
				record.state = "accepted";
				record.handled = true;
			}
			preflightResult?.("handled");
			return undefined;
		}
		const { text: currentText, images: currentImages } = processedInput;
		// Remote-inject lane: the bridge is the slash authority on the post-hook,
		// pre-expansion text. Any leading "/" (registered command, /skill:,
		// template, unknown slash) is refused before expansion and mutation.
		if (options?.admissionGate?.rejectSlash && currentText.startsWith("/")) {
			throw new AdmissionError(
				"slash_not_supported",
				`Slash commands are not supported on the remote-inject lane: ${currentText.slice(0, 40)}`,
			);
		}
		const deliveryRecord = deliveryId !== undefined ? this._externalDeliveries.get(deliveryId) : undefined;
		if (deliveryRecord) {
			deliveryRecord.state = "accepted";
			deliveryRecord.text = currentText;
			deliveryRecord.images = currentImages;
		}

		// Expand skill commands (/skill:name args) and prompt templates (/template args)
		let expandedText = currentText;
		if (expandPromptTemplates) {
			expandedText = this._expandSkillCommand(expandedText);
			expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		}
		if (deliveryRecord) {
			deliveryRecord.text = expandedText;
			deliveryRecord.images = currentImages;
		}
		// Belt-and-suspenders for the remote-inject lane: expansion must never
		// produce a registered extension command either.
		if (options?.admissionGate?.rejectSlash && expandedText.startsWith("/")) {
			const spaceIndex = expandedText.indexOf(" ");
			const commandName = spaceIndex === -1 ? expandedText.slice(1) : expandedText.slice(1, spaceIndex);
			if (this._extensionRunner.getCommand(commandName)) {
				throw new AdmissionError(
					"slash_not_supported",
					`Slash commands are not supported on the remote-inject lane: /${commandName}`,
				);
			}
		}

		// If streaming, queue via steer() or followUp() based on option
		if (this.isStreaming) {
			if (!options?.streamingBehavior) {
				if (options?.admissionGate) {
					throw new AdmissionError(
						"busy",
						"Session is running; prompt mode cannot start a parallel run. Use steer or followUp mode.",
					);
				}
				throw new Error(
					"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
				);
			}
			// Mirror _queueUserInput: never enqueue into a session frozen mid-prompt
			// (the admission counter above covers beginSessionHandoff; this covers a
			// freeze that raced the awaits above).
			this._throwIfSessionDataLocked();
			if (deliveryId !== undefined && this._abortRecoveryPending && this._recoveryRunPreparing) {
				// Accepted during recovery preflight, but do not enqueue before the recovery
				// cutoff: the finalizer appends it to the same frozen batch.
				if (deliveryRecord) {
					deliveryRecord.state = "accepted";
					deliveryRecord.text = expandedText;
					deliveryRecord.images = currentImages;
				}
				return { messageType: "user", prompt: expandedText, images: currentImages };
			}
			// Admission commit fence for the streaming queue mutation: synchronous
			// check immediately before enqueue, same discipline as the idle start.
			admissionCommitCheck?.();
			if (options.streamingBehavior === "followUp") {
				await this._queueFollowUp(expandedText, currentImages, deliveryId);
			} else {
				await this._queueSteer(expandedText, currentImages, deliveryId);
			}
			preflightResult?.("queued");
			return undefined;
		}

		// Validate model
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
			(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}

		return { messageType: "user", prompt: expandedText, images: currentImages };
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
		);
		if (!processedInput) return "handled";

		let expandedText = this._expandSkillCommand(processedInput.text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		// The awaits above (input handlers, expansion) may have raced a handoff that
		// passed its idle check before this admission registered; never enqueue into
		// a frozen session.
		this._throwIfSessionDataLocked();
		if (behavior === "steer") {
			await this._queueSteer(expandedText, processedInput.images);
		} else {
			await this._queueFollowUp(expandedText, processedInput.images);
		}
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		this._throwIfSessionDataLocked();
		// Reserve admission before the first await: input-handler and template awaits
		// must not let a handoff begin between the lock check and the actual enqueue.
		this._queueAdmissionCount++;
		try {
			return await this._queueUserInput(text, images, "steer", options?.source ?? "interactive");
		} finally {
			this._queueAdmissionCount--;
		}
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		this._throwIfSessionDataLocked();
		this._queueAdmissionCount++;
		try {
			return await this._queueUserInput(text, images, "followUp", options?.source ?? "interactive");
		} finally {
			this._queueAdmissionCount--;
		}
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(text: string, images?: ImageContent[], deliveryId?: number): Promise<void> {
		this._steeringMessages.push(text);
		this._steeringDeliveryIds.push(deliveryId);
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this._tagQueuedDelivery(message, deliveryId);
		this.agent.steer(message);
		// Queue-update is emitted only after the mutation completes, so a
		// synchronous listener cannot re-enter or rotate mid-commit (A0). The
		// enqueue is already committed: an observer throw is reported, never
		// allowed to convert a queued mutation into a definitive failure.
		try {
			this._emitQueueUpdate();
		} catch (error) {
			this._reportCompactionObserverError("queue_update_listener", error);
		}
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[], deliveryId?: number): Promise<void> {
		this._followUpMessages.push(text);
		this._followUpDeliveryIds.push(deliveryId);
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this._tagQueuedDelivery(message, deliveryId);
		this.agent.followUp(message);
		// Queue-update is emitted only after the mutation completes (A0); observer
		// errors are isolated from the already-committed enqueue.
		try {
			this._emitQueueUpdate();
		} catch (error) {
			this._reportCompactionObserverError("queue_update_listener", error);
		}
	}

	/** Link an enqueued message object to its external delivery record, if one exists. */
	private _tagQueuedDelivery(message: AgentMessage, deliveryId: number | undefined): void {
		if (deliveryId === undefined) return;
		this._deliveryIdByMessage.set(message, deliveryId);
		const record = this._externalDeliveries.get(deliveryId);
		if (record) record.state = "queued";
	}

	/** Replace a queued user message's images in place with normalized ones, appending hints to its text. */
	private async _normalizeQueuedMessageImages(message: UserMessage): Promise<void> {
		if (typeof message.content === "string") return;
		const [first, ...rest] = message.content;
		if (first?.type !== "text") return;
		const images = rest.filter((block): block is ImageContent => block.type === "image");
		const normalized = await this._normalizePromptImages(images);
		const text = normalized.hints.length > 0 ? `${first.text}\n\n${normalized.hints.join("\n")}` : first.text;
		message.content = [
			{ type: "text", text },
			...rest.filter((block) => block.type !== "image"),
			...normalized.images,
		];
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Register an external delivery at the API boundary. The session owns the payload from this
	 * point on: input hooks, queueing, persistence, and provider inclusion each happen exactly
	 * once, and abort recovery reconciles every delivery received in the aborted run's epoch.
	 */
	private _trackExternalDelivery(partial: Omit<ExternalDeliveryRecord, "id" | "state">): ExternalDeliveryRecord {
		const id = ++this._externalDeliverySeq;
		const record: ExternalDeliveryRecord = { ...partial, id, state: "received" };
		this._externalDeliveries.set(id, record);
		if (record.message) this._deliveryIdByMessage.set(record.message, id);
		return record;
	}

	private _deliveryRecordFor(message: object): ExternalDeliveryRecord | undefined {
		const id = this._deliveryIdByMessage.get(message);
		return id === undefined ? undefined : this._externalDeliveries.get(id);
	}

	private _markDelivery(record: ExternalDeliveryRecord | undefined, state: ExternalDeliveryState): void {
		if (record) record.state = state;
	}

	/** Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		this._throwIfSessionDataLocked();
		const messageSnapshot = snapshotCustomMessage<T>(message);
		const optionsSnapshot = options ? { triggerTurn: options.triggerTurn, deliverAs: options.deliverAs } : undefined;
		const appMessage: CustomMessage<T> = {
			role: "custom",
			...messageSnapshot,
			timestamp: Date.now(),
		};
		const triggerEligibleAtReceipt =
			optionsSnapshot?.deliverAs !== "nextTurn" &&
			(optionsSnapshot?.triggerTurn === true || (optionsSnapshot?.triggerTurn === undefined && this.isStreaming));
		const record = this._trackExternalDelivery({
			kind: "custom",
			message: appMessage,
			deliverAs: optionsSnapshot?.deliverAs,
			triggerTurn: optionsSnapshot?.triggerTurn,
			triggerEligibleAtReceipt,
			source: "extension",
		});
		// Any custom message (other than nextTurn) arriving during the compaction window is
		// deferred — including while an auto-compacted run is still streaming — so it cannot
		// enter the Agent queue ahead of the TUI batch handed off at the terminal event.
		if (optionsSnapshot?.deliverAs !== "nextTurn" && this._shouldDeferDuringCompaction()) {
			this._enqueueDeferredCompactionEntry({
				kind: "custom",
				state: "queued",
				message: appMessage,
				triggerEligible: triggerEligibleAtReceipt,
				deliverAs: optionsSnapshot?.deliverAs,
				deliveryId: record.id,
			});
			return;
		}
		await this._admitCustomMessage(appMessage, optionsSnapshot);
	}

	/**
	 * Admit a custom message through the normal session paths. Split from `sendCustomMessage`
	 * so the deferred compaction queue can re-admit an entry exactly once without re-entering
	 * the compaction deferral check.
	 */
	private async _admitCustomMessage(
		appMessage: CustomMessage,
		optionsSnapshot?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
		runMode: "await-run" | "ack-start" = "await-run",
	): Promise<void> {
		const record = this._deliveryRecordFor(appMessage);
		if (optionsSnapshot?.deliverAs === "nextTurn") {
			// Held for the next real user prompt; never part of an abort-recovery batch.
			this._pendingNextTurnMessages.push(appMessage);
			this._markDelivery(record, "queued");
		} else if (this._abortRecoveryPending && this._recoveryRunPreparing) {
			// During recovery preflight, callback ownership stays with the batch until the
			// logical request-input cutoff; do not let Agent's initial steering poll split it.
			this._markDelivery(record, "accepted");
		} else if (this.isStreaming && optionsSnapshot?.triggerTurn !== false) {
			if (optionsSnapshot?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
			this._markDelivery(record, "queued");
		} else if (optionsSnapshot?.triggerTurn) {
			if (this._isEmittingAgentSettled) {
				this._deferredSettledActions.push(
					async () => await this._admitCustomMessage(appMessage, optionsSnapshot, runMode),
				);
				return;
			}
			if (this._abortRecoveryPending && (this._recoveryRunPreparing || !this._isAgentRunActive)) {
				// Esc recovery window: input gates have run once; hold the trigger for the
				// recovery batch instead of starting a competing run.
				this._markDelivery(record, "accepted");
				return;
			}
			this._markDelivery(record, "accepted");
			const startWithEpoch = (trigger: BeforeAgentStartTrigger, onStarted?: () => void): Promise<void> =>
				runMode === "ack-start"
					? this._startDeferredRun(trigger, onStarted, record ? { epochInitiatingId: record.id } : undefined)
					: this._startRun(trigger, onStarted, record ? { epochInitiatingId: record.id } : undefined);
			try {
				await startWithEpoch({ messageType: "custom", message: appMessage }, undefined);
			} catch (error) {
				// Pre-admission failure: the error was reported once; recovery never replays it.
				if (record) record.handled = true;
				throw error;
			}
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
			if (record && !this._isAgentRunActive && !this._abortRecoveryPending) {
				this._externalDeliveries.delete(record.id);
			}
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		const messageSnapshot = snapshotCustomMessage(appMessage);
		const entryId = this.sessionManager.appendCustomMessageEntry(
			messageSnapshot.customType,
			messageSnapshot.content,
			messageSnapshot.display,
			messageSnapshot.details,
		);
		this._refreshFinalizedContext();
		const record = this._deliveryRecordFor(appMessage);
		if (record) {
			record.state = "persisted";
			record.persistedOnTranscript = true;
			// The canonical entry id lets request reconciliation mark the persisted delivery
			// included once a settled request carried it; without it a settled notification
			// would be re-sent by abort recovery.
			record.canonicalEntryId = entryId;
		}
		const persistedMessage: CustomMessage = {
			role: "custom",
			...messageSnapshot,
			timestamp: appMessage.timestamp,
		};
		const deliveryId = this._deliveryIdByMessage.get(appMessage);
		if (deliveryId !== undefined) this._deliveryIdByMessage.set(persistedMessage, deliveryId);
		this._emit({ type: "message_start", message: persistedMessage });
		this._emit({ type: "message_end", message: persistedMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}
		// Snapshot image objects at API receipt; an asynchronous input hook must not let the
		// sender mutate the content that the session has already accepted.
		images = images?.map((image) => ({ ...image }));

		// Extension-originated user messages are held during the compaction window instead of
		// failing admission; input hooks, command dispatch, auth, and image normalization each
		// run exactly once at drain time against the surviving session projection.
		if (this._shouldDeferDuringCompaction()) {
			const deferredRecord = this._trackExternalDelivery({
				kind: "user",
				text,
				images,
				triggerEligibleAtReceipt: true,
				deliverAs: options?.deliverAs,
				expandPromptTemplates: options?.expandPromptTemplates ?? false,
				source: "extension",
			});
			this._enqueueDeferredCompactionEntry({
				kind: "user",
				state: "queued",
				text,
				// Snapshot image objects too: the array copy alone would still share the
				// mutable ImageContent objects with the caller during the deferral window.
				images,
				deliverAs: options?.deliverAs,
				expandPromptTemplates: options?.expandPromptTemplates ?? false,
				source: "extension",
				deliveryId: deferredRecord.id,
			});
			return;
		}

		const record = this._trackExternalDelivery({
			kind: "user",
			text,
			images,
			triggerEligibleAtReceipt: true,
			deliverAs: options?.deliverAs,
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			source: "extension",
		});
		// Count from receipt, not from the later recovery window: Esc may arrive while this
		// callback is waiting inside an async input hook. Release at admission completion, before
		// an initiated LLM run settles, so recovery waits for transformed/handled state without deadlock.
		this._recoveryAdmissionCount++;
		let admissionCompleted = false;
		const finishAdmission = () => {
			if (admissionCompleted) return;
			admissionCompleted = true;
			this._finishRecoveryAdmission();
		};
		try {
			await this._promptWithRunMode(
				text,
				{
					expandPromptTemplates: options?.expandPromptTemplates ?? false,
					streamingBehavior: options?.deliverAs,
					images,
					source: "extension",
				},
				"await-run",
				record.id,
				finishAdmission,
			);
		} catch (error) {
			// Pre-admission failure (e.g. missing deliverAs while streaming): the error surfaces
			// to the sender once; recovery never replays the delivery.
			record.handled = true;
			throw error;
		}
	}

	/** Clear every queued message and return their contents. */
	clearQueue(): { steering: string[]; followUp: string[] } {
		return this._clearQueue(false);
	}

	/**
	 * Clear only human/TUI queue text for Escape restoration; external delivery records remain
	 * owned by the session so the abort-recovery batch can include them exactly once.
	 * @internal
	 */
	clearQueueForAbort(): { steering: string[]; followUp: string[] } {
		return this._clearQueue(true);
	}

	private _clearQueue(reclaimExternal: boolean): { steering: string[]; followUp: string[] } {
		this._throwIfSessionDataLocked();
		const steering = reclaimExternal
			? this._steeringMessages.filter((_, index) => this._steeringDeliveryIds[index] === undefined)
			: [...this._steeringMessages];
		const followUp = reclaimExternal
			? this._followUpMessages.filter((_, index) => this._followUpDeliveryIds[index] === undefined)
			: [...this._followUpMessages];
		if (!reclaimExternal) {
			// Explicit queue clears drop external messages too: release their delivery records
			// BEFORE the id arrays reset, so a later abort cannot re-deliver dropped content.
			for (const id of [...this._steeringDeliveryIds, ...this._followUpDeliveryIds]) {
				if (id !== undefined) this._externalDeliveries.delete(id);
			}
		}
		this._steeringMessages = [];
		this._steeringDeliveryIds = [];
		this._followUpMessages = [];
		this._followUpDeliveryIds = [];
		if (reclaimExternal) {
			// Esc restore: epoch-external results keep their delivery records (still "queued"
			// state) so abort recovery can deliver them; only human/TUI text returns to the
			// editor. Older deliveries queued before this epoch opened stay in the Agent queues —
			// recovery could not materialize them, so reclaiming would silently lose them.
			this.agent.takeQueuedMessages((message) => this._isEpochDeliveryMessage(message));
			this.agent.clearAllQueues();
		} else {
			this.agent.clearAllQueues();
		}
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Whether any message can trigger or continue work, regardless of its current queue owner. */
	hasPendingMessages(): boolean {
		return (
			this.pendingMessageCount > 0 ||
			this.hasDeferredCompactionTriggerWork ||
			this._pendingCompactionAbortBatchItems.length > 0 ||
			this.agent.hasQueuedMessages() ||
			this._abortRecoveryPending ||
			this._recoveryRunPreparing ||
			this._recoveryAdmissionCount > 0
		);
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/** Abort the current operation, recover owned external results, and wait for idle. */
	async abort(): Promise<void> {
		await this._abortWithRecovery(false);
	}

	/** @internal Abort from the interactive Escape handler and preserve received external results. */
	async abortForEscape(): Promise<void> {
		await this._abortWithRecovery(true);
	}

	private async _abortWithRecovery(recoverExternalDeliveries: boolean): Promise<void> {
		// A repeated Esc — recovery still pending, or aborting a running recovery batch — means
		// "really stop": the next recovery pass demotes remaining epoch deliveries to nextTurn
		// (content preserved for the next real user prompt) instead of starting another request.
		const escapeDemoteArmed = recoverExternalDeliveries && (this._abortRecoveryPending || this._recoveryBatchActive);
		if (escapeDemoteArmed) this._escapeDemotePending = true;
		if (recoverExternalDeliveries && this._isAgentRunActive) {
			// Open the recovery window now: callbacks arriving between the abort request and the
			// recovery batch freeze are still received/owned and join the batch.
			this._abortRecoveryPending = true;
		}
		this.signalAbort();
		await this.waitForIdle();
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		this._throwIfSessionDataLocked();
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		this._throwIfSessionDataLocked();
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		this._throwIfSessionDataLocked();
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this._throwIfSessionDataLocked();
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this._throwIfSessionDataLocked();
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Deferred compaction message queue
	// =========================================================================

	/** Register a UI surface that hands its compaction queue to the session at terminal events. */
	registerCompactionQueueParticipant(participant: CompactionQueueParticipant): void {
		this._compactionQueueParticipants.add(participant);
	}

	/** Remove a previously registered compaction queue participant. */
	unregisterCompactionQueueParticipant(participant: CompactionQueueParticipant): void {
		this._compactionQueueParticipants.delete(participant);
	}

	/** Number of messages currently held in the deferred compaction queue. */
	get deferredCompactionEntryCount(): number {
		return this._deferredCompactionEntries.length;
	}

	/** Whether the deferred queue holds a message that will start or continue a turn. */
	get hasDeferredCompactionTriggerWork(): boolean {
		// Custom trigger eligibility is snapshotted at receipt; an idle omitted trigger stays
		// notification-only even if its deferred admission happens inside a TUI-surviving run.
		return this._deferredCompactionEntries.some((entry) => entry.kind !== "custom" || entry.triggerEligible);
	}

	/**
	 * Whether the compaction queue machinery is active: compaction itself, its terminal
	 * dispatch barrier, or the drain. UI submission paths should defer while this is true
	 * even after isCompacting has cleared, so submissions cannot race the drain.
	 */
	get isCompactionQueueActive(): boolean {
		return (
			this._shouldDeferDuringCompaction() ||
			this._drainingDeferredCompactionEntries ||
			this._deferredExtensionsWaitingForTui
		);
	}

	/**
	 * Hold a UI prompt in the deferred queue during the terminal-drain window (after
	 * isCompacting has cleared but while the barrier/drain is still active). The ongoing
	 * or next terminal drain admits it TUI-first, exactly like the participant handoff.
	 */
	deferUserPrompt(text: string, mode: "steer" | "followUp"): void {
		const firstExtensionIndex = this._deferredCompactionEntries.findIndex((entry) => entry.kind !== "tui");
		const index = firstExtensionIndex === -1 ? this._deferredCompactionEntries.length : firstExtensionIndex;
		this._deferredCompactionEntries.splice(index, 0, { kind: "tui", state: "queued", text, mode });
	}

	/** Whether manual/automatic compaction is running (branch summarization excluded). */
	private _isCompactionInProgress(): boolean {
		return this._compactionAbortController !== undefined || this._autoCompactionAbortController !== undefined;
	}

	/**
	 * Whether extension-originated messages must be deferred: compaction is active, or its
	 * terminal events are being dispatched (compaction_end listeners + queue handoff/drain).
	 */
	private _shouldDeferDuringCompaction(): boolean {
		if (this._compactionBatchFrozen) return false;
		return (
			this._isCompactionInProgress() ||
			this._compactionTerminalBarrierDepth > 0 ||
			this._drainingDeferredCompactionEntries ||
			this._deferredExtensionsWaitingForTui
		);
	}

	private _hasDeferredCompactionActivity(): boolean {
		return (
			this._deferredCompactionEntries.length > 0 ||
			this._pendingCompactionAbortBatchItems.length > 0 ||
			this._compactionTerminalBarrierDepth > 0 ||
			this._drainingDeferredCompactionEntries ||
			this._deferredExtensionsWaitingForTui
		);
	}

	private _enqueueDeferredCompactionEntry(entry: DeferredCompactionEntry): void {
		this._deferredCompactionEntries.push(entry);
	}

	/**
	 * Start a run for a message admitted from the deferred compaction queue. Resolves once the
	 * run has started (prompt prepared and admitted), not when the run completes, so the drain
	 * can keep queueing further items into the now-active run.
	 */
	private _startDeferredRun(
		trigger: BeforeAgentStartTrigger,
		onStarted?: () => void,
		runOptions?: RunStartOptions,
	): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			let acknowledged = false;
			void this._startRun(
				trigger,
				() => {
					acknowledged = true;
					onStarted?.();
					resolve();
				},
				runOptions,
			).catch((error) => {
				if (!acknowledged) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}
				// Post-start failures stay admitted; they surface through normal run events
				// and are never replayed.
			});
		});
	}

	/**
	 * Terminal compaction dispatch: take UI-held prompts first, then drain deferred entries.
	 * Runs while the terminal barrier is held, so messages arriving during dispatch stay
	 * ordered behind the handoff and are admitted by this drain or the next terminal one.
	 */
	private async _dispatchDeferredCompactionTerminal(): Promise<void> {
		this._transferCompactionParticipantQueues();
		await this._drainDeferredCompactionEntries();
	}

	/**
	 * Transfer participant-held prompts into the deferred queue ahead of extension items.
	 * The synchronous transfer acknowledges the handoff; a transfer error retains the
	 * participant's local queue, reports once, and never blocks the barrier.
	 */
	/**
	 * Report a compaction-queue failure once. A throwing session listener must not break the
	 * drain loop or the transfer iteration — the failure is also reported via the runner.
	 */
	private _reportCompactionQueueError(error: string): void {
		const event: AgentSessionEvent = { type: "compaction_queue_error", error };
		// An earlier listener may fail, but every listener (including the interactive TUI)
		// must still receive the original admission error before the queue entry is removed.
		for (const listener of this._eventListeners) {
			try {
				listener(event);
			} catch (listenerError) {
				this._reportCompactionObserverError("compaction_queue_error_listener", listenerError);
			}
		}
	}

	private _transferCompactionParticipantQueues(): void {
		if (this._compactionQueueParticipants.size === 0) return;
		const transferred: DeferredCompactionEntry[] = [];
		for (const participant of this._compactionQueueParticipants) {
			let prompts: CompactionQueuedPrompt[];
			try {
				prompts = participant.transferQueuedPrompts();
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this._reportCompactionQueueError(`Failed to hand off prompts queued during compaction: ${message}`);
				continue;
			}
			for (const prompt of prompts) {
				transferred.push({ kind: "tui", state: "queued", text: prompt.text, mode: prompt.mode });
			}
		}
		if (transferred.length > 0) {
			this._deferredCompactionEntries = [...transferred, ...this._deferredCompactionEntries];
		}
	}

	/**
	 * Admit deferred entries FIFO until the queue is empty or compaction becomes active again
	 * (e.g. the admitted prompt triggered pre-prompt auto compaction — remaining entries wait
	 * for that compaction's terminal dispatch). Each entry is admitted at most once; a
	 * deterministic pre-admission failure is reported once and never retried.
	 */
	private async _drainDeferredCompactionEntries(): Promise<void> {
		if (this._drainingDeferredCompactionEntries) return;
		// A prior deferred entry has already been admitted. Do not admit another entry until
		// that surviving run (including its steering/follow-up queues) has fully settled.
		if (this._deferredExtensionsWaitingForTui) {
			if (this._isAgentRunActive || this.agent.hasQueuedMessages()) return;
			this._deferredExtensionsWaitingForTui = false;
		}
		this._drainingDeferredCompactionEntries = true;
		let admittedTuiPrompt = false;
		try {
			while (this._deferredCompactionEntries.length > 0) {
				if (this._isCompactionInProgress()) break;
				const entry = this._deferredCompactionEntries[0];
				if (
					entry.kind !== "tui" &&
					(this._isAgentRunActive || this.agent.hasQueuedMessages()) &&
					(admittedTuiPrompt || this._deferredCompactionAbortBatch)
				) {
					// Preserve TUI-first processing (and the recovery batch's exclusivity), then
					// extension FIFO, across Agent's separate steering/follow-up queues. Deferred
					// entries wait for the current run to settle.
					this._deferredExtensionsWaitingForTui = true;
					break;
				}
				if (entry.kind !== "tui" && this._deferredCompactionAbortBatch) {
					// The collector consumes one external entry at a time and keeps accepting callbacks
					// while admission gates are pending. If a new TUI prompt appeared meanwhile, it
					// returns to this loop so that TUI ownership is restored before the external freeze.
					try {
						const waitingForTui = await this._admitExternalDeliveryBatch();
						if (waitingForTui) continue;
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						this._reportCompactionQueueError(`Failed to deliver messages queued during compaction: ${message}`);
					}
					break;
				}
				entry.state = "admitting";
				try {
					await this._admitDeferredCompactionEntry(entry);
					entry.state = "admitted";
					if (entry.kind === "tui") admittedTuiPrompt = true;
				} catch (error) {
					entry.state = "failed";
					const message = error instanceof Error ? error.message : String(error);
					this._reportCompactionQueueError(`Failed to deliver a message queued during compaction: ${message}`);
				}
				const index = this._deferredCompactionEntries.indexOf(entry);
				if (index !== -1) this._deferredCompactionEntries.splice(index, 1);
			}
			if (admittedTuiPrompt && (this._isAgentRunActive || this.agent.hasQueuedMessages())) {
				// Keep the TUI batch's priority window open even if no extension item had
				// arrived yet. Late extension messages then defer instead of bypassing it.
				this._deferredExtensionsWaitingForTui = true;
			}
			const batchStillOwesItems = this._pendingCompactionAbortBatchItems.length > 0;
			if (this._deferredCompactionEntries.length === 0 && !batchStillOwesItems) {
				this._deferredCompactionAbortBatch = false;
			}
			if (
				batchStillOwesItems &&
				this._deferredCompactionAbortBatch &&
				!this._isAgentRunActive &&
				!this.agent.hasQueuedMessages() &&
				!this._isCompactionInProgress()
			) {
				// The collector was interrupted by a TUI entry and kept its collected externals,
				// but the queue has since emptied without admitting them. Re-enter the collector
				// so the batch freezes and starts instead of stranding pending deliveries forever.
				try {
					await this._admitExternalDeliveryBatch();
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					this._reportCompactionQueueError(`Failed to deliver messages queued during compaction: ${message}`);
				}
			}
		} finally {
			this._drainingDeferredCompactionEntries = false;
			await this._maybeRunAbortRecovery();
			this._resolveIdleWaitIfIdle();
		}
	}

	private async _admitDeferredCompactionEntry(entry: DeferredCompactionEntry): Promise<void> {
		if (entry.kind === "custom") {
			await this._admitCustomMessage(
				entry.message,
				{ triggerTurn: entry.triggerEligible, deliverAs: entry.deliverAs },
				"ack-start",
			);
			return;
		}
		if (entry.kind === "tui") {
			// TUI prompts keep the mode they were submitted with (Enter vs Alt+Enter) and
			// re-enter the same template expansion + input-hook path as a fresh submission.
			await this._promptWithRunMode(
				entry.text,
				{ expandPromptTemplates: true, streamingBehavior: entry.mode, images: undefined, source: "interactive" },
				"ack-start",
			);
			return;
		}
		// A deferred user message without an explicit mode becomes follow-up work when a run
		// survived compaction; when idle it starts a normal new turn.
		const deliverAs = entry.deliverAs ?? (this.isStreaming ? "followUp" : undefined);
		await this._promptWithRunMode(
			entry.text,
			{
				expandPromptTemplates: entry.expandPromptTemplates,
				streamingBehavior: deliverAs,
				images: entry.images,
				source: entry.source,
			},
			"ack-start",
			entry.deliveryId,
		);
	}

	/**
	 * Admit extension entries dynamically through the terminal cutoff. Async input hooks may
	 * produce more callbacks; those received before the queue empties are collected in FIFO order.
	 * A newly queued TUI prompt interrupts collection so its priority is restored before freeze.
	 * The return value says the caller should continue draining the now-frontmost TUI entry.
	 */
	private async _admitExternalDeliveryBatch(): Promise<boolean> {
		const collected = this._pendingCompactionAbortBatchItems;
		while (this._deferredCompactionEntries.length > 0) {
			const entry = this._deferredCompactionEntries[0];
			if (entry.kind === "tui") {
				this._pendingCompactionAbortBatchItems = collected;
				return true;
			}
			this._deferredCompactionEntries.shift();
			entry.state = "admitting";
			const record = entry.deliveryId !== undefined ? this._externalDeliveries.get(entry.deliveryId) : undefined;
			try {
				if (entry.kind === "custom") {
					this._markDelivery(record, "accepted");
					collected.push({
						record,
						message: entry.message,
						triggerEligible: entry.triggerEligible,
					});
					entry.state = "admitted";
					continue;
				}
				this._markDelivery(record, "accepted");
				let text = entry.text;
				if (entry.expandPromptTemplates && text.startsWith("/")) {
					const handled = await this._tryExecuteExtensionCommand(text);
					if (handled) {
						if (record) {
							record.state = "accepted";
							record.handled = true;
						}
						entry.state = "admitted";
						continue;
					}
				}
				const trigger = await this._preparePrompt(
					text,
					{
						expandPromptTemplates: entry.expandPromptTemplates,
						streamingBehavior: undefined,
						images: entry.images,
						source: entry.source,
					},
					entry.deliveryId,
				);
				if (!trigger) {
					entry.state = "admitted";
					continue;
				}
				if (trigger.messageType !== "user") {
					if (record) record.handled = true;
					entry.state = "failed";
					this._reportCompactionQueueError(
						"Failed to deliver a compaction-queued user message: unexpected custom trigger",
					);
					continue;
				}
				// Keep raw text/images here; normalization is deferred to `_prepareRun`'s
				// startMessages branch so the resize profile follows any model the
				// before_agent_start hook selects.
				text = trigger.prompt;
				const message: AgentMessage = {
					role: "user",
					content: [{ type: "text", text }, ...(trigger.images ?? [])],
					timestamp: Date.now(),
				};
				if (record) this._deliveryIdByMessage.set(message, record.id);
				collected.push({
					record,
					message,
					userTrigger: { messageType: "user", prompt: text, images: trigger.images },
					triggerEligible: true,
				});
				entry.state = "admitted";
			} catch (error) {
				entry.state = "failed";
				if (record) record.handled = true;
				const message = error instanceof Error ? error.message : String(error);
				this._reportCompactionQueueError(`Failed to admit a compaction-queued message: ${message}`);
			}
		}

		// No external entries remain in the queue, so this synchronous edge is the batch cutoff.
		this._deferredCompactionAbortBatch = false;
		this._compactionBatchFrozen = true;
		this._drainingDeferredCompactionEntries = false;
		const batch = collected.splice(0);
		this._pendingCompactionAbortBatchItems = [];
		const triggerItem = batch.find((item) => item.triggerEligible);
		if (!triggerItem) {
			for (const item of batch) {
				if (item.record?.kind === "custom" && item.record.message && !item.record.persistedOnTranscript) {
					this._appendCustomMessage(item.record.message);
				}
				if (item.record?.state === "persisted") this._externalDeliveries.delete(item.record.id);
			}
			return false;
		}

		const startMessages: AgentMessage[] = [];
		let trigger: BeforeAgentStartTrigger | undefined;
		for (const item of batch) {
			if (item.message && !item.record?.persistedOnTranscript) startMessages.push(item.message);
			if (trigger) continue;
			if (item.userTrigger) trigger = item.userTrigger;
			else if (item.triggerEligible && item.message?.role === "custom") {
				trigger = { messageType: "custom", message: item.message };
			}
		}
		if (!trigger) return false;

		const deliveryIds = batch.flatMap((item) => (item.record ? [item.record.id] : []));
		const epochStartSeq = deliveryIds.length > 0 ? Math.min(...deliveryIds) - 1 : undefined;
		try {
			await this._startDeferredRun(trigger, undefined, {
				startMessages,
				keepNextTurn: true,
				epochStartSeq,
				skipInitialSteeringPoll: true,
			});
		} catch (error) {
			for (const item of batch) if (item.record) item.record.handled = true;
			const message = error instanceof Error ? error.message : String(error);
			this._reportCompactionQueueError(`Failed to start compaction recovery batch: ${message}`);
		}
		if (this._deferredCompactionEntries.length > 0) this._deferredExtensionsWaitingForTui = true;
		return false;
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult> {
		// Resolve the request only when Pi summarizes itself: routing may call models or fail.
		const request = await this._getSummarizationRequestAuth(model, signal);
		return compact(
			preparation,
			request.model,
			request.apiKey,
			request.headers,
			customInstructions,
			signal,
			request.thinkingLevel,
			this.agent.streamFunction,
			request.env,
			this.settingsManager.getRetrySettings(),
			this._summarizationRetryCallbacks({ source: "compaction", reason }),
			undefined, // sessionId
		);
	}

	private _clearManualCompactionState(): void {
		this._compactionAbortController = undefined;
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Emit terminal compaction events under the terminal-dispatch barrier and always run the
	 * queue handoff/drain afterwards. Terminal listener exceptions are swallowed (reported via
	 * the runner) so they neither skip the drain nor destabilize the run loop; the failure
	 * outcome already emitted stands.
	 */
	private async _settleAutoCompactionTerminal(events: () => Promise<void>): Promise<void> {
		this._compactionTerminalBarrierDepth++;
		try {
			try {
				await events();
			} catch (error) {
				this._reportCompactionObserverError("compaction_terminal_listener", error);
			} finally {
				// Listener exceptions must not skip the handoff/drain: the queue would stay
				// occupied and wedge idle accounting past the terminal event.
				await this._dispatchDeferredCompactionTerminal();
			}
		} finally {
			this._compactionTerminalBarrierDepth--;
			if (this._compactionTerminalBarrierDepth === 0) this._compactionBatchFrozen = false;
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Manual compaction terminal sequence: emit `compaction_end` (+ failure event) under the
	 * terminal-dispatch barrier, take UI-held prompts, then drain the deferred queue against
	 * the surviving projection. Idle state is exposed before listeners run, as before.
	 */
	private async _settleManualCompaction(outcome: {
		result?: CompactionResult;
		aborted: boolean;
		errorMessage?: string;
		fromExtension?: boolean;
	}): Promise<void> {
		// Only the interactive Escape path opts into batched recovery; extension cancellation and
		// provider failures retain the established per-entry drain.
		if (outcome.aborted && this._escCompactionAbortRequested) this._deferredCompactionAbortBatch = true;
		this._compactionTerminalBarrierDepth++;
		try {
			try {
				// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
				this._clearManualCompactionState();
				// P1: settled manual compaction (refresh done in compact(), controller
				// cleanup done above) is the single eviction trigger point.
				if (outcome.result) this._evictSummarizedPrefixIfSettled();
				this._emitCompactionEnd({
					type: "compaction_end",
					reason: "manual",
					result: outcome.result,
					aborted: outcome.aborted,
					willRetry: false,
					errorMessage: outcome.errorMessage,
				});
				if (outcome.aborted || outcome.errorMessage !== undefined) {
					await this._emitSessionCompactFailed({
						reason: "manual",
						errorMessage: outcome.errorMessage,
						aborted: outcome.aborted,
						willRetry: false,
						fromExtension: outcome.fromExtension ?? false,
					});
				}
			} finally {
				// Listeners throwing synchronously must not skip the handoff/drain: the queue
				// would stay occupied and wedge idle accounting past the terminal event.
				await this._dispatchDeferredCompactionTerminal();
			}
		} finally {
			this._compactionTerminalBarrierDepth--;
			if (this._compactionTerminalBarrierDepth === 0) this._compactionBatchFrozen = false;
			this._escCompactionAbortRequested = false;
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		this._throwIfSessionDataLocked();
		// The deferred compaction queue owns external work across this compaction; abort recovery
		// must not race it with a competing run.
		await this._abortWithRecovery(false);
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let cancelledByExtension = false;
		let manualTerminalDispatchStarted = false;

		try {
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const settings = this.settingsManager.getCompactionSettings(model);
			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					this._compactionAbortController.signal,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				try {
					await this._extensionRunner.emit({
						type: "session_compact",
						compactionEntry: savedCompactionEntry,
						fromExtension,
						reason: "manual",
						willRetry: false,
					});
				} catch (error) {
					// The compaction entry is already persisted; observer failure must not turn
					// that successful write into a second, contradictory terminal outcome.
					this._reportCompactionObserverError("session_compact_listener", error);
				}
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			manualTerminalDispatchStarted = true;
			await this._settleManualCompaction({ result: compactionResult, aborted: false });
			return compactionResult;
		} catch (error) {
			// Never turn a successfully persisted compaction into a second, contradictory
			// terminal failure if settlement itself throws.
			if (manualTerminalDispatchStarted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			// The terminal settle clears the controller before listeners run; a listener throwing
			// synchronously must surface as the original compaction error, not as a TypeError.
			const aborted = this._compactionAbortController?.signal.aborted === true || cancelledByExtension;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			manualTerminalDispatchStarted = true;
			await this._settleManualCompaction({ aborted, errorMessage, fromExtension });
			throw error;
		} finally {
			this._clearManualCompactionState();
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/** Cancel compaction from interactive Escape and batch external deliveries after TUI handoff. */
	abortCompactionForEscape(): void {
		if (this._compactionAbortController || this._autoCompactionAbortController) {
			this._escCompactionAbortRequested = true;
		}
		this.abortCompaction();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = (messageModel ?? this.model)?.contextWindow ?? 0;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const branch = this.sessionManager.getBranch();
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined ||
			(!entriesAfterAssistant.some((entry) => entry.type === "compaction") &&
				latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		const explicitOverflow = assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				await this._settleAutoCompactionTerminal(async () => {
					this._emitCompactionEnd({
						type: "compaction_end",
						reason: "overflow",
						result: undefined,
						aborted: false,
						willRetry: false,
						errorMessage,
					});
					await this._emitSessionCompactFailed({
						reason: "overflow",
						errorMessage,
						aborted: false,
						willRetry: false,
						fromExtension: false,
					});
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction without retry.
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const model = this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;
		let continuation = false;
		let compactionSucceeded = false;

		try {
			if (!model) {
				return false;
			}

			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				return false;
			}

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			abortController.signal.throwIfAborted();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					model,
					undefined,
					abortController.signal,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}
			abortController.signal.throwIfAborted();

			this.sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage);
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.summary === summary) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				try {
					await this._extensionRunner.emit({
						type: "session_compact",
						compactionEntry: savedCompactionEntry,
						fromExtension,
						reason,
						willRetry,
					});
				} catch (error) {
					// The compaction entry is already persisted; observer failure must not turn
					// that successful write into a second, contradictory terminal outcome.
					this._reportCompactionObserverError("session_compact_listener", error);
				}
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			compactionSucceeded = true;
			this._emitCompactionEnd({ type: "compaction_end", reason, result, aborted: false, willRetry });

			// willRetry continues the interrupted turn; otherwise the queued-message decision
			// is finalized after the terminal drain below (the drain can still queue deferred
			// work into the surviving run, and that decision must see it).
			continuation = willRetry;
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started) {
				// Only Escape cancellation batches deferred external entries; extension cancellation
				// and provider failure keep the existing per-entry terminal drain.
				if (abortController?.signal.aborted === true && this._escCompactionAbortRequested) {
					this._deferredCompactionAbortBatch = true;
				}
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				try {
					// Keep the controller active through terminal event dispatch so new extension
					// inputs remain queued. The shared finally below clears it and performs exactly
					// one handoff/drain for this terminal outcome.
					this._emitCompactionEnd({
						type: "compaction_end",
						reason,
						result: undefined,
						aborted,
						willRetry: false,
						errorMessage,
					});
					await this._emitSessionCompactFailed({
						reason,
						errorMessage,
						aborted,
						willRetry: false,
						fromExtension,
					});
				} catch (terminalError) {
					this._reportCompactionObserverError("compaction_terminal_listener", terminalError);
				}
			}
			continuation = false;
		} finally {
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			// P1: controller cleanup for this compaction is done; evict before the
			// terminal drain can admit new work (certificate generation then
			// still matches the settled state).
			if (started && compactionSucceeded) this._evictSummarizedPrefixIfSettled();
			// Terminal dispatch runs after this compaction's controller clears so the drain does
			// not see compaction as active. compaction_end listeners already ran above; queued
			// work is admitted into the surviving run before its retry/continue decision.
			if (started) {
				this._compactionTerminalBarrierDepth++;
				try {
					await this._dispatchDeferredCompactionTerminal();
				} finally {
					this._compactionTerminalBarrierDepth--;
					if (this._compactionTerminalBarrierDepth === 0) this._compactionBatchFrozen = false;
				}
			}
			this._escCompactionAbortRequested = false;
			this._resolveIdleWaitIfIdle();
		}
		// Re-check after the drain: deferred work admitted above may now sit in the Agent
		// queue, and the run loop must continue once to deliver it.
		if (!continuation && started) {
			continuation = this.agent.hasQueuedMessages();
		}
		return continuation;
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	private _installAgentSessionDataAdmissionGuards(): void {
		const thisSession = this;
		const originalPrompt = this.agent.prompt.bind(this.agent);
		function guardedPrompt(message: AgentMessage | AgentMessage[]): Promise<void>;
		function guardedPrompt(input: string, images?: ImageContent[]): Promise<void>;
		async function guardedPrompt(
			input: string | AgentMessage | AgentMessage[],
			images?: ImageContent[],
		): Promise<void> {
			thisSession._throwIfSessionDataLocked();
			if (typeof input === "string") await originalPrompt(input, images);
			else await originalPrompt(input);
		}
		this.agent.prompt = guardedPrompt;
		const originalContinue = this.agent.continue.bind(this.agent);
		this.agent.continue = async () => {
			this._throwIfSessionDataLocked();
			await originalContinue();
		};
		const originalSteer = this.agent.steer.bind(this.agent);
		this.agent.steer = (message) => {
			this._throwIfSessionDataLocked();
			originalSteer(message);
		};
		const originalFollowUp = this.agent.followUp.bind(this.agent);
		this.agent.followUp = (message) => {
			this._throwIfSessionDataLocked();
			originalFollowUp(message);
		};
		const originalClearSteeringQueue = this.agent.clearSteeringQueue.bind(this.agent);
		this.agent.clearSteeringQueue = () => {
			this._throwIfSessionDataLocked();
			originalClearSteeringQueue();
		};
		const originalClearFollowUpQueue = this.agent.clearFollowUpQueue.bind(this.agent);
		this.agent.clearFollowUpQueue = () => {
			this._throwIfSessionDataLocked();
			originalClearFollowUpQueue();
		};
		const originalClearAllQueues = this.agent.clearAllQueues.bind(this.agent);
		this.agent.clearAllQueues = () => {
			this._throwIfSessionDataLocked();
			originalClearAllQueues();
		};
		const originalReset = this.agent.reset.bind(this.agent);
		this.agent.reset = () => {
			this._throwIfSessionDataLocked();
			originalReset();
		};
	}

	private _acquireSessionOpenLeaseIfNeeded(): void {
		const registry = this._leaseRegistry;
		const sessionFile = this.sessionManager.getSessionFile();
		if (!this.sessionManager.isPersisted() || !sessionFile) return;
		if (!registry || !registry.available) {
			if (this._ownerStrict) {
				throw new SessionOwnerUnavailableError(
					`strict writer mode requires the lease registry: ${registry?.degradationReason ?? "unavailable"}`,
				);
			}
			return;
		}
		// Strict owners claim the canonical path before its first transcript bytes
		// exist. Legacy local TUI keeps the previous lazy-acquire behavior.
		if (!this._ownerStrict && !existsSync(sessionFile)) return;
		if (this._sessionOpenLease?.session_id === this.sessionManager.getSessionId()) return;
		const { pathHash } = canonicalTranscriptIdentity(sessionFile);
		const acquired = registry.acquireLease({
			sessionId: this.sessionManager.getSessionId(),
			transcriptPath: sessionFile,
			ownerKind: this._ownerKind,
			ownerProtocolVersion: OWNER_PROTOCOL_VERSION,
		});
		if (!acquired.ok) {
			// A handoff successor claims the lease via the registry BEFORE opening
			// the session; adopt that record instead of failing. Any other failure
			// is a real conflict.
			const adopted = registry.getLeaseForPath(pathHash);
			if (adopted.ok && adopted.value && registry.isOwnedByCurrentProcess(adopted.value)) {
				this._sessionOpenLease = adopted.value;
				this._sessionAccessUnguarded = true;
				this._startOwnerHeartbeat();
				return;
			}
			if (acquired.code === "writer_conflict") {
				throw new SessionOpenWriterConflictError(adopted.ok ? adopted.value : undefined);
			}
			if (this._ownerStrict) {
				throw new SessionOwnerUnavailableError(`cannot acquire session owner lease: ${acquired.message}`);
			}
			this._sessionAccessUnguarded = true;
			this._sessionAccessFailure = acquired.message;
			return;
		}
		this._sessionOpenLease = acquired.value;
		this._sessionAccessUnguarded = true;
		this._startOwnerHeartbeat();
	}

	/**
	 * Strict owners refresh their lease heartbeat periodically so viewers can
	 * distinguish "tool running quietly" from "owner died" without relying on
	 * JSONL mtime heuristics. Non-strict owners never start a timer.
	 */
	private _startOwnerHeartbeat(): void {
		if (!this._ownerStrict || this._ownerHeartbeatTimer || !this._leaseRegistry) return;
		const leaseId = this._sessionOpenLease?.lease_id;
		if (!leaseId) return;
		this._ownerHeartbeatTimer = setInterval(() => {
			if (!this._sessionOpenLease || !this._leaseRegistry) return;
			this._leaseRegistry.heartbeatLease({
				leaseId: this._sessionOpenLease.lease_id,
				writerState: this._isAgentRunActive ? "running" : "idle",
			});
		}, OWNER_HEARTBEAT_INTERVAL_MS);
		this._ownerHeartbeatTimer.unref?.();
	}

	/** Owner-protocol status snapshot for RPC/handoff consumers. */
	getOwnerStatus(): {
		protocolVersion: number;
		strict: boolean;
		ownerKind: OwnerKind;
		leaseId: string | undefined;
		ownerEpoch: number | undefined;
		writerState: string | undefined;
		pid: number;
		sessionId: string;
		pathHash: string | undefined;
		isOwner: boolean;
		idleForHandoff: boolean;
		pendingWork: Record<string, number | boolean>;
		uiPendingCount: number;
	} {
		let lease = this._detachedOwnerLease ?? this._sessionOpenLease;
		let isOwner = !this._detachedOwnerLease;
		let writerState = this._handoffAdmissionLocked ? "handoff-pending" : this._isAgentRunActive ? "running" : "idle";
		if (lease && this._leaseRegistry) {
			const current = this._leaseRegistry.getLeaseForPath(lease.path_hash);
			if (current.ok && current.value?.lease_id === lease.lease_id) {
				lease = current.value;
				isOwner = this._leaseRegistry.isOwnedByCurrentProcess(lease);
				writerState = lease.writer_state ?? "idle";
			} else {
				isOwner = false;
				writerState = "owner_unavailable";
			}
		}
		if (isOwner && this._handoffAdmissionLocked) writerState = "handoff-pending";
		if (isOwner && this._isAgentRunActive) writerState = "running";
		return {
			protocolVersion: OWNER_PROTOCOL_VERSION,
			strict: this._ownerStrict,
			ownerKind: lease?.owner_kind ?? this._ownerKind,
			leaseId: lease?.lease_id,
			ownerEpoch: lease?.owner_epoch,
			writerState,
			pid: lease?.pid ?? process.pid,
			sessionId: this.sessionManager.getSessionId(),
			pathHash: lease?.path_hash,
			isOwner,
			idleForHandoff: this.isIdleForHandoff(),
			pendingWork: this._pendingSessionWorkDetails(),
			uiPendingCount: this._uiPendingCount,
		};
	}

	/**
	 * Handoff idle: no pending session work AND no pending UI request.
	 * A dialog waiting for a response means NOT idle (its response would be
	 * orphaned on the old owner if the lease moved).
	 */
	isIdleForHandoff(): boolean {
		return !this._hasPendingSessionWork() && this._uiPendingCount === 0;
	}

	incrementUiPending(): void {
		this._uiPendingCount++;
	}

	decrementUiPending(): void {
		if (this._uiPendingCount > 0) this._uiPendingCount--;
	}

	/**
	 * Two-step handoff (owner side): verify idle, then mark the lease
	 * handoff-pending and mint the successor token. The lease still belongs to
	 * this runtime until a successor claims it; afterwards this runtime must
	 * not write again (releaseSessionDataAccess on shutdown).
	 */
	beginSessionHandoff():
		| { ok: true; token: string; handoffEpoch: number }
		| { ok: false; code: string; message: string; pendingWork?: Record<string, number | boolean> } {
		const registry = this._leaseRegistry;
		const lease = this._sessionOpenLease;
		if (!registry || !lease) {
			return { ok: false, code: "owner_unavailable", message: "no owner lease to hand off" };
		}
		if (this._handoffAdmissionLocked) {
			return { ok: false, code: "writer_conflict", message: "handoff already pending" };
		}
		if (this._sessionDataAdmissionLocked || !this.isIdleForHandoff()) {
			return {
				ok: false,
				code: "handoff_refused",
				message: this._pendingSessionWorkMessage("handoff refused"),
				pendingWork: { ...this._pendingSessionWorkDetails(), pending_ui: this._uiPendingCount },
			};
		}
		// Close local admission before the registry CAS so no concurrent prompt can
		// start between the idle check and publishing handoff-pending.
		this._handoffAdmissionLocked = true;
		const pending = registry.beginHandoff({ leaseId: lease.lease_id });
		if (!pending.ok) {
			this._handoffAdmissionLocked = false;
			return { ok: false, code: pending.code, message: pending.message };
		}
		this._pendingHandoffToken = pending.value.token;
		this._sessionOpenLease = {
			...lease,
			writer_state: "handoff-pending",
			handoff_epoch: pending.value.handoffEpoch,
		};
		return { ok: true, token: pending.value.token, handoffEpoch: pending.value.handoffEpoch };
	}

	/** Cancel a pending handoff and restore owner admission. */
	cancelSessionHandoff(): { ok: true } | { ok: false; code: string; message: string } {
		const registry = this._leaseRegistry;
		const lease = this._sessionOpenLease;
		if (!registry || !lease) return { ok: false, code: "owner_unavailable", message: "no owner lease to cancel" };
		const cancelled = registry.abortHandoff({ leaseId: lease.lease_id });
		if (!cancelled.ok) return { ok: false, code: cancelled.code, message: cancelled.message };
		this._sessionOpenLease = cancelled.value;
		this._pendingHandoffToken = undefined;
		this._handoffAdmissionLocked = false;
		return { ok: true };
	}

	/** Confirm a successor already claimed the lease, then detach this TUI as a writer. */
	async confirmSessionHandoffClaim(input: {
		token: string;
		sessionId: string;
	}): Promise<{ ok: true; ownerEpoch: number; ownerPid: number } | { ok: false; code: string; message: string }> {
		const registry = this._leaseRegistry;
		const previousLease = this._sessionOpenLease;
		if (!registry || !previousLease || !this._pendingHandoffToken) {
			return { ok: false, code: "writer_conflict", message: "no handoff is pending in this TUI" };
		}
		if (input.sessionId !== this.sessionManager.getSessionId() || input.token !== this._pendingHandoffToken) {
			return { ok: false, code: "writer_conflict", message: "handoff token or session id does not match" };
		}
		const current = registry.getLeaseForPath(previousLease.path_hash);
		if (!current.ok) return { ok: false, code: current.code, message: current.message };
		if (!current.value || current.value.session_id !== input.sessionId) {
			return { ok: false, code: "writer_conflict", message: "successor lease is not present for this session" };
		}
		if (
			registry.isOwnedByCurrentProcess(current.value) ||
			current.value.owner_epoch !== previousLease.handoff_epoch
		) {
			return { ok: false, code: "writer_conflict", message: "successor has not claimed the pending lease" };
		}
		this._handoffAdmissionLocked = true;
		this._pendingHandoffToken = undefined;
		this._detachedOwnerLease = current.value;
		this._sessionOpenLease = undefined;
		this._stopOwnerHeartbeat();
		const guard = this._sessionAccessGuard;
		this._sessionAccessGuard = undefined;
		this._sessionAccessUnguarded = true;
		if (guard) await guard.release();
		return { ok: true, ownerEpoch: current.value.owner_epoch ?? 0, ownerPid: current.value.pid };
	}

	private _stopOwnerHeartbeat(): void {
		if (this._ownerHeartbeatTimer) {
			clearInterval(this._ownerHeartbeatTimer);
			this._ownerHeartbeatTimer = undefined;
		}
	}

	private _currentSessionDataAdmissionExemption(): symbol | undefined {
		const currentPromptAdmission = this._promptAdmissionContext.getStore();
		return currentPromptAdmission !== undefined && this._promptAdmissionTokens.has(currentPromptAdmission)
			? currentPromptAdmission
			: undefined;
	}

	private _pendingSessionWorkDetails(exemptPromptAdmission?: symbol): Record<string, number | boolean> {
		const isExemptAdmissionActive =
			exemptPromptAdmission !== undefined && this._promptAdmissionTokens.has(exemptPromptAdmission);
		const exemptAdmissionCount = isExemptAdmissionActive ? 1 : 0;
		const hasOtherPromptAdmission = this._promptAdmissionCount > exemptAdmissionCount;
		return {
			steering: this._steeringMessages.length,
			follow_up: this._followUpMessages.length,
			next_turn: this._pendingNextTurnMessages.length,
			custom: this._pendingCustomMessages.length,
			deferred_compaction: this._deferredCompactionEntries.length,
			compaction_terminal_barrier: this._compactionTerminalBarrierDepth > 0,
			bash: this._pendingBashMessages.length,
			deferred_settled: this._deferredSettledActions.length,
			agent_queue: this.agent.hasQueuedMessages(),
			agent_run: this._isAgentRunActive,
			compacting: this.isCompacting,
			emitting_settled: this._isEmittingAgentSettled,
			retrying: this._retryAbortController !== undefined,
			failed_response: this._failedResponse !== undefined,
			// Only session-data checks pass the current trim token; owner/handoff checks keep it pending.
			prompt_admission: hasOtherPromptAdmission,
			queue_admission: this._queueAdmissionCount > 0,
		};
	}

	private _hasPendingSessionWork(exemptPromptAdmission?: symbol): boolean {
		return Object.values(this._pendingSessionWorkDetails(exemptPromptAdmission)).some((value) =>
			typeof value === "number" ? value > 0 : value,
		);
	}

	private _pendingSessionWorkMessage(prefix: string, exemptPromptAdmission?: symbol): string {
		const pending = Object.entries(this._pendingSessionWorkDetails(exemptPromptAdmission)).filter(([, value]) =>
			typeof value === "number" ? value > 0 : value,
		);
		const summary = pending.map(([name, value]) => `${name}=${value}`).join(", ") || "unknown";
		return `${prefix}: session has pending work (${summary})`;
	}

	private _sessionWriteGateRefusal(): string | SessionWriteGateRefusal | undefined {
		if (this._handoffAdmissionLocked) {
			return {
				code: "handoff_pending",
				message: "Session handoff is pending; transcript writes are frozen until cancel or successor claim.",
			};
		}
		if (this._sessionDataAdmissionLocked) {
			return "session_data_locked: in-place session refresh owns transcript writes";
		}
		if (!this._ownerStrict) return undefined;
		const registry = this._leaseRegistry;
		if (!registry || !registry.available) {
			return {
				code: "owner_unavailable",
				message: registry?.degradationReason ?? "strict owner lease registry is unavailable",
			};
		}
		const sessionFile = this.sessionManager.getSessionFile();
		if (!this.sessionManager.isPersisted() || !sessionFile) return undefined;
		const { pathHash } = canonicalTranscriptIdentity(sessionFile);
		const current = registry.getLeaseForPath(pathHash);
		if (!current.ok || !current.value) {
			return { code: "owner_unavailable", message: current.ok ? "session owner lease is missing" : current.message };
		}
		if (current.value.writer_state === "handoff-pending") {
			return {
				code: "handoff_pending",
				message: "Session handoff is pending; transcript writes are frozen until cancel or successor claim.",
			};
		}
		if (
			current.value.session_id !== this.sessionManager.getSessionId() ||
			!registry.isOwnedByCurrentProcess(current.value) ||
			this._sessionOpenLease?.lease_id !== current.value.lease_id
		) {
			return { code: "writer_conflict", message: "session writer lease is held by another process" };
		}
		return undefined;
	}

	private _throwIfSessionDataLocked(): void {
		if (this._handoffAdmissionLocked) throw new SessionHandoffPendingError();
		if (this._sessionDataAdmissionLocked) throw new SessionDataLockedError();
	}

	private _assertCurrentOwnerLease(pathHash: string): void {
		if (!this._ownerStrict) return;
		const registry = this._leaseRegistry;
		if (!registry || !registry.available) {
			throw new SessionOwnerUnavailableError(
				`strict writer mode requires the lease registry: ${registry?.degradationReason ?? "unavailable"}`,
				pathHash,
			);
		}
		const current = registry.getLeaseForPath(pathHash);
		if (!current.ok) throw new SessionOwnerUnavailableError(`owner lease unavailable: ${current.message}`, pathHash);
		if (!current.value) throw new SessionOwnerUnavailableError("owner lease is missing", pathHash);
		if (current.value.writer_state === "handoff-pending") throw new SessionHandoffPendingError();
		if (
			current.value.session_id !== this.sessionManager.getSessionId() ||
			!registry.isOwnedByCurrentProcess(current.value) ||
			this._sessionOpenLease?.lease_id !== current.value.lease_id
		) {
			throw new SessionDataLockedError();
		}
	}

	private _markSessionAccessUnguarded(message: string, options?: { silent?: boolean }): void {
		this._sessionAccessUnguarded = true;
		this.sessionManager.setSessionOwnershipGuarded(false);
		if (this._sessionAccessFailure === message) return;
		this._sessionAccessFailure = message;
		if (options?.silent) {
			// Expected platform degradation (non-Windows runtime): the trim path
			// already surfaces the refusal reason, so a session-level error would
			// only be noise on every startup.
			return;
		}
		this._extensionRunner?.emitError({
			extensionPath: "<session-guard>",
			event: "session_access_guard",
			error: `Session is running unguarded; in-place trim is disabled: ${message}`,
		});
	}

	private async _ensureSessionAccessGuard(): Promise<void> {
		const sessionFile = this.sessionManager.getSessionFile();
		if (!this.sessionManager.isPersisted() || !sessionFile) return;
		const { pathHash } = canonicalTranscriptIdentity(sessionFile);
		if (this._ownerStrict) this._assertCurrentOwnerLease(pathHash);
		// A strict owner claims even a not-yet-created transcript path; the OS
		// shared write guard is acquired once the first bytes exist.
		if (!existsSync(sessionFile)) return;
		if (this._sessionAccessGuard?.isHeld) {
			// Strict/bridge owners re-read the registry above; cached process-local guards
			// cannot survive a successor claim just because the OS shared lock is still held.
			// Recovery (W8): after a publish refusal/abort the anchor may be
			// stale vs disk — only then pay the revalidation hash and resync
			// adopt; steady-state held ensures stay hash-free.
			await this._applyDeferredStartupRepairsGuarded(
				this.sessionManager.isTruncateRepairPublishRefused() ? { revalidateAnchor: true } : undefined,
			);
			return;
		}
		this._acquireSessionOpenLeaseIfNeeded();
		const registry = this._leaseRegistry;
		if (!registry || !registry.available) {
			if (this._ownerStrict) {
				throw new SessionOwnerUnavailableError(
					`strict writer mode requires the lease registry: ${registry?.degradationReason ?? "unavailable"}`,
				);
			}
			this._markSessionAccessUnguarded(registry?.degradationReason ?? "session-open lease registry unavailable");
			// Degraded mode: startup repairs require guarded ownership (R15
			// classification), so they stay pending and later writes refuse
			// typed instead of repairing under race.
			this._applyDeferredStartupRepairsDegraded();
			return;
		}
		if (!this._sessionOpenLease) {
			const claim = registry.readClaim(pathHash);
			if (
				claim.ok &&
				claim.value &&
				registry.processInventory.isProcessAlive(claim.value.owner_pid, claim.value.owner_start_utc)
			) {
				throw new SessionDataLockedError();
			}
			if (this._ownerStrict) {
				throw new SessionOwnerUnavailableError(
					claim.ok ? "owner lease missing while strict" : `owner lease unavailable: ${claim.message}`,
					pathHash,
				);
			}
			this._markSessionAccessUnguarded(claim.ok ? "session-open lease could not be acquired" : claim.message);
			this._applyDeferredStartupRepairsDegraded();
			return;
		}

		const existingClaim = registry.readClaim(pathHash);
		if (!existingClaim.ok) {
			if (this._ownerStrict) {
				throw new SessionOwnerUnavailableError(`owner claim unavailable: ${existingClaim.message}`, pathHash);
			}
			this._markSessionAccessUnguarded(existingClaim.message);
			this._applyDeferredStartupRepairsDegraded();
			return;
		}
		if (existingClaim.value) {
			const claim = existingClaim.value;
			if (registry.processInventory.isProcessAlive(claim.owner_pid, claim.owner_start_utc)) {
				throw new SessionDataLockedError();
			}
			const recovered = registry.recoverStaleClaim({
				pathHash,
				transcriptPath: sessionFile,
				verifier: (raw) => {
					try {
						this.sessionManager.stageReload(decodeSessionBytesStrict(raw));
						return true;
					} catch {
						return false;
					}
				},
			});
			if (!recovered.ok) throw new Error(`Session recovery blocked: ${recovered.message}`);
			if (recovered.value.action === "blocked") {
				throw new Error(`Session recovery blocked: ${recovered.value.reason}`);
			}
			if (recovered.value.action === "restore_candidate") {
				const restored = await registry.guardedRestore({
					transcriptPath: sessionFile,
					backupPath: recovered.value.backupPath,
					pathHash,
					expectedCurrentFingerprint: recovered.value.expectedCurrentFingerprint,
					expectedBackupFingerprint: recovered.value.expectedBackupFingerprint,
				});
				if (!restored.ok) throw new Error(`Session recovery restore failed: ${restored.message}`);
				const raw = decodeSessionBytesStrict(readFileSync(sessionFile));
				const stage = this.sessionManager.stageReload(raw);
				this.sessionManager.commitStagedReload(stage);
				this._refreshFinalizedContext();
				registry.clearClaim(pathHash);
			}
		}

		const acquired = await TranscriptWriteGuard.acquire(sessionFile, { mode: "shared" });
		if (!acquired.ok) {
			if (acquired.code === "writer_conflict") throw new SessionDataLockedError();
			// A missing OS guard solely because the platform is unsupported is an
			// expected degradation, not an anomaly: stay silent at session level.
			const expectedPlatformDegradation =
				acquired.code === "write_guard_unavailable" && !TranscriptWriteGuard.isPlatformSupported();
			this._markSessionAccessUnguarded(acquired.message, { silent: expectedPlatformDegradation });
			this._applyDeferredStartupRepairsDegraded();
			return;
		}
		this._sessionAccessGuard = acquired.guard;
		acquired.guard.onLost(() => {
			this._sessionAccessUnguarded = true;
			this.sessionManager.noteGuardLost();
		});
		this._sessionAccessUnguarded = false;
		this._sessionAccessFailure = undefined;
		// Guarded startup repairs: ownership is mirrored first (anchor
		// revalidated against the guarded disk revision), then truncate-class
		// repairs publish under a temporarily upgraded exclusive guard (R15).
		await this._applyDeferredStartupRepairsGuarded({ revalidateAnchor: true });
	}

	/**
	 * Degraded-open repair attempt: without guarded ownership every deferred
	 * repair refuses typed at the manager gate, leaving flags pending; the
	 * session opens degraded and later writes refuse typed instead of
	 * repairing under race. Non-refusal errors still surface.
	 */
	private _applyDeferredStartupRepairsDegraded(): void {
		try {
			this.sessionManager.applyDeferredStartupRepairs();
		} catch (error) {
			if (error instanceof SessionResidentRefusalError) return;
			throw error;
		}
	}

	/**
	 * Guarded repair application (shared guard held): sync ownership
	 * mirroring first, then publish any truncate-class repairs under an
	 * upgraded exclusive guard with a through-guard fingerprint gate, and
	 * finally apply remaining (newline-only) repairs synchronously. Any
	 * upgrade/fingerprint/publish refusal leaves truncate repairs pending
	 * degraded instead of truncating under a shared guard.
	 */
	private async _applyDeferredStartupRepairsGuarded(options?: { revalidateAnchor?: boolean }): Promise<void> {
		this._syncManagerOwnershipAfterGuard(options);
		if (!this.sessionManager.hasDeferredStartupRepairs()) return;
		const guard = this._sessionAccessGuard;
		if (this.sessionManager.hasTruncateClassDeferredRepairs() && guard?.isHeld) {
			await this._publishDeferredTruncateRepairsUnderGuard(guard);
		}
		if (!this.sessionManager.hasTruncateClassDeferredRepairs()) {
			try {
				this.sessionManager.applyDeferredStartupRepairs();
			} catch (error) {
				// Guard was lost during publish (downgrade failure): repairs
				// stay pending degraded instead of failing session open.
				if (!(error instanceof SessionResidentRefusalError)) throw error;
			}
		}
		// NOTE (C5/V5 Cách 2): there is deliberately no direct replay here.
		// Buffered startup metadata lands only via the whole-tree publishes
		// above (which serialize fileEntries including buffered entries and
		// clear the buffer). Until then appends stay typed-locked at the
		// manager gates — fail-closed degraded state, safe replay with
		// journal semantics is dot-2 scope.
	}

	/** Publish pending truncate-class startup repairs while holding exclusive ownership. */
	private async _publishDeferredTruncateRepairsUnderGuard(guard: TranscriptWriteGuard): Promise<void> {
		const upgraded = await guard.upgrade();
		if (!upgraded.ok) {
			this.sessionManager.noteTruncateRepairPublishRefused();
			return;
		}
		const snapshotPath = this._snapshotPath("repair-fingerprint");
		const candidatePath = this._snapshotPath("repair-candidate");
		// Mutation gate + generation pin across the whole transaction
		// (W6-1): no same-manager mutation may commit between fingerprint,
		// serialize, publish, and note — an append landing here would
		// either be overwritten by the stale candidate or race it.
		const pin = this.sessionManager.beginGuardedPublish();
		try {
			const observed = await fingerprintThroughGuard(guard, snapshotPath, {
				timeoutMs: guardSnapshotTimeoutMs(statSync(guard.path).size),
			});
			const anchor = this.sessionManager.getContentAnchor();
			if (!observed.ok || anchor === null || observed.fingerprint !== anchor) {
				this.sessionManager.noteTruncateRepairPublishRefused();
				return;
			}
			this.sessionManager.serializeEntriesToTempFile(candidatePath);
			if (this.sessionManager.isPublishGenerationStale(pin)) {
				// A mutation outside the gate moved generation: abort stale
				// BEFORE rewrite. Repairs stay pending for the next _ensure;
				// this is not an ownership refusal, so no latch is set.
				return;
			}
			const rewritten = await guard.rewrite(candidatePath);
			if (!rewritten.ok) {
				this.sessionManager.noteTruncateRepairPublishRefused();
				return;
			}
			this.sessionManager.noteDeferredTruncateRepairsPublished(candidatePath, pin);
		} catch {
			// Fail closed degraded: repairs stay pending, the sync rewrite
			// fallback is blocked, and writes refuse typed.
			this.sessionManager.noteTruncateRepairPublishRefused();
		} finally {
			this.sessionManager.endGuardedPublish(pin);
			rmSync(snapshotPath, { force: true });
			rmSync(candidatePath, { force: true });
			// Downgrade failure means ownership state is uncertain (the guard
			// may have dropped its hold): enter the guard-lost path instead of
			// continuing as guarded. Writes then refuse typed at the manager
			// gates until a later _ensure reacquires the guard.
			const downgraded = await guard.downgrade();
			if (!downgraded.ok || !guard.isHeld) {
				this._sessionAccessUnguarded = true;
				this.sessionManager.noteGuardLost();
			}
		}
	}

	/**
	 * Mirror guard reacquisition into the manager: a post-eviction guard loss
	 * is healed only by a full resync (strict load + anchor reset); a plain
	 * ownership flag flip never resurrects dropped payloads.
	 */
	private _syncManagerOwnershipAfterGuard(options?: { revalidateAnchor?: boolean }): void {
		if (this.sessionManager.isGuardLost()) {
			this.sessionManager.resyncAfterGuardReacquired();
			return;
		}
		if (options?.revalidateAnchor && !this.sessionManager.verifyAnchorAgainstDisk()) {
			// A writer changed the transcript between load and guard
			// acquisition: adopt the guarded disk revision wholesale instead
			// of pairing stale preload entries with the new anchor.
			this.sessionManager.resyncAfterGuardReacquired();
			this._refreshFinalizedContext();
			return;
		}
		this.sessionManager.setSessionOwnershipGuarded(true);
	}

	/**
	 * P1 eviction trigger (settled compaction only): issue the idle
	 * certificate synchronously at the settled point and let the manager
	 * prove every precondition fail-open. Direct appendCompaction calls and
	 * streaming/unguarded sessions never reach eviction through here.
	 */
	private _evictSummarizedPrefixIfSettled(): void {
		try {
			if (this._sessionAccessUnguarded || this.isStreaming) return;
			this.sessionManager.evictSummarizedPrefix(mintEvictionCertificate(this.sessionManager, this._evictionIssuer));
		} catch {
			// Eviction is fail-open by contract: compaction already persisted.
		}
	}

	private _sessionDataRefused(code: SessionDataRefusalCode, message: string): SessionDataLeaseInspectionResult {
		return { status: "refused", code, message };
	}

	/** Read-only pre-preview check for persisted identity, idleness, lease and promotion gates. */
	async inspectSessionDataLease(): Promise<SessionDataLeaseInspectionResult> {
		return this._inspectSessionDataLease(false, this._currentSessionDataAdmissionExemption());
	}

	private async _inspectSessionDataLease(
		allowAdmissionLocked: boolean,
		exemptPromptAdmission?: symbol,
	): Promise<SessionDataLeaseInspectionResult> {
		if (this._extensionMode !== "tui") {
			return this._sessionDataRefused("unsupported_mode", "session trim is available only in interactive mode");
		}
		const sessionFile = this.sessionManager.getSessionFile();
		if (!this.sessionManager.isPersisted() || !sessionFile || !existsSync(sessionFile)) {
			return this._sessionDataRefused("not_persisted", "current session is not persisted to a transcript file");
		}
		if (this._sessionDataAdmissionLocked && !allowAdmissionLocked) {
			return this._sessionDataRefused("session_data_locked", "session data lock is already held");
		}
		if (!this.isIdle || this._isEmittingAgentSettled || this.isRetrying) {
			return this._sessionDataRefused("not_idle", "agent run, compaction, retry, or continuation is active");
		}
		if (this._hasPendingSessionWork(exemptPromptAdmission)) {
			return this._sessionDataRefused(
				"pending_work",
				this._pendingSessionWorkMessage("Session trim is blocked", exemptPromptAdmission),
			);
		}
		if (
			!this._sessionAccessGuard?.isHeld ||
			!(await this._sessionAccessGuard.verifyHeld()) ||
			this._sessionAccessUnguarded
		) {
			return this._sessionDataRefused(
				this._sessionAccessGuard?.isUncertain ? "write_guard_uncertain" : "write_guard_unavailable",
				this._sessionAccessFailure ??
					(this._sessionAccessGuard?.isUncertain
						? "session access guard is uncertain after a timed-out mutation"
						: "session is unguarded; trim requires a held SessionAccessGuard"),
			);
		}
		const registry = this._leaseRegistry;
		if (!registry || !registry.available) {
			return this._sessionDataRefused(
				"registry_invalid",
				registry?.degradationReason ?? "lease registry unavailable",
			);
		}
		const promotion = registry.checkPromotionGate();
		if (!promotion.ok) {
			return this._sessionDataRefused("promotion_required", promotion.message);
		}
		const identity = canonicalTranscriptIdentity(sessionFile);
		const lease = registry.inspectLeaseUniqueness({
			sessionId: this.sessionManager.getSessionId(),
			transcriptPath: sessionFile,
		});
		if (!lease.ok) {
			return this._sessionDataRefused(
				lease.code === "lease_conflict" ? "lease_conflict" : "lease_missing",
				lease.message,
			);
		}
		if (
			this._sessionOpenLease?.lease_id !== lease.value.leaseId ||
			this._sessionOpenLease.path_hash !== identity.pathHash
		) {
			return this._sessionDataRefused(
				"identity_changed",
				"current session lease does not match the canonical transcript identity",
			);
		}
		const claim = registry.readClaim(identity.pathHash);
		if (!claim.ok) return this._sessionDataRefused("registry_invalid", claim.message);
		if (claim.value) {
			// Recovery inspector detail per spec Task 4: phase, current/original/
			// candidate fingerprints, and backup location in the refusal itself.
			return this._sessionDataRefused(
				"recovery_blocked",
				`mutation claim exists; resolve stale-claim recovery before preview: ${formatClaimRecoveryInspection(
					claim.value,
					fileFingerprint(sessionFile),
					registry.defaultBackupDir(),
				)}`,
			);
		}
		return {
			status: "ready",
			sessionId: this.sessionManager.getSessionId(),
			leaseId: lease.value.leaseId,
			protocolVersion: 1,
			toolSelectionSnapshot: this._currentToolSelectionSnapshot(),
		};
	}

	/**
	 * Synchronously closes in-process admission before the first await, then
	 * claims and upgrades the session's OS access guard. No prompt or append can
	 * slip through while native lock acquisition is pending.
	 *
	 * A total try/finally wraps every step: typed refusals and unexpected throws
	 * alike roll back the upgraded guard, the guard record, and the claim, and
	 * always unlock the admission gate, so no failure path leaves a
	 * half-acquired session lock (or a leaked guard helper) behind.
	 */
	async acquireSessionDataLock(options?: { expectedFingerprint?: string }): Promise<SessionDataLockResult> {
		if (this._sessionDataAdmissionLocked) {
			return { status: "refused", code: "session_data_locked", message: "session data lock is already held" };
		}
		// The constructor-installed composite gate reads this flag and the strict
		// owner lease. Do not replace or clear it during the refresh transaction.
		this._sessionDataAdmissionLocked = true;
		const unlockGate = () => {
			this._sessionDataAdmissionLocked = false;
		};
		const registry = this._leaseRegistry;
		const accessGuard = this._sessionAccessGuard;
		let identity: CanonicalTranscriptIdentity | undefined;
		let lockId: string | undefined;
		let guardUpgraded = false;
		let upgradeStarted = false;
		let upgradeCompleted = false;
		let success = false;
		try {
			const inspected = await this._inspectSessionDataLease(true, this._currentSessionDataAdmissionExemption());
			if (inspected.status !== "ready") {
				return { status: "refused", code: inspected.code, message: inspected.message };
			}
			const sessionFile = this.sessionManager.getSessionFile();
			if (!sessionFile || !registry || !accessGuard) {
				return {
					status: "refused",
					code: "write_guard_unavailable",
					message: "session access guard is unavailable",
				};
			}
			identity = canonicalTranscriptIdentity(sessionFile);
			const fingerprint = fileFingerprint(sessionFile);
			if (!fingerprint) {
				return { status: "refused", code: "io_error", message: "cannot fingerprint current transcript" };
			}
			if (options?.expectedFingerprint !== undefined && fingerprint !== options.expectedFingerprint) {
				return {
					status: "refused",
					code: "fingerprint_mismatch",
					message: "transcript changed between preview and lock acquisition",
					observedFingerprint: fingerprint,
				};
			}
			lockId = randomUUID();
			const processStart = registry.processInventory.getProcessStartUtc(process.pid) ?? "UNKNOWN";
			const claim: LeaseClaimRecord = {
				lock_id: lockId,
				path_hash: identity.pathHash,
				session_id: this.sessionManager.getSessionId(),
				purpose: "in_place_session_refresh",
				owner_pid: process.pid,
				owner_start_utc: processStart,
				owner_runtime: registry.runtime,
				owner_build_hash: registry.buildHash,
				phase: "acquired",
				operation_id: randomUUID(),
				original_fingerprint: fingerprint,
			};
			const promotion = registry.checkPromotionGate();
			if (!promotion.ok) {
				return { status: "refused", code: "promotion_required", message: promotion.message };
			}
			const claimResult = registry.createClaim(claim);
			if (!claimResult.ok) {
				return {
					status: "refused",
					code: claimResult.code === "writer_conflict" ? "writer_conflict" : "registry_invalid",
					message: claimResult.message,
				};
			}
			const promotionAfterClaim = registry.checkPromotionGate();
			if (!promotionAfterClaim.ok) {
				return { status: "refused", code: "promotion_required", message: promotionAfterClaim.message };
			}
			// P1 rollback pin: capture the full previous stage BEFORE the
			// exclusive upgrade, while plain reads still work under the shared
			// guard. The pinned fingerprint is re-checked against the locked
			// bytes below; reload rollback reuses this pin (never candidate
			// bytes read back under exclusive).
			let pinnedPreviousStage: StagedSessionReload | undefined;
			let pinnedFingerprint: string | undefined;
			if (!this.sessionManager.isFullyResident()) {
				try {
					pinnedPreviousStage = this.sessionManager.captureFullSnapshotStage();
					pinnedFingerprint = this.sessionManager.getContentAnchor() ?? undefined;
				} catch (error) {
					return {
						status: "refused",
						code: "fingerprint_mismatch",
						message: `cannot pin previous stage before exclusive upgrade: ${error instanceof Error ? error.message : String(error)}`,
					};
				}
			}
			upgradeStarted = true;
			const upgraded = await accessGuard.upgrade();
			upgradeCompleted = true;
			if (!upgraded.ok) {
				// The guard wait timed out or was denied. Lease owners are already
				// refused earlier by lease-uniqueness, so a timeout here means a
				// lease-less holder (external program) or a holder that appeared
				// after the uniqueness check; name whichever the registry now sees.
				const racedHolders = registry.describeForeignLeaseHolders(identity.pathHash);
				const holderNote =
					racedHolders.length > 0
						? `; live lease holders: ${formatLeaseHolderSummary(racedHolders)}`
						: "; no other live Li session lease is registered for this file (an external program such as an editor may be holding it)";
				return {
					status: "refused",
					code: guardRefusalCode(upgraded.code),
					message: `${upgraded.message}${holderNote}`,
				};
			}
			guardUpgraded = true;
			const guardRecord = registry.publishGuardRecord(identity.pathHash, accessGuard.guardId);
			if (!guardRecord.ok) {
				return { status: "refused", code: "registry_invalid", message: guardRecord.message };
			}
			// Re-hash under the held exclusive guard: between the pre-upgrade hash and this
			// point an external writer could still have touched the file, so the preview
			// fingerprint contract must be checked against the locked bytes. Range locks deny
			// plain Node reads, so fingerprint through the guard's helper snapshot. The
			// probe tmp is fingerprint-only here, so clean it up: every refused acquire
			// otherwise leaks a full-size tmp into the sessions directory.
			const lockedProbePath = this._snapshotPath("pre-acquire");
			let lockedProbe: Awaited<ReturnType<typeof fingerprintThroughGuard>>;
			try {
				lockedProbe = await fingerprintThroughGuard(accessGuard, lockedProbePath, {
					timeoutMs: guardSnapshotTimeoutMs(statSync(sessionFile).size),
				});
			} finally {
				removeTempBestEffort(lockedProbePath);
			}
			if (!lockedProbe.ok) {
				return { status: "refused", code: lockedProbe.code, message: lockedProbe.message };
			}
			const lockedFingerprint = lockedProbe.fingerprint;
			if (options?.expectedFingerprint !== undefined && lockedFingerprint !== options.expectedFingerprint) {
				return {
					status: "refused",
					code: "fingerprint_mismatch",
					message: "transcript changed before the exclusive guard was held",
					observedFingerprint: lockedFingerprint,
				};
			}
			if (pinnedFingerprint !== undefined && lockedFingerprint !== pinnedFingerprint) {
				return {
					status: "refused",
					code: "fingerprint_mismatch",
					message:
						"transcript changed during the exclusive upgrade (post-upgrade fingerprint differs from the pinned anchor)",
					observedFingerprint: lockedFingerprint,
				};
			}
			this._heldSessionDataLock = {
				lockId,
				pathHash: identity.pathHash,
				guard: accessGuard,
				pinnedPreviousStage,
				pinnedFingerprint,
			};
			success = true;
			return {
				status: "acquired",
				lockId,
				sessionId: this.sessionManager.getSessionId(),
				fingerprint: lockedFingerprint,
				toolSelectionSnapshot: inspected.toolSelectionSnapshot,
			};
		} finally {
			if (!success) {
				// Roll back each acquired resource independently. A failure in one
				// cleanup step must not skip the next step (especially gate unlock).
				if (guardUpgraded && accessGuard) {
					try {
						const downgraded = await accessGuard.downgrade();
						if (!downgraded.ok && accessGuard.isHeld) {
							// A held guard whose downgrade failed would leak the helper's
							// shared lock; release the whole guard and mark the session
							// unguarded (same semantics as the release-path rollback).
							await accessGuard.release();
							this._sessionAccessGuard = undefined;
							this._sessionAccessUnguarded = true;
						}
					} catch {
						// A thrown downgrade has the same leak risk as a typed refusal.
						try {
							if (accessGuard.isHeld) await accessGuard.release();
						} catch {
							// Continue cleaning registry state and unlock admission below.
						} finally {
							this._sessionAccessGuard = undefined;
							this._sessionAccessUnguarded = true;
						}
					}
				} else if (upgradeStarted && !upgradeCompleted && accessGuard) {
					// An unexpected throw before the upgrade result arrived leaves the
					// helper mode unknown. Release it rather than risk a leaked exclusive
					// or shared handle.
					try {
						await accessGuard.release();
					} catch {
						// Keep unwinding; the admission gate still must be unlocked.
					} finally {
						this._sessionAccessGuard = undefined;
						this._sessionAccessUnguarded = true;
					}
				}
				if (guardUpgraded && registry && identity && accessGuard) {
					try {
						// Expected-guard-id fencing makes this safe even if publishing
						// wrote the file and then threw before returning success.
						registry.clearGuardRecord(identity.pathHash, accessGuard.guardId);
					} catch {
						// Keep unwinding; the helper and gate cleanup are more important.
					}
				}
				if (lockId && registry && identity) {
					try {
						// The lock id fence makes this safe even if createClaim wrote
						// the record and then threw before returning success.
						registry.clearClaim(identity.pathHash, lockId);
					} catch {
						// Keep unwinding even if the registry itself throws unexpectedly.
					}
				}
				// The admission gate must never stay locked behind a failed acquire.
				unlockGate();
			}
		}
	}

	/**
	 * Release the mutation lock and downgrade the OS guard, always clearing the
	 * in-process gate. With `keepClaim` the mutation claim/journal is kept in
	 * place as recovery evidence (used when the operation ended BLOCKED); the
	 * guard is still downgraded, the guard record cleared, and admission
	 * unlocked, so the next acquire refuses with `recovery_blocked` until the
	 * claim is resolved by recovery.
	 */
	async releaseSessionDataLock(
		lockId: string,
		options?: { keepClaim?: boolean },
	): Promise<SessionDataLockReleaseResult> {
		if (this._extensionMode !== "tui") {
			return {
				status: "refused",
				code: "unsupported_mode",
				message: "session data lock API is available only in interactive mode",
			};
		}
		const held = this._heldSessionDataLock;
		if (!held || held.lockId !== lockId) {
			return {
				status: "refused",
				code: "lock_missing",
				message: "session data lock token is missing or does not match",
			};
		}
		const keepClaim = options?.keepClaim === true;
		let failure: { code: SessionDataRefusalCode; message: string } | undefined;
		try {
			const downgraded = await held.guard.downgrade();
			if (!downgraded.ok) {
				failure = { code: guardRefusalCode(downgraded.code), message: downgraded.message };
				await held.guard.release();
				this._sessionAccessGuard = undefined;
				this._sessionAccessUnguarded = true;
			}
		} finally {
			try {
				const registry = this._leaseRegistry;
				if (registry) {
					const clearedGuard = registry.clearGuardRecord(held.pathHash, held.guard.guardId);
					// keepClaim intentionally retains the claim/journal as recovery
					// evidence; recovery owns it from here (next acquire refuses
					// recovery_blocked while the claim exists).
					const clearedClaim = keepClaim
						? ({ ok: true, value: true } as const)
						: registry.clearClaim(held.pathHash, held.lockId);
					if ((!clearedGuard.ok || !clearedClaim.ok) && !failure) {
						failure = {
							code: "registry_invalid",
							message: !clearedGuard.ok
								? clearedGuard.message
								: !clearedClaim.ok
									? clearedClaim.message
									: "registry cleanup failed",
						};
					}
				}
			} finally {
				this._heldSessionDataLock = undefined;
				this._sessionDataAdmissionLocked = false;
			}
		}
		return failure
			? { status: "refused", code: failure.code, message: failure.message }
			: { status: "released", lockId, ...(keepClaim ? { claimKept: true } : {}) };
	}

	private _snapshotPath(label: string): string {
		const sessionFile = this.sessionManager.getSessionFile();
		const directory = sessionFile ? dirname(sessionFile) : this._cwd;
		return join(directory, `.${basename(sessionFile ?? "session")}.${label}-${randomUUID()}.tmp`);
	}

	/**
	 * Publish a candidate through the held OS guard with a guarded in-place
	 * rewrite: the helper keeps the exclusive Stream and `LockFileEx` range
	 * held for the whole op — the target handle is never closed or renamed, so
	 * exclusion is continuous with no path-handle gap. This is the only
	 * supported publish/rollback seam for `/trim`.
	 */
	async replaceSessionDataTranscript(options: {
		candidatePath: string;
		lockId: string;
		backupName?: string;
		/** Directory holding the backup file; recorded in the claim for recovery lookup. */
		backupDir?: string;
	}): Promise<SessionDataReplaceResult> {
		const refuse = (
			code: SessionDataRefusalCode,
			message: string,
			observedFingerprint?: string,
		): SessionDataReplaceResult => ({
			status: "refused",
			code,
			message,
			...(observedFingerprint ? { observedFingerprint } : {}),
		});
		if (this._extensionMode !== "tui")
			return refuse("unsupported_mode", "guarded transcript replacement is interactive-only");
		const held = this._heldSessionDataLock;
		if (!held || held.lockId !== options.lockId || !this._sessionDataAdmissionLocked) {
			return refuse("lock_missing", "session data lock token is missing or does not match");
		}
		const sessionFile = this.sessionManager.getSessionFile();
		const registry = this._leaseRegistry;
		if (!sessionFile || !registry || !registry.available) {
			return refuse("registry_invalid", registry?.degradationReason ?? "session file or lease registry unavailable");
		}
		const identity = canonicalTranscriptIdentity(sessionFile);
		if (
			identity.pathHash !== held.pathHash ||
			canonicalTranscriptIdentity(held.guard.path).pathHash !== held.pathHash
		) {
			return refuse("identity_changed", "held guard identity does not match the current session path");
		}
		if (options.backupDir !== undefined && (options.backupDir.length === 0 || options.backupDir.includes("\u0000"))) {
			return refuse("registry_invalid", "backupDir must be a non-empty path without NUL characters");
		}
		const promotion = registry.checkPromotionGate();
		if (!promotion.ok) return refuse("promotion_required", promotion.message);
		if (!(await held.guard.verifyHeld()))
			return refuse(
				held.guard.isUncertain ? "write_guard_uncertain" : "write_guard_unavailable",
				held.guard.isUncertain
					? "exclusive transcript guard state is uncertain after a timed-out mutation"
					: "exclusive transcript guard is not held",
			);
		const claim = registry.readClaim(held.pathHash);
		if (!claim.ok) return refuse("registry_invalid", claim.message);
		if (
			!claim.value ||
			claim.value.lock_id !== held.lockId ||
			claim.value.session_id !== this.sessionManager.getSessionId()
		) {
			return refuse("lock_missing", "mutation claim does not match the session lock and id");
		}
		const currentSnapshot = this._snapshotPath("pre-replace");
		const replaceTimeoutMs = guardSnapshotTimeoutMs(statSync(held.guard.path).size);
		try {
			const current = await fingerprintThroughGuard(held.guard, currentSnapshot, { timeoutMs: replaceTimeoutMs });
			if (!current.ok) return refuse(current.code, current.message);
			const currentFingerprint = current.fingerprint;
			if (
				currentFingerprint !== claim.value.original_fingerprint &&
				currentFingerprint !== claim.value.candidate_fingerprint
			) {
				return refuse(
					"fingerprint_mismatch",
					"current transcript matches neither original nor owned candidate",
					currentFingerprint,
				);
			}
			// Post-upgrade fingerprint gate (P1): while evicted, the bytes under
			// the exclusive guard must also match the manager's independent
			// content anchor (or be the owned candidate of an idempotent retry).
			if (!this.sessionManager.isFullyResident()) {
				const anchor = this.sessionManager.getContentAnchor();
				if (
					anchor !== null &&
					currentFingerprint !== anchor &&
					currentFingerprint !== claim.value.candidate_fingerprint
				) {
					return refuse(
						"fingerprint_mismatch",
						"current transcript does not match the manager content anchor",
						currentFingerprint,
					);
				}
			}
			let candidateFingerprint: string;
			try {
				const candidateBytes = readFileSync(options.candidatePath);
				candidateFingerprint = createHash("sha256").update(candidateBytes).digest("hex");
				const candidateStage = this.sessionManager.stageReload(decodeSessionBytesStrict(candidateBytes));
				if (candidateStage.sessionId !== this.sessionManager.getSessionId()) {
					return refuse("identity_changed", "candidate transcript session id does not match current runtime");
				}
				if (resolvePath(candidateStage.header.cwd) !== this.sessionManager.getCwd()) {
					return refuse("identity_changed", "candidate transcript cwd does not match current runtime");
				}
				const candidateProjection = buildSessionProjection(
					candidateStage.entries.filter((entry): entry is SessionEntry => entry.type !== "session"),
					candidateStage.leafId,
					candidateStage.byId,
				);
				const candidateSelection = getLatestToolSelectionSnapshot(candidateProjection.messages);
				const runtimeSelection = this._currentToolSelectionSnapshot();
				const isOriginalRestore = candidateFingerprint === claim.value.original_fingerprint;
				if (
					!isOriginalRestore &&
					providerVisibleSessionProjection(candidateProjection) !==
						providerVisibleSessionProjection(this.sessionManager.buildSessionProjection())
				) {
					return refuse(
						"projection_mismatch",
						"candidate provider-visible session projection differs from the current transcript",
					);
				}
				if (!isOriginalRestore && !sameToolSelectionSnapshot(candidateSelection, runtimeSelection)) {
					return refuse(
						"projection_mismatch",
						describeToolSelectionMismatch(candidateSelection, runtimeSelection),
					);
				}
			} catch (error) {
				return refuse("invalid_transcript", error instanceof Error ? error.message : String(error));
			}
			const backupName = options.backupName;
			if (
				backupName !== undefined &&
				(basename(backupName) !== backupName || backupName === "." || backupName === "..")
			) {
				return refuse("registry_invalid", "backupName must be a basename without path separators");
			}
			const candidateReady = registry.updateOwnedClaim(held.pathHash, held.lockId, held.guard.guardId, {
				phase: "candidate_ready",
				candidate_fingerprint: candidateFingerprint,
				...(backupName ? { backup_name: backupName } : {}),
				...(options.backupDir ? { backup_dir: options.backupDir } : {}),
			});
			if (!candidateReady.ok) return refuse("registry_invalid", candidateReady.message);
			const replacement = await held.guard.rewrite(options.candidatePath);
			if (!replacement.ok) {
				return refuse(guardRefusalCode(replacement.code), replacement.message);
			}
			const published = await fingerprintThroughGuard(held.guard, currentSnapshot, { timeoutMs: replaceTimeoutMs });
			if (!published.ok) {
				registry.updateOwnedClaim(held.pathHash, held.lockId, held.guard.guardId, { phase: "blocked" });
				return refuse(published.code, published.message);
			}
			if (published.fingerprint !== candidateFingerprint) {
				registry.updateOwnedClaim(held.pathHash, held.lockId, held.guard.guardId, { phase: "blocked" });
				return refuse(
					"fingerprint_mismatch",
					"published transcript hash differs from the candidate",
					published.fingerprint,
				);
			}
			const replaced = registry.updateOwnedClaim(held.pathHash, held.lockId, held.guard.guardId, {
				phase: "replaced",
			});
			if (!replaced.ok) return refuse("registry_invalid", replaced.message, published.fingerprint);
			return { status: "replaced", lockId: held.lockId, fingerprint: candidateFingerprint };
		} finally {
			rmSync(currentSnapshot, { force: true });
		}
	}

	/**
	 * Strictly stage and commit refreshed transcript bytes in-place. All
	 * identity, fingerprint, idle, lease, OS guard and projection parity checks
	 * happen before commit; the runtime/extension/Agent/SessionManager objects
	 * remain the same and no lifecycle event is emitted.
	 */
	async reloadSessionFromDisk(options: { expectedFingerprint: string; lockId: string }): Promise<SessionReloadResult> {
		const refuse = (
			code: SessionDataRefusalCode,
			message: string,
			observedFingerprint?: string,
		): SessionReloadResult => ({
			status: "refused",
			code,
			message,
			...(observedFingerprint ? { observedFingerprint } : {}),
		});
		if (this._extensionMode !== "tui")
			return refuse("unsupported_mode", "in-place refresh is available only in interactive mode");
		const held = this._heldSessionDataLock;
		if (!held || held.lockId !== options.lockId)
			return refuse("lock_missing", "session data lock token is missing or does not match");
		const sessionFile = this.sessionManager.getSessionFile();
		if (!sessionFile || !this.sessionManager.isPersisted())
			return refuse("not_persisted", "current session is not persisted");
		const exemptPromptAdmission = this._currentSessionDataAdmissionExemption();
		if (!this._sessionDataAdmissionLocked || this._hasPendingSessionWork(exemptPromptAdmission) || !this.isIdle) {
			return refuse(
				"pending_work",
				this._pendingSessionWorkMessage("Session is no longer idle or has pending work", exemptPromptAdmission),
			);
		}
		if (canonicalTranscriptIdentity(held.guard.path).identity !== canonicalTranscriptIdentity(sessionFile).identity) {
			return refuse("write_guard_unavailable", "exclusive transcript guard identity changed");
		}
		if (!(await held.guard.verifyHeld())) {
			return refuse(
				held.guard.isUncertain ? "write_guard_uncertain" : "write_guard_unavailable",
				held.guard.isUncertain
					? "exclusive transcript guard state is uncertain after a timed-out mutation"
					: "exclusive transcript guard is no longer held",
			);
		}
		// Byte-range locks deny reads through plain Node handles, so every read of
		// the guarded transcript flows through the helper (snapshot + hash).
		const snapshotPath = this._snapshotPath("reload");
		try {
			const observed = await fingerprintThroughGuard(held.guard, snapshotPath, {
				timeoutMs: guardSnapshotTimeoutMs(statSync(sessionFile).size),
			});
			if (!observed.ok) return refuse(observed.code, observed.message);
			const observedFingerprint = observed.fingerprint;
			if (observedFingerprint !== options.expectedFingerprint) {
				return refuse(
					"fingerprint_mismatch",
					"transcript hash differs from the expected candidate",
					observedFingerprint,
				);
			}
			const replacedJournal = this._leaseRegistry?.updateOwnedClaim(held.pathHash, held.lockId, held.guard.guardId, {
				phase: "replaced",
				candidate_fingerprint: observedFingerprint,
			});
			if (!replacedJournal?.ok) {
				return refuse("registry_invalid", replacedJournal?.message ?? "claim registry is unavailable");
			}
			const isOriginalRestore = observedFingerprint === replacedJournal.value.original_fingerprint;
			let stage: StagedSessionReload;
			try {
				const rawBytes = readFileSync(snapshotPath);
				stage = this.sessionManager.stageReload(decodeSessionBytesStrict(rawBytes));
			} catch (error) {
				return refuse(
					"invalid_transcript",
					error instanceof Error ? error.message : String(error),
					observedFingerprint,
				);
			}
			if (stage.sessionId !== this.sessionManager.getSessionId()) {
				return refuse(
					"identity_changed",
					"candidate transcript session id does not match current runtime",
					observedFingerprint,
				);
			}
			if (resolvePath(stage.header.cwd) !== this.sessionManager.getCwd()) {
				return refuse(
					"identity_changed",
					"candidate transcript cwd does not match current runtime",
					observedFingerprint,
				);
			}
			const registry = this._leaseRegistry;
			if (!registry || !registry.available)
				return refuse("registry_invalid", registry?.degradationReason ?? "lease registry unavailable");
			const promotion = registry.checkPromotionGate();
			if (!promotion.ok) return refuse("promotion_required", promotion.message);
			const uniqueLease = registry.inspectLeaseUniqueness({
				sessionId: stage.sessionId,
				transcriptPath: sessionFile,
			});
			if (!uniqueLease.ok)
				return refuse(
					uniqueLease.code === "lease_conflict" ? "lease_conflict" : "lease_missing",
					uniqueLease.message,
				);
			if (uniqueLease.value.leaseId !== this._sessionOpenLease?.lease_id)
				return refuse("identity_changed", "current lease changed during refresh");

			const candidateProjection = buildSessionProjection(
				stage.entries.filter((entry): entry is SessionEntry => entry.type !== "session"),
				stage.leafId,
				stage.byId,
			);
			const isOriginalRestoreProjection = isOriginalRestore;
			if (
				!isOriginalRestoreProjection &&
				providerVisibleSessionProjection(candidateProjection) !==
					providerVisibleSessionProjection(this.sessionManager.buildSessionProjection())
			) {
				return refuse(
					"projection_mismatch",
					"candidate provider-visible session projection differs from the current transcript",
				);
			}
			if (candidateProjection.thinkingLevel !== this.thinkingLevel) {
				return refuse("projection_mismatch", "candidate thinking level does not match the active runtime");
			}
			const activeModel = this.model;
			// Agent's DEFAULT_MODEL is the unselected sentinel `unknown/unknown`; it
			// has no transcript selection, so normalize it to the projection's absence.
			const activeModelSelection =
				activeModel && !(activeModel.provider === "unknown" && activeModel.id === "unknown")
					? { provider: activeModel.provider, modelId: activeModel.id }
					: null;
			if (
				candidateProjection.model?.provider !== activeModelSelection?.provider ||
				candidateProjection.model?.modelId !== activeModelSelection?.modelId
			) {
				return refuse("projection_mismatch", "candidate model selection does not match the active runtime");
			}
			// Raw `toolsAdded` is only the transcript's declaration history. A legacy/default
			// session may have silently merged newly registered defaults into the active
			// runtime, so comparing that raw delta with getActiveToolNames() rejects valid
			// sessions after replacement. The candidate carries the same transcript-only
			// selection snapshot captured by inspect/acquire; preserving it leaves the live
			// Agent toolset untouched and makes the next resume restore the same intent.
			const candidateToolSelection = getLatestToolSelectionSnapshot(candidateProjection.messages);
			const currentToolSelection = this._currentToolSelectionSnapshot();
			// A rollback to the exact original fingerprint may legitimately lack a
			// newly-added metadata-only selection snapshot. The transcript's original
			// bytes are the recovery authority; never make restore impossible merely
			// because the failed candidate introduced that snapshot.
			if (!isOriginalRestore && !sameToolSelectionSnapshot(candidateToolSelection, currentToolSelection)) {
				return refuse(
					"projection_mismatch",
					describeToolSelectionMismatch(candidateToolSelection, currentToolSelection),
				);
			}

			if (!(await held.guard.verifyHeld()))
				return refuse("write_guard_unavailable", "exclusive transcript guard was lost before commit");
			const finalSnapshotPath = this._snapshotPath("pre-commit");
			let finalSnapshot: Awaited<ReturnType<typeof fingerprintThroughGuard>>;
			try {
				finalSnapshot = await fingerprintThroughGuard(held.guard, finalSnapshotPath, {
					timeoutMs: guardSnapshotTimeoutMs(statSync(sessionFile).size),
				});
			} finally {
				rmSync(finalSnapshotPath, { force: true });
			}
			if (!finalSnapshot.ok) return refuse(finalSnapshot.code, finalSnapshot.message);
			if (finalSnapshot.fingerprint !== observedFingerprint) {
				return refuse("fingerprint_mismatch", "transcript changed after strict staging", finalSnapshot.fingerprint);
			}
			const verifiedJournal = registry.updateOwnedClaim(held.pathHash, held.lockId, held.guard.guardId, {
				phase: "verified",
			});
			if (!verifiedJournal.ok) return refuse("registry_invalid", verifiedJournal.message);
			const previousHeader = this.sessionManager.getHeader();
			if (!previousHeader) return refuse("identity_changed", "current session header is missing");
			// Rollback pin (P1): when evicted, previousStage must be the stage
			// pinned BEFORE the exclusive upgrade (held lock), i.e. the
			// pre-replace state — never the candidate bytes in snapshotPath and
			// never a plain-handle read under the exclusive lock. Without a pin
			// there is no safe rollback target: refuse fail-closed. Fully
			// resident keeps the baseline getEntries() pin.
			let previousStage: StagedSessionReload;
			if (this.sessionManager.isFullyResident()) {
				previousStage = buildStagedReload(previousHeader, this.sessionManager.getEntries(), "");
			} else if (held.pinnedPreviousStage) {
				previousStage = held.pinnedPreviousStage;
			} else {
				return refuse(
					"fingerprint_mismatch",
					"previous stage was not pinned before the exclusive upgrade; refusing reload without a safe rollback target",
					observedFingerprint,
				);
			}
			const previousMessages = this.agent.state.messages;
			const previousEntryIds = this._entryIdsByMessage;
			try {
				// Synchronous commit block: no await between stage swap and projection swap.
				this.sessionManager.commitStagedReload(stage);
				this._entryIdsByMessage = new WeakMap<object, string>();
				for (const entry of candidateProjection.entries) {
					for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
				}
				this.agent.state.messages = candidateProjection.messages;
			} catch (error) {
				try {
					this.sessionManager.commitStagedReload(previousStage);
					this.agent.state.messages = previousMessages;
					this._entryIdsByMessage = previousEntryIds;
				} catch {
					// The live fields were already snapshotted inside SessionManager; a
					// second restore attempt is best effort if an injected setter throws.
				}
				return {
					status: "failed",
					code: "commit_error",
					message: error instanceof Error ? error.message : String(error),
				};
			}
			// Second eviction trigger (P1): staged reload committed + projection
			// swapped + exclusive guard still held (verified pre-commit, no await
			// since) → re-evict synchronously before listeners run.
			try {
				this.sessionManager.evictSummarizedPrefix(
					mintEvictionCertificate(this.sessionManager, this._evictionIssuer),
				);
			} catch {
				// Fail-open: reload already committed.
			}
			this._emit({
				type: "session_data_reloaded",
				sessionId: stage.sessionId,
				fingerprint: observedFingerprint,
				entryCount: stage.entryCount,
			});
			return {
				status: "reloaded",
				sessionId: stage.sessionId,
				fingerprint: observedFingerprint,
				entryCount: stage.entryCount,
			};
		} finally {
			rmSync(snapshotPath, { force: true });
		}
	}

	async releaseSessionDataAccess(): Promise<void> {
		this._stopOwnerHeartbeat();
		if (this._heldSessionDataLock) await this.releaseSessionDataLock(this._heldSessionDataLock.lockId);
		const guard = this._sessionAccessGuard;
		this._sessionAccessGuard = undefined;
		if (guard) await guard.release();
		const lease = this._sessionOpenLease;
		this._sessionOpenLease = undefined;
		if (lease) this._leaseRegistry?.releaseLease(lease);
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		await this._ensureSessionAccessGuard();
		await this._extensionRunner.emit(this._sessionStartEvent);
		this._extensionRunner.reportUnhandledMcpServers();
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getRestoredToolOwners: () => this.getRestoredToolOwners(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames, callerExtensionPath) =>
					this.setActiveToolsByName(toolNames, callerExtensionPath),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.hasPendingMessages(),
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const customToolEntries = this._customTools.map((definition) => ({
			definition,
			sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
		}));
		const allRegisteredTools = [...registeredTools, ...customToolEntries];
		this._registeredDefaultExtensionToolNames = new Set(
			allRegisteredTools
				.filter(({ definition }) => {
					const exposure = definition.exposure ?? "direct";
					return definition.defaultActive !== false && (exposure === "direct" || exposure === "model-only");
				})
				.map(({ definition }) => definition.name),
		);
		for (const { definition } of allRegisteredTools) {
			const isDefaultActive = this._registeredDefaultExtensionToolNames.has(definition.name);
			const allowedByCurrentSelection = this._allowedTools?.(definition.name) ?? false;
			// After this instance's cutoff (r6 C5), registration-time defaults no longer apply:
			// only the recorded selection authority may re-add a name.
			const allowedByRestore =
				(this._lateActivationToolNames === undefined && !this._lateRegistrationCutoff) ||
				this._lateActivationToolNames?.has(definition.name) === true ||
				(this._lateMergeDefaults && isDefaultActive && !this._lateKnownToolNames.has(definition.name));
			if (allowedByRestore && ((isDefaultActive && !this._allowedTools) || allowedByCurrentSelection)) {
				this._selectedToolNames.add(definition.name);
			}
		}
		const allCustomTools = allRegisteredTools.filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		// Remember each registered tool's namespace as its durable owner, so later snapshots and
		// reloads can reconnect the right server without reversing it from the tool name.
		for (const { definition } of definitionRegistry.values()) {
			const namespace = definition.namespace?.name;
			if (namespace) this._restoredToolOwners.set(definition.name, namespace);
		}
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (previousActivatedOnRegistration.has(toolName)) continue;
				if (this._lateActivationToolNames) {
					// A restored selection is the authority: a late registration activates a selected
					// or migrated name, or applies the restore's default-merge decision to a tool the
					// transcript never mentions. Names the selection keeps off stay off. After the
					// first-run cutoff empties the late-activation set, `_restoredToolNames` (still
					// selected) is the anchor for exactly the restored names.
					if (this._lateActivationToolNames.has(toolName) || this._isRestoredAnchor(toolName)) {
						nextActiveToolNames.push(toolName);
					} else if (
						this._lateMergeDefaults &&
						this._isActivatedOnRegistration(toolName) &&
						!this._lateKnownToolNames.has(toolName)
					) {
						nextActiveToolNames.push(toolName);
					}
				} else if (this._lateRegistrationCutoff) {
					// Post-cutoff registration: the selection was already recorded by the first
					// provider request, so default-active tools register inactive (r6 C5). Restored
					// names still in the selection are the exception. The owner or an extension can
					// still name other tools via setActiveTools().
					if (this._isRestoredAnchor(toolName)) nextActiveToolNames.push(toolName);
				} else if (this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/**
	 * Whether a late registration activates under the restore anchor: the name was restored on this
	 * branch and is still in the selection. Explicit deactivation removes it from the selection, and
	 * a branch switch replaces both sets, so neither resurrects a dropped or other-branch name.
	 */
	private _isRestoredAnchor(name: string): boolean {
		return this._restoredToolNames.has(name) && this._selectedToolNames.has(name);
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		this._throwIfSessionDataLocked();
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}

		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		if (this._lateActivationToolNames && addedDefaultTools.length > 0) {
			// Newly added default tools are part of the selection: a late registration activates them.
			this._lateActivationToolNames = new Set([...this._lateActivationToolNames, ...addedDefaultTools]);
		}
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._restoredToolNames = new Set(this.getActiveToolNames());
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		if (this._extensionsBound) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(settings, this._retryAttempt);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Keep the failed attempt in raw history while durably omitting it from model projection.
		this._omitRecoveryAttempt(message);

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		this._throwIfSessionDataLocked();
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		this._throwIfSessionDataLocked();
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			this.sessionManager.appendMessage(bashMessage);
		}
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this._throwIfSessionDataLocked();
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		this._throwIfSessionDataLocked();
		if (this.isStreaming || this._promptPreflightCount > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();

		// No-op if already at target
		if (targetId === oldLeafId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Cold full-history operation: restore full residency from the
		// anchor-checked snapshot before lookup/summarize/restore so every
		// baseline path below (incl. _restoreToolsFromTranscript) is exact.
		if (!this.sessionManager.isFullyResident()) this.sessionManager.restoreFullResidency();

		// Stale-snapshot pin (spec conflict policy): navigation awaits
		// extension hooks and summarization network work; any other actor
		// mutating the tree in between must abort the commit typed instead
		// of navigating over a newer snapshot. Own mutations refresh the pin.
		let pinnedGeneration = this.sessionManager.getGeneration();
		let pinnedLeafId = this.sessionManager.getLeafId();
		const assertNavigateNotStale = (): void => {
			if (
				this.sessionManager.getGeneration() !== pinnedGeneration ||
				this.sessionManager.getLeafId() !== pinnedLeafId
			) {
				throw new SessionResidentRefusalError(
					"staleSnapshot",
					"session changed during tree navigation; refusing to commit navigation over a newer snapshot",
				);
			}
		};
		const refreshNavigatePin = (): void => {
			pinnedGeneration = this.sessionManager.getGeneration();
			pinnedLeafId = this.sessionManager.getLeafId();
		};

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			targetId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: abortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = abortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await this._getSummarizationRequestAuth(this.model!, signal)),
					signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Determine the new leaf position based on target type
			let newLeafId: string | null;
			let editorText: string | undefined;

			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				// User message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				// Custom message: leaf = parent (null if root), text goes to editor
				newLeafId = targetEntry.parentId;
				editorText = contentText(targetEntry.content, "");
			} else {
				// Non-user message: leaf = selected node
				newLeafId = targetId;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			assertNavigateNotStale();
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;
				refreshNavigatePin();

				// Attach label to the summary entry
				if (label) {
					assertNavigateNotStale();
					this.sessionManager.appendLabelChange(summaryId, label);
					refreshNavigatePin();
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
				refreshNavigatePin();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
				refreshNavigatePin();
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				assertNavigateNotStale();
				this.sessionManager.appendLabelChange(targetId, label);
				refreshNavigatePin();
			}
			assertNavigateNotStale();

			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			// Tree navigation restores from the same resolution rules as open:
			// without the default modifiers a `+x/-x` tuned loadout silently loses
			// its tuning when the owner moves the leaf (SPEC-2026-11-06 r6 C4).
			this._restoreToolsFromTranscript(this._defaultToolModifiers);

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		// Full-history aggregates are maintained incrementally by the manager
		// (loads + central append point), so evicted payloads still count
		// exactly and no full scan/rehydrate is needed here.
		const aggregates = this.sessionManager.getUsageAggregates();
		const { userMessages, assistantMessages, toolResults, totalMessages, toolCalls } = aggregates;
		const usageTotals = aggregates.usageTotals;

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this._hotBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							calculateContextTokens(message.usage) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const compactionIndex = branch.findIndex((entry) => entry.id === latestCompaction.id);
			const hasPostCompactionUsage = branch
				.slice(compactionIndex + 1)
				.some((entry) => projectedAssistants.has(entry.id));
			if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
		}

		const estimate = estimateProjectedContextTokens(projection, branch);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._extensionRunner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		return generateBugReportSummary({
			...(await this._getSummarizationRequestAuth(model, options.signal)),
			messages: this.messages,
			hint: options.hint,
			signal: options.signal,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of the last assistant reply.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists or the last reply has no text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip messages without text from a turn that did not end normally: aborted, failed or only
				// calling tools (#12119). A reply that ended normally stays the last reply even without text.
				if (msg.stopReason !== "stop" && !msg.content.some((c) => c.type === "text" && c.text.trim())) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
