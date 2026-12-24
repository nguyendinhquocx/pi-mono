/**
 * Loopback JSONL owner bridge v2 (SPEC-2026-12-07 A1/A2): the interactive TUI
 * is the single writer; the local host forwards prompt/abort injections here.
 * Wire format is byte-level specified in `docs/owner-bridge-protocol.md`.
 * Discovery publish is fail-closed (see #publishDiscovery): the advertisement
 * is fully verified at its temp path before rename becomes the observable
 * step; when the bridge directory cannot be proven private, nothing is
 * published and there is no subscribe-only degraded mode.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve, sep } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai/compat";
import {
	AdmissionError,
	type AgentSessionEvent,
	type SubmitUserTurnInput,
	type SubmitUserTurnResult,
} from "../../core/agent-session.ts";
import type { ExtensionRemoteQuestionnaire } from "../../core/extensions/types.ts";
import {
	canonicalTranscriptIdentity,
	createDefaultProcessInventory,
	type ProcessInventory,
} from "../../core/session-open-lease.ts";
import { OWNER_PROTOCOL_VERSION } from "../../core/session-owner-protocol.ts";
import { toJsonEvent } from "../json-event.ts";

const MAX_LINE_BYTES = 1024 * 1024;
const AUTH_TIMEOUT_MS = 5_000;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_IMAGES_PER_TURN = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 10_000;
const DEDUPE_MAX_ENTRIES = 512;
const DEDUPE_FAILED_TTL_MS = 60_000;
const DEDUPE_UNKNOWN_WINDOW_MS = 10 * 60_000;
const UI_RECEIPT_MAX_ENTRIES = 512;
const UI_RECEIPT_TTL_MS = 10 * 60_000;
const UI_SNAPSHOT_TTL_MS = 60_000;
const UI_SNAPSHOT_MAX_ENTRIES = 8;
const UI_MAX_FIELD_BYTES = 64 * 1024;
const UI_MAX_BODY_BYTES = 384 * 1024;
const UI_MAX_FRAME_BYTES = 512 * 1024;
const UI_RECEIPT_FRAME_BYTES = 64 * 1024;
const UI_MAX_RECEIPTS_PER_PAGE = 32;
const UI_RESPONSE_RATE_MAX = 10;
const UI_RESPONSE_RATE_WINDOW_MS = 10_000;
const UI_ACTIVITY_INTERVAL_MS = 5_000;
const UI_CAPABILITY = "ask_user_question.v1";

/** Error codes the wire may carry (SPEC shared language) plus the documented `aborted_before_start` extension. */
const WIRE_ERROR_CODES = new Set([
	"busy",
	"slash_not_supported",
	"generation_stale",
	"handoff_pending",
	"locked",
	"compaction_rejected",
	"protocol_mismatch",
	"invalid_request",
	"owner_unavailable",
	"rate_limited",
	"not_owner",
	"aborted_before_start",
]);

export interface OwnerBridgeStatus {
	protocolVersion: number;
	strict: boolean;
	ownerKind: string;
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
}

export interface OwnerBridgeSession {
	getSessionId(): string;
	getSessionFile(): string | undefined;
	isPersisted(): boolean;
	getOwnerStatus(): OwnerBridgeStatus;
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	beginSessionHandoff():
		| { ok: true; token: string; handoffEpoch: number }
		| { ok: false; code: string; message: string; pendingWork?: Record<string, number | boolean> };
	cancelSessionHandoff(): { ok: true } | { ok: false; code: string; message: string };
	confirmSessionHandoffClaim(input: {
		token: string;
		sessionId: string;
	}): Promise<{ ok: true; ownerEpoch: number; ownerPid: number } | { ok: false; code: string; message: string }>;
	submitUserTurn(input: SubmitUserTurnInput): Promise<SubmitUserTurnResult>;
	/** Synchronous abort signal (no awaits). Implementations must run `fence` inside the primitive and throw stale before any signal when it returns false. */
	signalAbort(fence?: () => boolean): void;
	waitForIdle(): Promise<void>;
	onOwnerStateChanged?(): void;
}

interface BridgeAdvertisement {
	pid: number;
	port: number;
	tokenFingerprint: string;
	sessionId: string;
	writerState: string;
	protocolVersion: number;
	generation: number;
	pidStartIdentity: string;
	attachmentStoreDir: string;
}

/** Binding a host request must match live bridge state at the commit point. */
interface OwnerRequestBinding {
	sessionId: string;
	pathHash: string;
	leaseId: string;
	ownerEpoch: number;
	generation: number;
}

interface BridgeImageRef {
	path: string;
	sha256: string;
	mime: string;
	size: number;
}

export type OwnerBridgeUIAckStatus =
	| "accepted"
	| "already_answered"
	| "expired"
	| "generation_stale"
	| "not_owner"
	| "invalid_result"
	| "submission_conflict"
	| "rate_limited"
	| "unauthorized"
	| "unsupported";

export type OwnerBridgeUITerminalOutcome =
	| "accepted"
	| "cancelled"
	| "answered_elsewhere"
	| "expired"
	| "generation_stale"
	| "session_invalidated"
	| "owner_closed";

interface UIQuestionSchemaEntry {
	questionTextHash: string;
	multiSelect: boolean;
	optionLabelHashes: string[];
}

interface UIQuestionnaireSchema {
	questions: UIQuestionSchemaEntry[];
}

interface CompletedUIQuestionSchema {
	schema: UIQuestionnaireSchema;
	expiresAt: number;
}

interface PendingUIQuestion {
	requestId: string;
	binding: OwnerRequestBinding;
	questionnaire: ExtensionRemoteQuestionnaire;
	schema: UIQuestionnaireSchema;
	onTerminal?: (outcome: OwnerBridgeUITerminalOutcome) => void;
	lastActivityAt: number | undefined;
}

type UIReceipt =
	| {
			type: "submission";
			requestId: string;
			submissionId: string;
			fingerprint: string;
			outcome: OwnerBridgeUIAckStatus;
			binding: OwnerRequestBinding;
			expiresAt: number;
	  }
	| {
			type: "terminal";
			requestId: string;
			binding: OwnerRequestBinding;
			outcome: OwnerBridgeUITerminalOutcome;
			winningSubmissionId?: string;
			fingerprint?: string;
			expiresAt: number;
	  };

type UISubmissionReceipt = Extract<UIReceipt, { type: "submission" }>;
type UITerminalReceipt = Extract<UIReceipt, { type: "terminal" }>;

interface UISnapshot {
	sessionId: string;
	generation: number;
	ownerEpoch: number;
	eventSeq: number;
	expiresAt: number;
	receipts: UIReceipt[];
}

type DedupeEntry = {
	fingerprint: string;
	state: "in-flight" | "admitted" | "failed";
	updatedAt: number;
	result?: { admissionState: string; pendingWork?: Record<string, number | boolean> };
	error?: { code: string; message: string };
};

const STATUS_CACHE_TTL_MS = 200;
const MAX_PENDING_AUTH_SOCKETS = 4;

