import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_NAME, VERSION } from "../../src/config.ts";
import { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import {
	buildSessionProjection as buildFreeProjection,
	buildStagedReload,
	getEvictionIssuer,
	loadEntriesFromFile,
	mintEvictionCertificate,
	parseSessionTranscriptStrict,
	SessionManager,
	SessionResidentRefusalError,
} from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { TranscriptWriteGuard } from "../../src/core/transcript-write-guard.ts";
import { VIRTUAL_MODEL_API } from "../../src/core/virtual-models.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../model-runtime-test-utils.ts";
import { assistantMsg, createTestExtensionsResult, createTestResourceLoader, userMsg } from "../utilities.ts";

// W6-E1 partial-write fault injection: when armed, the next fs append/fd
// write lands only a prefix of the bytes, then throws — a REAL torn write
// through the same fs seam the manager uses. Inactive (pure passthrough)
// for every other test in this file.
const partialWriteState = vi.hoisted(() => ({ armed: false, used: false, closeArmed: false }));
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>();
	const realAppend = actual.appendFileSync.bind(actual);
	const realWrite = actual.writeFileSync.bind(actual);
	return {
		...actual,
		appendFileSync: (path: unknown, data: unknown, options?: unknown) => {
			if (partialWriteState.armed && !partialWriteState.used) {
				partialWriteState.used = true;
				const text = String(data);
				realAppend(path as string, text.slice(0, Math.floor(text.length / 2)), options as never);
				throw new Error("injected partial append failure");
			}
			return (realAppend as (...a: unknown[]) => void)(path, data, options);
		},
		closeSync: (fd: unknown) => {
			if (partialWriteState.closeArmed && !partialWriteState.used) {
				partialWriteState.used = true;
				actual.closeSync(fd as number);
				throw new Error("injected close failure");
			}
			return actual.closeSync(fd as number);
		},
		writeFileSync: (...args: unknown[]) => {
			const [target, data] = args;
			if (partialWriteState.armed && !partialWriteState.used && typeof target === "number") {
				partialWriteState.used = true;
				const text = String(data);
				(realWrite as (...a: unknown[]) => void)(
					target,
					text.slice(0, Math.floor(text.length / 2)),
					...args.slice(2),
				);
				throw new Error("injected partial fd write failure");
			}
			return (realWrite as (...a: unknown[]) => void)(...args);
		},
	};
});

/**
 * P1 resident-eviction matrix (SPEC-2026-12-15-li-session-history-resident).
 *
 * Scoped proof claim (W9-E4): cases calling assertReallyEvicted prove the
 * full precondition immediately after eviction (production trigger path,
 * >=200 dropped, exact keep-set complement, dropped target non-resident).
 * Remaining eviction cases prove eviction inline (exact dropped-set asserts
 * in _recordSelection/reload cases; refused-eviction cases assert
 * non-eviction). The bytes/parity inventory cases additionally capture full
 * getter snapshots BEFORE eviction and compare them AFTER (post-evict
 * getters exercise snapshot/restore paths, not per-getter preconditions).
 * Sole weaker case: buildSystemVariant proves only the evicted flag.
 * A case passing on a fully resident manager is a failure of the test
 * itself. Cases prefixed
 * FAULT-INJECTION set up states that normal runtime
 * flow cannot reach (guarded ownership without AgentSession, gate-counted
 * refusals, external file edits) and assert the fail-closed contract for them.
 *
 * Fallback matrix (B4 — absence of a test means the item is a recorded gap,
 * never a claim):
 * - Trigger + one-shot module-private certificate: IMPLEMENTED (cert tests).
 * - _rewriteFile fingerprint gate (sync direct path): IMPLEMENTED
 *   (truncate/torn tests). Exclusive publish for AgentSession startup
 *   repairs (A1): IMPLEMENTED (two-timing tests + reload/in-place suites).
 * - Degraded unguarded classification (A2): IMPLEMENTED (unguarded tests).
 * - Navigate staleSnapshot pin (A3): IMPLEMENTED (stale conflict test).
 *   Detached snapshot with typed lookup error: NOT implemented — full
 *   restore before navigate instead.
 * - Fork conversed branch guarded protocol (A4): IMPLEMENTED (guarded fork
 *   tests + runtime fork suite). Direct sync fork: REFUSES typed for every
 *   persisted manager (C1); in-memory only.
 * - Fork pending-initialization transaction (no-conversation branch):
 *   NOT IMPLEMENTED (gap, PARTIAL for dot 2). Guarded fork returns
 *   undefined; runtime fork refuses typed before publish (C6).
 * - Journal-before-rewrite primitive in helper: NOT IMPLEMENTED (OS-level
 *   spike receipt only; no replay path).
 * - Token propagation: FALLBACK branch chosen (suite locks baseline
 *   surface). Internal pending transaction/backoff/pendingFailed/lazy
 *   trigger: NOT IMPLEMENTED (gap, see fallback suite header).
 * - Startup metadata buffer (C5, Cách 2): IMPLEMENTED as buffer +
 *   whole-tree-publish landing (direct replay locked out by design;
 *   SDK catches typed only when the entry buffered).
 * - RPC dist-spawn e2e: NOT run (needs dist + API key; rpc.test.ts skips).
 *   Session-layer RPC contract test below mirrors rpc-mode handlers.
 * - Retained/Latency ABBA measurement: NOT MEASURED (INCONCLUSIVE).
 * - Baseline failures proven by p1-baseline-receipt.md in this directory
 *   (full-diff file-swap runs at 617512824e and 49dc3f6c2e): runtime
 *   settle (1). cache-warmer (2) and session-context-edit toBe (1) are
 *   reported/unverified there — NOT receipt-proven.
 */

const roots: string[] = [];

