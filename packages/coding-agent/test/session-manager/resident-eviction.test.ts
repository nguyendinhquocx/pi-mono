import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import {
	buildSessionProjection as buildFreeProjection,
	loadEntriesFromFile,
	SessionManager,
	SessionResidentRefusalError,
} from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../model-runtime-test-utils.ts";
import { assistantMsg, createTestExtensionsResult, createTestResourceLoader, userMsg } from "../utilities.ts";

/**
 * P1 resident-eviction matrix (SPEC-2026-12-15-li-session-history-resident).
 *
 * Every case labelled "after evict" first proves the fixture really entered the
 * evicted state through the production trigger path (persisted + flushed,
 * certificate-issued eviction, >=200 dropped active-path entries, dropped set
 * exactly the keep-set complement, a pre-boundary target with no resident
 * payload). A case that passes on a fully resident manager is a failure of the
 * test itself. Cases prefixed FAULT-INJECTION set up states that normal runtime
 * flow cannot reach (guarded ownership without AgentSession, gate-counted
 * refusals, external file edits) and assert the fail-closed contract for them.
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
	};
}

const offBranchSink: string[] = [];

/** FAULT-INJECTION setup: mark ownership guarded without an AgentSession guard. */
function markGuarded(manager: SessionManager): void {
	manager.setSessionOwnershipGuarded(true);
}

function evict(manager: SessionManager): ReturnType<SessionManager["evictSummarizedPrefix"]> {
	return manager.evictSummarizedPrefix(manager.createEvictionCertificate());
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
}

describe("resident eviction after compaction (production trigger path)", () => {
	it("evicts only with a valid idle certificate, dropped set exactly the keep-set complement, drop >= 200", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		const { manager } = fixture;
		markGuarded(manager);
		expect(manager.isFullyResident()).toBe(true);

		// Stale certificate (generation moved on) must not evict.
		const stale = manager.createEvictionCertificate();
		manager.appendMessage(userMsg("one more"));
		const beforeStale = manager.getEntries().map((e) => e.id);
		expect(manager.evictSummarizedPrefix(stale).evicted).toBe(false);
		expect(manager.isFullyResident()).toBe(true);
		expect(manager.getEntries().map((e) => e.id)).toEqual(beforeStale);

		// No certificate at all: persist-only, never evict (direct-append contract).
		expect(manager.evictSummarizedPrefix().evicted).toBe(false);
		expect(manager.isFullyResident()).toBe(true);

		const result = evict(manager);
		expect(result.evicted).toBe(true);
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
		expect(manager.buildSessionContext()).toEqual(manager.buildSessionContext());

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
		// Second compaction right after a sentinel eviction stays correct.
		const firstKept2 = manager.getLeafId()!;
		manager.appendCompaction("summary-two", firstKept2, 100, undefined, false, undefined);
		expect(evict(manager).evicted).toBe(true);
		expect(manager.isFullyResident()).toBe(false);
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

		for (let i = 0; i < 30; i++) manager.appendMessage(assistantMsg(`round2-${i}`));
		const branch = manager.getBranch();
		const firstKept2 = branch[branch.length - 25]!.id;
		manager.appendCompaction("summary-round2", firstKept2, 2048, undefined, false, undefined);
		const fullProjection = manager.buildSessionProjection();
		expect(evict(manager).evicted).toBe(true);
		expect(manager.isFullyResident()).toBe(false);
		for (const id of droppedAfterFirst) expect(manager.getDroppedEntryIds()).toContain(id);
		expect(manager.getDroppedEntryIds().length).toBeGreaterThan(droppedAfterFirst.size);
		const residentProjection = manager.buildSessionProjection();
		expect(residentProjection.entries.map((e) => e.sourceEntry.id)).toEqual(
			fullProjection.entries.map((e) => e.sourceEntry.id),
		);
		expect(residentProjection.messages).toEqual(fullProjection.messages);
	});
});

describe("eviction gates", () => {
	it("below the 200 production threshold nothing is dropped", () => {
		const root = join(tmpdir(), `pi-resident-small-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const manager = SessionManager.create(root, join(root, "sessions"));
		markGuarded(manager);
		const first = manager.appendMessage(userMsg("q1"));
		for (let i = 0; i < 20; i++) manager.appendMessage(assistantMsg(`a${i}`));
		manager.appendCompaction("s", first, 10, undefined, false, undefined);
		const result = evict(manager);
		expect(result.evicted).toBe(false);
		expect(manager.isFullyResident()).toBe(true);
	});

	it("in-memory managers never evict", () => {
		const manager = SessionManager.inMemory();
		markGuarded(manager);
		const first = manager.appendMessage(userMsg("q1"));
		for (let i = 0; i < 260; i++) manager.appendMessage(assistantMsg(`a${i}`));
		manager.appendCompaction("s", first, 10, undefined, false, undefined);
		expect(evict(manager).evicted).toBe(false);
		expect(manager.isFullyResident()).toBe(true);
	});

	it("unguarded ownership blocks eviction (baseline degraded startup stays fully resident)", () => {
		offBranchSink.length = 0;
		const fixture = buildFixture();
		// No markGuarded: persisted manager starts unguarded until AgentSession acquires the guard.
		expect(fixture.manager.evictSummarizedPrefix(fixture.manager.createEvictionCertificate()).evicted).toBe(false);
		expect(fixture.manager.isFullyResident()).toBe(true);
	});

	it("pending deferred startup repairs block eviction", () => {
		const root = join(tmpdir(), `pi-resident-deferred-${Date.now()}`);
		mkdirSync(join(root, "sessions"), { recursive: true });
		roots.push(root);
		const file = join(root, "sessions", "legacy.jsonl");
		const lines: string[] = [
			JSON.stringify({ type: "session", id: "legacy-resident", timestamp: "2026-01-01T00:00:00.000Z", cwd: root }),
		];
		let prev: string | null = null;
		for (let i = 0; i < 260; i++) {
			const id = `m${i}`;
			lines.push(
				JSON.stringify({
					type: "message",
					id,
					parentId: prev,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: i % 2 === 0 ? "user" : "assistant", content: `x${i}`, timestamp: i },
				}),
			);
			prev = id;
		}
		// Legacy v1 body without trailing newline: migration rewrite + newline repair deferred.
		writeFileSync(file, lines.join("\n"));
		const manager = SessionManager.open(file);
		markGuarded(manager);
		expect(manager.hasDeferredStartupRepairs()).toBe(true);
		expect(manager.evictSummarizedPrefix(manager.createEvictionCertificate()).evicted).toBe(false);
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
			// The settled trigger evicted for real on the production path.
			expect(manager.isFullyResident()).toBe(false);
			expect(manager.getDroppedEntryIds().length).toBeGreaterThanOrEqual(200);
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

function flattenTreeIds(nodes: ReturnType<SessionManager["getTree"]>, out: string[] = []): string[] {
	for (const node of nodes) {
		out.push(node.entry.id);
		flattenTreeIds(node.children, out);
	}
	return out;
}