/** Serve the interactive owner's events and handoff controls on loopback only. */
export class OwnerBridgeServer {
	private readonly bridgeDir: string;
	private token = randomBytes(32).toString("hex");
	private tokenFingerprint: string;
	private server: Server | undefined;
	private session: OwnerBridgeSession | undefined;
	private unsubscribe: (() => void) | undefined;
	private activeClient: Socket | undefined;
	private activeClientAuthenticated = false;
	private activeClientSubscribed = false;
	private readonly pendingAuthSockets = new Set<Socket>();
	private cachedOwnerStatus: { status: OwnerBridgeStatus; at: number } | undefined;
	private eventEpoch: number | undefined;
	private eventSeq = 0;
	private advertisedPath: string | undefined;
	private tokenPath: string | undefined;
	private port: number | undefined;
	/** Fence generation; bumped synchronously at rotate/close start, before any await. */
	private generation = 0;
	private readonly attachmentStoreDir: string;
	private readonly pidStartIdentity: string;
	private readonly processInventory: ProcessInventory;
	private readonly dedupe = new Map<string, DedupeEntry>();
	private readonly rateWindows = new WeakMap<Socket, number[]>();
	private activeClientUISubscribed = false;
	private readonly pendingUIQuestions = new Map<string, PendingUIQuestion>();
	private readonly completedUIQuestionSchemas = new Map<string, CompletedUIQuestionSchema>();
	private readonly uiReceipts: UIReceipt[] = [];
	private readonly uiSubmissionReceipts = new Map<string, UISubmissionReceipt>();
	private readonly uiSubmissionPrimaries = new Map<
		string,
		{ fingerprint: string; receipt: UISubmissionReceipt; rawFingerprint: string }
	>();
	private readonly uiSnapshots = new Map<string, UISnapshot>();
	private readonly uiResponseRateWindows = new WeakMap<Socket, number[]>();
	private reservedUITerminalSlots = 0;
	private reservedUISubmissionSlots = 0;
	/** True when the discovery file on disk still belongs to THIS bridge process and the given token epoch. */
	#discoveryIsOurs(tokenFingerprint: string): boolean {
		const advertisedPath = this.advertisedPath;
		if (!advertisedPath) return false;
		let raw: string;
		try {
			raw = readFileSync(advertisedPath, "utf8");
		} catch {
			return false;
		}
		try {
			const advertisement = JSON.parse(raw) as { pid?: unknown; tokenFingerprint?: unknown };
			return advertisement.pid === process.pid && advertisement.tokenFingerprint === tokenFingerprint;
		} catch {
			// Unparseable discovery data may belong to another owner; never delete on a guess.
			return false;
		}
	}
	#tokenFileIsOurs(tokenPath: string, token: string): boolean {
		try {
			return readFileSync(tokenPath, "utf8").trim() === token;
		} catch {
			return false;
		}
	}
	/**
	 * Remove only discovery files this bridge still owns; a successor's files stay
	 * untouched. Verification and unlink run synchronously in one JS turn, so a
	 * successor publishing from THIS process cannot interleave between check and
	 * unlink (F3). A writer in another process can still swap the file between
	 * the identity re-check and the unlink — that cross-process window is the
	 * documented residual A2-fallback risk, narrowed but not closed by the
	 * identity re-check. Callers rotating
	 * the token pass the identity that WROTE the files on disk, otherwise the
	 * post-rotation fingerprint would never match and the old advertisement would
	 * be stranded (delta-review FINDING-1).
	 */
	#removeOwnedDiscoverySync(expectedToken = this.token, expectedFingerprint = this.tokenFingerprint): void {
		const advertisedPath = this.advertisedPath;
		const tokenPath = this.tokenPath;
		// Identity is captured before the content proof and re-checked
		// immediately before unlink: a file swapped in during verification is
		// never deleted on the strength of the previous file's content.
		const advertisedIdentity = advertisedPath ? this.#statIdentity(advertisedPath) : undefined;
		if (advertisedPath && advertisedIdentity && this.#discoveryIsOurs(expectedFingerprint)) {
			if (this.#isSameFile(advertisedPath, advertisedIdentity)) {
				try {
					unlinkSync(advertisedPath);
				} catch {}
			}
		}
		const tokenIdentity = tokenPath ? this.#statIdentity(tokenPath) : undefined;
		if (tokenPath && tokenIdentity && this.#tokenFileIsOurs(tokenPath, expectedToken)) {
			if (this.#isSameFile(tokenPath, tokenIdentity)) {
				try {
					unlinkSync(tokenPath);
				} catch {}
			}
		}
		if (this.advertisedPath === advertisedPath) this.advertisedPath = undefined;
		if (this.tokenPath === tokenPath) this.tokenPath = undefined;
	}

	/**
	 * Reclaim a discovery pair stranded by an ungracefully killed predecessor
	 * (SIGKILL skips the exit-handler cleanup, leaving token+advertisement
	 * behind; the `wx` token write then EEXISTs forever and publish wedges).
	 * Reclaim only when BOTH files provably belong to the same DEAD owner: the
	 * advertisement parses, its tokenFingerprint matches the token file's
	 * content hash, the advertised pid is not this process, and the process
	 * inventory proves that pid+start identity dead (`isProcessAlive` false =
	 * provably dead; alive-or-unprovable stays fail-closed). A live successor's
	 * pair is never touched. File identities are re-checked immediately
	 * before unlink, mirroring #removeOwnedDiscoverySync; the cross-process
	 * swap residual is the documented A2 class.
	 */
	#reclaimStaleDiscoveryPairSync(advertisedPath: string, tokenPath: string): boolean {
		try {
			if (this.#isSymlink(advertisedPath) || this.#isSymlink(tokenPath)) return false;
			const parsed = JSON.parse(readFileSync(advertisedPath, "utf8")) as Partial<BridgeAdvertisement>;
			if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return false;
			if (typeof parsed.pidStartIdentity !== "string" || typeof parsed.tokenFingerprint !== "string") return false;
			if (parsed.pid === process.pid) return false;
			const token = readFileSync(tokenPath, "utf8").trim();
			const fingerprint = createHash("sha256").update(token, "utf8").digest("hex").slice(0, 32);
			if (fingerprint !== parsed.tokenFingerprint) return false;
			if (this.processInventory.isProcessAlive(parsed.pid, parsed.pidStartIdentity)) return false;
		} catch {
			return false;
		}
		const advertisedIdentity = this.#statIdentity(advertisedPath);
		const tokenIdentity = this.#statIdentity(tokenPath);
		if (!advertisedIdentity || !tokenIdentity) return false;
		if (!this.#isSameFile(advertisedPath, advertisedIdentity) || !this.#isSameFile(tokenPath, tokenIdentity)) {
			return false;
		}
		try {
			unlinkSync(advertisedPath);
			unlinkSync(tokenPath);
		} catch {
			return false;
		}
		return true;
	}

	#statIdentity(path: string): { dev: number; ino: number } | undefined {
		try {
			const stat = statSync(path);
			return { dev: stat.dev, ino: stat.ino };
		} catch {
			return undefined;
		}
	}
	private readonly processExitHandler = (): void => {
		this.#removeOwnedDiscoverySync();
	};

	constructor(agentDir: string, options?: { attachmentStoreDir?: string; processInventory?: ProcessInventory }) {
		this.tokenFingerprint = createHash("sha256").update(this.token, "utf8").digest("hex").slice(0, 32);
		this.bridgeDir = join(agentDir, "owner-bridge");
		this.attachmentStoreDir = resolve(options?.attachmentStoreDir ?? join(agentDir, "owner-bridge-attachments"));
		const inventory = options?.processInventory ?? createDefaultProcessInventory();
		this.processInventory = inventory;
		try {
			this.pidStartIdentity = inventory.getProcessStartUtc(process.pid) ?? "UNKNOWN";
		} catch {
			this.pidStartIdentity = "UNKNOWN";
		}
		process.on("exit", this.processExitHandler);
	}

	getPort(): number | undefined {
		return this.port;
	}

	/** Register one typed custom questionnaire while reserving its terminal receipt slot. */
	registerRemoteQuestion(
		requestId: string,
		questionnaire: ExtensionRemoteQuestionnaire,
		onTerminal?: (outcome: OwnerBridgeUITerminalOutcome) => void,
	): boolean {
		const session = this.session;
		if (!session || this.pendingUIQuestions.size > 0 || !this.#validQuestionnaire(questionnaire)) return false;
		if (requestId.length === 0 || Buffer.byteLength(requestId, "utf8") > 128 || this.#hasUIRequestId(requestId))
			return false;
		const status = session.getOwnerStatus();
		if (
			!status.isOwner ||
			!session.isPersisted() ||
			typeof status.ownerEpoch !== "number" ||
			typeof status.pathHash !== "string" ||
			typeof status.leaseId !== "string" ||
			status.sessionId !== session.getSessionId()
		) {
			return false;
		}
		this.#pruneUIState();
		// Every remote-eligible request reserves one terminal slot and leaves one
		// independent slot available for its first complete submission receipt.
		if (this.#uiSlotsInUse() + 2 > UI_RECEIPT_MAX_ENTRIES) return false;
		const binding: OwnerRequestBinding = {
			sessionId: status.sessionId,
			pathHash: status.pathHash,
			leaseId: status.leaseId,
			ownerEpoch: status.ownerEpoch,
			generation: this.generation,
		};
		let payloadSnapshot: ExtensionRemoteQuestionnaire["payload"];
		try {
			payloadSnapshot = structuredClone(questionnaire.payload);
		} catch {
			return false;
		}
		const schema = this.#createUIQuestionSchema(payloadSnapshot);
		if (!schema) return false;
		const pending: PendingUIQuestion = {
			requestId,
			binding,
			questionnaire: { ...questionnaire, payload: payloadSnapshot },
			schema,
			onTerminal,
			lastActivityAt: undefined,
		};
		const event = this.#uiRequestEvent(pending);
		if (!event || this.#serializedBytes(this.#ownerEventPreview(event, status.ownerEpoch)) > UI_MAX_FRAME_BYTES) {
			return false;
		}
		this.pendingUIQuestions.set(requestId, pending);
		this.reservedUITerminalSlots++;
		if (this.activeClientUISubscribed) this.#publishUIEvent(event);
		return true;
	}

	/** Complete a locally settled questionnaire and publish its terminal receipt before the component is disposed. */
	finishRemoteQuestion(requestId: string, outcome: OwnerBridgeUITerminalOutcome): void {
		const pending = this.pendingUIQuestions.get(requestId);
		if (!pending) return;
		this.#terminalizeUIQuestion(pending, outcome);
	}

	/** Bind an ephemeral loopback port and publish discovery for the current session, if persisted. */
	async start(session: OwnerBridgeSession): Promise<void> {
		if (this.server) throw new Error("owner bridge already started");
		await mkdir(this.bridgeDir, { recursive: true, mode: 0o700 });
		const server = createServer((socket) => this.acceptClient(socket));
		this.server = server;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("owner bridge did not bind a TCP port");
		this.port = address.port;
		await this.updateSession(session);
	}

	/** Move the live event subscription and discovery record to a replaced session. */
	async updateSession(session: OwnerBridgeSession): Promise<void> {
		for (const pending of [...this.pendingUIQuestions.values()]) {
			this.#terminalizeUIQuestion(pending, "session_invalidated");
		}
		// Fence generation bumps synchronously at rotate start, before any await,
		// so an in-flight request from the previous session fails its commit fence.
		this.generation++;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.session = session;
		this.eventEpoch = undefined;
		this.eventSeq = 0;
		this.activeClientSubscribed = false;
		this.activeClientUISubscribed = false;
		this.activeClient?.end();
		this.activeClient = undefined;
		this.activeClientAuthenticated = false;
		this.cachedOwnerStatus = undefined;
		// Rotate BEFORE removing the old discovery record: a client holding the old
		// token cannot authenticate across a session change (F2). The removal still
		// verifies against the token that wrote the files on disk.
		const previousToken = this.token;
		const previousFingerprint = this.tokenFingerprint;
		this.token = randomBytes(32).toString("hex");
		this.tokenFingerprint = createHash("sha256").update(this.token, "utf8").digest("hex").slice(0, 32);
		this.#removeOwnedDiscoverySync(previousToken, previousFingerprint);
		await this.#publishDiscovery(session);
		this.unsubscribe = session.subscribe((event) => this.publishEvent(event));
	}

	/**
	 * Fail-closed discovery publish (A2 fallback — see docs/owner-bridge-protocol.md
	 * for the exact residual race): bridge dir must be a real, non-symlink,
	 * ACL-restricted directory; token and advertisement are written inside it
	 * (token with `wx`, advertisement via identity-tracked temp file that is
	 * ACL-restricted and fully verified BEFORE rename — rename is the last
	 * step, followed by an inode+content re-verify). The remaining window is a
	 * swap after rename, the documented residual A2 risk; the host probe
	 * (identity + auth + status) is the compensating layer. Any failure
	 * removes only objects this bridge provably created.
	 */
	async #publishDiscovery(session: OwnerBridgeSession): Promise<boolean> {
		const sessionFile = session.isPersisted() ? session.getSessionFile() : undefined;
		if (!sessionFile || this.port === undefined) return false;
		const pathHash = canonicalTranscriptIdentity(sessionFile).pathHash;
		this.advertisedPath = join(this.bridgeDir, `${pathHash}.json`);
		this.tokenPath = join(this.bridgeDir, `${pathHash}.token`);
		const advertisedPath = this.advertisedPath;
		const temporaryPath = this.discoveryTempPath(advertisedPath);
		let tempIdentity: { dev: number; ino: number } | undefined;
		try {
			await mkdir(this.bridgeDir, { recursive: true, mode: 0o700 });
			if (!this.#verifyBridgeDir()) return false;
			if (this.#isSymlink(this.tokenPath) || this.#isSymlink(advertisedPath) || this.#isSymlink(temporaryPath)) {
				return false;
			}
			const advertisement: BridgeAdvertisement = {
				pid: process.pid,
				port: this.port,
				tokenFingerprint: this.tokenFingerprint,
				sessionId: session.getSessionId(),
				writerState: session.getOwnerStatus().writerState ?? "idle",
				protocolVersion: OWNER_PROTOCOL_VERSION,
				generation: this.generation,
				pidStartIdentity: this.pidStartIdentity,
				attachmentStoreDir: this.attachmentStoreDir,
			};
			try {
				await writeFile(this.tokenPath, `${this.token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
			} catch (error) {
				// A pair stranded by an ungracefully killed predecessor (SIGKILL skips
				// the exit-handler cleanup) wedges publish via EEXIST forever; reclaim
				// it only when both files provably belong to that dead owner.
				if (
					(error as NodeJS.ErrnoException).code !== "EEXIST" ||
					!this.#reclaimStaleDiscoveryPairSync(advertisedPath, this.tokenPath)
				) {
					throw error;
				}
				await writeFile(this.tokenPath, `${this.token}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
			}
			// Create the temp with wx and keep the fd: identity comes from fstat
			// on the descriptor we wrote through, never from a path re-stat that
			// a swap could win. A pre-existing temp fails closed untouched.
			const fd = openSync(temporaryPath, "wx", 0o600);
			try {
				const fdStat = fstatSync(fd);
				tempIdentity = { dev: fdStat.dev, ino: fdStat.ino };
				writeSync(fd, `${JSON.stringify(advertisement)}\n`, 0, "utf8");
			} finally {
				closeSync(fd);
			}
			// The temp FILE gets the same ACL treatment as the directory before
			// it can become the discovery record.
			if (!this.#restrictTempFileAcl(temporaryPath)) throw new Error("discovery temp ACL verification failed");
			this.beforeDiscoveryRename(temporaryPath);
			// Verify the temp publication FULLY (every field deep-compared)
			// before it becomes observable: rename is the last publish step.
			if (!this.#verifyDiscoveryFile(temporaryPath, advertisement)) {
				throw new Error("discovery temp verification failed");
			}
			if (this.#isSymlink(temporaryPath) || !this.#isSameFile(temporaryPath, tempIdentity)) {
				throw new Error("discovery temp changed before rename");
			}
			await rename(temporaryPath, advertisedPath);
			if (!this.#verifyPublishedDiscovery(advertisement, tempIdentity)) {
				this.#removeOwnedDiscoverySync();
				return false;
			}
			return true;
		} catch {
			// Unlink the temp only when its stat identity is still the file we
			// created — a swapped-in replacement is never deleted by us.
			if (tempIdentity) this.#unlinkIfIdentity(temporaryPath, tempIdentity);
			// Publish failed part-way: remove only objects this bridge provably
			// created (token content / discovery fingerprint match, identity
			// re-checked immediately before unlink) so a later start is not
			// blocked by our own leftovers.
			this.#removeOwnedDiscoverySync();
			return false;
		}
	}

	/** Temp path derivation seam (tests override to plant collisions/swaps). */
	protected discoveryTempPath(advertisedPath: string): string {
		return `${advertisedPath}.${randomUUID()}.tmp`;
	}

	/** Seam invoked after the temp is written+ACL-verified, immediately before rename. */
	protected beforeDiscoveryRename(_temporaryPath: string): void {}

	#isSameFile(path: string, identity: { dev: number; ino: number }): boolean {
		try {
			const stat = statSync(path);
			return stat.dev === identity.dev && stat.ino === identity.ino;
		} catch {
			return false;
		}
	}

	#unlinkIfIdentity(path: string, identity: { dev: number; ino: number }): void {
		try {
			const stat = lstatSync(path);
			if (stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino) return;
			unlinkSync(path);
		} catch {}
	}

	/** Restrict + verify the temp file's own ACL/mode before rename. */
	#restrictTempFileAcl(temporaryPath: string): boolean {
		if (process.platform === "win32") return this.#restrictWindowsAcl(temporaryPath, "F");
		try {
			chmodSync(temporaryPath, 0o600);
			return (statSync(temporaryPath).mode & 0o077) === 0;
		} catch {
			return false;
		}
	}

	#isSymlink(path: string): boolean {
		try {
			return lstatSync(path).isSymbolicLink();
		} catch {
			return false;
		}
	}

	/** Bridge dir must exist post-mkdir, not be a symlink/reparse, and be owner-only. */
	#verifyBridgeDir(): boolean {
		try {
			const stat = lstatSync(this.bridgeDir);
			if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
		} catch {
			return false;
		}
		if (process.platform === "win32") return this.#restrictWindowsAcl(this.bridgeDir, "(OI)(CI)F");
		try {
			chmodSync(this.bridgeDir, 0o700);
			return (statSync(this.bridgeDir).mode & 0o077) === 0;
		} catch {
			return false;
		}
	}

	private _windowsIdentity: { sid: string; domainUser: string } | null | undefined;

	/** Current account identity from whoami (cached); null when unverifiable. */
	#currentWindowsIdentity(): { sid: string; domainUser: string } | undefined {
		if (this._windowsIdentity !== undefined) return this._windowsIdentity ?? undefined;
		try {
			// Absolute System32 paths: a bare `whoami` can resolve to an unrelated
			// Unix tool earlier on PATH (e.g. Git-Bash /usr/bin/whoami).
			const system32Dir = join(process.env.SystemRoot || "C:\\Windows", "System32");
			const whoamiExe = join(system32Dir, "whoami.exe");
			const sidRun = spawnSync(whoamiExe, ["/user", "/fo", "csv", "/nh"], {
				windowsHide: true,
				timeout: 15_000,
			});
			if (sidRun.status !== 0 || sidRun.error) {
				this._windowsIdentity = null;
				return undefined;
			}
			const sid = sidRun.stdout.toString("utf8").match(/S-\d+-\d+(?:-\d+)+/i)?.[0];
			if (!sid) {
				this._windowsIdentity = null;
				return undefined;
			}
			const whoRun = spawnSync(whoamiExe, [], { windowsHide: true, timeout: 15_000 });
			const domainUser = whoRun.status === 0 ? whoRun.stdout.toString("utf8").trim().toLowerCase() : "";
			this._windowsIdentity = { sid, domainUser };
			return this._windowsIdentity;
		} catch {
			this._windowsIdentity = null;
			return undefined;
		}
	}

	/**
	 * Windows: strip inherited ACEs, grant the current account SID, then
	 * enumerate the resulting DACL — every ACE must belong to this account by
	 * SID (`*SID` or bare SID form) or exact DOMAIN\user, or be a built-in
	 * (SYSTEM S-1-5-18 / Administrators S-1-5-32-544, by name or SID). Any
	 * other principal — including a same-name account from another domain —
	 * fails closed. Node exposes no handle-based ACL API, so this is
	 * path-scoped hardening, not the A2 handle primitive — residual TOCTOU is
	 * documented in the protocol doc.
	 */
	#restrictWindowsAcl(path: string, rights: string): boolean {
		const identity = this.#currentWindowsIdentity();
		if (!identity) return false;
		try {
			const system32Dir = join(process.env.SystemRoot || "C:\\Windows", "System32");
			const icaclsExe = join(system32Dir, "icacls.exe");
			const run = spawnSync(icaclsExe, [path, "/inheritance:r", "/grant:r", `*${identity.sid}:${rights}`], {
				windowsHide: true,
				timeout: 15_000,
			});
			if (run.status !== 0 || run.error) return false;
			return this.#verifyWindowsAcl(path, identity, icaclsExe);
		} catch {
			return false;
		}
	}

	#verifyWindowsAcl(path: string, identity: { sid: string; domainUser: string }, icaclsExe?: string): boolean {
		try {
			const exe = icaclsExe ?? join(join(process.env.SystemRoot || "C:\\Windows", "System32"), "icacls.exe");
			const inspect = spawnSync(exe, [path], { windowsHide: true, timeout: 15_000 });
			if (inspect.status !== 0 || inspect.error) return false;
			const principals = parseBridgeIcaclsPrincipals(inspect.stdout.toString("utf8"), path);
			if (principals.length === 0) return false;
			const sidLower = identity.sid.toLowerCase();
			const allowed = new Set([
				sidLower,
				`*${sidLower}`,
				...(identity.domainUser ? [identity.domainUser] : []),
				"nt authority\\system",
				"builtin\\administrators",
				"s-1-5-18",
				"*s-1-5-18",
				"s-1-5-32-544",
				"*s-1-5-32-544",
			]);
			return principals.every((principal) => isAllowedBridgeAcePrincipal(principal, allowed));
		} catch {
			return false;
		}
	}

	#verifyDiscoveryFile(filePath: string, expected: BridgeAdvertisement): boolean {
		try {
			if (!this.tokenPath) return false;
			if (readFileSync(this.tokenPath, "utf8").trim() !== this.token) return false;
			const advertisement = JSON.parse(readFileSync(filePath, "utf8")) as Partial<BridgeAdvertisement>;
			// Deep-compare EVERY field of the intended record — a subset check
			// would publish fields nobody verified (sessionId, writerState,
			// pidStartIdentity included).
			return (
				advertisement.pid === expected.pid &&
				advertisement.port === expected.port &&
				advertisement.tokenFingerprint === expected.tokenFingerprint &&
				advertisement.sessionId === expected.sessionId &&
				advertisement.writerState === expected.writerState &&
				advertisement.protocolVersion === expected.protocolVersion &&
				advertisement.generation === expected.generation &&
				advertisement.pidStartIdentity === expected.pidStartIdentity &&
				advertisement.attachmentStoreDir === expected.attachmentStoreDir
			);
		} catch {
			return false;
		}
	}

	#verifyPublishedDiscovery(expected: BridgeAdvertisement, tempIdentity: { dev: number; ino: number }): boolean {
		try {
			if (!this.advertisedPath) return false;
			const stat = statSync(this.advertisedPath);
			if (stat.dev !== tempIdentity.dev || stat.ino !== tempIdentity.ino) return false;
			return this.#verifyDiscoveryFile(this.advertisedPath, expected);
		} catch {
			return false;
		}
	}

	/** Close clients, listeners, discovery metadata, and the ephemeral token file. */
	async close(): Promise<void> {
		for (const pending of [...this.pendingUIQuestions.values()]) {
			this.#terminalizeUIQuestion(pending, "owner_closed");
		}
		// Invalidate every outstanding binding synchronously before teardown.
		this.generation++;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.activeClient?.destroy();
		this.activeClient = undefined;
		this.activeClientAuthenticated = false;
		this.activeClientSubscribed = false;
		this.activeClientUISubscribed = false;
		for (const pending of this.pendingAuthSockets) pending.destroy();
		this.pendingAuthSockets.clear();
		this.#removeOwnedDiscoverySync();
		process.off("exit", this.processExitHandler);
		const server = this.server;
		this.server = undefined;
		if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private acceptClient(socket: Socket): void {
		// Auth-first-then-slot: unauthenticated sockets occupy a small pending pool
		// instead of the single client slot (bridge-security finding).
		if (this.pendingAuthSockets.size >= MAX_PENDING_AUTH_SOCKETS) {
			this.writeLine(socket, {
				type: "auth_result",
				success: false,
				error: { code: "client_limit", message: "owner bridge has too many pending authentication attempts" },
			});
			socket.end();
			return;
		}
		this.pendingAuthSockets.add(socket);
		socket.setEncoding("utf8");
		let input = "";
		const authTimeout = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS);
		authTimeout.unref?.();
		socket.on("data", (chunk: string) => {
			input += chunk;
			let newline = input.indexOf("\n");
			while (newline !== -1) {
				const line = input.slice(0, newline).replace(/\r$/, "");
				input = input.slice(newline + 1);
				// The 1 MiB cap applies per line, not to the coalesced buffer: two
				// valid frames in one chunk must both be processed.
				if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
					socket.destroy();
					return;
				}
				if (line.length > 0) void this.handleLine(socket, line, authTimeout).catch(() => socket.destroy());
				newline = input.indexOf("\n");
			}
			if (Buffer.byteLength(input, "utf8") > MAX_LINE_BYTES) socket.destroy();
		});
		socket.on("close", () => {
			clearTimeout(authTimeout);
			this.pendingAuthSockets.delete(socket);
			if (this.activeClient === socket) {
				this.activeClient = undefined;
				this.activeClientAuthenticated = false;
				this.activeClientSubscribed = false;
				this.activeClientUISubscribed = false;
			}
		});
		socket.on("error", () => {
			clearTimeout(authTimeout);
		});
	}

	private async handleLine(socket: Socket, line: string, authTimeout: ReturnType<typeof setTimeout>): Promise<void> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.writeLine(socket, { type: "auth_result", success: false, error: { code: "invalid_json" } });
			socket.destroy();
			return;
		}
		if (!isRecord(parsed)) {
			socket.destroy();
			return;
		}
		if (this.activeClient !== socket) {
			// Authentication phase: this socket has not won the client slot yet. The
			// authenticated flags below describe the ACTIVE client, not this pending one.
			if (parsed.type !== "auth" || typeof parsed.token !== "string" || !sameToken(this.token, parsed.token)) {
				this.writeLine(socket, {
					type: "auth_result",
					success: false,
					error: { code: "auth_failed", message: "owner bridge authentication failed" },
				});
				socket.destroy();
				return;
			}
			if (this.activeClient) {
				// Slot is claimed only by an authenticated client; a second correct
				// token still cannot take it (client_limit).
				this.writeLine(socket, {
					type: "auth_result",
					success: false,
					error: { code: "client_limit", message: "owner bridge allows one client at a time" },
				});
				socket.destroy();
				return;
			}
			this.pendingAuthSockets.delete(socket);
			this.activeClient = socket;
			this.activeClientAuthenticated = true;
			clearTimeout(authTimeout);
			this.writeLine(socket, {
				type: "auth_result",
				success: true,
				sessionId: this.session?.getSessionId(),
				ownerEpoch: this.session?.getOwnerStatus().ownerEpoch,
			});
			return;
		}
		if (typeof parsed.type !== "string") {
			this.writeResponse(socket, parsed.id, "", false, undefined, {
				code: "invalid_request",
				message: "type is required",
			});
			return;
		}
		const session = this.session;
		if (!session) {
			this.writeResponse(socket, parsed.id, parsed.type, false, undefined, {
				code: "owner_unavailable",
				message: "owner session is unavailable",
			});
			return;
		}
		switch (parsed.type) {
			case "owner.subscribe": {
				if (parsed.protocolVersion !== OWNER_PROTOCOL_VERSION) {
					// Fail-closed handshake, symmetric with the RPC owner_capability check:
					// an unversioned subscriber cannot read owner events.
					this.writeResponse(socket, parsed.id, parsed.type, false, undefined, {
						code: "protocol_mismatch",
						message: `owner bridge requires protocol version ${OWNER_PROTOCOL_VERSION}`,
					});
					return;
				}
				this.activeClientSubscribed = true;
				this.activeClientUISubscribed = false;
				this.eventEpoch = undefined;
				this.eventSeq = 0;
				// Every (re)subscription must re-snapshot before trusting the stream.
				this.writeResponse(socket, parsed.id, parsed.type, true, {
					...session.getOwnerStatus(),
					resync_required: true,
				});
				return;
			}
			case "owner.ui.subscribe":
				this.#handleUISubscribe(socket, parsed, session, Buffer.byteLength(line, "utf8"));
				return;
			case "owner.ui.receipts":
				this.#handleUIReceipts(socket, parsed, Buffer.byteLength(line, "utf8"));
				return;
			case "owner.ui.respond":
				this.#handleUIRespond(socket, parsed, session, Buffer.byteLength(line, "utf8"));
				return;
			case "owner.ui.activity":
				this.#handleUIActivity(socket, parsed, session, Buffer.byteLength(line, "utf8"));
				return;
			case "owner.status":
				this.writeResponse(socket, parsed.id, parsed.type, true, session.getOwnerStatus());
				return;
			case "owner.handoff.begin": {
				const result = session.beginSessionHandoff();
				if (!result.ok) {
					this.writeResponse(socket, parsed.id, parsed.type, false, undefined, {
						code: result.code,
						message: result.message,
						pendingWork: result.pendingWork,
					});
					return;
				}
				session.onOwnerStateChanged?.();
				this.cachedOwnerStatus = undefined;
				this.writeResponse(socket, parsed.id, parsed.type, true, {
					token: result.token,
					handoffEpoch: result.handoffEpoch,
				});
				return;
			}
			case "owner.handoff.cancel": {
				const result = session.cancelSessionHandoff();
				if (result.ok) {
					session.onOwnerStateChanged?.();
					this.cachedOwnerStatus = undefined;
				}
				this.writeResponse(
					socket,
					parsed.id,
					parsed.type,
					result.ok,
					result.ok ? result : undefined,
					result.ok ? undefined : result,
				);
				return;
			}
			case "owner.handoff.claim": {
				if (typeof parsed.token !== "string" || typeof parsed.sessionId !== "string") {
					this.writeResponse(socket, parsed.id, parsed.type, false, undefined, {
						code: "invalid_request",
						message: "token and sessionId are required",
					});
					return;
				}
				const result = await session.confirmSessionHandoffClaim({
					token: parsed.token,
					sessionId: parsed.sessionId,
				});
				if (result.ok) {
					session.onOwnerStateChanged?.();
					this.cachedOwnerStatus = undefined;
				}
				this.writeResponse(
					socket,
					parsed.id,
					parsed.type,
					result.ok,
					result.ok ? result : undefined,
					result.ok ? undefined : result,
				);
				return;
			}
			case "owner.prompt": {
				await this.#handleOwnerPrompt(socket, parsed);
				return;
			}
			case "owner.abort": {
				this.#handleOwnerAbort(socket, parsed);
				return;
			}
			default:
				this.writeResponse(socket, parsed.id, parsed.type, false, undefined, {
					code: "unknown_method",
					message: `unsupported owner bridge method: ${parsed.type}`,
				});
		}
	}

	#uiAck(
		socket: Socket,
		id: unknown,
		method: string,
		status: OwnerBridgeUIAckStatus,
		details: Record<string, unknown> = {},
	): void {
		this.writeResponse(socket, this.#validUIWireId(id) ? id : undefined, method, true, { status, ...details });
	}

	#validUIWireId(value: unknown): value is string {
		return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 128;
	}

	#uiMethodRefusal(socket: Socket): OwnerBridgeUIAckStatus | undefined {
		if (socket !== this.activeClient || !this.activeClientAuthenticated || !this.activeClientSubscribed)
			return "unauthorized";
		return this.activeClientUISubscribed ? undefined : "unsupported";
	}

	#uiMethodAuthorized(socket: Socket): boolean {
		return this.#uiMethodRefusal(socket) === undefined;
	}

	#handleUISubscribe(
		socket: Socket,
		parsed: Record<string, unknown>,
		session: OwnerBridgeSession,
		frameBytes: number,
	): void {
		if (socket !== this.activeClient || !this.activeClientAuthenticated || !this.activeClientSubscribed) {
			this.#uiAck(socket, parsed.id, "owner.ui.subscribe", "unauthorized");
			return;
		}
		if (frameBytes > UI_MAX_FRAME_BYTES) {
			this.#uiAck(socket, parsed.id, "owner.ui.subscribe", "unsupported");
			return;
		}
		if (
			!this.#validUIWireId(parsed.id) ||
			!hasOnlyKeys(parsed, ["type", "id", "capability"]) ||
			parsed.capability !== UI_CAPABILITY
		) {
			this.#uiAck(socket, parsed.id, "owner.ui.subscribe", "unsupported");
			return;
		}
		this.#pruneUIState();
		if (this.uiSnapshots.size >= UI_SNAPSHOT_MAX_ENTRIES) {
			this.#uiAck(socket, parsed.id, "owner.ui.subscribe", "rate_limited", { retryAfterMs: UI_SNAPSHOT_TTL_MS });
			return;
		}
		const status = session.getOwnerStatus();
		const ownerEpoch = status.ownerEpoch ?? 1;
		this.#ensureEventEpoch(ownerEpoch);
		const receipts = this.uiReceipts.map((receipt) => ({ ...receipt, binding: { ...receipt.binding } }));
		const snapshotId = randomUUID();
		const snapshot: UISnapshot = {
			sessionId: session.getSessionId(),
			generation: this.generation,
			ownerEpoch,
			eventSeq: this.eventSeq,
			expiresAt: Date.now() + UI_SNAPSHOT_TTL_MS,
			receipts,
		};
		this.uiSnapshots.set(snapshotId, snapshot);
		this.activeClientUISubscribed = true;

		let pendingRequest: Record<string, unknown> | undefined;
		const pending = this.pendingUIQuestions.values().next().value as PendingUIQuestion | undefined;
		if (pending) {
			const refusal = this.#bindingRefusal(pending.binding, session);
			if (refusal) {
				this.#terminalizeUIQuestion(
					pending,
					refusal.code === "not_owner" ? "generation_stale" : "generation_stale",
				);
			} else {
				pendingRequest = this.#uiQuestionSnapshot(pending);
			}
		}
		const data = {
			supported: true,
			schemaVersion: 1,
			ownerEpoch,
			eventSeq: snapshot.eventSeq,
			snapshotId,
			receiptCount: receipts.length,
			...(pendingRequest ? { pendingRequest } : {}),
		};
		if (
			this.#serializedBytes({ type: "response", id: parsed.id, method: "owner.ui.subscribe", success: true, data }) >
			UI_MAX_FRAME_BYTES
		) {
			this.uiSnapshots.delete(snapshotId);
			this.activeClientUISubscribed = false;
			this.#uiAck(socket, parsed.id, "owner.ui.subscribe", "unsupported");
			return;
		}
		this.writeResponse(socket, parsed.id, "owner.ui.subscribe", true, data);
	}

	#handleUIReceipts(socket: Socket, parsed: Record<string, unknown>, frameBytes: number): void {
		const authorizationRefusal = this.#uiMethodRefusal(socket);
		if (authorizationRefusal) {
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", authorizationRefusal);
			return;
		}
		if (frameBytes > UI_MAX_FRAME_BYTES) {
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", "invalid_result");
			return;
		}
		if (!hasOnlyKeys(parsed, ["type", "id", "snapshotId", "cursor", "limit"])) {
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", "invalid_result");
			return;
		}
		const snapshotId = parsed.snapshotId;
		const cursorValue = parsed.cursor;
		const limitValue = parsed.limit ?? UI_MAX_RECEIPTS_PER_PAGE;
		if (
			!this.#validUIWireId(parsed.id) ||
			typeof snapshotId !== "string" ||
			Buffer.byteLength(snapshotId, "utf8") > 128 ||
			(typeof cursorValue !== "undefined" &&
				(typeof cursorValue !== "string" || Buffer.byteLength(cursorValue, "utf8") > 16)) ||
			typeof limitValue !== "number" ||
			!Number.isInteger(limitValue) ||
			limitValue < 1 ||
			limitValue > UI_MAX_RECEIPTS_PER_PAGE
		) {
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", "invalid_result");
			return;
		}
		const snapshot = this.uiSnapshots.get(snapshotId);
		if (!snapshot || snapshot.expiresAt <= Date.now()) {
			this.uiSnapshots.delete(snapshotId);
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", "expired");
			return;
		}
		const liveStatus = this.session?.getOwnerStatus();
		if (
			this.generation !== snapshot.generation ||
			liveStatus?.sessionId !== snapshot.sessionId ||
			liveStatus.ownerEpoch !== snapshot.ownerEpoch
		) {
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", "generation_stale");
			return;
		}
		const cursor = cursorValue === undefined ? 0 : Number(cursorValue);
		if (
			!Number.isInteger(cursor) ||
			cursor < 0 ||
			String(cursor) !== (cursorValue ?? "0") ||
			cursor > snapshot.receipts.length
		) {
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", "invalid_result");
			return;
		}
		let pageSize = Math.min(limitValue, snapshot.receipts.length - cursor);
		let receipts = snapshot.receipts.slice(cursor, cursor + pageSize);
		let data = this.#uiReceiptPageData(snapshotId, snapshot, cursor, receipts, pageSize);
		while (
			pageSize > 0 &&
			this.#serializedBytes({ type: "response", id: parsed.id, method: "owner.ui.receipts", success: true, data }) >
				UI_RECEIPT_FRAME_BYTES
		) {
			pageSize--;
			receipts = snapshot.receipts.slice(cursor, cursor + pageSize);
			data = this.#uiReceiptPageData(snapshotId, snapshot, cursor, receipts, pageSize);
		}
		if (pageSize === 0 && cursor < snapshot.receipts.length) {
			this.#uiAck(socket, parsed.id, "owner.ui.receipts", "unsupported");
			return;
		}
		this.writeResponse(socket, parsed.id, "owner.ui.receipts", true, data);
	}

	#handleUIRespond(
		socket: Socket,
		parsed: Record<string, unknown>,
		session: OwnerBridgeSession,
		frameBytes: number,
	): void {
		const id = parsed.id;
		const authorizationRefusal = this.#uiMethodRefusal(socket);
		if (authorizationRefusal) {
			this.#uiAck(socket, id, "owner.ui.respond", authorizationRefusal);
			return;
		}
		if (!hasOnlyKeys(parsed, ["type", "id", "requestId", "submissionId", "binding", "result"])) {
			this.#uiAck(socket, id, "owner.ui.respond", "invalid_result");
			return;
		}
		const requestId = parsed.requestId;
		const submissionId = parsed.submissionId;
		const binding = this.#parseBinding(parsed.binding);
		if (
			!this.#validUIWireId(id) ||
			typeof requestId !== "string" ||
			requestId.length === 0 ||
			Buffer.byteLength(requestId, "utf8") > 128 ||
			typeof submissionId !== "string" ||
			submissionId.length === 0 ||
			Buffer.byteLength(submissionId, "utf8") > 128 ||
			!binding
		) {
			this.#uiAck(socket, id, "owner.ui.respond", "invalid_result");
			return;
		}
		const refusal = this.#bindingRefusal(binding, session);
		if (refusal) {
			this.#uiAck(socket, id, "owner.ui.respond", refusal.code === "not_owner" ? "not_owner" : "generation_stale");
			return;
		}
		const pending = this.pendingUIQuestions.get(requestId);
		if (pending && !this.#sameBinding(pending.binding, binding)) {
			this.#uiAck(socket, id, "owner.ui.respond", "generation_stale");
			return;
		}
		this.#pruneUIState();
		const rawFingerprint = this.#fingerprintAny(parsed.result);
		if (!rawFingerprint) {
			this.#uiAck(socket, id, "owner.ui.respond", "invalid_result");
			return;
		}
		const attemptKey = this.#uiAttemptKey(requestId, submissionId, rawFingerprint);
		const exact = this.uiSubmissionReceipts.get(attemptKey);
		const identityKey = this.#uiSubmissionIdentityKey(requestId, submissionId);
		const previousPrimary = this.uiSubmissionPrimaries.get(identityKey);
		const requestSchema = pending?.schema ?? this.completedUIQuestionSchemas.get(requestId)?.schema;
		if (!this.#consumeUIResponseRateLimit(socket)) {
			let rateLimitedFingerprint = rawFingerprint;
			const inputOverCap =
				frameBytes > UI_MAX_FRAME_BYTES || this.#serializedBytes(parsed.result) > UI_MAX_BODY_BYTES;
			if (!inputOverCap && requestSchema) {
				const rateLimitedResult = this.#normalizeUIResult(requestSchema, parsed.result);
				if (rateLimitedResult) rateLimitedFingerprint = this.#canonicalFingerprint(rateLimitedResult);
			}
			if (this.#reserveUISubmissionSlot()) {
				this.#recordUISubmission(
					pending,
					submissionId,
					rateLimitedFingerprint,
					"rate_limited",
					rawFingerprint,
					previousPrimary === undefined,
					binding,
					true,
					requestId,
				);
			}
			this.#uiAck(socket, id, "owner.ui.respond", "rate_limited", {
				requestId,
				submissionId,
				fingerprint: rawFingerprint,
				retryAfterMs: UI_RESPONSE_RATE_WINDOW_MS,
			});
			return;
		}
		if (exact && exact.outcome !== "rate_limited") {
			this.#uiAck(socket, id, "owner.ui.respond", exact.outcome, {
				requestId,
				submissionId,
				fingerprint: exact.fingerprint,
				binding: exact.binding,
			});
			return;
		}
		const duplicateSchema = pending?.schema ?? this.completedUIQuestionSchemas.get(requestId)?.schema;
		const duplicateIsRateLimited =
			previousPrimary?.receipt.outcome === "rate_limited" && previousPrimary.rawFingerprint === rawFingerprint;
		if (previousPrimary && !duplicateIsRateLimited && duplicateSchema) {
			const resultFits =
				frameBytes <= UI_MAX_FRAME_BYTES && this.#serializedBytes(parsed.result) <= UI_MAX_BODY_BYTES;
			if (resultFits) {
				const normalizedDuplicate = this.#normalizeUIResult(duplicateSchema, parsed.result);
				if (
					normalizedDuplicate &&
					this.#canonicalFingerprint(normalizedDuplicate) === previousPrimary.fingerprint
				) {
					this.#uiAck(socket, id, "owner.ui.respond", previousPrimary.receipt.outcome, {
						requestId,
						submissionId,
						fingerprint: previousPrimary.receipt.fingerprint,
						binding: previousPrimary.receipt.binding,
					});
					return;
				}
			}
		}

		if (!this.#reserveUISubmissionSlot()) {
			this.#uiAck(socket, id, "owner.ui.respond", "rate_limited", {
				requestId,
				submissionId,
				fingerprint: rawFingerprint,
			});
			return;
		}
		const primary = previousPrimary;
		let normalized: Record<string, unknown> | undefined;
		let fingerprint = rawFingerprint;
		const overCap = frameBytes > UI_MAX_FRAME_BYTES || this.#serializedBytes(parsed.result) > UI_MAX_BODY_BYTES;
		if (overCap) {
			const outcome: OwnerBridgeUIAckStatus =
				primary && primary.rawFingerprint !== rawFingerprint ? "submission_conflict" : "invalid_result";
			const receipt = this.#recordUISubmission(
				pending,
				submissionId,
				rawFingerprint,
				outcome,
				rawFingerprint,
				primary === undefined || primary.rawFingerprint === rawFingerprint,
				binding,
				true,
				requestId,
			);
			this.#uiAck(socket, id, "owner.ui.respond", receipt ? outcome : "rate_limited", {
				requestId,
				submissionId,
				fingerprint: rawFingerprint,
			});
			return;
		}
		if (requestSchema) {
			normalized = this.#normalizeUIResult(requestSchema, parsed.result);
			if (!normalized) {
				const outcome: OwnerBridgeUIAckStatus =
					primary && primary.rawFingerprint !== rawFingerprint ? "submission_conflict" : "invalid_result";
				const receipt = this.#recordUISubmission(
					pending,
					submissionId,
					rawFingerprint,
					outcome,
					rawFingerprint,
					primary === undefined || primary.rawFingerprint === rawFingerprint,
					binding,
					true,
					requestId,
				);
				this.#uiAck(socket, id, "owner.ui.respond", receipt ? outcome : "rate_limited", {
					requestId,
					submissionId,
					fingerprint: rawFingerprint,
				});
				return;
			}
			fingerprint = this.#canonicalFingerprint(normalized);
		}
		const retryingUnchangedRateLimited =
			primary?.receipt.outcome === "rate_limited" && primary.rawFingerprint === rawFingerprint;
		if (primary && !retryingUnchangedRateLimited) {
			if (primary.fingerprint === fingerprint) {
				this.reservedUISubmissionSlots--;
				this.#uiAck(socket, id, "owner.ui.respond", primary.receipt.outcome, {
					requestId,
					submissionId,
					fingerprint: primary.receipt.fingerprint,
					binding: primary.receipt.binding,
				});
				return;
			}
			const conflict = this.#recordUISubmission(
				pending,
				submissionId,
				fingerprint,
				"submission_conflict",
				rawFingerprint,
				false,
				binding,
				true,
				requestId,
			);
			this.#uiAck(socket, id, "owner.ui.respond", conflict ? "submission_conflict" : "rate_limited", {
				requestId,
				submissionId,
				fingerprint,
			});
			return;
		}
		if (!pending) {
			const terminal = this.#findTerminalReceipt(requestId);
			const status: OwnerBridgeUIAckStatus = terminal?.outcome === "expired" ? "expired" : "already_answered";
			const receipt = this.#recordUISubmission(
				undefined,
				submissionId,
				fingerprint,
				status,
				rawFingerprint,
				true,
				binding,
				true,
				requestId,
			);
			this.#uiAck(socket, id, "owner.ui.respond", receipt ? status : "rate_limited", {
				requestId,
				submissionId,
				fingerprint,
			});
			return;
		}
		if (socket !== this.activeClient || this.#bindingRefusal(binding, session)) {
			this.reservedUISubmissionSlots--;
			const liveRefusal = this.#bindingRefusal(binding, session);
			this.#uiAck(
				socket,
				id,
				"owner.ui.respond",
				liveRefusal?.code === "not_owner" ? "not_owner" : "generation_stale",
			);
			return;
		}
		// No await is allowed between this live owner/connection fence and the one-shot component callback.
		const commitRefusal =
			socket !== this.activeClient ? { code: "generation_stale" } : this.#bindingRefusal(binding, session);
		if (commitRefusal) {
			this.reservedUISubmissionSlots--;
			this.#uiAck(
				socket,
				id,
				"owner.ui.respond",
				commitRefusal.code === "not_owner" ? "not_owner" : "generation_stale",
			);
			return;
		}
		let accepted = false;
		try {
			accepted = pending.questionnaire.onRemoteResult(normalized as ExtensionRemoteQuestionnaire["payload"]);
		} catch {
			const receipt = this.#recordUISubmission(
				pending,
				submissionId,
				fingerprint,
				"invalid_result",
				rawFingerprint,
				true,
				binding,
				true,
			);
			this.#uiAck(socket, id, "owner.ui.respond", receipt ? "invalid_result" : "rate_limited", {
				requestId,
				submissionId,
				fingerprint,
			});
			return;
		}
		const outcome: OwnerBridgeUIAckStatus = accepted ? "accepted" : "already_answered";
		const receipt = this.#recordUISubmission(
			pending,
			submissionId,
			fingerprint,
			outcome,
			rawFingerprint,
			true,
			binding,
			true,
		);
		if (!receipt) {
			this.#uiAck(socket, id, "owner.ui.respond", "rate_limited", { requestId, submissionId, fingerprint });
			return;
		}
		if (accepted) {
			const result = normalized as { cancelled?: unknown };
			this.#terminalizeUIQuestion(
				pending,
				result.cancelled === true ? "cancelled" : "accepted",
				submissionId,
				fingerprint,
			);
		} else {
			this.#terminalizeUIQuestion(pending, "answered_elsewhere");
		}
		this.#uiAck(socket, id, "owner.ui.respond", outcome, { requestId, submissionId, fingerprint, binding });
	}

	#handleUIActivity(
		socket: Socket,
		parsed: Record<string, unknown>,
		session: OwnerBridgeSession,
		frameBytes: number,
	): void {
		const id = parsed.id;
		const authorizationRefusal = this.#uiMethodRefusal(socket);
		if (authorizationRefusal) {
			this.#uiAck(socket, id, "owner.ui.activity", authorizationRefusal);
			return;
		}
		if (frameBytes > UI_MAX_FRAME_BYTES) {
			this.#uiAck(socket, id, "owner.ui.activity", "invalid_result");
			return;
		}
		if (!hasOnlyKeys(parsed, ["type", "id", "requestId", "binding"])) {
			this.#uiAck(socket, id, "owner.ui.activity", "invalid_result");
			return;
		}
		const requestId = parsed.requestId;
		const binding = this.#parseBinding(parsed.binding);
		if (
			!this.#validUIWireId(id) ||
			typeof requestId !== "string" ||
			requestId.length === 0 ||
			Buffer.byteLength(requestId, "utf8") > 128 ||
			!binding
		) {
			this.#uiAck(socket, id, "owner.ui.activity", "invalid_result");
			return;
		}
		const refusal = this.#bindingRefusal(binding, session);
		if (refusal) {
			this.#uiAck(socket, id, "owner.ui.activity", refusal.code === "not_owner" ? "not_owner" : "generation_stale");
			return;
		}
		const pending = this.pendingUIQuestions.get(requestId);
		if (!pending || !this.#sameBinding(pending.binding, binding)) {
			this.#uiAck(socket, id, "owner.ui.activity", "expired");
			return;
		}
		const now = Date.now();
		if (pending.lastActivityAt !== undefined && now - pending.lastActivityAt < UI_ACTIVITY_INTERVAL_MS) {
			this.#uiAck(socket, id, "owner.ui.activity", "rate_limited", {
				retryAfterMs: UI_ACTIVITY_INTERVAL_MS - (now - pending.lastActivityAt),
			});
			return;
		}
		if (socket !== this.activeClient || this.#bindingRefusal(binding, session)) {
			const liveRefusal = this.#bindingRefusal(binding, session);
			this.#uiAck(
				socket,
				id,
				"owner.ui.activity",
				liveRefusal?.code === "not_owner" ? "not_owner" : "generation_stale",
			);
			return;
		}
		try {
			pending.questionnaire.onRemoteActivity();
			pending.lastActivityAt = now;
			this.#uiAck(socket, id, "owner.ui.activity", "accepted", { requestId, binding });
		} catch {
			this.#uiAck(socket, id, "owner.ui.activity", "expired");
		}
	}

	#uiReceiptPageData(
		snapshotId: string,
		snapshot: UISnapshot,
		cursor: number,
		receipts: UIReceipt[],
		pageSize: number,
	): Record<string, unknown> {
		const nextIndex = cursor + pageSize;
		return {
			snapshotId,
			ownerEpoch: snapshot.ownerEpoch,
			eventSeq: snapshot.eventSeq,
			receiptCount: snapshot.receipts.length,
			receipts,
			...(nextIndex < snapshot.receipts.length ? { nextCursor: String(nextIndex) } : {}),
		};
	}

	#uiQuestionSnapshot(pending: PendingUIQuestion): Record<string, unknown> {
		return {
			requestId: pending.requestId,
			binding: pending.binding,
			kind: pending.questionnaire.kind,
			schemaVersion: pending.questionnaire.schemaVersion,
			payload: pending.questionnaire.payload,
		};
	}

	#uiRequestEvent(pending: PendingUIQuestion): Record<string, unknown> | undefined {
		const payload = pending.questionnaire.payload;
		return {
			type: "extension_ui_request",
			requestId: pending.requestId,
			binding: pending.binding,
			kind: pending.questionnaire.kind,
			schemaVersion: pending.questionnaire.schemaVersion,
			payload,
		};
	}

	#ownerEventPreview(event: Record<string, unknown>, ownerEpoch: number): Record<string, unknown> {
		return {
			type: "owner_event",
			owner_epoch: ownerEpoch,
			seq: Number.MAX_SAFE_INTEGER,
			event,
		};
	}

	#terminalizeUIQuestion(
		pending: PendingUIQuestion,
		outcome: OwnerBridgeUITerminalOutcome,
		winningSubmissionId?: string,
		fingerprint?: string,
	): void {
		if (this.pendingUIQuestions.get(pending.requestId) !== pending) return;
		this.pendingUIQuestions.delete(pending.requestId);
		this.reservedUITerminalSlots--;
		const receipt: UIReceipt = {
			type: "terminal",
			requestId: pending.requestId,
			binding: { ...pending.binding },
			outcome,
			...(winningSubmissionId ? { winningSubmissionId } : {}),
			...(fingerprint ? { fingerprint } : {}),
			expiresAt: Date.now() + UI_RECEIPT_TTL_MS,
		};
		this.uiReceipts.push(receipt);
		this.completedUIQuestionSchemas.set(pending.requestId, { schema: pending.schema, expiresAt: receipt.expiresAt });
		if (this.activeClientUISubscribed) {
			this.#publishUIEvent({
				type: "extension_ui_dismiss",
				requestId: pending.requestId,
				binding: pending.binding,
				outcome,
				receipt,
			});
		}
		pending.onTerminal?.(outcome);
	}

	#recordUISubmission(
		pending: PendingUIQuestion | undefined,
		submissionId: string,
		fingerprint: string,
		outcome: OwnerBridgeUIAckStatus,
		rawFingerprint: string,
		primary: boolean,
		binding?: OwnerRequestBinding,
		slotReserved = false,
		requestIdOverride?: string,
	): UISubmissionReceipt | undefined {
		const receiptBinding = pending?.binding ?? binding;
		const requestId = pending?.requestId ?? requestIdOverride;
		if (!receiptBinding || !requestId) return undefined;
		if (!slotReserved && !this.#reserveUISubmissionSlot()) return undefined;
		const receipt: UIReceipt = {
			type: "submission",
			requestId,
			submissionId,
			fingerprint,
			outcome,
			binding: { ...receiptBinding },
			expiresAt: Date.now() + UI_RECEIPT_TTL_MS,
		};
		this.reservedUISubmissionSlots--;
		this.uiReceipts.push(receipt);
		this.uiSubmissionReceipts.set(this.#uiAttemptKey(requestId, submissionId, rawFingerprint), receipt);
		if (primary) {
			this.uiSubmissionPrimaries.set(this.#uiSubmissionIdentityKey(requestId, submissionId), {
				fingerprint,
				receipt,
				rawFingerprint,
			});
		}
		return receipt;
	}

	#reserveUISubmissionSlot(): boolean {
		this.#pruneUIState();
		if (this.#uiSlotsInUse() >= UI_RECEIPT_MAX_ENTRIES) return false;
		this.reservedUISubmissionSlots++;
		return true;
	}

	#uiSlotsInUse(): number {
		return this.uiReceipts.length + this.reservedUITerminalSlots + this.reservedUISubmissionSlots;
	}

	#pruneUIState(): void {
		const now = Date.now();
		for (let index = this.uiReceipts.length - 1; index >= 0; index--) {
			if (this.uiReceipts[index].expiresAt <= now) this.uiReceipts.splice(index, 1);
		}
		for (const [key, receipt] of this.uiSubmissionReceipts) {
			if (receipt.expiresAt <= now) this.uiSubmissionReceipts.delete(key);
		}
		for (const [key, primary] of this.uiSubmissionPrimaries) {
			if (primary.receipt.expiresAt <= now) this.uiSubmissionPrimaries.delete(key);
		}
		for (const [snapshotId, snapshot] of this.uiSnapshots) {
			if (snapshot.expiresAt <= now) this.uiSnapshots.delete(snapshotId);
		}
		for (const [requestId, completed] of this.completedUIQuestionSchemas) {
			if (completed.expiresAt <= now) this.completedUIQuestionSchemas.delete(requestId);
		}
	}

	#findTerminalReceipt(requestId: string): UITerminalReceipt | undefined {
		for (let index = this.uiReceipts.length - 1; index >= 0; index--) {
			const receipt = this.uiReceipts[index];
			if (receipt.type === "terminal" && receipt.requestId === requestId) return receipt;
		}
		return undefined;
	}

	#hasUIRequestId(requestId: string): boolean {
		return (
			this.pendingUIQuestions.has(requestId) || this.uiReceipts.some((receipt) => receipt.requestId === requestId)
		);
	}

	#uiSubmissionIdentityKey(requestId: string, submissionId: string): string {
		return `${requestId}\0${submissionId}`;
	}

	#uiAttemptKey(requestId: string, submissionId: string, fingerprint: string): string {
		return `${this.#uiSubmissionIdentityKey(requestId, submissionId)}\0${fingerprint}`;
	}

	#sameBinding(left: OwnerRequestBinding, right: OwnerRequestBinding): boolean {
		return (
			left.sessionId === right.sessionId &&
			left.pathHash === right.pathHash &&
			left.leaseId === right.leaseId &&
			left.ownerEpoch === right.ownerEpoch &&
			left.generation === right.generation
		);
	}

	#consumeUIResponseRateLimit(socket: Socket): boolean {
		const now = Date.now();
		const window = (this.uiResponseRateWindows.get(socket) ?? []).filter(
			(time) => now - time < UI_RESPONSE_RATE_WINDOW_MS,
		);
		if (window.length >= UI_RESPONSE_RATE_MAX) {
			this.uiResponseRateWindows.set(socket, window);
			return false;
		}
		window.push(now);
		this.uiResponseRateWindows.set(socket, window);
		return true;
	}

	#validQuestionnaire(questionnaire: ExtensionRemoteQuestionnaire): boolean {
		const record = questionnaire as unknown as Record<string, unknown>;
		if (
			!isRecord(record) ||
			!hasOnlyKeys(record, ["kind", "schemaVersion", "payload", "onRemoteResult", "onRemoteActivity"]) ||
			record.kind !== "ask_user_question" ||
			record.schemaVersion !== 1 ||
			typeof record.onRemoteResult !== "function" ||
			typeof record.onRemoteActivity !== "function"
		) {
			return false;
		}
		return this.#parseUIQuestions(record.payload) !== undefined;
	}

	#parseUIQuestions(payload: unknown):
		| Array<{
				question: string;
				header: string;
				multiSelect: boolean;
				options: Array<{ label: string; description?: string }>;
		  }>
		| undefined {
		if (!isRecord(payload) || !hasOnlyKeys(payload, ["questions"]) || !Array.isArray(payload.questions))
			return undefined;
		if (payload.questions.length < 1 || payload.questions.length > 10) return undefined;
		const questions: Array<{
			question: string;
			header: string;
			multiSelect: boolean;
			options: Array<{ label: string; description?: string }>;
		}> = [];
		const questionTexts = new Set<string>();
		let hasDuplicate = false;
		for (const rawQuestion of payload.questions) {
			if (
				!isRecord(rawQuestion) ||
				!hasOnlyKeys(rawQuestion, ["question", "header", "multiSelect", "options"]) ||
				typeof rawQuestion.question !== "string" ||
				typeof rawQuestion.header !== "string" ||
				typeof rawQuestion.multiSelect !== "boolean" ||
				!Array.isArray(rawQuestion.options) ||
				rawQuestion.options.length > 10 ||
				!this.#validUIText(rawQuestion.question) ||
				rawQuestion.question.length === 0 ||
				!this.#validUIText(rawQuestion.header)
			) {
				return undefined;
			}
			if (questionTexts.has(rawQuestion.question)) hasDuplicate = true;
			questionTexts.add(rawQuestion.question);
			const options: Array<{ label: string; description?: string }> = [];
			const labels = new Set<string>();
			for (const rawOption of rawQuestion.options) {
				if (
					!isRecord(rawOption) ||
					!hasOnlyKeys(rawOption, ["label", "description"]) ||
					typeof rawOption.label !== "string" ||
					rawOption.label.length === 0 ||
					!this.#validUIText(rawOption.label) ||
					(rawOption.description !== undefined &&
						(typeof rawOption.description !== "string" || !this.#validUIText(rawOption.description))) ||
					labels.has(rawOption.label)
				) {
					return undefined;
				}
				labels.add(rawOption.label);
				options.push({
					label: rawOption.label,
					...(rawOption.description === undefined ? {} : { description: rawOption.description }),
				});
			}
			questions.push({
				question: rawQuestion.question,
				header: rawQuestion.header,
				multiSelect: rawQuestion.multiSelect,
				options,
			});
		}
		if (hasDuplicate) return undefined;
		return this.#serializedBytes(payload) <= UI_MAX_BODY_BYTES ? questions : undefined;
	}

	#createUIQuestionSchema(payload: unknown): UIQuestionnaireSchema | undefined {
		const questions = this.#parseUIQuestions(payload);
		if (!questions) return undefined;
		return {
			questions: questions.map((question) => ({
				questionTextHash: this.#hashUIText(question.question),
				multiSelect: question.multiSelect,
				optionLabelHashes: question.options.map((option) => this.#hashUIText(option.label)),
			})),
		};
	}

	#hashUIText(value: string): string {
		return createHash("sha256").update(value, "utf8").digest("hex");
	}

	#validUIText(value: string): boolean {
		return Buffer.byteLength(value, "utf8") <= UI_MAX_FIELD_BYTES && hasWellFormedUnicode(value);
	}

	#normalizeUIResult(schema: UIQuestionnaireSchema, rawResult: unknown): Record<string, unknown> | undefined {
		const questions = schema.questions;
		if (!isRecord(rawResult)) return undefined;
		if (rawResult.cancelled === true) {
			if (
				!hasOnlyKeys(rawResult, ["cancelled", "answers"]) ||
				!Array.isArray(rawResult.answers) ||
				rawResult.answers.length !== 0
			) {
				return undefined;
			}
			return { cancelled: true, answers: [] };
		}
		if (!hasOnlyKeys(rawResult, ["answers", "notes", "overallNote"]) || !Array.isArray(rawResult.answers))
			return undefined;
		if (rawResult.answers.length !== questions.length) return undefined;
		const answers: Array<Record<string, unknown> | undefined> = new Array(questions.length);
		for (const rawAnswer of rawResult.answers) {
			if (
				!isRecord(rawAnswer) ||
				typeof rawAnswer.questionIndex !== "number" ||
				!Number.isInteger(rawAnswer.questionIndex)
			)
				return undefined;
			const questionIndex = rawAnswer.questionIndex;
			const question = questions[questionIndex];
			if (!question || answers[questionIndex]) return undefined;
			if (!question.multiSelect) {
				if (rawAnswer.kind === "option") {
					if (
						!hasOnlyKeys(rawAnswer, ["questionIndex", "kind", "value"]) ||
						typeof rawAnswer.value !== "string" ||
						!this.#validUIText(rawAnswer.value) ||
						!question.optionLabelHashes.includes(this.#hashUIText(rawAnswer.value))
					)
						return undefined;
					answers[questionIndex] = { questionIndex, kind: "option", value: rawAnswer.value };
				} else if (rawAnswer.kind === "custom") {
					if (
						!hasOnlyKeys(rawAnswer, ["questionIndex", "kind", "text"]) ||
						typeof rawAnswer.text !== "string" ||
						!this.#validUIText(rawAnswer.text) ||
						rawAnswer.text.trim().length === 0
					)
						return undefined;
					answers[questionIndex] = { questionIndex, kind: "custom", text: rawAnswer.text };
				} else return undefined;
			} else {
				if (
					rawAnswer.kind !== "multi" ||
					!hasOnlyKeys(rawAnswer, ["questionIndex", "kind", "selectedLabels", "customText"]) ||
					!Array.isArray(rawAnswer.selectedLabels)
				)
					return undefined;
				const selected = new Set<string>();
				const labelsByHash = new Map<string, string>();
				for (const rawLabel of rawAnswer.selectedLabels) {
					if (typeof rawLabel !== "string" || !this.#validUIText(rawLabel)) return undefined;
					const labelHash = this.#hashUIText(rawLabel);
					if (!question.optionLabelHashes.includes(labelHash) || selected.has(labelHash)) return undefined;
					selected.add(labelHash);
					labelsByHash.set(labelHash, rawLabel);
				}
				let customText: string | undefined;
				if (rawAnswer.customText !== undefined) {
					if (typeof rawAnswer.customText !== "string" || !this.#validUIText(rawAnswer.customText))
						return undefined;
					if (rawAnswer.customText.trim().length > 0) customText = rawAnswer.customText;
				}
				const selectedLabels = question.optionLabelHashes.flatMap((labelHash) => {
					const label = labelsByHash.get(labelHash);
					return selected.has(labelHash) && label !== undefined ? [label] : [];
				});
				if (selectedLabels.length === 0 && customText === undefined) return undefined;
				answers[questionIndex] = {
					questionIndex,
					kind: "multi",
					selectedLabels,
					...(customText === undefined ? {} : { customText }),
				};
			}
		}
		if (questions.some((_question, index) => answers[index] === undefined)) return undefined;
		const normalizedNotes = Object.create(null) as Record<string, string>;
		if (rawResult.notes !== undefined) {
			if (!isRecord(rawResult.notes)) return undefined;
			for (const [questionText, note] of Object.entries(rawResult.notes)) {
				if (
					!questions.some((question) => question.questionTextHash === this.#hashUIText(questionText)) ||
					typeof note !== "string" ||
					!this.#validUIText(note)
				)
					return undefined;
				if (note.trim().length > 0) normalizedNotes[questionText] = note;
			}
		}
		let overallNote: string | undefined;
		if (rawResult.overallNote !== undefined) {
			if (typeof rawResult.overallNote !== "string" || !this.#validUIText(rawResult.overallNote)) return undefined;
			if (rawResult.overallNote.trim().length > 0) overallNote = rawResult.overallNote;
		}
		const normalized = {
			answers: answers as Array<Record<string, unknown>>,
			...(Object.keys(normalizedNotes).length === 0 ? {} : { notes: normalizedNotes }),
			...(overallNote === undefined ? {} : { overallNote }),
		};
		return this.#serializedBytes(normalized) <= UI_MAX_BODY_BYTES ? normalized : undefined;
	}

	#canonicalFingerprint(value: unknown): string {
		const canonical = canonicalizeJSON(value, false);
		if (canonical === undefined) throw new Error("validated result cannot be canonicalized");
		return createHash("sha256").update(canonical, "utf8").digest("hex");
	}

	#fingerprintAny(value: unknown): string | undefined {
		const canonical = canonicalizeJSON(value, true);
		let fingerprintInput = canonical;
		if (fingerprintInput === undefined) {
			try {
				fingerprintInput = JSON.stringify(value);
			} catch {
				return undefined;
			}
		}
		return typeof fingerprintInput === "string"
			? createHash("sha256").update(fingerprintInput, "utf8").digest("hex")
			: undefined;
	}

	#serializedBytes(value: unknown): number {
		try {
			return Buffer.byteLength(JSON.stringify(value), "utf8");
		} catch {
			return Number.POSITIVE_INFINITY;
		}
	}

	/**
	 * `owner.prompt` (A1): strict schema → live binding fence → dedupe state
	 * machine → attachment-store image verification → `submitUserTurn` with a
	 * synchronous commit fence. The ack `admissionState` never exceeds
	 * `scheduled`; there is no `started` wire state.
	 */
	async #handleOwnerPrompt(socket: Socket, parsed: Record<string, unknown>): Promise<void> {
		const id = parsed.id;
		const fail = (code: string, message: string): void =>
			this.writeResponse(socket, id, "owner.prompt", false, undefined, { code, message });
		if (!this.#consumeRateLimit(socket)) {
			fail("rate_limited", "owner bridge rate limit exceeded (10 requests per 10s per connection)");
			return;
		}
		const session = this.session;
		if (!session) {
			fail("owner_unavailable", "owner session is unavailable");
			return;
		}
		if (typeof id !== "string" || id.length === 0) {
			fail("invalid_request", "id (requestId) is required");
			return;
		}
		const mode = parsed.mode;
		if (mode !== "prompt" && mode !== "steer" && mode !== "followUp") {
			fail("invalid_request", "mode must be prompt, steer or followUp");
			return;
		}
		const text = parsed.text;
		if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
			fail("invalid_request", "text must be a string within the 1 MiB line limit");
			return;
		}
		if (parsed.source !== "remote-inject") {
			fail("invalid_request", "source must be remote-inject");
			return;
		}
		if (!hasOnlyKeys(parsed, ["type", "id", "mode", "text", "source", "binding", "images"])) {
			fail("invalid_request", "owner.prompt frame contains unknown fields");
			return;
		}
		const binding = this.#parseBinding(parsed.binding);
		if (!binding) {
			fail("invalid_request", "binding {sessionId, pathHash, leaseId, ownerEpoch, generation} is required");
			return;
		}
		let imageRefs: BridgeImageRef[] | undefined;
		if (parsed.images !== undefined) {
			imageRefs = this.#parseImageRefs(parsed.images);
			if (!imageRefs) {
				fail(
					"invalid_request",
					"images must be an array of at most 4 {path, sha256, mime, size} refs (image/*, <=10 MiB each)",
				);
				return;
			}
		}
		const refusal = this.#bindingRefusal(binding, session);
		if (refusal) {
			fail(refusal.code, refusal.message);
			return;
		}
		const key = `${session.getSessionId()}:${id}`;
		const fingerprint = createHash("sha256")
			.update(JSON.stringify({ method: "owner.prompt", mode, text, binding, images: imageRefs ?? [] }), "utf8")
			.digest("hex");
		const existing = this.dedupe.get(key);
		if (existing) {
			if (existing.fingerprint !== fingerprint) {
				fail("invalid_request", "requestId was already used with a different payload");
				return;
			}
			if (existing.state === "in-flight") {
				this.writeResponse(socket, id, "owner.prompt", true, { admissionState: "pending" });
				return;
			}
			if (existing.state === "admitted" && existing.result) {
				this.writeResponse(socket, id, "owner.prompt", true, existing.result);
				return;
			}
			if (existing.state === "failed" && existing.error) {
				if (Date.now() - existing.updatedAt <= DEDUPE_FAILED_TTL_MS) {
					fail(existing.error.code, existing.error.message);
					return;
				}
				this.dedupe.delete(key);
			}
		}
		if (!this.#dedupeAdmit(key, fingerprint)) {
			fail("rate_limited", "owner bridge dedupe cache is full of in-flight requests");
			return;
		}
		let contents: ImageContent[] | undefined;
		if (imageRefs) {
			try {
				contents = this.#verifyAttachmentImages(imageRefs);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.#dedupeFail(key, fingerprint, "invalid_request", message);
				fail("invalid_request", message);
				return;
			}
		}
		try {
			const result = await session.submitUserTurn({
				text,
				mode,
				...(contents ? { images: contents } : {}),
				admissionFence: () => this.#bindingIsCurrent(binding, session),
			});
			const data = { admissionState: result.admissionState, pendingWork: result.pendingWork };
			this.dedupe.set(key, { fingerprint, state: "admitted", updatedAt: Date.now(), result: data });
			this.writeResponse(socket, id, "owner.prompt", true, data);
		} catch (error) {
			const code = error instanceof AdmissionError ? mapAdmissionCode(error.code) : "owner_unavailable";
			const message = error instanceof Error ? error.message : String(error);
			this.#dedupeFail(key, fingerprint, code, message);
			fail(code, message);
		}
	}

	/**
	 * `owner.abort` (A1/F3): entirely synchronous fence-check + signal segment —
	 * no await between the final binding check and `signalAbort()`. The ack
	 * `{accepted:true}` is sent right after the signal; `waitForIdle()` settles
	 * detached and can never rewrite the sent response.
	 */
	#handleOwnerAbort(socket: Socket, parsed: Record<string, unknown>): void {
		const id = parsed.id;
		const fail = (code: string, message: string): void =>
			this.writeResponse(socket, id, "owner.abort", false, undefined, { code, message });
		if (!this.#consumeRateLimit(socket)) {
			fail("rate_limited", "owner bridge rate limit exceeded (10 requests per 10s per connection)");
			return;
		}
		const session = this.session;
		if (!session) {
			fail("owner_unavailable", "owner session is unavailable");
			return;
		}
		if (typeof id !== "string" || id.length === 0) {
			fail("invalid_request", "id (requestId) is required");
			return;
		}
		if (parsed.source !== "remote-inject") {
			fail("invalid_request", "source must be remote-inject");
			return;
		}
		if (!hasOnlyKeys(parsed, ["type", "id", "source", "binding"])) {
			fail("invalid_request", "owner.abort frame contains unknown fields");
			return;
		}
		const binding = this.#parseBinding(parsed.binding);
		if (!binding) {
			fail("invalid_request", "binding {sessionId, pathHash, leaseId, ownerEpoch, generation} is required");
			return;
		}
		const refusal = this.#bindingRefusal(binding, session);
		if (refusal) {
			fail(refusal.code, refusal.message);
			return;
		}
		const key = `abort:${session.getSessionId()}:${id}`;
		const fingerprint = createHash("sha256")
			.update(JSON.stringify({ method: "owner.abort", binding }), "utf8")
			.digest("hex");
		const existing = this.dedupe.get(key);
		if (existing) {
			if (existing.fingerprint !== fingerprint) {
				fail("invalid_request", "requestId was already used with a different payload");
				return;
			}
			if (existing.state === "admitted") {
				this.writeResponse(socket, id, "owner.abort", true, { accepted: true });
				return;
			}
			if (existing.state === "failed" && existing.error && Date.now() - existing.updatedAt <= DEDUPE_FAILED_TTL_MS) {
				fail(existing.error.code, existing.error.message);
				return;
			}
			this.dedupe.delete(key);
		}
		if (!this.#dedupeAdmit(key, fingerprint)) {
			fail("rate_limited", "owner bridge dedupe cache is full of in-flight requests");
			return;
		}
		// Sync segment: re-check the live fence and signal in the same turn.
		if (!this.#bindingIsCurrent(binding, session)) {
			const message = "owner generation changed before the abort signal";
			this.#dedupeFail(key, fingerprint, "generation_stale", message);
			fail("generation_stale", message);
			return;
		}
		try {
			session.signalAbort(() => this.#bindingIsCurrent(binding, session));
		} catch (error) {
			const code = error instanceof AdmissionError ? mapAdmissionCode(error.code) : "owner_unavailable";
			const message = error instanceof Error ? error.message : String(error);
			this.#dedupeFail(key, fingerprint, code, message);
			fail(code, message);
			return;
		}
		this.dedupe.set(key, {
			fingerprint,
			state: "admitted",
			updatedAt: Date.now(),
			result: { admissionState: "accepted" },
		});
		this.writeResponse(socket, id, "owner.abort", true, { accepted: true });
		void session.waitForIdle().then(
			() => {},
			() => {},
		);
	}

	#parseBinding(raw: unknown): OwnerRequestBinding | undefined {
		if (!isRecord(raw)) return undefined;
		if (!hasOnlyKeys(raw, ["sessionId", "pathHash", "leaseId", "ownerEpoch", "generation"])) return undefined;
		const { sessionId, pathHash, leaseId, ownerEpoch, generation } = raw;
		if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
		if (typeof pathHash !== "string" || pathHash.length === 0) return undefined;
		if (typeof leaseId !== "string" || leaseId.length === 0) return undefined;
		if (typeof ownerEpoch !== "number" || !Number.isInteger(ownerEpoch) || ownerEpoch < 0) return undefined;
		if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 0) return undefined;
		return { sessionId, pathHash, leaseId, ownerEpoch, generation };
	}

	#parseImageRefs(raw: unknown): BridgeImageRef[] | undefined {
		if (!Array.isArray(raw) || raw.length > MAX_IMAGES_PER_TURN) return undefined;
		const refs: BridgeImageRef[] = [];
		for (const entry of raw) {
			if (!isRecord(entry)) return undefined;
			if (!hasOnlyKeys(entry, ["path", "sha256", "mime", "size"])) return undefined;
			const { path, sha256, mime, size } = entry;
			if (typeof path !== "string" || path.length === 0) return undefined;
			if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return undefined;
			if (typeof mime !== "string" || mime.length === 0 || mime.length > 128 || !mime.startsWith("image/"))
				return undefined;
			if (typeof size !== "number" || !Number.isInteger(size) || size < 0 || size > MAX_IMAGE_BYTES)
				return undefined;
			refs.push({ path, sha256, mime, size });
		}
		return refs;
	}

	/**
	 * Verify attachment refs against the host-configured store before any
	 * admission: no-follow lstat, canonical path inside the store, size and
	 * sha256 read through an open fd with before/after fstat identity.
	 * Throws with a definitive message; the caller maps it to invalid_request.
	 */
	#verifyAttachmentImages(refs: BridgeImageRef[]): ImageContent[] {
		let storeReal: string;
		try {
			storeReal = realpathSync(this.attachmentStoreDir);
		} catch {
			throw new Error("attachment store is unavailable");
		}
		const storePrefix = storeReal.endsWith(sep) ? storeReal : storeReal + sep;
		const contents: ImageContent[] = [];
		for (const ref of refs) {
			let lst: ReturnType<typeof lstatSync>;
			try {
				lst = lstatSync(ref.path);
			} catch {
				throw new Error(`image attachment not found: ${ref.path}`);
			}
			if (lst.isSymbolicLink()) throw new Error(`image attachment path is a symbolic link: ${ref.path}`);
			if (!lst.isFile()) throw new Error(`image attachment is not a file: ${ref.path}`);
			let canonical: string;
			try {
				canonical = realpathSync(ref.path);
			} catch {
				throw new Error(`image attachment not found: ${ref.path}`);
			}
			const inside =
				process.platform === "win32"
					? canonical.toLowerCase().startsWith(storePrefix.toLowerCase())
					: canonical.startsWith(storePrefix);
			if (!inside) throw new Error(`image attachment is outside the attachment store: ${ref.path}`);
			const fd = openSync(
				canonical,
				process.platform === "win32" ? "r" : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
			);
			let bytes: Buffer;
			try {
				const before = fstatSync(fd);
				if (!before.isFile() || before.size !== ref.size) {
					throw new Error(`image attachment size mismatch: ${ref.path}`);
				}
				bytes = readFileSync(fd);
				const after = fstatSync(fd);
				if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
					throw new Error(`image attachment changed while reading: ${ref.path}`);
				}
			} finally {
				closeSync(fd);
			}
			if (bytes.length !== ref.size) throw new Error(`image attachment size mismatch: ${ref.path}`);
			const digest = createHash("sha256").update(bytes).digest("hex");
			if (digest !== ref.sha256) throw new Error(`image attachment sha256 mismatch: ${ref.path}`);
			contents.push({ type: "image", data: bytes.toString("base64"), mimeType: ref.mime });
		}
		return contents;
	}

	/** Live fence predicate: same session object, same generation, ownership revalidated from the lease registry (never the publish cache). */
	#bindingIsCurrent(binding: OwnerRequestBinding, session: OwnerBridgeSession): boolean {
		return this.#bindingRefusal(binding, session) === undefined;
	}

	#bindingRefusal(
		binding: OwnerRequestBinding,
		session: OwnerBridgeSession,
	): { code: string; message: string } | undefined {
		if (this.session !== session || this.generation !== binding.generation) {
			return {
				code: "generation_stale",
				message: "owner generation changed; re-read the discovery record and retry with a fresh binding",
			};
		}
		const status = session.getOwnerStatus();
		if (status.sessionId !== binding.sessionId) {
			return {
				code: "generation_stale",
				message: "owner generation changed; re-read the discovery record and retry with a fresh binding",
			};
		}
		if (!status.isOwner) {
			return {
				code: "not_owner",
				message: "this session is not owned by the bridge process (never owned or ownership already transferred)",
			};
		}
		if (
			status.leaseId !== binding.leaseId ||
			status.ownerEpoch !== binding.ownerEpoch ||
			status.pathHash !== binding.pathHash
		) {
			// Lease/epoch/path drifted under the same owner generation: the binding
			// is stale (A1 fence), definitively — re-read discovery, never retry it.
			return {
				code: "generation_stale",
				message:
					"owner lease changed under this generation; re-read the discovery record and retry with a fresh binding",
			};
		}
		return undefined;
	}

	#consumeRateLimit(socket: Socket): boolean {
		const now = Date.now();
		const window = (this.rateWindows.get(socket) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
		if (window.length >= RATE_LIMIT_MAX) {
			this.rateWindows.set(socket, window);
			return false;
		}
		window.push(now);
		this.rateWindows.set(socket, window);
		return true;
	}

	#dedupeAdmit(key: string, fingerprint: string): boolean {
		this.#pruneDedupe();
		// Fail-closed at capacity: unexpired admitted/failed entries are never
		// evicted to make room (that would break the 10-minute unknown window
		// and the 60 s failed TTL); only expired entries prune above.
		if (this.dedupe.size >= DEDUPE_MAX_ENTRIES) return false;
		this.dedupe.set(key, { fingerprint, state: "in-flight", updatedAt: Date.now() });
		return true;
	}

	#dedupeFail(key: string, fingerprint: string, code: string, message: string): void {
		this.dedupe.set(key, { fingerprint, state: "failed", updatedAt: Date.now(), error: { code, message } });
	}

	#pruneDedupe(): void {
		const now = Date.now();
		for (const [key, entry] of this.dedupe) {
			if (entry.state === "failed" && now - entry.updatedAt > DEDUPE_FAILED_TTL_MS) this.dedupe.delete(key);
			else if (entry.state === "admitted" && now - entry.updatedAt > DEDUPE_UNKNOWN_WINDOW_MS)
				this.dedupe.delete(key);
		}
	}

	private publishEvent(event: AgentSessionEvent): void {
		const socket = this.activeClient;
		if (!socket || !this.activeClientAuthenticated || !this.activeClientSubscribed) return;
		// Re-read the owner epoch at most once per TTL window so dense event bursts do
		// not parse the lease registry per event; state changes invalidate the cache.
		const now = Date.now();
		if (!this.cachedOwnerStatus || now - this.cachedOwnerStatus.at >= STATUS_CACHE_TTL_MS) {
			this.cachedOwnerStatus = { status: this.session!.getOwnerStatus(), at: now };
		}
		const epoch = this.cachedOwnerStatus.status.ownerEpoch ?? 1;
		this.#ensureEventEpoch(epoch);
		this.writeLine(socket, {
			type: "owner_event",
			owner_epoch: epoch,
			seq: ++this.eventSeq,
			event: toJsonEvent(event),
		});
	}

	#ensureEventEpoch(epoch: number): void {
		if (this.eventEpoch === epoch) return;
		const previousEpoch = this.eventEpoch;
		this.eventEpoch = epoch;
		this.eventSeq = 0;
		const socket = this.activeClient;
		if (previousEpoch !== undefined && socket && this.activeClientAuthenticated && this.activeClientSubscribed) {
			this.writeLine(socket, {
				type: "owner_epoch_changed",
				previous_epoch: previousEpoch,
				owner_epoch: epoch,
				resync_required: true,
			});
		}
	}

	#publishUIEvent(event: Record<string, unknown>): void {
		const socket = this.activeClient;
		const session = this.session;
		if (!socket || !session || !this.#uiMethodAuthorized(socket)) return;
		const epoch = session.getOwnerStatus().ownerEpoch ?? 1;
		this.#ensureEventEpoch(epoch);
		this.#writeUIFrame(
			socket,
			{ type: "owner_event", owner_epoch: epoch, seq: ++this.eventSeq, event },
			UI_MAX_FRAME_BYTES,
		);
	}

	#writeUIFrame(socket: Socket, value: unknown, maxBytes: number): boolean {
		if (socket.destroyed) return false;
		const line = JSON.stringify(value);
		if (Buffer.byteLength(line, "utf8") > maxBytes) return false;
		socket.write(`${line}\n`);
		return true;
	}

	private writeResponse(
		socket: Socket,
		id: unknown,
		method: string,
		success: boolean,
		data?: unknown,
		error?: { code: string; message: string; pendingWork?: Record<string, number | boolean> },
	): void {
		this.writeLine(socket, {
			type: "response",
			...(typeof id === "string" ? { id } : {}),
			method,
			success,
			...(data === undefined ? {} : { data }),
			...(error === undefined ? {} : { error }),
		});
	}

	private writeLine(socket: Socket, value: unknown): void {
		if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strict wire schema: any key outside the allowlist rejects the whole frame. */
function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
	const allowedSet = new Set(allowed);
	return Object.keys(record).every((key) => allowedSet.has(key));
}