afterEach(() => {
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function sha256(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

interface Fixture {
	manager: SessionManager;
	file: string;
	root: string;
	/** Active-path entry ids in path order, captured before eviction. */
	pathIds: string[];
	expectedDropped: string[];
	compactionId: string;
	firstKeptId: string;
	droppedTargetId: string;
	offBranchIds: string[];
	customStateId: string;
	sessionInfoId: string;
	/** Every entry id in file order, captured before eviction. */
	allIds: string[];
}

const STATE_TYPES = new Set(["custom", "label", "context_edit", "session_info"]);

/** Compute the keep-set complement independently from the fixture's own path snapshot. */
function expectedDroppedFor(path: { id: string; type: string }[], firstKeptId: string): string[] {
	const firstKeptIdx = path.findIndex((e) => e.id === firstKeptId);
	const keptRange = new Set(path.slice(firstKeptIdx).map((e) => e.id));
	const keep = new Set<string>(keptRange);
	for (const entry of path) {
		if (STATE_TYPES.has(entry.type)) keep.add(entry.id);
	}
	for (const type of ["model_change", "thinking_level_change"]) {
		for (let i = path.length - 1; i >= 0; i--) {
			if (path[i]!.type === type) {
				if (i < firstKeptIdx) keep.add(path[i]!.id);
				break;
			}
		}
	}
	return path.filter((e) => !keep.has(e.id)).map((e) => e.id);
}

function buildFixture(options?: { sentinel?: boolean; totalMessages?: number }): Fixture {
	const root = join(tmpdir(), `pi-resident-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const sessionDir = join(root, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	roots.push(root);
	const manager = SessionManager.create(root, sessionDir);
	const total = options?.totalMessages ?? 260;

	const user0 = manager.appendMessage(userMsg("first question"));
	manager.appendThinkingLevelChange("high");
	manager.appendModelChange("prov-x", "model-x");
	// Tool-state evidence on system messages (loadout restore inputs).
	manager.appendMessage({
		role: "system",
		content: "sys-base",
		timestamp: Date.now(),
		toolsAdded: [{ name: "alpha" }, { name: "beta" }],
	} as never);
	manager.appendMessage({
		role: "system",
		content: "",
		timestamp: Date.now(),
		toolSelectionSnapshot: {
			version: 1,
			source: "explicit",
			selectedNames: ["alpha"],
			toolOwners: { alpha: "ns-alpha" },
		},
	} as never);

	let customStateId = "";
	let sessionInfoId = "";
	const labelTarget = user0;
	for (let i = 0; i < total; i++) {
		if (i % 2 === 0) manager.appendMessage(userMsg(`u${i}`));
		else manager.appendMessage(assistantMsg(`a${i}`));
		if (i === 10) customStateId = manager.appendCustomEntry("state-note", { k: 1 });
		if (i === 12) manager.appendCustomEntry("codemode-store", { set: { a: 1, b: 2 }, delete: [] });
		if (i === 15) sessionInfoId = manager.appendSessionInfo("Resident Session");
		if (i === 20) manager.appendLabelChange(labelTarget, "origin");
		if (i === 120) manager.appendCustomEntry("codemode-store", { set: { c: 3 }, delete: ["b"] });
		if (i === 60) {
			// Off-branch detour: payload must survive eviction untouched.
			const mainLeaf = manager.getLeafId()!;
			manager.branch(user0);
			const off1 = manager.appendMessage(userMsg("off-branch-1"));
			const off2 = manager.appendMessage(assistantMsg("off-branch-2"));
			const off3 = manager.appendMessage(userMsg("off-branch-3"));
			manager.branch(mainLeaf);
			// Stash ids via closure variables on the fixture builder below.
			(offBranchSink as string[]).push(off1, off2, off3);
		}
	}

	const pathBeforeCompaction = manager.getBranch();
	const firstKeptId = options?.sentinel
		? ""
		: pathBeforeCompaction[Math.min(235, pathBeforeCompaction.length - 20)]!.id;
	const compactionId = manager.appendCompaction(
		"summary-one",
		options?.sentinel ? null : firstKeptId,
		4096,
		undefined,
		false,
		undefined,
	);
	for (let i = 0; i < 8; i++) manager.appendMessage(i % 2 === 0 ? userMsg(`post${i}`) : assistantMsg(`post${i}`));

	const path = manager.getBranch();
	const compactionEntry = path.find((e) => e.id === compactionId)!;
	const effectiveFirstKept = compactionEntry.type === "compaction" ? compactionEntry.firstKeptEntryId : firstKeptId;
	const expectedDropped = expectedDroppedFor(path, effectiveFirstKept);
	const droppedTargetId = path.find((e) => expectedDropped.includes(e.id))!.id;

	const file = manager.getSessionFile()!;
	return {
		manager,
		file,
		root,
		pathIds: path.map((e) => e.id),
		expectedDropped,
		compactionId,
		firstKeptId: effectiveFirstKept,
		droppedTargetId,
		offBranchIds: [...offBranchSink],
		customStateId,
		sessionInfoId,
		allIds: manager.getEntries().map((e) => e.id),
	};
}

const offBranchSink: string[] = [];

/** FAULT-INJECTION setup: mark ownership guarded without an AgentSession guard. */
function markGuarded(manager: SessionManager): void {
	manager.setSessionOwnershipGuarded(true);
}

/** Test-side access to the module-private issuer (same intake AgentSession uses). */
function issuerFor(manager: SessionManager): object {
	return getEvictionIssuer(manager);
}

function evict(manager: SessionManager): ReturnType<SessionManager["evictSummarizedPrefix"]> {
	return manager.evictSummarizedPrefix(mintEvictionCertificate(manager, issuerFor(manager)));
}

/** Mandatory precondition proof for every "after evict" case. */
function assertReallyEvicted(fixture: Fixture): void {
	const { manager, expectedDropped, droppedTargetId, compactionId, firstKeptId } = fixture;
	expect(manager.isFullyResident()).toBe(false);
	expect(manager.getDroppedEntryIds().sort()).toEqual([...expectedDropped].sort());
	expect(expectedDropped.length).toBeGreaterThanOrEqual(200);
	expect(manager.getResidentEntry(droppedTargetId)).toBeUndefined();
	expect(manager.getResidentEntry(compactionId)).toBeDefined();
	expect(manager.getResidentEntry(firstKeptId)?.id).toBe(firstKeptId);
	for (const id of fixture.offBranchIds) {
		expect(manager.getResidentEntry(id), `off-branch ${id} must stay resident`).toBeDefined();
	}
	expect(manager.getResidentEntry(fixture.customStateId)).toBeDefined();
	expect(manager.getResidentEntry(fixture.sessionInfoId)).toBeDefined();
	// Full keep-set sweep: every dropped id has no resident payload and
	// every non-dropped id (keep-set + off-branch) still resolves resident.
	const dropped = new Set(manager.getDroppedEntryIds());
	for (const id of fixture.allIds) {
		if (dropped.has(id)) expect(manager.getResidentEntry(id), `dropped ${id}`).toBeUndefined();
		else expect(manager.getResidentEntry(id), `kept ${id}`).toBeDefined();
	}
}

describe("resident eviction after compaction (production trigger path)", () => {
	it("evicts only with a valid idle certificate, dropped set exactly the keep-set complement, drop >= 200", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		markGuarded(manager);
		expect(manager.isFullyResident()).toBe(true);

		// Stale certificate (generation moved on) must not evict.
		const stale = mintEvictionCertificate(manager, issuerFor(manager));
		manager.appendMessage(userMsg("one more"));
		const beforeStale = manager.getEntries().map((e) => e.id);
		expect(manager.evictSummarizedPrefix(stale).evicted).toBe(false);
		expect(manager.isFullyResident()).toBe(true);
		expect(manager.getEntries().map((e) => e.id)).toEqual(beforeStale);

		// No certificate at all: persist-only, never evict (direct-append contract).
		expect(manager.evictSummarizedPrefix().evicted).toBe(false);
		expect(manager.isFullyResident()).toBe(true);

		// Forged literal certificate (right fields, wrong identity): rejected
		// because issuance is a manager capability, not two public fields.
		const forged = { sessionId: manager.getSessionId(), generation: manager.getGeneration() };
		expect(manager.evictSummarizedPrefix(forged)).toMatchObject({ evicted: false, reason: "invalid-certificate" });
		expect(manager.isFullyResident()).toBe(true);
		// Unregistered issuer cannot mint at all (AgentSession registers its
		// own token in its constructor; arbitrary manager holders cannot).
		expect(() => mintEvictionCertificate(manager, {})).toThrow(/not registered/);
		// Certificates are one-shot: replaying a consumed certificate fails.
		const replayCert = mintEvictionCertificate(manager, issuerFor(manager));
		expect(manager.evictSummarizedPrefix(replayCert).evicted).toBe(true);
		expect(manager.evictSummarizedPrefix(replayCert)).toMatchObject({
			evicted: false,
			reason: "invalid-certificate",
		});
		// The manager instance itself exposes no mint/register surface.
		expect((manager as unknown as Record<string, unknown>).createEvictionCertificate).toBeUndefined();
		expect((manager as unknown as Record<string, unknown>).registerEvictionIssuer).toBeUndefined();
		assertReallyEvicted(fixture);
	});

	it("direct appendCompaction alone never evicts (extension persist-only path)", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		markGuarded(fixture.manager);
		// buildFixture already appended a compaction directly; nothing evicted yet.
		expect(fixture.manager.isFullyResident()).toBe(true);
		expect(fixture.manager.getDroppedEntryIds()).toEqual([]);
	});

	it("keeps file bytes identical across eviction and public full-history parity (entries/tree/branch/settings/name/labels)", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);

		const bytesBefore = readFileSync(file);
		const hashBefore = sha256(bytesBefore);
		const projectionBefore = manager.buildSessionProjection();
		const contextBefore = manager.buildSessionContext();
		const fullIdsBefore = manager.getEntries().map((e) => e.id);
		const branchIdsBefore = manager.getBranch().map((e) => e.id);
		const treeIdsBefore = flattenTreeIds(manager.getTree());
		const aggregatesBefore = manager.getUsageAggregates();
		const toolSummaryBefore = manager.getToolStateSummary();
		const codemodeBefore = manager.getCodemodeStoreSnapshot();

		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);

		// Disk invariant: eviction is a pure RAM operation.
		expect(sha256(readFileSync(file))).toBe(hashBefore);
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);

		// Resident projection parity: same source ids in order, same messages, same settings.
		const projectionAfter = manager.buildSessionProjection();
		expect(projectionAfter.entries.map((e) => e.sourceEntry.id)).toEqual(
			projectionBefore.entries.map((e) => e.sourceEntry.id),
		);
		expect(projectionAfter.messages).toEqual(projectionBefore.messages);
		expect(projectionAfter.model).toEqual(projectionBefore.model);
		expect(projectionAfter.thinkingLevel).toBe(projectionBefore.thinkingLevel);
		expect(manager.buildSessionContext()).toEqual(contextBefore);
		// Provenance depth: source entry payloads behind each projected entry
		// are the same entry objects (ids + serialized payloads), not just ids.
		expect(projectionAfter.entries.map((e) => JSON.stringify(e.sourceEntry))).toEqual(
			projectionBefore.entries.map((e) => JSON.stringify(e.sourceEntry)),
		);

		// Public full-history semantics restored from the snapshot.
		expect(manager.getEntries().map((e) => e.id)).toEqual(fullIdsBefore);
		expect(manager.getBranch().map((e) => e.id)).toEqual(branchIdsBefore);
		expect(flattenTreeIds(manager.getTree())).toEqual(treeIdsBefore);
		expect(manager.getEntryCount()).toBe(fullIdsBefore.length);
		expect(manager.getSessionName()).toBe("Resident Session");
		expect(manager.getLabel(manager.getEntries()[0]!.id)).toBe("origin");
		expect(manager.getEntry(fixture.droppedTargetId)?.id).toBe(fixture.droppedTargetId);
		expect(manager.getChildren(fixture.droppedTargetId).length).toBeGreaterThan(0);

		// Resident summaries/aggregates stay exactly equal after the swap.
		expect(manager.getUsageAggregates()).toEqual(aggregatesBefore);
		expect(manager.getCodemodeStoreSnapshot()).toEqual(codemodeBefore);
		const toolSummaryAfter = manager.getToolStateSummary();
		expect(toolSummaryAfter?.latestSnapshot).toEqual(toolSummaryBefore?.latestSnapshot);
		expect([...(toolSummaryAfter?.knownNames ?? [])].sort()).toEqual(
			[...(toolSummaryBefore?.knownNames ?? [])].sort(),
		);
		expect([...(toolSummaryAfter?.previouslySelectedNames ?? [])].sort()).toEqual([
			...(toolSummaryBefore?.previouslySelectedNames ?? []),
		]);
		expect(toolSummaryAfter?.hasDeltas).toBe(toolSummaryBefore?.hasDeltas);
		expect(toolSummaryAfter?.currentToolNames).toEqual(toolSummaryBefore?.currentToolNames);
		expect(toolSummaryAfter?.hasSystemMessages).toBe(toolSummaryBefore?.hasSystemMessages);
	});

	it("append after evict extends the file by exactly one line and strict reopen sees full history with correct parent", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);

		const bytesBefore = readFileSync(file);
		const leafBefore = manager.getLeafId();
		const newId = manager.appendMessage(userMsg("after evict"));
		const bytesAfter = readFileSync(file);
		expect(bytesAfter.subarray(0, bytesBefore.length).equals(bytesBefore)).toBe(true);
		const appended = bytesAfter.subarray(bytesBefore.length).toString("utf8");
		const appendedEntry = JSON.parse(appended.trim());
		expect(appendedEntry.id).toBe(newId);
		expect(appendedEntry.parentId).toBe(leafBefore);

		const reopened = SessionManager.open(file);
		const ids = reopened.getEntries().map((e) => e.id);
		expect(ids[ids.length - 1]).toBe(newId);
		expect(reopened.getEntry(newId)?.parentId).toBe(leafBefore);
		expect(ids).toContain(fixture.droppedTargetId);

		// Process-new proof: a fresh Node process (no shared heap with this
		// test) opens the transcript and sees the same full history + append.
		const childScript = join(fixture.root, "reopen-child.mjs");
		writeFileSync(
			childScript,
			`const sm = await import(process.argv[2]);\nconst m = sm.SessionManager.open(process.argv[3]);\nconsole.log(JSON.stringify({ ids: m.getEntries().map((e) => e.id), droppedTargetPresent: m.getEntries().some((e) => e.id === process.argv[4]) }));\n`,
		);
		const srcUrl = new URL("../../src/core/session-manager.ts", import.meta.url).href;
		const stdout = execFileSync(
			process.execPath,
			["--experimental-strip-types", childScript, srcUrl, file, fixture.droppedTargetId],
			{
				encoding: "utf8",
			},
		);
		const childResult = JSON.parse(stdout.trim().split("\n").pop()!) as {
			ids: string[];
			droppedTargetPresent: boolean;
		};
		expect(childResult.ids).toEqual(ids);
		expect(childResult.droppedTargetPresent).toBe(true);
	});

	it("refuses every full-file rewrite path while evicted: fork refuses typed before any mutation", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);

		const bytesBefore = readFileSync(file);
		const leafBefore = manager.getLeafId();
		const sessionIdBefore = manager.getSessionId();
		let caught: unknown;
		try {
			manager.createBranchedSession(leafBefore!);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("forkRequiresGuard");
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
		expect(manager.getLeafId()).toBe(leafBefore);
		expect(manager.getSessionId()).toBe(sessionIdBefore);
		expect(manager.isFullyResident()).toBe(false);
	});

	it("sentinel firstKeptEntryId == compaction.id evicts the whole pre-compaction path with parity", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture({ sentinel: true });
		const { manager } = fixture;
		markGuarded(manager);
		const projectionBefore = manager.buildSessionProjection();
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
		const projectionAfter = manager.buildSessionProjection();
		expect(projectionAfter.entries.map((e) => e.sourceEntry.id)).toEqual(
			projectionBefore.entries.map((e) => e.sourceEntry.id),
		);
		expect(projectionAfter.messages).toEqual(projectionBefore.messages);
		// Second compaction after a sentinel eviction: a short segment alone
		// must NOT evict (newly-droppable < 200), a long segment must, with
		// parity against the free-function projection over full history.
		const shortFirstKept = manager.getLeafId()!;
		manager.appendCompaction("summary-short", shortFirstKept, 100, undefined, false, undefined);
		const droppedBeforeShort = manager.getDroppedEntryIds();
		expect(evict(manager).evicted).toBe(false);
		expect(manager.getDroppedEntryIds()).toEqual(droppedBeforeShort);
		for (let i = 0; i < 220; i++) manager.appendMessage(i % 2 === 0 ? userMsg(`s2-u${i}`) : assistantMsg(`s2-a${i}`));
		const branch2 = manager.getBranch();
		const firstKept2 = branch2[branch2.length - 15]!.id;
		manager.appendCompaction("summary-two", firstKept2, 100, undefined, false, undefined);
		const newlyExpected = expectedDroppedFor(manager.getBranch(), firstKept2).filter(
			(id) => !droppedBeforeShort.includes(id),
		);
		expect(newlyExpected.length).toBeGreaterThanOrEqual(200);
		const fullBeforeSecondEvict = buildFreeProjection(manager.getEntries(), manager.getLeafId());
		expect(evict(manager).evicted).toBe(true);
		expect(manager.isFullyResident()).toBe(false);
		// W9-E4: second eviction provably dropped exactly the new segment.
		expect(manager.getDroppedEntryIds().sort()).toEqual([...droppedBeforeShort, ...newlyExpected].sort());
		const residentAfterSecond = manager.buildSessionProjection();
		expect(residentAfterSecond.entries.map((e) => e.sourceEntry.id)).toEqual(
			fullBeforeSecondEvict.entries.map((e) => e.sourceEntry.id),
		);
		expect(residentAfterSecond.messages).toEqual(fullBeforeSecondEvict.messages);
		expect(manager.getEntries().length).toBeGreaterThan(200);
	});

	it("second compaction while evicted drops further with parity against the full snapshot projection", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
		const droppedAfterFirst = new Set(manager.getDroppedEntryIds());

		// Round 2 with only a short new segment: newly-droppable < 200, so the
		// second trigger must refuse (threshold counts new drops, not cumulative).
		for (let i = 0; i < 30; i++) manager.appendMessage(assistantMsg(`round2-short-${i}`));
		const shortBranch = manager.getBranch();
		const shortFirstKept = shortBranch[shortBranch.length - 25]!.id;
		manager.appendCompaction("summary-short", shortFirstKept, 100, undefined, false, undefined);
		expect(evict(manager).evicted).toBe(false);
		expect(new Set(manager.getDroppedEntryIds())).toEqual(droppedAfterFirst);

		// Round 2 with a long new segment: exact newly-dropped set asserted.
		for (let i = 0; i < 220; i++) manager.appendMessage(assistantMsg(`round2-${i}`));
		const branch = manager.getBranch();
		const firstKept2 = branch[branch.length - 30]!.id;
		manager.appendCompaction("summary-round2", firstKept2, 2048, undefined, false, undefined);
		const pathBeforeSecondEvict = manager.getBranch();
		const expectedTotalDropped = expectedDroppedFor(pathBeforeSecondEvict, firstKept2);
		const expectedNewly = expectedTotalDropped.filter((id) => !droppedAfterFirst.has(id));
		expect(expectedNewly.length).toBeGreaterThanOrEqual(200);
		const fullProjection = buildFreeProjection(manager.getEntries(), manager.getLeafId());
		expect(evict(manager).evicted).toBe(true);
		expect(manager.isFullyResident()).toBe(false);
		for (const id of droppedAfterFirst) expect(manager.getDroppedEntryIds()).toContain(id);
		const newlyDropped = manager.getDroppedEntryIds().filter((id) => !droppedAfterFirst.has(id));
		expect(newlyDropped.sort()).toEqual([...expectedNewly].sort());
		const residentProjection = manager.buildSessionProjection();
		expect(residentProjection.entries.map((e) => e.sourceEntry.id)).toEqual(
			fullProjection.entries.map((e) => e.sourceEntry.id),
		);
		expect(residentProjection.messages).toEqual(fullProjection.messages);
	});
});

describe("eviction gates", () => {
	it("below the 200 production threshold nothing is dropped (candidate drops are 1..199, gate isolated)", () => {
		const root = join(tmpdir(), `pi-resident-small-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const manager = SessionManager.create(root, join(root, "sessions"));
		markGuarded(manager);
		manager.appendMessage(userMsg("q1"));
		for (let i = 0; i < 120; i++) manager.appendMessage(assistantMsg(`a${i}`));
		const pathBefore = manager.getBranch();
		const firstKept = pathBefore[60]!.id;
		manager.appendCompaction("s", firstKept, 10, undefined, false, undefined);
		const candidate = expectedDroppedFor(manager.getBranch(), firstKept);
		expect(candidate.length).toBeGreaterThan(0);
		expect(candidate.length).toBeLessThan(200);
		const file = manager.getSessionFile()!;
		const bytesBefore = readFileSync(file);
		const result = evict(manager);
		expect(result).toMatchObject({ evicted: false, reason: "below-threshold" });
		expect(manager.isFullyResident()).toBe(true);
		expect(manager.getDroppedEntryIds()).toEqual([]);
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
	});

	it("in-memory managers never evict (candidate >= 200, gate isolated)", () => {
		const manager = SessionManager.inMemory();
		markGuarded(manager);
		manager.appendMessage(userMsg("q1"));
		for (let i = 0; i < 260; i++) manager.appendMessage(assistantMsg(`a${i}`));
		const pathBefore = manager.getBranch();
		const firstKept = pathBefore[pathBefore.length - 25]!.id;
		manager.appendCompaction("s", firstKept, 10, undefined, false, undefined);
		const candidate = expectedDroppedFor(manager.getBranch(), firstKept);
		expect(candidate.length).toBeGreaterThanOrEqual(200);
		const result = evict(manager);
		expect(result).toMatchObject({ evicted: false, reason: "not-persisted" });
		expect(manager.isFullyResident()).toBe(true);
		expect(manager.getDroppedEntryIds()).toEqual([]);
	});

	it("unguarded ownership blocks eviction (baseline degraded startup stays fully resident)", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		// No markGuarded: persisted manager starts unguarded until AgentSession acquires the guard.
		expect(
			fixture.manager.evictSummarizedPrefix(mintEvictionCertificate(fixture.manager, issuerFor(fixture.manager)))
				.evicted,
		).toBe(false);
		expect(fixture.manager.isFullyResident()).toBe(true);
	});

	it("pending deferred startup repairs block eviction (candidate >= 200 with valid compaction, gate isolated)", () => {
		const root = join(tmpdir(), `pi-resident-deferred-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const file = join(root, "sessions", "deferred.jsonl");
		const lines: string[] = [
			JSON.stringify({
				type: "session",
				version: 3,
				id: "deferred-resident",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: root,
			}),
		];
		let prev: string | null = null;
		for (let i = 0; i < 260; i++) {
			const id = `m${i}`;
			const message =
				i % 2 === 0
					? { role: "user", content: `x${i}`, timestamp: i }
					: {
							role: "assistant",
							content: [{ type: "text", text: `x${i}` }],
							api: "anthropic-messages",
							provider: "anthropic",
							model: "test",
							usage: {
								input: 1,
								output: 1,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 2,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: i,
						};
			lines.push(
				JSON.stringify({ type: "message", id, parentId: prev, timestamp: "2026-01-01T00:00:01.000Z", message }),
			);
			prev = id;
		}
		lines.push(
			JSON.stringify({
				type: "compaction",
				id: "comp-deferred",
				parentId: prev,
				timestamp: "2026-01-01T00:00:02.000Z",
				summary: "s",
				firstKeptEntryId: "m235",
				tokensBefore: 10,
			}),
		);
		// v3 body WITHOUT trailing newline: newline repair deferred at open.
		writeFileSync(file, lines.join("\n"));
		const manager = SessionManager.open(file);
		markGuarded(manager);
		expect(manager.hasDeferredStartupRepairs()).toBe(true);
		const candidate = expectedDroppedFor(manager.getBranch(), "m235");
		expect(candidate.length).toBeGreaterThanOrEqual(200);
		const result = manager.evictSummarizedPrefix(mintEvictionCertificate(manager, issuerFor(manager)));
		expect(result).toMatchObject({ evicted: false, reason: "deferred-repairs-pending" });
		expect(manager.isFullyResident()).toBe(true);
	});

	it("reload commit restores full residency and re-evict drops the same set again (second trigger)", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);

		const raw = readFileSync(file, "utf8");
		const stage = manager.stageReload(raw);
		manager.commitStagedReload(stage);
		expect(manager.isFullyResident()).toBe(true);
		expect(manager.getDroppedEntryIds()).toEqual([]);

		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
	});
});

describe("generation / mutation center", () => {
	it("increments exactly once per successful public mutation and never on pre-persist failure", () => {
		const manager = SessionManager.inMemory();
		const g0 = manager.getGeneration();
		const id1 = manager.appendMessage(userMsg("one"));
		expect(manager.getGeneration()).toBe(g0 + 1);
		manager.appendMessage(assistantMsg("two"));
		expect(manager.getGeneration()).toBe(g0 + 2);
		manager.branch(id1);
		expect(manager.getGeneration()).toBe(g0 + 3);
		manager.resetLeaf();
		expect(manager.getGeneration()).toBe(g0 + 4);
		const summaryId = manager.branchWithSummary(id1, "sum", undefined, false, undefined);
		expect(summaryId).toBeDefined();
		expect(manager.getGeneration()).toBe(g0 + 5);

		// Failed validation (unknown target) mutates nothing.
		expect(() => manager.appendContextEdit("missing-id", null)).toThrow();
		expect(manager.getGeneration()).toBe(g0 + 5);
		expect(() => manager.branch("missing-id")).toThrow();
		expect(manager.getGeneration()).toBe(g0 + 5);
	});

	it("FAULT-INJECTION counting write gate: branchWithSummary leaf change before append failure still advances generation exactly once", () => {
		const manager = SessionManager.inMemory();
		const id1 = manager.appendMessage(userMsg("one"));
		manager.appendMessage(assistantMsg("two"));
		const leafBefore = manager.getLeafId();
		const genBefore = manager.getGeneration();
		let calls = 0;
		manager.setWriteGate(() => {
			calls++;
			// Allow the branchWithSummary entry check, refuse the append persist.
			return calls === 1 ? undefined : "fault-injection lock";
		});
		expect(() => manager.branchWithSummary(id1, "sum", undefined, false, undefined)).toThrow();
		manager.setWriteGate(undefined);
		// Leaf really changed before the append failed, so the generation must reflect it.
		expect(manager.getLeafId()).toBe(id1);
		expect(manager.getLeafId()).not.toBe(leafBefore);
		expect(manager.getGeneration()).toBe(genBefore + 1);
		expect(manager.getEntries().some((e) => e.type === "branch_summary")).toBe(false);
	});
});

describe("anchor, guard loss, and fail-closed gates (FAULT-INJECTION)", () => {
	it("FAULT-INJECTION external in-place edit after evict is refused typed by the anchor gate, resident state untouched", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);

		const original = readFileSync(file);
		const tampered = Buffer.from(original);
		// Flip one content byte inside the first (dropped) user message line, same length.
		const idx = original.indexOf("first question");
		expect(idx).toBeGreaterThan(0);
		tampered[idx] = "F".charCodeAt(0);
		writeFileSync(file, tampered);

		let caught: unknown;
		try {
			manager.getEntries();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("anchorMismatch");
		// Resident view did not move.
		expect(manager.isFullyResident()).toBe(false);
		expect(manager.getDroppedEntryIds().sort()).toEqual([...fixture.expectedDropped].sort());

		writeFileSync(file, original);
		expect(manager.getEntries().map((e) => e.id)).toContain(fixture.droppedTargetId);
	});

	it("FAULT-INJECTION guard loss after evict blocks writes and full-history reads typed until resync", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);

		manager.noteGuardLost();
		expect(() => manager.appendMessage(userMsg("blocked"))).toThrow(SessionResidentRefusalError);
		let caught: unknown;
		try {
			manager.getEntries();
		} catch (error) {
			caught = error;
		}
		expect((caught as SessionResidentRefusalError).code).toBe("guardLost");
		// Fail-closed covers resident hits and summary caches too, not only
		// snapshot misses (R15 admission at every full-history API).
		expect(() => manager.getEntry(fixture.compactionId)).toThrow(SessionResidentRefusalError);
		expect(() => manager.getLeafEntry()).toThrow(SessionResidentRefusalError);
		expect(() => manager.getChildren(fixture.droppedTargetId)).toThrow(SessionResidentRefusalError);
		expect(() => manager.getToolStateSummary()).toThrow(SessionResidentRefusalError);
		expect(() => manager.getCodemodeStoreSnapshot()).toThrow(SessionResidentRefusalError);
		expect(() => manager.getBranch()).toThrow(SessionResidentRefusalError);

		manager.resyncAfterGuardReacquired();
		expect(manager.isFullyResident()).toBe(true);
		const id = manager.appendMessage(userMsg("after resync"));
		expect(manager.getEntry(id)?.id).toBe(id);
		expect(manager.getEntries().map((e) => e.id)).toContain(fixture.droppedTargetId);
	});

	it("loadEntriesFromFile is a pure reader: a missing trailing newline is not repaired in the source", () => {
		const root = join(tmpdir(), `pi-resident-pure-${Date.now()}`);
		mkdirSync(root, { recursive: true });
		roots.push(root);
		const file = join(root, "pure.jsonl");
		const raw = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "pure-session",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: root,
		})}\n${JSON.stringify({
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: "hi", timestamp: 1 },
		})}`;
		writeFileSync(file, raw);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
		expect(readFileSync(file, "utf8")).toBe(raw);
		expect(existsSync(file)).toBe(true);
	});
});

describe("AgentSession settled-compaction trigger (integration)", () => {
	it("FAULT-INJECTION guard simulation: manual compact() with an extension result evicts after settle, direct appendCompaction path does not", async () => {
		const root = join(tmpdir(), `pi-resident-agent-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const manager = SessionManager.create(root, join(root, "sessions"));
		manager.appendMessage(userMsg("seed question"));
		for (let i = 0; i < 260; i++) {
			manager.appendMessage(i % 2 === 0 ? assistantMsg(`a${i}`) : userMsg(`u${i}`));
		}
		const file = manager.getSessionFile()!;
		const bytesBefore = readFileSync(file);
		const fullProjectionBefore = manager.buildSessionProjection();

		const fakeModel = {
			id: "faux-model",
			name: "Faux",
			api: "faux",
			provider: "faux",
			baseUrl: "http://localhost",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		};
		const agent = new Agent({
			streamFn: streamSimple,
			initialState: {
				model: fakeModel as never,
				systemPrompt: "test",
				tools: [],
				thinkingLevel: "off",
				messages: manager.buildSessionContext().messages,
			},
		});
		const settingsManager = SettingsManager.create(root, root);
		settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "integration summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
			root,
		);
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settingsManager,
			cwd: root,
			modelRuntime: getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory())),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			initialActiveToolNames: [],
		});
		try {
			await session.bindExtensions({ mode: "tui" });
			// FAULT-INJECTION: simulate guarded ownership without the OS guard;
			// real guard acquisition is covered by agent-session-in-place-refresh.
			(session as unknown as { _sessionAccessUnguarded: boolean })._sessionAccessUnguarded = false;
			manager.setSessionOwnershipGuarded(true);

			const result = await session.compact();
			expect(result.summary).toBe("integration summary");
			void fullProjectionBefore;
			// The settled trigger evicted for real on the production path, with
			// the exact keep-set complement computed independently from the
			// full snapshot path.
			expect(manager.isFullyResident()).toBe(false);
			expect(manager.getDroppedEntryIds().length).toBeGreaterThanOrEqual(200);
			const fullPath = manager.getBranch();
			const integrationCompaction = [...fullPath].reverse().find((e) => e.type === "compaction")!;
			const integrationFirstKept =
				integrationCompaction.type === "compaction" ? integrationCompaction.firstKeptEntryId : "";
			const expectedDropped = expectedDroppedFor(fullPath, integrationFirstKept);
			expect(manager.getDroppedEntryIds().sort()).toEqual([...expectedDropped].sort());
			expect(manager.getResidentEntry(expectedDropped[0]!)).toBeUndefined();
			// B3 sweep: every active-path entry is resident iff not dropped.
			const droppedNow = new Set(manager.getDroppedEntryIds());
			for (const entry of fullPath) {
				if (droppedNow.has(entry.id)) expect(manager.getResidentEntry(entry.id)).toBeUndefined();
				else expect(manager.getResidentEntry(entry.id)).toBeDefined();
			}
			// Stats parity against an independent baseline scan of full history.
			let expUser = 0;
			let expAssistant = 0;
			let expToolResults = 0;
			let expTotal = 0;
			let expCalls = 0;
			const expTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			let expCost = 0;
			const add = (u: {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
				cost: { total: number };
			}) => {
				expTokens.input += u.input;
				expTokens.output += u.output;
				expTokens.cacheRead += u.cacheRead;
				expTokens.cacheWrite += u.cacheWrite;
				expCost += u.cost.total;
			};
			for (const entry of manager.getEntries()) {
				if (entry.type === "usage") add(entry.usage);
				else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) add(entry.usage);
				if (entry.type !== "message") continue;
				expTotal++;
				if (entry.message.role === "user") expUser++;
				else if (entry.message.role === "toolResult") {
					expToolResults++;
					if (entry.message.usage) add(entry.message.usage);
				} else if (entry.message.role === "assistant") {
					expAssistant++;
					if (Array.isArray(entry.message.content))
						expCalls += entry.message.content.filter((c) => c.type === "toolCall").length;
					add(entry.message.usage);
				}
			}
			const stats = session.getSessionStats();
			expect(stats.userMessages).toBe(expUser);
			expect(stats.assistantMessages).toBe(expAssistant);
			expect(stats.toolResults).toBe(expToolResults);
			expect(stats.totalMessages).toBe(expTotal);
			expect(stats.toolCalls).toBe(expCalls);
			expect(stats.tokens).toMatchObject({
				...expTokens,
				total: expTokens.input + expTokens.output + expTokens.cacheRead + expTokens.cacheWrite,
			});
			expect(stats.cost).toBe(expCost);
			// Export after evict still contains the full branch history.
			const exportPath = join(root, "export-after-evict.jsonl");
			session.exportToJsonl(exportPath);
			const exportLines = readFileSync(exportPath, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { id?: string });
			expect(exportLines.length).toBe(manager.getEntries().length + 1);
			expect(exportLines.slice(1).map((l) => l.id)).toEqual(manager.getBranch().map((e) => e.id));
			// Resident projection must equal the free-function projection over
			// the full snapshot history (byte invariance via append-only prefix:
			// compact appends exactly one entry line and eviction writes nothing).
			const after = manager.buildSessionProjection();
			const full = buildFreeProjection(manager.getEntries(), manager.getLeafId());
			expect(after.entries.map((e) => e.sourceEntry.id)).toEqual(full.entries.map((e) => e.sourceEntry.id));
			expect(after.messages).toEqual(full.messages);
			expect(after.model).toEqual(full.model);
			expect(after.thinkingLevel).toBe(full.thinkingLevel);
			expect(fullProjectionBefore.messages.length).toBeGreaterThan(0);
			expect(manager.getEntries().length).toBeGreaterThan(manager.getDroppedEntryIds().length);
			const bytesAfter = readFileSync(file);
			expect(bytesAfter.subarray(0, bytesBefore.length).equals(bytesBefore)).toBe(true);
		} finally {
			session.dispose();
		}
	});
});

describe("mutations targeting dropped entries (after evict)", () => {
	it("appendContextEdit and appendLabelChange validate dropped targets on the full snapshot, then append against the resident leaf", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
		const bytesBefore = readFileSync(file);
		const leafBefore = manager.getLeafId();

		const editId = manager.appendContextEdit(fixture.droppedTargetId, { content: "edited dropped target" });
		expect(manager.getResidentEntry(editId)).toBeDefined();
		expect(manager.getEntry(editId)?.parentId).toBe(leafBefore);
		const labelId = manager.appendLabelChange(fixture.droppedTargetId, "dropped-label");
		expect(manager.getResidentEntry(labelId)).toBeDefined();
		expect(manager.getLabel(fixture.droppedTargetId)).toBe("dropped-label");
		const bytesAfter = readFileSync(file);
		expect(bytesAfter.subarray(0, bytesBefore.length).equals(bytesBefore)).toBe(true);
		expect(bytesAfter.length).toBeGreaterThan(bytesBefore.length);
	});
});

describe("write-safety fault injection through real callers (FAULT-INJECTION)", () => {
	it("FAULT-INJECTION deferred migration rewrite while evicted refuses typed before truncate via applyDeferredStartupRepairs", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
		const bytesBefore = readFileSync(file);
		const leafBefore = manager.getLeafId();
		// Fault injection: force a pending migration rewrite (unreachable in
		// normal flow because eviction requires no deferred repairs).
		(
			manager as unknown as { deferredStartupRepair: { migrationRewrite: boolean } }
		).deferredStartupRepair.migrationRewrite = true;
		let caught: unknown;
		try {
			manager.applyDeferredStartupRepairs();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
		expect(manager.getLeafId()).toBe(leafBefore);
		expect(manager.getDroppedEntryIds().sort()).toEqual([...fixture.expectedDropped].sort());
	});

	it("FAULT-INJECTION raw-empty rollback commit nulls the anchor; deferred rewrite then refuses until resync", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		// Baseline rollback stages carry raw=""; committing one nulls the anchor.
		const stage = buildStagedReload(manager.getHeader()!, manager.getEntries(), "");
		manager.commitStagedReload(stage);
		expect(manager.getContentAnchor()).toBeNull();
		const bytesBefore = readFileSync(file);
		(
			manager as unknown as { deferredStartupRepair: { migrationRewrite: boolean } }
		).deferredStartupRepair.migrationRewrite = true;
		let caught: unknown;
		try {
			manager.applyDeferredStartupRepairs();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
		// Resync re-establishes the anchor; the same rewrite then proceeds.
		manager.resyncAfterGuardReacquired();
		expect(manager.getContentAnchor()).not.toBeNull();
		manager.applyDeferredStartupRepairs();
		expect(manager.hasDeferredStartupRepairs()).toBe(false);
	});

	it("FAULT-INJECTION A1 timing 1 (writer finishes before acquire): competitor append before guarded repair is fingerprint-refused, bytes intact", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		// Competitor completes a valid append after load, before any repair.
		const competitorLine = `${JSON.stringify({ type: "session_info", id: "competitor1", parentId: fixture.pathIds[fixture.pathIds.length - 1], timestamp: new Date().toISOString(), name: "competitor" })}\n`;
		appendFileSync(file, competitorLine);
		const competitorBytes = readFileSync(file);
		(
			manager as unknown as { deferredStartupRepair: { migrationRewrite: boolean } }
		).deferredStartupRepair.migrationRewrite = true;
		let caught: unknown;
		try {
			manager.applyDeferredStartupRepairs();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file).equals(competitorBytes)).toBe(true);
	});

	it("FAULT-INJECTION A1 timing 2 (writer inside acquire->publish window): exclusive guard fences competitor and the real repair caller", async () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		const bytesBefore = readFileSync(file);
		(
			manager as unknown as { deferredStartupRepair: { migrationRewrite: boolean } }
		).deferredStartupRepair.migrationRewrite = true;
		const acquired = await TranscriptWriteGuard.acquire(file, { mode: "exclusive" });
		expect(acquired.ok).toBe(true);
		if (!acquired.ok) return;
		// Competitor write inside the window is fenced by the exclusive guard.
		expect(() => appendFileSync(file, '{"type":"session_info"}\n')).toThrow();
		// The real repair caller inside the window cannot fingerprint/rewrite
		// through the fence and must refuse without truncating.
		expect(() => manager.applyDeferredStartupRepairs()).toThrow();
		await acquired.guard.release();
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
	});

	it("FAULT-INJECTION A1 refused exclusive publish blocks the sync rewrite fallback until resync recovery", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		const bytesBefore = readFileSync(file);
		(
			manager as unknown as { deferredStartupRepair: { migrationRewrite: boolean } }
		).deferredStartupRepair.migrationRewrite = true;
		manager.noteTruncateRepairPublishRefused();
		// Both the deferred-repair sync path and the _persist migration branch
		// must refuse typed instead of truncating under the shared guard.
		let caught: unknown;
		try {
			manager.applyDeferredStartupRepairs();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		let caught2: unknown;
		try {
			manager.appendMessage(userMsg("must not persist"));
		} catch (error) {
			caught2 = error;
		}
		expect(caught2).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught2 as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
		// Recovery: an external guarded publish (simulated by writing the
		// serialized candidate) + resync adopts it, recomputes flags (no
		// truncate repair pending), and pure appends flow again.
		const candidatePath = join(fixture.root, "recovery-candidate.jsonl");
		manager.serializeEntriesToTempFile(candidatePath);
		writeFileSync(file, readFileSync(candidatePath));
		manager.resyncAfterGuardReacquired();
		expect(manager.hasDeferredStartupRepairs()).toBe(false);
		manager.appendMessage(userMsg("recovered append"));
		expect(readFileSync(file, "utf8")).toContain("recovered append");
	});

	it("A1 resync recomputes deferred flags from the adopted revision (no stale newline double-append)", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-a12-"));
		roots.push(dir);
		const file = join(dir, "a12.jsonl");
		const header = { type: "session", version: 3, id: "a12session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa230001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body);
		const manager = SessionManager.open(file, dir);
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(true);
		// Competitor completes the trailing newline; resync adopts that revision.
		appendFileSync(file, "\n");
		manager.resyncAfterGuardReacquired();
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(false);
		manager.applyDeferredStartupRepairs();
		const raw = readFileSync(file, "utf8");
		expect(raw).toBe(`${body}\n`);
		expect(raw).not.toContain("\n\n");
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
	});

	it("A1 resync on a v1 transcript migrates before indexing: ids, compaction firstKept, and leaf stay consistent", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-a12v1-"));
		roots.push(dir);
		const file = join(dir, "v1.jsonl");
		const lines = [
			JSON.stringify({ type: "session", id: "v1session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "one", timestamp: 1 },
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "two" }],
					timestamp: 2,
					api: "anthropic-messages",
					provider: "anthropic",
					model: "test-model",
					stopReason: "stop",
				},
			}),
			JSON.stringify({
				type: "compaction",
				timestamp: "2026-01-01T00:00:03.000Z",
				summary: "s",
				firstKeptEntryIndex: 1,
				tokensBefore: 10,
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:04.000Z",
				message: { role: "user", content: "three", timestamp: 3 },
			}),
		];
		writeFileSync(file, `${lines.join("\n")}\n`);
		const manager = SessionManager.open(file, dir);
		manager.resyncAfterGuardReacquired();
		const entries = manager.getEntries();
		expect(entries.length).toBe(4);
		for (const entry of entries) expect(manager.getEntry(entry.id)).toBeDefined();
		const compaction = entries.find((e) => e.type === "compaction")!;
		expect(compaction.type).toBe("compaction");
		if (compaction.type === "compaction") {
			expect(manager.getEntry(compaction.firstKeptEntryId)).toBeDefined();
		}
		expect(manager.getLeafId()).toBe(entries[entries.length - 1]!.id);
		expect(manager.getBranch().map((e) => e.id)).toEqual(entries.map((e) => e.id));
		expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(true);
	});

	it("A1 v1 forward firstKeptEntryIndex keeps the self sentinel (invalid per path semantics) consistently through parse and resync", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-a12fwd-"));
		roots.push(dir);
		const file = join(dir, "v1-forward.jsonl");
		// indexes (incl. header): 0 header, 1 msg one, 2 compaction, 3 msg two (forward target), 4 msg three
		const lines = [
			JSON.stringify({ type: "session", id: "v1fwd", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "one", timestamp: 1 },
			}),
			JSON.stringify({
				type: "compaction",
				timestamp: "2026-01-01T00:00:02.000Z",
				summary: "s",
				firstKeptEntryIndex: 3,
				tokensBefore: 10,
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: { role: "user", content: "two", timestamp: 2 },
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:04.000Z",
				message: { role: "user", content: "three", timestamp: 3 },
			}),
		];
		const raw = `${lines.join("\n")}\n`;
		writeFileSync(file, raw);
		// Parser level: a forward firstKept is invalid per path semantics
		// (kept context must precede the boundary; the strict validator
		// rejects keptIndex >= boundary), so the defined degradation is the
		// self-reference sentinel — resolvable and consistent, never dangling.
		const parsed = parseSessionTranscriptStrict(raw);
		const parsedCompaction = parsed.entries.find((e) => e.type === "compaction")!;
		expect(parsedCompaction.type).toBe("compaction");
		if (parsedCompaction.type === "compaction") {
			expect(parsedCompaction.firstKeptEntryId).toBe(parsedCompaction.id);
		}
		// Resync level: migration renames ids; the sentinel remaps to the
		// migrated compaction's own new id and the transcript stays valid.
		const manager = SessionManager.open(file, dir);
		manager.resyncAfterGuardReacquired();
		const entries = manager.getEntries();
		const compaction = entries.find((e) => e.type === "compaction")!;
		expect(compaction.type).toBe("compaction");
		if (compaction.type === "compaction") {
			expect(compaction.firstKeptEntryId).toBe(compaction.id);
			expect(manager.getEntry(compaction.firstKeptEntryId)).toBeDefined();
		}
		expect(manager.getBranch().map((e) => e.id)).toEqual(entries.map((e) => e.id));
	});

	it("V4-2 Cách 2: competitor append survives; resync adopts it, whole-tree publish lands buffered lines exactly once", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-v42-"));
		roots.push(dir);
		const file = join(dir, "v42.jsonl");
		const header = { type: "session", version: 3, id: "v42session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa260001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body); // no trailing newline -> pending
		const manager = SessionManager.open(file, dir); // unguarded
		manager.appendThinkingLevelChange("high"); // buffered
		manager.appendModelChange("anthropic", "m2"); // buffered
		const bufferedIdsBefore = manager.getBufferedStartupMetadataIds();
		expect(bufferedIdsBefore).toHaveLength(2);
		markGuarded(manager);
		// No direct replay path (Cách 2): single-line appends are typed-locked
		// while the buffer is pending; disk stays untouched.
		expect(() => manager.appendMessage(userMsg("blocked while buffered"))).toThrow(
			expect.objectContaining({ code: "rewriteRequiresOwnership" }),
		);
		expect(readFileSync(file, "utf8")).toBe(body);
		// W6-E4: another append type (label) is equally locked while buffered.
		expect(() => manager.appendLabelChange("aa260001", "checkpoint")).toThrow(
			expect.objectContaining({ code: "rewriteRequiresOwnership" }),
		);
		expect(readFileSync(file, "utf8")).toBe(body);
		// Competitor appends a valid line externally.
		const competitorLine = `${JSON.stringify({ type: "session_info", id: "v42competitor", parentId: "aa260001", timestamp: "2026-01-01T00:00:02.000Z", name: "competitor" })}\n`;
		appendFileSync(file, `\n${competitorLine}`);
		// Resync adopts the competitor revision and re-chains the buffer:
		// first buffered entry now chains onto the competitor entry.
		manager.resyncAfterGuardReacquired();
		expect(manager.getBufferedStartupMetadataIds()).toEqual(bufferedIdsBefore);
		const rechained = manager.getEntries().filter((e) => bufferedIdsBefore.includes(e.id));
		expect(rechained[0]!.parentId).toBe("v42competitor");
		expect(rechained[1]!.parentId).toBe(rechained[0]!.id);
		// Whole-tree publish (FI-simulated landing via serialize+write here;
		// the production guarded publish path is covered by the C4/C5
		// real-guard tests) serializes RAM — competitor included — and
		// clears the buffer.
		const candidatePath = join(dir, "v42-candidate.jsonl");
		manager.serializeEntriesToTempFile(candidatePath);
		writeFileSync(file, readFileSync(candidatePath));
		const publishToken = manager.beginGuardedPublish();
		try {
			manager.noteDeferredTruncateRepairsPublished(candidatePath, publishToken);
		} finally {
			manager.endGuardedPublish(publishToken);
		}
		expect(manager.hasBufferedStartupMetadata()).toBe(false);
		manager.appendMessage(userMsg("after publish"));
		const raw = readFileSync(file, "utf8");
		const diskLines = raw.split("\n");
		expect(diskLines).toContain(competitorLine.trim());
		const diskIds = diskLines.filter(Boolean).map((line) => (JSON.parse(line) as { id?: string }).id);
		for (const bufferedId of bufferedIdsBefore) {
			expect(diskIds.filter((id) => id === bufferedId)).toHaveLength(1);
		}
		expect(diskIds.filter((id) => id === "v42competitor")).toHaveLength(1);
		// Disk order: competitor line precedes both buffered lines (V5-E3).
		const competitorAt = diskIds.indexOf("v42competitor");
		const bufferedAts = bufferedIdsBefore.map((id) => diskIds.indexOf(id));
		expect(bufferedAts.every((at) => at > competitorAt)).toBe(true);
		expect(bufferedAts[0]).toBeLessThan(bufferedAts[1]!);
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
	});

	it("V4-2 torn tail on disk: appends stay typed-locked and resync refuses honestly, nothing written", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-v42torn-"));
		roots.push(dir);
		const header = { type: "session", version: 3, id: "v42torn", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa270001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		const file2 = join(dir, "v42torn2.jsonl");
		writeFileSync(file2, body); // no trailing newline -> thinking append buffers
		const manager2 = SessionManager.open(file2, dir);
		manager2.appendThinkingLevelChange("high");
		expect(manager2.hasBufferedStartupMetadata()).toBe(true);
		markGuarded(manager2);
		// Torn partial line at tail (simulating a partial append crash).
		appendFileSync(file2, `{"type":"thinking_level_change","id":"torn`);
		const tornBytes = readFileSync(file2);
		// Buffer lock refuses before any write attempt; torn bytes untouched.
		let caught: unknown;
		try {
			manager2.appendMessage(userMsg("must not land"));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file2).equals(tornBytes)).toBe(true);
		expect(manager2.hasBufferedStartupMetadata()).toBe(true);
		// Resync strict-parse refuses the torn transcript honestly (no repair);
		// buffer survives the refused adoption untouched.
		const bufferedBeforeResync = manager2.getBufferedStartupMetadataIds();
		expect(() => manager2.resyncAfterGuardReacquired()).toThrow();
		expect(manager2.getBufferedStartupMetadataIds()).toEqual(bufferedBeforeResync);
		expect(readFileSync(file2).equals(tornBytes)).toBe(true);
	});

	it("V4-2 adoption refuses foreign buffered-id collision (different content) without writing", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-v42col-"));
		roots.push(dir);
		const file = join(dir, "v42col.jsonl");
		const header = { type: "session", version: 3, id: "v42col", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa290001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body);
		const manager = SessionManager.open(file, dir);
		manager.appendThinkingLevelChange("high");
		manager.appendModelChange("anthropic", "m2");
		const bufferedIds = manager.getBufferedStartupMetadataIds();
		expect(bufferedIds).toHaveLength(2);
		const buffered0 = manager.getEntries().find((e) => e.id === bufferedIds[0])!;
		markGuarded(manager);
		appendFileSync(file, `\n${JSON.stringify({ ...buffered0, thinkingLevel: "low" })}\n`);
		const bytesBefore = readFileSync(file);
		// Deep snapshot (structuredClone): shallow entry refs could mutate
		// under a refused adoption and hide state drift.
		const entriesBefore = structuredClone(manager.getEntries());
		const leafBefore = manager.getLeafId();
		const ownershipBefore = (manager as unknown as { ownership: string }).ownership;
		const flagsBefore = structuredClone(manager.getDeferredRepairKinds());
		let caught: unknown;
		try {
			manager.resyncAfterGuardReacquired();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect((caught as Error).message).toMatch(/collides/);
		// Atomic refusal: snapshotted manager state (entries/leaf/ownership/flags) unchanged.
		expect(manager.getEntries()).toEqual(entriesBefore);
		expect(manager.getLeafId()).toBe(leafBefore);
		expect((manager as unknown as { ownership: string }).ownership).toBe(ownershipBefore);
		expect(manager.getDeferredRepairKinds()).toEqual(flagsBefore);
		expect(manager.getBufferedStartupMetadataIds()).toEqual(bufferedIds);
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
	});

	it("V4-2 duplicate buffered id on disk (identical twice / correct-then-wrong) makes resync refuse, buffer intact", () => {
		for (const variant of ["duplicate-identical", "correct-then-wrong"] as const) {
			const dir = mkdtempSync(join(tmpdir(), `pi-p1-v42dup-${variant}-`));
			roots.push(dir);
			const file = join(dir, "v42dup.jsonl");
			const header = {
				type: "session",
				version: 3,
				id: `v42dup-${variant}`,
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: dir,
			};
			const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa300001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
			writeFileSync(file, body);
			const manager = SessionManager.open(file, dir);
			manager.appendThinkingLevelChange("high");
			const bufferedIds = manager.getBufferedStartupMetadataIds();
			expect(bufferedIds).toHaveLength(1);
			const buffered0 = manager.getEntries().find((e) => e.id === bufferedIds[0])!;
			markGuarded(manager);
			if (variant === "duplicate-identical") {
				appendFileSync(file, `\n${JSON.stringify(buffered0)}\n${JSON.stringify(buffered0)}\n`);
			} else {
				appendFileSync(
					file,
					`\n${JSON.stringify(buffered0)}\n${JSON.stringify({ ...buffered0, thinkingLevel: "wrong" })}\n`,
				);
			}
			const bytesBefore = readFileSync(file);
			expect(() => manager.resyncAfterGuardReacquired()).toThrow();
			expect(manager.getBufferedStartupMetadataIds(), variant).toEqual(bufferedIds);
			expect(readFileSync(file).equals(bytesBefore)).toBe(true);
		}
	});

	it("V4-2 adoption with prefix copies on disk (buffer[0] then buffer[2]) refuses strict path validation, buffer intact", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-v42pre-"));
		roots.push(dir);
		const file = join(dir, "v42pre.jsonl");
		const header = { type: "session", version: 3, id: "v42pre", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa310001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body);
		const manager = SessionManager.open(file, dir);
		manager.appendThinkingLevelChange("high");
		manager.appendModelChange("anthropic", "m2");
		manager.appendThinkingLevelChange("low");
		const bufferedIds = manager.getBufferedStartupMetadataIds();
		expect(bufferedIds).toHaveLength(3);
		const bufferedEntries = manager.getEntries().filter((e) => bufferedIds.includes(e.id));
		markGuarded(manager);
		// Disk carries identical copies of buffer[0] and buffer[2] but NOT
		// buffer[1]: buffer[2]'s parent (buffer[1]) is missing on disk, so
		// strict path resolution must refuse adoption (fail-closed).
		appendFileSync(file, `\n${JSON.stringify(bufferedEntries[0])}\n${JSON.stringify(bufferedEntries[2])}\n`);
		const bytesBefore = readFileSync(file);
		expect(() => manager.resyncAfterGuardReacquired()).toThrow();
		expect(manager.getBufferedStartupMetadataIds()).toEqual(bufferedIds);
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
	});

	it("V4-4 newline fold append failure keeps the flag and invalidates the anchor; resync+retry lands exactly once", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-v44-"));
		roots.push(dir);
		const file = join(dir, "v44.jsonl");
		const header = { type: "session", version: 3, id: "v44session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa250001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body); // no trailing newline
		const manager = SessionManager.open(file, dir);
		markGuarded(manager);
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(true);
		chmodSync(file, 0o444);
		try {
			expect(() => manager.appendMessage(userMsg("second"))).toThrow();
		} finally {
			chmodSync(file, 0o644);
		}
		// Flag survived the failed append; anchor invalidated fail-closed.
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(true);
		expect(manager.getContentAnchor()).toBeNull();
		expect(readFileSync(file, "utf8")).toBe(body);
		// V5-1: write-failed state blocks ALL transcript writes (even after
		// permissions restored) until resync — disk byte-identical meanwhile.
		let caught: unknown;
		try {
			manager.appendMessage(userMsg("must not land"));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect((caught as Error).message).toMatch(/write previously failed/);
		expect(readFileSync(file, "utf8")).toBe(body);
		expect(manager.verifyAnchorAgainstDisk()).toBe(false);
		// Resync re-anchors from disk (flags recomputed), retry lands once.
		manager.resyncAfterGuardReacquired();
		manager.appendMessage(userMsg("second"));
		const raw = readFileSync(file, "utf8");
		expect(raw.startsWith(`${body}\n`)).toBe(true);
		expect(raw).not.toContain("\n\n");
		expect(raw.match(/second/g)?.length).toBe(1);
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
	});

	it("V5-1 first-flush write failure blocks writes until newSession recovery (no resync target)", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-v51ff-"));
		roots.push(dir);
		const manager = SessionManager.create(dir, dir);
		// Deterministic first-flush failure: occupy the target path so the
		// exclusive wx create fails (chmod on the directory is unreliable
		// for the owner on Windows).
		const blockedPath = manager.getSessionFile()!;
		writeFileSync(blockedPath, "");
		let firstError: unknown;
		try {
			manager.appendMessage(userMsg("first flush fails"));
		} catch (error) {
			firstError = error;
		}
		expect((firstError as { code?: string }).code).toBe("EEXIST");
		// Remove the blocker BEFORE retry: retry must still refuse typed and
		// must not create the target file.
		rmSync(blockedPath);
		// Write-failed state: retry refuses typed and creates no file.
		let caught: unknown;
		try {
			manager.appendMessage(userMsg("retry must not land"));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect((caught as Error).message).toMatch(/write previously failed/);
		expect(existsSync(blockedPath)).toBe(false);
		expect(readdirSync(dir)).toEqual([]);
		// Fresh session identity clears the failure; appends flow again.
		manager.newSession();
		manager.appendMessage(userMsg("recovered"));
		const files = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		const raw = readFileSync(join(dir, files[0]!), "utf8");
		expect(raw).toContain("recovered");
		expect(raw).not.toContain("retry must not land");
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
	});

	it("W6-1 append during paused guarded publish refuses typed; publish then lands cleanly and appends resume", async () => {
		if (!TranscriptWriteGuard.isPlatformSupported()) return;
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w61-"));
		roots.push(dir);
		const file = join(dir, "legacy.jsonl");
		const legacy = [
			JSON.stringify({ type: "session", id: "w61legacy", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "legacy", timestamp: 1 },
			}),
		];
		writeFileSync(file, `${legacy.join("\n")}\n`);
		const manager = SessionManager.open(file, dir);
		manager.appendThinkingLevelChange("high"); // buffered (migration pending)
		const bufferedIds = manager.getBufferedStartupMetadataIds();
		expect(bufferedIds).toHaveLength(1);
		const entriesBefore = manager.getEntries();
		const session = await createLiteSession(manager, dir);
		let heldGuard: TranscriptWriteGuard | undefined;
		try {
			const acquired = await TranscriptWriteGuard.acquire(file, { mode: "shared" });
			expect(acquired.ok).toBe(true);
			if (!acquired.ok) return;
			const guard = acquired.guard;
			heldGuard = guard;
			let enteredResolve!: () => void;
			const entered = new Promise<void>((resolve) => {
				enteredResolve = resolve;
			});
			let releaseResolve!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseResolve = resolve;
			});
			const stageSourcePath = join(dir, "stage-source.jsonl");
			manager.serializeEntriesToTempFile(stageSourcePath);
			const stagedBeforePublish = manager.stageReload(readFileSync(stageSourcePath, "utf8"));
			const realRewrite = guard.rewrite.bind(guard);
			guard.rewrite = (async (...args: Parameters<typeof realRewrite>) => {
				enteredResolve();
				await gate;
				return realRewrite(...args);
			}) as typeof realRewrite;
			(session as unknown as { _sessionAccessGuard: unknown })._sessionAccessGuard = guard;
			(session as unknown as { _sessionAccessUnguarded: boolean })._sessionAccessUnguarded = false;
			const publishPromise = (
				session as unknown as { _applyDeferredStartupRepairsGuarded: () => Promise<void> }
			)._applyDeferredStartupRepairsGuarded();
			await entered; // serialized candidate computed, rewrite paused
			// Mutation during the window: typed refusal, nothing kept, buffer intact.
			let caught: unknown;
			try {
				manager.appendMessage(userMsg("during publish"));
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(SessionResidentRefusalError);
			expect((caught as Error).message).toMatch(/guarded publish is in progress/);
			expect(manager.getEntries()).toEqual(entriesBefore);
			expect(manager.getBufferedStartupMetadataIds()).toEqual(bufferedIds);
			// Commit-class mutations are gated too (no identity swap mid-window).
			expect(() => manager.newSession()).toThrow(expect.objectContaining({ code: "rewriteRequiresOwnership" }));
			// (stage pre-built below before publish starts; see stagedBeforePublish)
			expect(() => manager.commitStagedReload(stagedBeforePublish)).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => manager.resyncAfterGuardReacquired()).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(manager.getEntries()).toEqual(entriesBefore);
			// W7: every other mutation entry point refuses in the same window,
			// with leaf/generation/state intact (no partial branch mutation).
			const generationBefore = manager.getGeneration();
			const leafBeforePause = manager.getLeafId();
			const anchorBeforePause = manager.getContentAnchor();
			const directEntry = {
				type: "message",
				id: "w61direct",
				parentId: leafBeforePause,
				timestamp: "2026-01-01T00:00:09.000Z",
				message: { role: "user", content: "direct", timestamp: 9 },
			} as never;
			expect(() => manager.branch(leafBeforePause!)).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => manager.resetLeaf()).toThrow(expect.objectContaining({ code: "rewriteRequiresOwnership" }));
			expect(() => manager.branchWithSummary(leafBeforePause, "s")).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => manager.setSessionFile(file)).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => manager.setSessionFile(join(dir, "missing-at-rewrite.jsonl"))).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(manager.getSessionFile()).toBe(file);
			expect(existsSync(join(dir, "missing-at-rewrite.jsonl"))).toBe(false);
			expect(() => (manager as unknown as { _persist: (e: unknown) => void })._persist(directEntry)).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => manager.applyDeferredStartupRepairs()).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => (manager as unknown as { _rewriteFile: () => void })._rewriteFile()).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(manager.getGeneration()).toBe(generationBefore);
			expect(manager.getLeafId()).toBe(leafBeforePause);
			expect(manager.getContentAnchor()).toBe(anchorBeforePause);
			expect(manager.getEntries()).toEqual(entriesBefore);
			releaseResolve();
			await publishPromise;
			// Publish landed cleanly: buffer cleared, disk strict-parses, no loss.
			expect(manager.hasBufferedStartupMetadata()).toBe(false);
			expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(false);
			const published = parseSessionTranscriptStrict(readFileSync(file, "utf8"));
			expect(published.entries.map((e) => e.type)).toEqual(["message", "thinking_level_change"]);
			// Candidate was not overwritten by anything during the window:
			// disk entries equal the manager RAM entries exactly.
			expect(published.entries).toEqual(manager.getEntries());
			// Append after the transaction flows again, on top of published state.
			manager.appendMessage(userMsg("after publish"));
			const reopened = SessionManager.open(file, dir);
			expect(reopened.getEntries().map((e) => e.type)).toEqual(["message", "thinking_level_change", "message"]);
		} finally {
			await heldGuard?.release().catch(() => undefined);
			session.dispose();
		}
	});

	it("W7-1 setSessionFile (valid and missing targets) refuses before assignment while publish is paused pre-rewrite", async () => {
		if (!TranscriptWriteGuard.isPlatformSupported()) return;
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w71-"));
		roots.push(dir);
		const file = join(dir, "legacy.jsonl");
		const legacy = [
			JSON.stringify({ type: "session", id: "w71legacy", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "legacy", timestamp: 1 },
			}),
		];
		writeFileSync(file, `${legacy.join("\n")}\n`);
		const otherFile = join(dir, "other.jsonl");
		writeFileSync(
			otherFile,
			`${JSON.stringify({ type: "session", version: 3, id: "other-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir })}\n`,
		);
		const manager = SessionManager.open(file, dir);
		const session = await createLiteSession(manager, dir);
		let heldGuard: TranscriptWriteGuard | undefined;
		try {
			const acquired = await TranscriptWriteGuard.acquire(file, { mode: "shared" });
			expect(acquired.ok).toBe(true);
			if (!acquired.ok) return;
			const guard = acquired.guard;
			heldGuard = guard;
			let enteredResolve!: () => void;
			const entered = new Promise<void>((resolve) => {
				enteredResolve = resolve;
			});
			let releaseResolve!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseResolve = resolve;
			});
			const realSnapshot = guard.snapshotTo.bind(guard);
			let paused = false;
			guard.snapshotTo = (async (...args: Parameters<typeof realSnapshot>) => {
				const result = await realSnapshot(...args);
				if (!paused) {
					paused = true;
					enteredResolve();
					await gate;
				}
				return result;
			}) as typeof realSnapshot;
			(session as unknown as { _sessionAccessGuard: unknown })._sessionAccessGuard = guard;
			(session as unknown as { _sessionAccessUnguarded: boolean })._sessionAccessUnguarded = false;
			const entriesBeforeSnapshot = manager.getEntries();
			const leafBeforeSnapshot = manager.getLeafId();
			const publishPromise = (
				session as unknown as { _applyDeferredStartupRepairsGuarded: () => Promise<void> }
			)._applyDeferredStartupRepairsGuarded();
			await entered; // snapshot done, publish paused BEFORE rewrite
			const generationBefore = manager.getGeneration();
			const anchorBefore = manager.getContentAnchor();
			// Valid existing target: refused before any assignment.
			expect(() => manager.setSessionFile(otherFile)).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			// Missing target: also refused before the sessionFile assignment
			// (the empty/missing branch must not swap identity first).
			expect(() => manager.setSessionFile(join(dir, "missing.jsonl"))).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(manager.getSessionFile()).toBe(file);
			expect(manager.getContentAnchor()).toBe(anchorBefore);
			expect(manager.getGeneration()).toBe(generationBefore);
			expect(existsSync(join(dir, "missing.jsonl"))).toBe(false);
			expect(manager.getEntries()).toEqual(entriesBeforeSnapshot);
			expect(manager.getLeafId()).toBe(leafBeforeSnapshot);
			// W7-2: direct write boundaries also refuse at THIS pause (pre-rewrite).
			const directEntry = {
				type: "message",
				id: "w71direct",
				parentId: leafBeforeSnapshot,
				timestamp: "2026-01-01T00:00:09.000Z",
				message: { role: "user", content: "direct", timestamp: 9 },
			} as never;
			expect(() => (manager as unknown as { _persist: (e: unknown) => void })._persist(directEntry)).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => manager.applyDeferredStartupRepairs()).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(() => (manager as unknown as { _rewriteFile: () => void })._rewriteFile()).toThrow(
				expect.objectContaining({ code: "rewriteRequiresOwnership" }),
			);
			expect(manager.getEntries()).toEqual(entriesBeforeSnapshot);
			expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(true);
			releaseResolve();
			await publishPromise;
			expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(false);
			expect(manager.getSessionFile()).toBe(file);
			// Candidate landed intact: disk entries equal RAM entries exactly.
			expect(parseSessionTranscriptStrict(readFileSync(file, "utf8")).entries).toEqual(manager.getEntries());
		} finally {
			await heldGuard?.release().catch(() => undefined);
			session.dispose();
		}
	});

	it("W8-1/W8-2 reference mutation during paused rewrite aborts publish at note; bogus token completion refuses", async () => {
		if (!TranscriptWriteGuard.isPlatformSupported()) return;
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w8-"));
		roots.push(dir);
		const file = join(dir, "legacy.jsonl");
		const legacy = [
			JSON.stringify({ type: "session", id: "w8legacy", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "legacy", timestamp: 1 },
			}),
		];
		writeFileSync(file, `${legacy.join("\n")}\n`);
		const manager = SessionManager.open(file, dir);
		manager.appendThinkingLevelChange("high"); // buffered (migration pending)
		const bufferedIds = manager.getBufferedStartupMetadataIds();
		const heldRef = manager.getEntries().find((e) => e.type === "message")!;
		const anchorBefore = manager.getContentAnchor();
		const session = await createLiteSession(manager, dir);
		let heldGuard: TranscriptWriteGuard | undefined;
		try {
			const acquired = await TranscriptWriteGuard.acquire(file, { mode: "shared" });
			expect(acquired.ok).toBe(true);
			if (!acquired.ok) return;
			const guard = acquired.guard;
			heldGuard = guard;
			let enteredResolve!: () => void;
			const entered = new Promise<void>((resolve) => {
				enteredResolve = resolve;
			});
			let releaseResolve!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseResolve = resolve;
			});
			const realRewrite = guard.rewrite.bind(guard);
			guard.rewrite = (async (...args: Parameters<typeof realRewrite>) => {
				enteredResolve();
				await gate;
				return realRewrite(...args);
			}) as typeof realRewrite;
			(session as unknown as { _sessionAccessGuard: unknown })._sessionAccessGuard = guard;
			(session as unknown as { _sessionAccessUnguarded: boolean })._sessionAccessUnguarded = false;
			const publishPromise = (
				session as unknown as { _applyDeferredStartupRepairsGuarded: () => Promise<void> }
			)._applyDeferredStartupRepairsGuarded();
			await entered; // candidate serialized + rewrite in flight (paused)
			// W8-2: completion with a bogus token refuses, nothing stamped.
			const bogusCandidate = join(dir, "bogus-candidate.jsonl");
			manager.serializeEntriesToTempFile(bogusCandidate);
			let caught: unknown;
			try {
				manager.noteDeferredTruncateRepairsPublished(bogusCandidate, { generation: 999 });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(SessionResidentRefusalError);
			expect((caught as Error).message).toMatch(/not the active guarded publish/);
			expect(manager.getContentAnchor()).toBe(anchorBefore);
			expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(true);
			expect(manager.getBufferedStartupMetadataIds()).toEqual(bufferedIds);
			// W8-1: mutate through a pre-publish entry reference (bypasses
			// every mutation gate; generation unchanged).
			if (heldRef.type === "message") (heldRef.message as { content: unknown }).content = "tampered";
			releaseResolve();
			await publishPromise;
			// Publish aborted at note: candidate DID land on disk (rewrite
			// already executed — chosen detection point is pre-note), but
			// anchor/flags/buffer were NOT stamped; degraded fail-closed.
			expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(true);
			expect(manager.getBufferedStartupMetadataIds()).toEqual(bufferedIds);
			expect(manager.getContentAnchor()).toBe(anchorBefore);
			const diskAfter = parseSessionTranscriptStrict(readFileSync(file, "utf8"));
			const diskUser = diskAfter.entries.find((e) => e.type === "message")!;
			expect(diskUser.type === "message" && (diskUser.message as { content?: unknown }).content).toBe("legacy");
			// Next _ensure with the guard STILL HELD recovers: the held branch
			// revalidates (publish-refused latch set) and resync-adopts the
			// landed candidate — production path, not a direct resync call.
			expect(manager.isTruncateRepairPublishRefused()).toBe(true);
			expect(heldGuard?.isHeld).toBe(true);
			await (session as unknown as { _ensureSessionAccessGuard: () => Promise<void> })._ensureSessionAccessGuard();
			expect(manager.isTruncateRepairPublishRefused()).toBe(false);
			const adopted = manager.getEntries().find((e) => e.type === "message")!;
			expect(adopted.type === "message" && (adopted.message as { content?: unknown }).content).toBe("legacy");
			// Candidate already carried the buffered entry: adoption drops it
			// from the buffer as landed (identical content).
			expect(manager.getBufferedStartupMetadataIds()).toEqual([]);
		} finally {
			await heldGuard?.release().catch(() => undefined);
			session.dispose();
		}
	});

	it("W8-1 unserializable resident state (circular reference) refuses publish completion typed with no stamp", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w8circ-"));
		roots.push(dir);
		const file = join(dir, "circ.jsonl");
		// Legacy v1 transcript: migration repair pending at open.
		const legacy = [
			JSON.stringify({ type: "session", id: "w8circ", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "first", timestamp: 1 },
			}),
		];
		writeFileSync(file, `${legacy.join("\n")}\n`);
		const manager = SessionManager.open(file, dir);
		expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(true);
		manager.appendThinkingLevelChange("high"); // buffered while migration pendings
		const bufferedIds = manager.getBufferedStartupMetadataIds();
		expect(bufferedIds).toHaveLength(1);
		const candidatePath = join(dir, "circ-candidate.jsonl");
		manager.serializeEntriesToTempFile(candidatePath);
		writeFileSync(file, readFileSync(candidatePath));
		const anchorBefore = manager.getContentAnchor();
		const flagsBefore = manager.getDeferredRepairKinds();
		const held = manager.getEntries().find((e) => e.type === "message")!;
		if (held.type === "message") {
			const circular: Record<string, unknown> = {};
			circular.self = circular;
			(held.message as { content: unknown }).content = circular;
		}
		const token = manager.beginGuardedPublish();
		try {
			let caught: unknown;
			try {
				manager.noteDeferredTruncateRepairsPublished(candidatePath, token);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(SessionResidentRefusalError);
			expect((caught as Error).message).toMatch(/not serializable/);
			// No stamp at all: anchor, repair flags and buffer unchanged.
			expect(manager.getContentAnchor()).toBe(anchorBefore);
			expect(manager.getDeferredRepairKinds()).toEqual(flagsBefore);
			expect(manager.getBufferedStartupMetadataIds()).toEqual(bufferedIds);
		} finally {
			manager.endGuardedPublish(token);
		}
	});

	it("W9-1/W9-2 token is unreachable via any and end requires the active token", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w9tok-"));
		roots.push(dir);
		const file = join(dir, "w9tok.jsonl");
		const header = { type: "session", version: 3, id: "w9tok", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa350001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}\n`;
		writeFileSync(file, body);
		const manager = SessionManager.open(file, dir);
		const anchorBefore = manager.getContentAnchor();
		const token = manager.beginGuardedPublish();
		// W9-1: JS #private token is not reachable through any-typed access.
		const anyManager = manager as unknown as Record<string, unknown>;
		expect(anyManager.activePublishToken).toBeUndefined();
		expect(anyManager["#activePublishToken"]).toBeUndefined();
		// Completion with guessed/absent tokens refuses typed, no stamp.
		for (const guess of [undefined, {}, { generation: token.generation }]) {
			let caught: unknown;
			try {
				manager.noteDeferredTruncateRepairsPublished(file, guess as never);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(SessionResidentRefusalError);
			expect(manager.getContentAnchor()).toBe(anchorBefore);
		}
		// W9-2: end with wrong/missing token refuses BEFORE mutation — gate stays.
		expect(() => manager.endGuardedPublish(undefined as never)).toThrow(SessionResidentRefusalError);
		expect(() => manager.endGuardedPublish({ generation: token.generation })).toThrow(SessionResidentRefusalError);
		expect(() => manager.appendMessage(userMsg("still gated"))).toThrow(
			expect.objectContaining({ code: "rewriteRequiresOwnership" }),
		);
		// Correct end releases the gate; appends flow again.
		manager.endGuardedPublish(token);
		manager.appendMessage(userMsg("after end"));
		// Completion after end still refuses (token no longer active).
		expect(() => manager.noteDeferredTruncateRepairsPublished(file, token)).toThrow(SessionResidentRefusalError);
	});

	it("W6-2 direct _persist call after a write failure refuses typed and writes nothing", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w62-"));
		roots.push(dir);
		const file = join(dir, "w62.jsonl");
		const header = { type: "session", version: 3, id: "w62session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa320001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body); // no trailing newline -> fold path
		const manager = SessionManager.open(file, dir);
		markGuarded(manager);
		chmodSync(file, 0o444);
		try {
			expect(() => manager.appendMessage(userMsg("fails"))).toThrow();
		} finally {
			chmodSync(file, 0o644);
		}
		const fakeEntry = {
			type: "message",
			id: "w62direct",
			parentId: "aa320001",
			timestamp: "2026-01-01T00:00:02.000Z",
			message: { role: "user", content: "direct", timestamp: 2 },
		} as never;
		let caught: unknown;
		try {
			(manager as unknown as { _persist: (e: unknown) => void })._persist(fakeEntry);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file, "utf8")).toBe(body);
	});

	it("W6-E1 real partial append lands torn bytes: retry refuses typed with disk untouched, resync refuses honestly", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w6e1-"));
		roots.push(dir);
		const file = join(dir, "partial.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "w6e1session",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: dir,
		};
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa330001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body); // no trailing newline: append goes through the FOLD path
		const manager = SessionManager.open(file, dir);
		markGuarded(manager);
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(true);
		partialWriteState.armed = true;
		partialWriteState.used = false;
		try {
			expect(() => manager.appendMessage(userMsg("partial target"))).toThrow(/injected partial/);
		} finally {
			partialWriteState.armed = false;
		}
		expect(partialWriteState.used).toBe(true);
		const tornBytes = readFileSync(file);
		// A real torn prefix landed on disk (body + partial chunk, no newline).
		expect(tornBytes.toString("utf8").startsWith(body)).toBe(true);
		expect(tornBytes.toString("utf8").endsWith("\n")).toBe(false);
		// Retry refuses typed (write-failed latch) and changes nothing.
		let caught: unknown;
		try {
			manager.appendMessage(userMsg("retry must not land"));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file).equals(tornBytes)).toBe(true);
		// Resync honestly refuses the torn transcript (no silent repair).
		expect(() => manager.resyncAfterGuardReacquired()).toThrow();
		expect(readFileSync(file).equals(tornBytes)).toBe(true);
	});

	it("W6-E1 real partial first-flush lands torn header bytes: retry refuses typed, disk preserved", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w6e1ff-"));
		roots.push(dir);
		const manager = SessionManager.create(dir, dir);
		partialWriteState.armed = true;
		partialWriteState.used = false;
		try {
			expect(() => manager.appendMessage(userMsg("flush partial"))).toThrow(/injected partial/);
		} finally {
			partialWriteState.armed = false;
		}
		expect(partialWriteState.used).toBe(true);
		const files = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		const tornBytes = readFileSync(join(dir, files[0]!));
		// Header line itself was torn mid-write (partial prefix only).
		expect(tornBytes.toString("utf8").endsWith("\n")).toBe(false);
		let caught: unknown;
		try {
			manager.appendMessage(userMsg("retry must not land"));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(join(dir, files[0]!)).equals(tornBytes)).toBe(true);
		// Resync honestly refuses the torn header (no silent repair).
		expect(() => manager.resyncAfterGuardReacquired()).toThrow();
		expect(readFileSync(join(dir, files[0]!)).equals(tornBytes)).toBe(true);
	});

	it("W6-1 closeSync failure after landed bytes marks write-failed; resync adopts landed revision and appends resume", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-w6close-"));
		roots.push(dir);
		const manager = SessionManager.create(dir, dir);
		partialWriteState.closeArmed = true;
		partialWriteState.used = false;
		try {
			expect(() => manager.appendMessage(userMsg("close fails"))).toThrow(/injected close failure/);
		} finally {
			partialWriteState.closeArmed = false;
		}
		expect(partialWriteState.used).toBe(true);
		// Bytes landed completely before the close failed: strict-parseable.
		const files = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		const landedBytes = readFileSync(join(dir, files[0]!));
		expect(() => parseSessionTranscriptStrict(landedBytes.toString("utf8"))).not.toThrow();
		// Retry refuses typed (write-failed latch) with disk untouched.
		let caught: unknown;
		try {
			manager.appendMessage(userMsg("retry must not land"));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(join(dir, files[0]!)).equals(landedBytes)).toBe(true);
		// Resync adopts the landed revision; appends resume exactly once.
		manager.resyncAfterGuardReacquired();
		manager.appendMessage(userMsg("after resync"));
		const reopened = SessionManager.open(join(dir, files[0]!), dir);
		const contents = reopened
			.getEntries()
			.flatMap((e) => (e.type === "message" && e.message.role === "user" ? [e.message.content] : []));
		expect(contents).toEqual(["close fails", "after resync"]);
	});

	it("FAULT-INJECTION C4 downgrade failure after guarded publish enters guard-lost degraded path", async () => {
		if (!TranscriptWriteGuard.isPlatformSupported()) return;
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-c4-"));
		roots.push(dir);
		const file = join(dir, "legacy.jsonl");
		const legacy = [
			JSON.stringify({ type: "session", id: "c4legacy", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "legacy", timestamp: 1 },
			}),
		];
		writeFileSync(file, `${legacy.join("\n")}\n`);
		const manager = SessionManager.open(file, dir);
		expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(true);
		manager.appendThinkingLevelChange("high"); // buffered while migration pending
		const bufferedThinking = manager.getEntries().find((e) => e.type === "thinking_level_change")!;
		expect(manager.hasBufferedStartupMetadata()).toBe(true);
		const session = await createLiteSession(manager, dir);
		let heldGuard: TranscriptWriteGuard | undefined;
		try {
			const acquired = await TranscriptWriteGuard.acquire(file, { mode: "shared" });
			expect(acquired.ok).toBe(true);
			if (!acquired.ok) return;
			const guard = acquired.guard;
			heldGuard = guard;
			const realDowngrade = guard.downgrade.bind(guard);
			guard.downgrade = async () => {
				await realDowngrade();
				return { ok: false, code: "io_error", message: "FI downgrade failure" } as never;
			};
			(session as unknown as { _sessionAccessGuard: unknown })._sessionAccessGuard = guard;
			(session as unknown as { _sessionAccessUnguarded: boolean })._sessionAccessUnguarded = false;
			await (
				session as unknown as { _applyDeferredStartupRepairsGuarded: () => Promise<void> }
			)._applyDeferredStartupRepairsGuarded();
			// Publish succeeded (migration applied) but downgrade failed:
			// session must be marked degraded/guard-lost, not silently guarded.
			expect((session as unknown as { _sessionAccessUnguarded: boolean })._sessionAccessUnguarded).toBe(true);
			expect((manager as unknown as { ownership: string }).ownership).toBe("unguarded");
			expect(manager.getDeferredRepairKinds().migrationRewrite).toBe(false);
			expect(() => parseSessionTranscriptStrict(readFileSync(file, "utf8"))).not.toThrow();
			// W6-E4: production publish landed the buffered entry with FULL
			// content equality (not only ids/order) and cleared the buffer.
			expect(manager.hasBufferedStartupMetadata()).toBe(false);
			const diskEntries = parseSessionTranscriptStrict(readFileSync(file, "utf8")).entries;
			const diskThinking = diskEntries.find((e) => e.type === "thinking_level_change")!;
			expect(diskThinking).toEqual(bufferedThinking);
			expect(diskEntries).toEqual(manager.getEntries());
		} finally {
			await heldGuard?.release().catch(() => undefined);
			session.dispose();
		}
	});

	it("C5 Cách 2: buffered metadata locks appends until whole-tree publish; publish lands it in order", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-c5stat-"));
		roots.push(dir);
		const file = join(dir, "c5stat.jsonl");
		const header = { type: "session", version: 3, id: "c5stat", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa240001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body); // no trailing newline
		const manager = SessionManager.open(file, dir); // unguarded
		manager.appendThinkingLevelChange("high"); // buffered (newline pending)
		const bufferedThinkingEntry = manager.getEntries().find((e) => e.type === "thinking_level_change")!;
		expect(manager.hasBufferedStartupMetadata()).toBe(true);
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(true);
		markGuarded(manager);
		// No direct replay path (Cách 2): single-line appends refuse typed
		// while buffered, disk and flags untouched.
		expect(() => manager.appendMessage(userMsg("locked out"))).toThrow(
			expect.objectContaining({ code: "rewriteRequiresOwnership" }),
		);
		expect(readFileSync(file, "utf8")).toBe(body);
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(true);
		// Whole-tree publish (simulated guarded publish landing) writes the
		// serialized tree incl. buffered entry and clears the buffer.
		const candidatePath = join(dir, "c5-candidate.jsonl");
		manager.serializeEntriesToTempFile(candidatePath);
		writeFileSync(file, readFileSync(candidatePath));
		const publishToken = manager.beginGuardedPublish();
		try {
			manager.noteDeferredTruncateRepairsPublished(candidatePath, publishToken);
		} finally {
			manager.endGuardedPublish(publishToken);
		}
		expect(manager.hasBufferedStartupMetadata()).toBe(false);
		manager.appendMessage(userMsg("after publish"));
		const raw = readFileSync(file, "utf8");
		expect(raw).not.toContain("\n\n");
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
		const entries = parseSessionTranscriptStrict(raw).entries;
		expect(entries.map((e) => e.type)).toEqual(["message", "thinking_level_change", "message"]);
		// Full content of the landed buffered entry matches the buffered object.
		const diskThinking = entries.find((e) => e.type === "thinking_level_change")!;
		expect(diskThinking).toEqual(bufferedThinkingEntry);
	});

	it("A2 unguarded: newline-repair fold and repairs refuse typed rewriteRequiresOwnership; pure appends still allowed", () => {
		// File without trailing newline -> pending newline repair at open.
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-a2-"));
		roots.push(dir);
		const file = join(dir, "a2.jsonl");
		const header = { type: "session", version: 3, id: "a2session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const body = `${JSON.stringify(header)}\n${JSON.stringify({ type: "message", id: "aa220001", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "first", timestamp: 1 } })}`;
		writeFileSync(file, body);
		const manager = SessionManager.open(file, dir); // unguarded by default
		expect(manager.getDeferredRepairKinds().trailingNewline).toBe(true);
		let caught: unknown;
		try {
			manager.appendMessage(userMsg("second"));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file, "utf8")).toBe(body);
		expect(
			manager
				.getEntries()
				.some((e) => e.type === "message" && e.message.role === "user" && e.message.content === "second"),
		).toBe(false);
		let caught2: unknown;
		try {
			manager.applyDeferredStartupRepairs();
		} catch (error) {
			caught2 = error;
		}
		expect(caught2).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught2 as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		expect(readFileSync(file, "utf8")).toBe(body);
		// Pure appends on a clean transcript remain allowed unguarded.
		const cleanFile = join(dir, "a2-clean.jsonl");
		writeFileSync(
			cleanFile,
			`${JSON.stringify(header)}