function hasWellFormedUnicode(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			index++;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
	}
	return true;
}

function compareUnicodeCodePoints(left: string, right: string): number {
	const leftPoints = Array.from(left, (character) => character.codePointAt(0)!);
	const rightPoints = Array.from(right, (character) => character.codePointAt(0)!);
	for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index++) {
		if (leftPoints[index] !== rightPoints[index]) return leftPoints[index] - rightPoints[index];
	}
	return leftPoints.length - rightPoints.length;
}

function quoteCanonicalString(value: string): string | undefined {
	let result = '"';
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		if (unit === 0x22) result += '\\"';
		else if (unit === 0x5c) result += "\\\\";
		else if (unit <= 0x1f) result += `\\u${unit.toString(16).padStart(4, "0")}`;
		else if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return undefined;
			result += value[index] + value[index + 1];
			index++;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) return undefined;
		else result += value[index];
	}
	return `${result}"`;
}

/** Canonical JSON for owner.ui fingerprints; rejected values use permissive scalar identity only. */
function canonicalizeJSON(value: unknown, allowInvalidScalars: boolean): string | undefined {
	if (value === null) return allowInvalidScalars ? "null" : undefined;
	if (typeof value === "string") return quoteCanonicalString(value);
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		if (!Number.isFinite(value) || (!allowInvalidScalars && !Number.isInteger(value))) return undefined;
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		const items: string[] = [];
		for (const item of value) {
			const canonical = canonicalizeJSON(item, allowInvalidScalars);
			if (canonical === undefined) return undefined;
			items.push(canonical);
		}
		return `[${items.join(",")}]`;
	}
	if (isRecord(value)) {
		const items: string[] = [];
		for (const key of Object.keys(value).sort(compareUnicodeCodePoints)) {
			const canonicalKey = quoteCanonicalString(key);
			const canonicalValue = canonicalizeJSON(value[key], allowInvalidScalars);
			if (canonicalKey === undefined || canonicalValue === undefined) return undefined;
			items.push(`${canonicalKey}:${canonicalValue}`);
		}
		return `{${items.join(",")}}`;
	}
	return undefined;
}