${JSON.stringify({ type: "message", id: "aa220002", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "clean", timestamp: 1 } })}
`,
		);
		const cleanManager = SessionManager.open(cleanFile, dir);
		expect(cleanManager.hasDeferredStartupRepairs()).toBe(false);
		cleanManager.appendMessage(userMsg("pure append ok"));
		expect(readFileSync(cleanFile, "utf8")).toContain("pure append ok");
	});

	it("FAULT-INJECTION competitor truncate-to-empty is still a revision change: known-anchor rewrite refuses", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(manager.getContentAnchor()).not.toBeNull();
		writeFileSync(file, "");
		(
			manager as unknown as { deferredStartupRepair: { migrationRewrite: boolean } }
		).deferredStartupRepair.migrationRewrite = true;
		let caught: unknown;
		try {
			manager.applyDeferredStartupRepairs();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("rewriteRequiresOwnership");
		// Refusal happened before truncate/write: the empty competitor state is untouched.
		expect(readFileSync(file, "utf8")).toBe("");
	});

	it("FAULT-INJECTION append refusal (read-only transcript) invalidates the anchor; resync recovers", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
		const generationBefore = manager.getGeneration();
		chmodSync(file, 0o444);
		try {
			expect(() => manager.appendMessage(userMsg("into read-only file"))).toThrow();
		} finally {
			chmodSync(file, 0o644);
		}
		expect(manager.getGeneration()).toBe(generationBefore);
		expect(manager.getDroppedEntryIds().sort()).toEqual([...fixture.expectedDropped].sort());
		let caught: unknown;
		try {
			manager.getEntries();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("anchorMismatch");
		manager.resyncAfterGuardReacquired();
		expect(manager.isFullyResident()).toBe(true);
		expect(manager.getEntries().map((e) => e.id)).toContain(fixture.droppedTargetId);
	});

	it("FAULT-INJECTION torn external append after evict is detected by the anchor; restoring bytes revalidates", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
		const original = readFileSync(file);
		writeFileSync(file, Buffer.concat([original, Buffer.from('{"type":"message","id":"torn')]));
		let caught: unknown;
		try {
			manager.getEntries();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("anchorMismatch");
		writeFileSync(file, original);
		expect(manager.getEntries().map((e) => e.id)).toEqual(fixture.allIds);
	});

	it.skipIf(!TranscriptWriteGuard.isPlatformSupported())(
		"FAULT-INJECTION real OS guard: release after eviction triggers guardLost via onLost wiring; reacquire + resync recovers",
		async () => {
			offBranchSink.length = 0;
			const fixture = buildFixture();
			const { manager, file } = fixture;
			markGuarded(manager);
			expect(evict(manager).evicted).toBe(true);
			assertReallyEvicted(fixture);

			const acquired = await TranscriptWriteGuard.acquire(file, { mode: "shared" });
			expect(acquired.ok).toBe(true);
			if (!acquired.ok) return;
			// Same wiring AgentSession installs on guard acquisition.
			acquired.guard.onLost(() => manager.noteGuardLost());
			await acquired.guard.release();
			// Helper exit event is asynchronous; poll briefly for the loss callback.
			const deadline = Date.now() + 3000;
			while (!manager.isGuardLost() && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			expect(manager.isGuardLost()).toBe(true);
			expect(() => manager.appendMessage(userMsg("blocked after real guard loss"))).toThrow(
				SessionResidentRefusalError,
			);

			const reacquired = await TranscriptWriteGuard.acquire(file, { mode: "shared" });
			expect(reacquired.ok).toBe(true);
			manager.resyncAfterGuardReacquired();
			expect(manager.isFullyResident()).toBe(true);
			const id = manager.appendMessage(userMsg("after real guard resync"));
			expect(manager.getEntry(id)?.id).toBe(id);
			if (reacquired.ok) await reacquired.guard.release();
		},
	);
});

describe("tool-state and settings variants after evict", () => {
	function buildSystemVariant(systems: Array<Record<string, unknown>>): SessionManager {
		const root = join(tmpdir(), `pi-resident-variant-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const manager = SessionManager.create(root, join(root, "sessions"));
		manager.appendMessage(userMsg("seed"));
		for (const system of systems) manager.appendMessage(system as never);
		for (let i = 0; i < 220; i++) manager.appendMessage(userMsg(`v${i}`));
		const path = manager.getBranch();
		const firstKept = path[path.length - 15]!.id;
		manager.appendCompaction("variant", firstKept, 100, undefined, false, undefined);
		markGuarded(manager);
		expect(evict(manager).evicted).toBe(true);
		expect(manager.isFullyResident()).toBe(false);
		return manager;
	}

	it("legacy delta/remove without snapshot: summary keeps known/current/deltas after evict", () => {
		const manager = buildSystemVariant([
			{ role: "system", content: "base", timestamp: Date.now(), toolsAdded: [{ name: "alpha" }, { name: "beta" }] },
			{ role: "system", content: "", timestamp: Date.now(), toolsRemoved: [{ name: "beta" }] },
		]);
		const summary = manager.getToolStateSummary();
		expect(summary.latestSnapshot).toBeUndefined();
		expect([...summary.knownNames].sort()).toEqual(["alpha", "beta"]);
		expect(summary.currentToolNames).toEqual(["alpha"]);
		expect(summary.hasDeltas).toBe(true);
		expect(summary.hasSystemMessages).toBe(true);
	});

	it("explicit-empty snapshot + previously-selected names survive evict", () => {
		const manager = buildSystemVariant([
			{
				role: "system",
				content: "",
				timestamp: Date.now(),
				toolSelectionSnapshot: {
					version: 1,
					source: "explicit",
					selectedNames: ["alpha", "beta"],
					toolOwners: { alpha: "ns-a", beta: "ns-b" },
				},
			},
			{
				role: "system",
				content: "",
				timestamp: Date.now(),
				toolSelectionSnapshot: { version: 1, source: "explicit", selectedNames: [] },
			},
		]);
		const summary = manager.getToolStateSummary();
		expect(summary.latestSnapshot?.selectedNames).toEqual([]);
		expect([...summary.previouslySelectedNames].sort()).toEqual(["alpha", "beta"]);
		expect(summary.hasSystemMessages).toBe(true);
	});

	it("virtual model_change before boundary with no assistant replacement resolves from resident settings", () => {
		const root = join(tmpdir(), `pi-resident-virtual-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const manager = SessionManager.create(root, join(root, "sessions"));
		manager.appendMessage(userMsg("seed"));
		manager.appendModelChange("virt-prov", "virt-model");
		manager.appendThinkingLevelChange("high");
		for (let i = 0; i < 220; i++) manager.appendMessage(userMsg(`v${i}`));
		const path = manager.getBranch();
		const firstKept = path[path.length - 15]!.id;
		manager.appendCompaction("variant", firstKept, 100, undefined, false, undefined);
		markGuarded(manager);
		// Full precondition proof (W9-E4): exact dropped complement, >=200.
		const expectedDropped = expectedDroppedFor(path, firstKept);
		expect(expectedDropped.length).toBeGreaterThanOrEqual(200);
		expect(evict(manager).evicted).toBe(true);
		expect(manager.getDroppedEntryIds().sort()).toEqual([...expectedDropped].sort());
		expect(manager.getResidentSettings()?.model).toEqual({ provider: "virt-prov", modelId: "virt-model" });
		expect(manager.getResidentSettings()?.thinkingLevel).toBe("high");
		expect(manager.buildSessionProjection().model).toEqual({ provider: "virt-prov", modelId: "virt-model" });
	});
});

async function createLiteSession(manager: SessionManager, root: string): Promise<AgentSession> {
	const fakeModel = {
		id: "faux-model",
		name: "Faux",
		api: "faux",
		provider: "faux",
		baseUrl: "http://localhost",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 4096,
	};
	const agent = new Agent({
		streamFn: streamSimple,
		initialState: {
			model: fakeModel as never,
			systemPrompt: "test",
			tools: [],
			thinkingLevel: "off",
			messages: manager.buildSessionContext().messages,
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settingsManager: SettingsManager.create(root, root),
		cwd: root,
		modelRuntime: getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory())),
		resourceLoader: createTestResourceLoader(),
		initialActiveToolNames: [],
	});
	return session;
}

describe("navigate and loadout after evict (AgentSession cold paths)", () => {
	it("navigateTree to a dropped user target restores full residency, editor text, and snapshot owners; navigating back returns to head", async () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		markGuarded(manager);
		const entriesBefore = manager.getEntries();
		const navTarget = entriesBefore.find(
			(e, idx) =>
				idx > 90 && e.type === "message" && e.message.role === "user" && fixture.expectedDropped.includes(e.id),
		)!;
		const expectedEditorText = (navTarget as { message: { content: string } }).message.content;
		expect(evict(manager).evicted).toBe(true);
		assertReallyEvicted(fixture);
		expect(manager.getResidentEntry(navTarget.id)).toBeUndefined();
		const headLeaf = manager.getLeafId()!;

		const session = await createLiteSession(manager, fixture.root);
		try {
			const result = await session.navigateTree(navTarget.id);
			expect(result.editorText).toBe(expectedEditorText);
			expect(manager.isFullyResident()).toBe(true);
			expect(manager.getLeafId()).toBe(navTarget.parentId);
			const owners = session.getRestoredToolOwners();
			expect(owners.names).toContain("alpha");
			expect(owners.owners.alpha).toBe("ns-alpha");
			const back = await session.navigateTree(headLeaf);
			expect(back.cancelled).toBe(false);
			expect(manager.getLeafId()).toBe(headLeaf);
		} finally {
			session.dispose();
		}
	});

	it("A4 guarded fork: conversed branch publishes a strictly-valid destination without mutating the source", async () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		const sourceBytesBefore = readFileSync(file);
		const sourceSessionId = manager.getSessionId();
		const leafId = manager.getLeafId()!;
		const expectedPathIds = manager
			.getBranch(leafId)
			.filter((e) => e.type !== "label")
			.map((e) => e.id);
		const destPath = await SessionManager.forkBranchedSessionGuarded(manager, leafId);
		expect(destPath).toBeDefined();
		const parsed = parseSessionTranscriptStrict(readFileSync(destPath!, "utf8"));
		expect(parsed.header.id).not.toBe(sourceSessionId);
		expect(parsed.header.parentSession).toBe(file);
		// Destination re-creates resolved labels as trailing label entries;
		// the retained non-label path must match exactly.
		expect(parsed.entries.filter((e) => e.type !== "label").map((e) => e.id)).toEqual(expectedPathIds);
		for (const entry of parsed.entries) {
			if (entry.type === "label") expect(expectedPathIds).toContain(entry.targetId);
		}
		// Source manager and file untouched by the guarded publication.
		expect(manager.getSessionId()).toBe(sourceSessionId);
		expect(manager.getSessionFile()).toBe(file);
		expect(readFileSync(file).equals(sourceBytesBefore)).toBe(true);
	});

	it("A4 guarded fork: branch without conversation returns undefined and creates no file (pending-init gap)", async () => {
		const root = join(tmpdir(), `pi-p1-a4empty-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const manager = SessionManager.create(root, join(root, "sessions"));
		manager.appendModelChange("anthropic", "m");
		const modelEntry = manager.getEntries()[0]!;
		const dirBefore = readdirSync(join(root, "sessions"));
		const result = await SessionManager.forkBranchedSessionGuarded(manager, modelEntry.id);
		expect(result).toBeUndefined();
		expect(readdirSync(join(root, "sessions"))).toEqual(dirBefore);
	});

	it("C1 direct sync fork of a fully-resident persisted manager refuses typed before any mutation", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager, file } = fixture;
		markGuarded(manager);
		expect(manager.isFullyResident()).toBe(true);
		const bytesBefore = readFileSync(file);
		const sessionIdBefore = manager.getSessionId();
		const leafBefore = manager.getLeafId();
		const entriesBefore = manager.getEntries();
		const branchBefore = manager.getBranch();
		const droppedBefore = manager.getDroppedEntryIds();
		let caught: unknown;
		try {
			manager.createBranchedSession(leafBefore!);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("forkRequiresGuard");
		expect(manager.getSessionId()).toBe(sessionIdBefore);
		expect(manager.getLeafId()).toBe(leafBefore);
		expect(manager.getEntries()).toEqual(entriesBefore);
		expect(manager.getBranch()).toEqual(branchBefore);
		expect(manager.getDroppedEntryIds()).toEqual(droppedBefore);
		expect(readFileSync(file).equals(bytesBefore)).toBe(true);
	});

	it("FAULT-INJECTION C3 competitor replaces the reservation with another empty file before acquire: identity gate refuses and keeps it", async () => {
		if (!TranscriptWriteGuard.isPlatformSupported()) return;
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		const realAcquire = TranscriptWriteGuard.acquire.bind(TranscriptWriteGuard);
		let competitorStat: { ino: bigint; birthtimeMs: bigint } | undefined;
		const spy = vi.spyOn(TranscriptWriteGuard, "acquire").mockImplementation(async (...args) => {
			const path = args[0] as string;
			// Competitor: delete our wx reservation and leave a NEW empty file
			// (distinct birthtime/file-index), then let the real acquire proceed.
			rmSync(path, { force: true });
			await new Promise((resolve) => setTimeout(resolve, 15));
			writeFileSync(path, "");
			const st = statSync(path, { bigint: true });
			competitorStat = { ino: st.ino, birthtimeMs: st.birthtimeMs };
			return realAcquire(...args);
		});
		let caught: unknown;
		try {
			await SessionManager.forkBranchedSessionGuarded(manager, manager.getLeafId()!);
		} catch (error) {
			caught = error;
		} finally {
			spy.mockRestore();
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("forkRequiresGuard");
		// Refusal came from the held-handle identity gate specifically (its
		// message is distinct from the fingerprint-gate message), proving the
		// replacement was detected as a different file, not by content.
		expect((caught as Error).message).toMatch(/replaced before ownership acquisition/);
		expect(competitorStat).toBeDefined();
		// Competitor's replacement file survives untouched (still empty, same identity).
		const sessionsDir = join(fixture.root, "sessions");
		const destName = readdirSync(sessionsDir).find(
			(n) => n.endsWith(".jsonl") && join(sessionsDir, n) !== fixture.file,
		);
		expect(destName).toBeDefined();
		expect(readFileSync(join(sessionsDir, destName!), "utf8")).toBe("");
		const destStat = statSync(join(sessionsDir, destName!), { bigint: true });
		expect(destStat.ino).toBe(competitorStat!.ino);
		expect(destStat.birthtimeMs).toBe(competitorStat!.birthtimeMs);
	});

	it("FAULT-INJECTION C2 competitor writes between forkFrom reserve and acquire: typed refusal, competitor bytes survive", async () => {
		if (!TranscriptWriteGuard.isPlatformSupported()) return;
		const dir = mkdtempSync(join(tmpdir(), "pi-p1-c2-"));
		roots.push(dir);
		const sourcePath = join(dir, "source.jsonl");
		writeFileSync(
			sourcePath,
			`${JSON.stringify({ type: "session", version: 3, id: "c2source", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir })}\n${JSON.stringify({ type: "message", id: "c2msg1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi", timestamp: 1 } })}\n`,
		);
		const competitorBytes = `${JSON.stringify({ type: "session_info", id: "competitor", parentId: null, timestamp: "2026-01-01T00:00:02.000Z", name: "competitor" })}\n`;
		const realAcquire = TranscriptWriteGuard.acquire.bind(TranscriptWriteGuard);
		const spy = vi.spyOn(TranscriptWriteGuard, "acquire").mockImplementation(async (...args) => {
			writeFileSync(args[0] as string, competitorBytes);
			return realAcquire(...args);
		});
		let caught: unknown;
		try {
			await SessionManager.forkFrom(sourcePath, dir, dir);
		} catch (error) {
			caught = error;
		} finally {
			spy.mockRestore();
		}
		expect(caught).toBeInstanceOf(SessionResidentRefusalError);
		expect((caught as SessionResidentRefusalError).code).toBe("forkRequiresGuard");
		const destName = readdirSync(dir).find((n) => n.endsWith(".jsonl") && join(dir, n) !== sourcePath);
		expect(destName).toBeDefined();
		expect(readFileSync(join(dir, destName!), "utf8")).toBe(competitorBytes);
	});

	it("A4 guarded fork: unknown leaf rejects before any destination is reserved", async () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		const sessionsDir = join(fixture.root, "sessions");
		const dirBefore = readdirSync(sessionsDir).filter((n) => n.endsWith(".jsonl"));
		await expect(SessionManager.forkBranchedSessionGuarded(manager, "missing-leaf")).rejects.toThrow(/not found/);
		expect(readdirSync(sessionsDir).filter((n) => n.endsWith(".jsonl"))).toEqual(dirBefore);
	});

	it("FAULT-INJECTION A3 staleSnapshot: a session_before_tree handler mutating the tree aborts navigate typed, no silent retry", async () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		markGuarded(manager);
		const fakeModel = {
			id: "faux-model",
			name: "Faux",
			api: "faux",
			provider: "faux",
			baseUrl: "http://localhost",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		};
		const agent = new Agent({
			streamFn: streamSimple,
			initialState: {
				model: fakeModel as never,
				systemPrompt: "test",
				tools: [],
				thinkingLevel: "off",
				messages: manager.buildSessionContext().messages,
			},
		});
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.on("session_before_tree", async () => {
						manager.appendMessage(userMsg("interloper"));
					});
				},
			],
			fixture.root,
		);
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settingsManager: SettingsManager.create(fixture.root, fixture.root),
			cwd: fixture.root,
			modelRuntime: getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory())),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			initialActiveToolNames: [],
		});
		try {
			await session.bindExtensions({ mode: "tui" });
			(session as unknown as { _sessionAccessUnguarded: boolean })._sessionAccessUnguarded = false;
			const leafBefore = manager.getLeafId();
			let caught: unknown;
			try {
				await session.navigateTree(fixture.pathIds[10]!);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(SessionResidentRefusalError);
			expect((caught as SessionResidentRefusalError).code).toBe("staleSnapshot");
			// The handler's own append is the leaf; navigation did not commit.
			expect(manager.getLeafId()).not.toBe(leafBefore);
			expect(manager.getLeafId()).not.toBe(fixture.pathIds[10]);
		} finally {
			session.dispose();
		}
	});

	it("B2 RPC contract after evict: get_entries (incl. since into dropped range), get_tree, get_fork_messages match baseline", async () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		markGuarded(manager);
		const session = await createLiteSession(manager, fixture.root);
		try {
			// Baselines captured on the fully resident manager (pre-evict).
			const baselineEntries = manager.getEntries();
			const baselineIds = baselineEntries.map((e) => e.id);
			const baselineTree = flattenTreeIds(manager.getTree());
			const baselineTreeFull = manager.getTree();
			const baselineLeafId = manager.getLeafId();
			const baselineFork = session.getUserMessagesForForking();
			const sinceId = fixture.expectedDropped[Math.floor(fixture.expectedDropped.length / 2)]!;
			const baselineSinceIds = baselineIds.slice(baselineIds.indexOf(sinceId) + 1);
			expect(evict(manager).evicted).toBe(true);
			assertReallyEvicted(fixture);
			// rpc-mode get_entries mirror (handler is a passthrough over
			// getEntries + since slice; see B4 matrix for the dist-e2e gap):
			const entries = manager.getEntries();
			expect(entries.map((e) => e.id)).toEqual(baselineIds);
			// Full payload parity (not only ids) and leafId from the response:
			expect(entries).toEqual(baselineEntries);
			expect(manager.getLeafId()).toBe(baselineLeafId);
			const sinceIndex = entries.findIndex((e) => e.id === sinceId);
			expect(sinceIndex).toBeGreaterThanOrEqual(0);
			expect(entries.slice(sinceIndex + 1).map((e) => e.id)).toEqual(baselineSinceIds);
			// rpc-mode get_tree mirror (full topology, not only flatten order):
			expect(flattenTreeIds(manager.getTree())).toEqual(baselineTree);
			expect(manager.getTree()).toEqual(baselineTreeFull);
			// rpc-mode get_fork_messages mirror:
			const forkMessages = session.getUserMessagesForForking();
			expect(forkMessages).toEqual(baselineFork);
			expect(forkMessages.some((m) => fixture.expectedDropped.includes(m.entryId))).toBe(true);
		} finally {
			session.dispose();
		}
	});

	it("_recordSelection falls back to resident settings when the only model evidence is a dropped physical assistant", async () => {
		const root = join(tmpdir(), `pi-resident-record-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const manager = SessionManager.create(root, join(root, "sessions"));
		manager.appendMessage(userMsg("seed"));
		manager.appendMessage(assistantMsg("physical reply"));
		for (let i = 0; i < 220; i++) manager.appendMessage(userMsg(`r${i}`));
		const path = manager.getBranch();
		const firstKept = path[path.length - 15]!.id;
		manager.appendCompaction("variant", firstKept, 100, undefined, false, undefined);
		markGuarded(manager);
		// Precondition proof (B3): exact dropped set, >=200, and the physical
		// assistant (sole model evidence) is a pre-boundary dropped target.
		const expectedDropped = expectedDroppedFor(path, firstKept);
		const physicalAssistantId = path.find((e) => e.type === "message" && e.message.role === "assistant")!.id;
		expect(expectedDropped).toContain(physicalAssistantId);
		expect(expectedDropped.length).toBeGreaterThanOrEqual(200);
		expect(manager.isFullyResident()).toBe(true);
		expect(evict(manager).evicted).toBe(true);
		// E1: fully-resident -> evicted transition asserted at the moment of
		// eviction, with a full keep-set sweep over the pre-compaction path.
		expect(manager.isFullyResident()).toBe(false);
		expect(manager.getDroppedEntryIds().sort()).toEqual([...expectedDropped].sort());
		expect(manager.getResidentEntry(physicalAssistantId)).toBeUndefined();
		{
			const droppedNow = new Set(manager.getDroppedEntryIds());
			for (const entry of path) {
				if (droppedNow.has(entry.id)) expect(manager.getResidentEntry(entry.id)).toBeUndefined();
				else expect(manager.getResidentEntry(entry.id)).toBeDefined();
			}
		}
		// Dropped assistant was the sole model evidence; resident branch scan
		// finds no model_change/assistant, so the fallback must supply it.
		expect(manager.getResidentSettings()?.model).toEqual({ provider: "anthropic", modelId: "test" });

		const session = await createLiteSession(manager, root);
		try {
			const virtualModel = {
				id: "virt-x",
				name: "Virtual X",
				api: VIRTUAL_MODEL_API,
				provider: "virt-prov",
				baseUrl: "http://localhost",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 4096,
			};
			session.agent.state.model = virtualModel as never;
			const modelChangesBefore = manager.getEntries().filter((e) => e.type === "model_change").length;
			(session as unknown as { _recordSelection: () => void })._recordSelection();
			const modelChangesAfter = manager.getEntries().filter((e) => e.type === "model_change");
			expect(modelChangesAfter.length).toBe(modelChangesBefore + 1);
			expect(modelChangesAfter[modelChangesAfter.length - 1]).toMatchObject({
				provider: "virt-prov",
				modelId: "virt-x",
			});
		} finally {
			session.dispose();
		}
	});
});

describe("reload previousStage pin and re-evict through real lock callers", () => {
	it("acquire pin -> reload commit -> re-evict; injected commit failure rolls back to the pinned pre-replace stage", async () => {
		if (!TranscriptWriteGuard.isPlatformSupported()) return;
		const root = mkdtempSync(join(tmpdir(), "pi-resident-reload-"));
		roots.push(root);
		const transcriptDir = join(root, "sessions");
		mkdirSync(transcriptDir, { recursive: true });
		const sessionFile = join(transcriptDir, "synthetic.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "resident-reload-session",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: root,
		};
		const lines: string[] = [JSON.stringify(header)];
		let prev: string | null = null;
		const allIds: string[] = [];
		for (let i = 0; i < 260; i++) {
			const id = `m${String(i).padStart(3, "0")}`;
			const message = i % 2 === 0 ? userMsg(`q${i}`) : assistantMsg(`a${i}`);
			lines.push(
				JSON.stringify({ type: "message", id, parentId: prev, timestamp: "2026-01-01T00:00:01.000Z", message }),
			);
			allIds.push(id);
			prev = id;
		}
		lines.push(
			JSON.stringify({
				type: "compaction",
				id: "comp-reload",
				parentId: prev,
				timestamp: "2026-01-01T00:00:02.000Z",
				summary: "s",
				firstKeptEntryId: "m230",
				tokensBefore: 10,
			}),
		);
		allIds.push("comp-reload");
		prev = "comp-reload";
		for (let i = 0; i < 8; i++) {
			const id = `post-${i}`;
			lines.push(
				JSON.stringify({
					type: "message",
					id,
					parentId: prev,
					timestamp: "2026-01-01T00:00:03.000Z",
					message: userMsg(`post${i}`),
				}),
			);
			allIds.push(id);
			prev = id;
		}
		writeFileSync(sessionFile, `${lines.join("\n")}\n`);
		// Promotion-gate receipt setup (mirrors agent-session-in-place-refresh harness).
		const buildHash = createHash("sha256").update("synthetic-runtime-artifact").digest("hex");
		const runtimePackageDir = join(root, "runtime-package");
		mkdirSync(join(runtimePackageDir, "dist"), { recursive: true });
		const previousPackageDir = process.env.PI_PACKAGE_DIR;
		process.env.PI_PACKAGE_DIR = runtimePackageDir;
		writeFileSync(
			join(runtimePackageDir, "dist", "li-build-receipt.json"),
			`${JSON.stringify({ packageName: "@earendil-works/pi-coding-agent", baseVersion: VERSION, gitDirty: false, gitDirtyPathCount: 0, artifactAlgorithm: "sha256", artifactHash: buildHash })}\n`,
		);
		const registryDir = join(root, "session-open-leases");
		mkdirSync(join(registryDir, "leases"), { recursive: true });
		mkdirSync(join(registryDir, "claims"), { recursive: true });
		mkdirSync(join(registryDir, "guards"), { recursive: true });
		const receiptPayload = `${JSON.stringify({ schema_version: 1, kind: "pi-core-t20-promotion-receipt", decision: "approved", runtime: APP_NAME, artifact_sha256: buildHash, protocol_version: 1, approved_at: "2026-01-01T00:00:00.000Z" })}\n`;
		const receiptSha256 = createHash("sha256").update(receiptPayload).digest("hex");
		const receiptPath = join(registryDir, "t20-canary.bin");
		writeFileSync(receiptPath, receiptPayload);
		writeFileSync(
			join(registryDir, "registry.json"),
			`${JSON.stringify({ format_version: 1, protocol_version: 1, real_write_enabled: true, approved_builds: [{ runtime: APP_NAME, launcher_path: "synthetic-test", artifact_sha256: buildHash, protocol_version: 1 }], t20_receipt_sha256: receiptSha256, t20_receipt_path: receiptPath })}\n`,
		);

		const sessionManager = SessionManager.open(sessionFile, transcriptDir);
		const agent = new Agent({
			getApiKey: () => undefined,
			streamFn: streamSimple,
			initialState: {
				model: {
					id: "test",
					name: "Test",
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: "http://localhost",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 4096,
				} as never,
				systemPrompt: "test",
				tools: [],
				thinkingLevel: "off",
				messages: sessionManager.buildSessionContext().messages,
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settingsManager: SettingsManager.create(root, root),
			cwd: root,
			agentDir: root,
			modelRuntime: getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory())),
			resourceLoader: createTestResourceLoader(),
			initialActiveToolNames: [],
		});
		try {
			await session.bindExtensions({ mode: "tui" });
			// Evict on the bound, guarded session (cert minted here simulates the
			// settled-compaction trigger; production trigger is covered above).
			expect(
				sessionManager.evictSummarizedPrefix(mintEvictionCertificate(sessionManager, issuerFor(sessionManager)))
					.evicted,
			).toBe(true);
			expect(sessionManager.getDroppedEntryIds().length).toBeGreaterThanOrEqual(200);
			// Precondition proof (B3): exact dropped set for firstKept=m230
			// (m000..m229, no state entries in this transcript) + boundary sweep.
			const expectedReloadDropped = allIds.filter((id) => /^m\d+$/.test(id) && id < "m230");
			expect(sessionManager.getDroppedEntryIds().sort()).toEqual([...expectedReloadDropped].sort());
			expect(sessionManager.getResidentEntry("m000")).toBeUndefined();
			expect(sessionManager.getResidentEntry("m230")).toBeDefined();
			// E1: full keep-set sweep at eviction time — resident iff not dropped.
			expect(sessionManager.isFullyResident()).toBe(false);
			{
				const droppedNow = new Set(sessionManager.getDroppedEntryIds());
				for (const id of allIds) {
					if (droppedNow.has(id)) expect(sessionManager.getResidentEntry(id)).toBeUndefined();
					else expect(sessionManager.getResidentEntry(id)).toBeDefined();
				}
			}

			const lock = await session.acquireSessionDataLock();
			expect(lock.status).toBe("acquired");
			if (lock.status !== "acquired") return;
			const reload = await session.reloadSessionFromDisk({
				expectedFingerprint: lock.fingerprint,
				lockId: lock.lockId,
			});
			expect(reload.status).toBe("reloaded");
			// Reload re-evict trigger: committed stage was re-evicted synchronously.
			// E1: re-evict must reproduce the EXACT pre-reload dropped set (not
			// only the >=200 count) with a full keep-set sweep.
			expect(sessionManager.isFullyResident()).toBe(false);
			expect(sessionManager.getDroppedEntryIds().length).toBeGreaterThanOrEqual(200);
			expect(sessionManager.getDroppedEntryIds().sort()).toEqual([...expectedReloadDropped].sort());
			{
				const droppedNow = new Set(sessionManager.getDroppedEntryIds());
				for (const id of allIds) {
					if (droppedNow.has(id)) expect(sessionManager.getResidentEntry(id)).toBeUndefined();
					else expect(sessionManager.getResidentEntry(id)).toBeDefined();
				}
			}
			await session.releaseSessionDataLock(lock.lockId);
			expect(sessionManager.getEntries().map((e) => e.id)).toEqual(allIds);

			// Rollback: inject commit failure on the candidate swap; the pinned
			// pre-upgrade stage must restore the full logical state.
			const lock2 = await session.acquireSessionDataLock();
			expect(lock2.status).toBe("acquired");
			if (lock2.status !== "acquired") return;
			const originalCommit = sessionManager.commitStagedReload.bind(sessionManager);
			let commitCalls = 0;
			(
				sessionManager as unknown as { commitStagedReload: SessionManager["commitStagedReload"] }
			).commitStagedReload = (stage) => {
				commitCalls++;
				if (commitCalls === 1) throw new Error("injected commit failure");
				return originalCommit(stage);
			};
			let failed: Awaited<ReturnType<AgentSession["reloadSessionFromDisk"]>>;
			try {
				failed = await session.reloadSessionFromDisk({
					expectedFingerprint: lock2.fingerprint,
					lockId: lock2.lockId,
				});
			} finally {
				delete (sessionManager as unknown as { commitStagedReload?: unknown }).commitStagedReload;
			}
			expect(failed.status).toBe("failed");
			await session.releaseSessionDataLock(lock2.lockId);
			// Assert after downgrade: plain reads are denied while the exclusive
			// byte-range lock is held (by design); RAM was restored from the pin.
			expect(sessionManager.getEntries().map((e) => e.id)).toEqual(allIds);
			// Production guard-loss wiring: release the session's real shared
			// guard (onLost registered by AgentSession at acquire), then recover
			// through the production _ensureSessionAccessGuard reacquire path.
			expect(
				sessionManager.evictSummarizedPrefix(mintEvictionCertificate(sessionManager, issuerFor(sessionManager))),
			).toEqual(expect.objectContaining({ evicted: true }));
			// W9-E4: this eviction also proves the exact dropped set, not only the flag.
			expect(sessionManager.getDroppedEntryIds().sort()).toEqual([...expectedReloadDropped].sort());
			const productionGuard = (session as unknown as { _sessionAccessGuard: TranscriptWriteGuard })
				._sessionAccessGuard;
			expect(productionGuard).toBeDefined();
			await productionGuard!.release();
			const lossDeadline = Date.now() + 3000;
			while (!sessionManager.isGuardLost() && Date.now() < lossDeadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
			expect(sessionManager.isGuardLost()).toBe(true);
			expect(() => sessionManager.appendMessage(userMsg("blocked production guard loss"))).toThrow(
				SessionResidentRefusalError,
			);
			await (session as unknown as { _ensureSessionAccessGuard: () => Promise<void> })._ensureSessionAccessGuard();
			expect(sessionManager.isGuardLost()).toBe(false);
			expect(sessionManager.isFullyResident()).toBe(true);
		} finally {
			await session.releaseSessionDataAccess();
			session.dispose();
			if (previousPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = previousPackageDir;
		}
	});
});

function flattenTreeIds(nodes: ReturnType<SessionManager["getTree"]>, out: string[] = []): string[] {
	for (const node of nodes) {
		out.push(node.entry.id);
		flattenTreeIds(node.children, out);
	}
	return out;
}