/**
 * Extract ACE principals from `icacls <path>` output. Principals may contain
 * spaces (`NT AUTHORITY\SYSTEM`, `DOMAIN\user name`), and icacls prints the
 * target path and the first ACE on the same line — so the principal is the
 * text between the known target path (or line start) and the first `:(",
 * trimmed, whitespace preserved. Exported for unit tests.
 */
export function parseBridgeIcaclsPrincipals(output: string, targetPath: string): string[] {
	const principals: string[] = [];
	let trailerDone = false;
	for (const rawLine of output.split(/\r?\n/)) {
		let rest = rawLine.trim();
		if (!rest) continue;
		if (trailerDone) continue;
		if (isIcaclsTrailerLine(rest)) {
			trailerDone = true;
			continue;
		}
		if (rest.startsWith(targetPath)) rest = rest.slice(targetPath.length).trim();
		if (!rest) continue;
		while (rest) {
			const aceAt = rest.indexOf(":(");
			if (aceAt === -1) {
				// Any non-trailer leftover segment is an unparseable ACE: sentinel
				// principal (never in the allowlist) so verification fails closed —
				// a malformed continuation line must not be silently skipped.
				principals.push(BRIDGE_ACE_MALFORMED);
				break;
			}
			const principal = rest.slice(0, aceAt).trim();
			if (!principal) {
				principals.push(BRIDGE_ACE_MALFORMED);
				break;
			}
			principals.push(principal);
			// Consume the rights: consecutive parenthesized groups, e.g. (OI)(CI)(F).
			let cursor = aceAt + 1;
			let closed = false;
			while (rest[cursor] === "(") {
				const close = rest.indexOf(")", cursor);
				if (close === -1) break;
				closed = true;
				cursor = close + 1;
			}
			if (!closed) {
				principals.push(BRIDGE_ACE_MALFORMED);
				break;
			}
			rest = rest.slice(cursor).trim();
		}
	}
	return principals;
}

/** icacls summary trailer line(s), e.g. "Successfully processed 1 files; Failed processing 0 files" (+ localized variants). */
function isIcaclsTrailerLine(line: string): boolean {
	// Trailer lines never carry an ACE (no ":("); requiring a digit plus a
	// summary verb (EN + major EU locales) avoids mistaking a principal
	// containing e.g. "process1" for the summary.
	return !line.includes(":(") && /\d/.test(line) && /process|verarbeit|trait|procesad|elaborat|bearbeit/i.test(line);
}

/** Sentinel returned for unparseable ACE segments; matches no allowlist entry. */
const BRIDGE_ACE_MALFORMED = "\u0000malformed-ace";

/** Case-insensitive exact principal membership (exported for unit tests). */
export function isAllowedBridgeAcePrincipal(principal: string, allowed: ReadonlySet<string>): boolean {
	return allowed.has(principal.toLowerCase());
}

function sameToken(expected: string, supplied: string): boolean {
	const left = Buffer.from(expected, "utf8");
	const right = Buffer.from(supplied, "utf8");
	return left.length === right.length && timingSafeEqual(left, right);
}

/** Map an AdmissionError code onto the wire set; extensions documented in owner-bridge-protocol.md. */
function mapAdmissionCode(code: string): string {
	if (code === "reentrant_not_supported") return "invalid_request";
	return WIRE_ERROR_CODES.has(code) ? code : "owner_unavailable";
}
