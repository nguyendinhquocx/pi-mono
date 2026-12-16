import { constants as bufferConstants } from "buffer";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_NAME } from "../../src/config.ts";
import {
	findMostRecentSession,
	loadEntriesFromFile,
	parseSessionTranscriptStrict,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { assistantMsg, readSessionFileRoles, userMsg } from "../utilities.ts";

const HEADER_SCAN_LIMIT_BYTES = 1024 * 1024;

describe("loadEntriesFromFile", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writeSessionHeader(file: string, cwd: string, id: string, prefix = ""): void {
		writeFileSync(
			file,
			`${prefix}${JSON.stringify({
				type: "session",
				version: 3,
				id,
				timestamp: "2025-01-01T00:00:00Z",
				cwd,
			})}\n`,
		);
	}

	it("returns empty array for non-existent file", () => {
		const entries = loadEntriesFromFile(join(tempDir, "nonexistent.jsonl"));
		expect(entries).toEqual([]);
	});

	it("returns empty array for empty file", () => {
		const file = join(tempDir, "empty.jsonl");
		writeFileSync(file, "");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for file without valid session header", () => {
		const file = join(tempDir, "no-header.jsonl");
		writeFileSync(file, '{"type":"message","id":"1"}\n');
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("returns empty array for malformed JSON", () => {
		const file = join(tempDir, "malformed.jsonl");
		writeFileSync(file, "not json\n");
		expect(loadEntriesFromFile(file)).toEqual([]);
	});

	it("loads valid session file", () => {
		const file = join(tempDir, "valid.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
		expect(entries[0].type).toBe("session");
		expect(entries[1].type).toBe("message");
	});

	it("rejects malformed custom_message content blocks on strict parse", () => {
		const file = join(tempDir, "invalid-custom-message.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "invalid-custom-message",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: tempDir,
		};
		const entry = {
			type: "custom_message",
			id: "cm1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01Z",
			customType: "test",
			content: [null],
			display: false,
		};
		writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
		expect(() => parseSessionTranscriptStrict(readFileSync(file, "utf8"))).toThrow(
			/custom_message content must be a string or text\/image block array/,
		);
	});

	it("fails closed on malformed legacy custom messages without repairing the source file", () => {
		const file = join(tempDir, "legacy-invalid-custom-message.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "legacy-invalid-custom-message",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: tempDir,
		};
		const entry = {
			type: "custom_message",
			id: "cm1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01Z",
			customType: "test",
			content: [null],
			display: false,
		};
		const raw = `${JSON.stringify(header)}\n${JSON.stringify(entry)}`;
		writeFileSync(file, raw);

		expect(() => loadEntriesFromFile(file)).toThrow(
			/custom_message content must be a string or text\/image block array/,
		);
		expect(readFileSync(file, "utf8")).toBe(raw);
	});

	it("fails closed on legacy context edits that violate the custom target contract", () => {
		const file = join(tempDir, "legacy-invalid-custom-context-edit.jsonl");
		const entries = [
			{
				type: "session",
				version: 3,
				id: "legacy-invalid-custom-context-edit",
				timestamp: "2025-01-01T00:00:00Z",
				cwd: tempDir,
			},
			{
				type: "custom_message",
				id: "cm1",
				parentId: null,
				timestamp: "2025-01-01T00:00:01Z",
				customType: "test",
				content: [{ type: "text", text: "original" }],
				display: false,
			},
			{
				type: "context_edit",
				id: "ce1",
				parentId: "cm1",
				timestamp: "2025-01-01T00:00:02Z",
				targetId: "cm1",
				replacement: {
					content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
				},
			},
		];
		const raw = entries.map((entry) => JSON.stringify(entry)).join("\n");
		writeFileSync(file, raw);

		expect(() => loadEntriesFromFile(file)).toThrow(
			/context_edit targeting a custom message must contain only text\/image content/,
		);
		expect(readFileSync(file, "utf8")).toBe(raw);
	});

	it("rejects generic context-edit blocks when the target is a custom message", () => {
		const file = join(tempDir, "invalid-custom-context-edit.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "invalid-custom-context-edit",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: tempDir,
		};
		const target = {
			type: "custom_message",
			id: "cm1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01Z",
			customType: "test",
			content: [{ type: "text", text: "original" }],
			display: false,
		};
		const edit = {
			type: "context_edit",
			id: "ce1",
			parentId: "cm1",
			timestamp: "2025-01-01T00:00:02Z",
			targetId: "cm1",
			replacement: {
				content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
			},
		};
		writeFileSync(file, [header, target, edit].map((entry) => JSON.stringify(entry)).join("\n"));
		expect(() => parseSessionTranscriptStrict(readFileSync(file, "utf8"))).toThrow(
			/context_edit targeting a custom message must contain only text\/image content/,
		);
	});

	it("rejects custom-role message entries with unsupported content blocks", () => {
		const file = join(tempDir, "invalid-custom-role-message.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "invalid-custom-role-message",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: tempDir,
		};
		const entry = {
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01Z",
			message: {
				role: "custom",
				customType: "test",
				content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
				display: false,
				timestamp: 1,
			},
		};
		writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
		expect(() => parseSessionTranscriptStrict(readFileSync(file, "utf8"))).toThrow(
			/custom\/hook message has invalid required fields/,
		);
	});

	it("skips malformed lines but keeps valid ones", () => {
		const file = join(tempDir, "mixed.jsonl");
		writeFileSync(
			file,
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				"not valid json\n" +
				'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);
		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
	});

	it("reads an unterminated valid record without modifying the source (pure reader, SPEC-2026-12-15)", () => {
		const file = join(tempDir, "unterminated.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(2);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it("reads an unterminated malformed final fragment without modifying the source (pure reader, SPEC-2026-12-15)", () => {
		const file = join(tempDir, "malformed-tail.jsonl");
		const content =
			'{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' + '{"type":"message"';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toHaveLength(1);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it("does not modify an unterminated non-session file", () => {
		const file = join(tempDir, "invalid.jsonl");
		const content = '{"type":"message","id":"1"}';
		writeFileSync(file, content);

		expect(loadEntriesFromFile(file)).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe(content);
	});

	it.each([
		["leading blank lines", "\n  \n", "leading-blank"],
		["leading malformed lines", "not json\n{broken json\n", "leading-malformed"],
		["a multi-buffer header", "", "a".repeat(8192)],
	])("reads cwd from a session with %s", (_description, prefix, sessionId) => {
		const file = join(tempDir, "header.jsonl");
		const storedCwd = join(tempDir, "stored-project");
		writeSessionHeader(file, storedCwd, sessionId, prefix);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe(sessionId);
		expect(sessionManager.getCwd()).toBe(storedCwd);
	});

	it("opens compatible sessions beyond the discovery scan limit", () => {
		const storedCwd = join(tempDir, "stored-project");
		const overrideCwd = join(tempDir, "override-project");
		const cases = [
			{ name: "large-header", id: "a".repeat(HEADER_SCAN_LIMIT_BYTES + 1), prefix: "" },
			{
				name: "large-prefix",
				id: "large-prefix",
				prefix: `${"x".repeat(HEADER_SCAN_LIMIT_BYTES + 1)}\n`,
			},
		];

		for (const { name, id, prefix } of cases) {
			const file = join(tempDir, `${name}.jsonl`);
			writeSessionHeader(file, storedCwd, id, prefix);
			for (const cwdOverride of [undefined, overrideCwd]) {
				const sessionManager = SessionManager.open(file, tempDir, cwdOverride);
				expect(sessionManager.getSessionId()).toBe(id);
				expect(sessionManager.getCwd()).toBe(cwdOverride ?? storedCwd);
			}
		}
	});

	// Fix A1: when the discovery scan limit is exceeded, the full-load fallback
	// must not repair the transcript during open — the newline repair stays
	// deferred like every other open path.
	it("defers the newline repair when the discovery scan limit is exceeded (open leaves bytes untouched)", () => {
		const file = join(tempDir, "scan-limit-repair.jsonl");
		// A single valid header line longer than the discovery scan limit forces
		// the full-load fallback path (all lines stay strictly parseable).
		const header = {
			type: "session",
			version: 3,
			id: "a".repeat(HEADER_SCAN_LIMIT_BYTES + 1),
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: tempDir,
		};
		const body = `${JSON.stringify(header)}\n${JSON.stringify({
			type: "message",
			id: "aa110001",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: "hi", timestamp: 1 },
		})}`;
		writeFileSync(file, body);

		const sm = SessionManager.open(file, tempDir);
		// Open must not repair the missing trailing newline: bytes stay identical.
		expect(readFileSync(file, "utf8")).toBe(body);
		expect(sm.hasDeferredStartupRepairs()).toBe(true);
		sm.setSessionOwnershipGuarded(true); // FAULT-INJECTION: guarded ownership for the direct-manager repair path (A2 classification)
		sm.applyDeferredStartupRepairs();
		expect(readFileSync(file, "utf8")).toBe(`${body}\n`);
		expect(sm.hasDeferredStartupRepairs()).toBe(false);
		expect(() => parseSessionTranscriptStrict(readFileSync(file, "utf8"))).not.toThrow();
	});

	// Fix A2: a pending newline repair folded into the first append after a
	// migration rewrite must not produce a blank line the strict parser refuses.
	it("folds a pending newline repair into the append without creating a blank line", () => {
		const file = join(tempDir, "fold-blank-line.jsonl");
		const legacy = `${JSON.stringify({
			type: "session",
			id: "fold-legacy",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: tempDir,
		})}\n${JSON.stringify({
			type: "message",
			id: "aa110002",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: "legacy", timestamp: 1 },
		})}`;
		writeFileSync(file, legacy);

		const sm = SessionManager.open(file, tempDir);
		expect(sm.hasDeferredStartupRepairs()).toBe(true);
		sm.setSessionOwnershipGuarded(true); // FAULT-INJECTION: guarded ownership for the direct-manager repair path (A2 classification)
		// Append without applyDeferredStartupRepairs: the migration rewrite runs
		// first and already includes the appended entry, so nothing else may be
		// appended — no blank line, no duplicate id.
		sm.appendMessage(userMsg("next"));
		const raw = readFileSync(file, "utf8");
		expect(raw).not.toContain("\n\n");
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
		expect(raw.endsWith("\n")).toBe(true);
	});

	// Fix A2 (pure newline fold): without a migration, a pending newline repair
	// is folded into the first append chunk so the previously unterminated last
	// line gets closed instead of glued to the new entry.
	it("folds a pure newline repair into the append without a migration rewrite", () => {
		const file = join(tempDir, "fold-newline-only.jsonl");
		const body = `${JSON.stringify({
			type: "session",
			version: 3,
			id: "fold-newline",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: tempDir,
		})}\n${JSON.stringify({
			type: "message",
			id: "aa110003",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: "first", timestamp: 1 },
		})}`;
		writeFileSync(file, body);

		const sm = SessionManager.open(file, tempDir);
		expect(sm.hasDeferredStartupRepairs()).toBe(true);
		sm.setSessionOwnershipGuarded(true); // FAULT-INJECTION: guarded ownership for the direct-manager repair path (A2 classification)
		sm.appendMessage(userMsg("second"));
		const raw = readFileSync(file, "utf8");
		expect(raw.startsWith(`${body}\n`)).toBe(true);
		expect(raw).not.toContain("\n\n");
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
	});

	// Fix A2: the guarded branched publish rewrites the branched file, which
	// subsumes any pending newline repair — appending on the branched file
	// must not fold a stale newline.
	it("clears a pending newline repair when a branched session is rewritten (guarded protocol)", async () => {
		const file = join(tempDir, "branch-flags.jsonl");
		const legacyHeader = JSON.stringify({
			type: "session",
			id: "branch-legacy",
			timestamp: "2026-01-01T00:00:00.000Z",
			cwd: tempDir,
		});
		const m1 = JSON.stringify({
			type: "message",
			id: "aa110004",
			parentId: null,
			timestamp: "2026-01-01T00:00:01.000Z",
			message: { role: "user", content: "one", timestamp: 1 },
		});
		const m2 = JSON.stringify({
			type: "message",
			id: "aa110005",
			parentId: "aa110004",
			timestamp: "2026-01-01T00:00:02.000Z",
			message: { role: "user", content: "two", timestamp: 2 },
		});
		writeFileSync(file, `${legacyHeader}\n${m1}\n${m2}`); // no trailing newline

		const sm = SessionManager.open(file, tempDir);
		expect(sm.hasDeferredStartupRepairs()).toBe(true);
		// The legacy migration regenerates entry ids: branch from the ACTUAL leaf
		// id exposed by the opened manager, not the pre-migration fixture id.
		const loadedEntries = sm.getEntries();
		const leafId = loadedEntries[loadedEntries.length - 1]!.id;
		const branchedPath = await SessionManager.forkBranchedSessionGuarded(sm, leafId);
		expect(branchedPath).toBeTruthy();
		const branched = SessionManager.open(branchedPath!, tempDir);
		branched.appendMessage(userMsg("three"));
		const raw = readFileSync(branchedPath!, "utf8");
		expect(raw).not.toContain("\n\n");
		expect(() => parseSessionTranscriptStrict(raw)).not.toThrow();
		expect(raw.endsWith("\n")).toBe(true);
	});

	it("opens session files larger than Node's max string length", () => {
		const file = join(tempDir, "large.jsonl");
		writeFileSync(
			file,
			'{"type":"session","version":3,"id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n',
		);

		const fd = openSync(file, "r+");
		try {
			const newline = Buffer.from("\n");
			const stride = 16 * 1024 * 1024;
			for (let offset = stride; offset <= bufferConstants.MAX_STRING_LENGTH + stride; offset += stride) {
				writeSync(fd, newline, 0, newline.length, offset);
			}
		} finally {
			closeSync(fd);
		}

		appendFileSync(
			file,
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}\n',
		);

		const sessionManager = SessionManager.open(file, tempDir);
		expect(sessionManager.getSessionId()).toBe("abc");
		expect(sessionManager.getEntries()).toHaveLength(1);
		expect(sessionManager.buildSessionContext().messages).toEqual([{ role: "user", content: "hi", timestamp: 1 }]);
	});
});

describe("findMostRecentSession", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("returns null for empty directory", () => {
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns null for non-existent directory", () => {
		expect(findMostRecentSession(join(tempDir, "nonexistent"))).toBeNull();
	});

	it("ignores non-jsonl files", () => {
		writeFileSync(join(tempDir, "file.txt"), "hello");
		writeFileSync(join(tempDir, "file.json"), "{}");
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("ignores jsonl files without valid session header", () => {
		writeFileSync(join(tempDir, "invalid.jsonl"), '{"type":"message"}\n');
		expect(findMostRecentSession(tempDir)).toBeNull();
	});

	it("returns single valid session file", () => {
		const file = join(tempDir, "session.jsonl");
		writeFileSync(file, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		expect(findMostRecentSession(tempDir)).toBe(file);
	});

	it("returns most recently modified session", async () => {
		const file1 = join(tempDir, "older.jsonl");
		const file2 = join(tempDir, "newer.jsonl");

		writeFileSync(file1, '{"type":"session","id":"old","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');
		// Small delay to ensure different mtime
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(file2, '{"type":"session","id":"new","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(file2);
	});

	it("skips invalid files and returns valid one", async () => {
		const invalid = join(tempDir, "invalid.jsonl");
		const valid = join(tempDir, "valid.jsonl");

		writeFileSync(invalid, '{"type":"not-session"}\n');
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("skips oversized corrupt files and returns a valid session", () => {
		const invalid = join(tempDir, "oversized.jsonl");
		const valid = join(tempDir, "valid.jsonl");
		writeFileSync(invalid, "x".repeat(HEADER_SCAN_LIMIT_BYTES + 1));
		writeFileSync(valid, '{"type":"session","id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n');

		expect(findMostRecentSession(tempDir)).toBe(valid);
	});

	it("filters most recent session by cwd", async () => {
		const projectA = join(tempDir, "project-a");
		const projectB = join(tempDir, "project-b");
		const fileA = join(tempDir, "a.jsonl");
		const fileB = join(tempDir, "b.jsonl");

		writeFileSync(
			fileA,
			`${JSON.stringify({ type: "session", id: "a", timestamp: "2025-01-01T00:00:00Z", cwd: projectA })}\n`,
		);
		await new Promise((r) => setTimeout(r, 10));
		writeFileSync(
			fileB,
			`${JSON.stringify({ type: "session", id: "b", timestamp: "2025-01-01T00:00:00Z", cwd: projectB })}\n`,
		);

		expect(findMostRecentSession(tempDir, projectA)).toBe(fileA);
		expect(findMostRecentSession(tempDir, projectB)).toBe(fileB);
	});
});

describe("SessionManager custom flat session directory", () => {
	let tempDir: string;
	let projectA: string;
	let projectB: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		projectA = join(tempDir, "project-a");
		projectB = join(tempDir, "project-b");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function createPersistedSession(cwd: string, label: string): string {
		const session = SessionManager.create(cwd, tempDir);
		session.appendMessage({ role: "user", content: label, timestamp: Date.now() });
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `reply to ${label}` }],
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
			timestamp: Date.now(),
		});
		const sessionFile = session.getSessionFile();
		if (!sessionFile) {
			throw new Error("Expected persisted session file");
		}
		return sessionFile;
	}

	it("scopes current-folder APIs by cwd while listing all flat sessions", async () => {
		const sessionA = createPersistedSession(projectA, "from A");
		await new Promise((r) => setTimeout(r, 10));
		const sessionB = createPersistedSession(projectB, "from B");

		const currentA = await SessionManager.list(projectA, tempDir);
		expect(currentA.map((session) => session.path)).toEqual([sessionA]);

		const all = await SessionManager.listAll(tempDir);
		expect(new Set(all.map((session) => session.path))).toEqual(new Set([sessionA, sessionB]));

		const continuedA = SessionManager.continueRecent(projectA, tempDir);
		expect(continuedA.getSessionFile()).toBe(sessionA);
	});

	it("rejects a cancelled session listing", async () => {
		createPersistedSession(projectA, "from A");
		createPersistedSession(projectB, "from B");
		const controller = new AbortController();
		const listing = SessionManager.listAll(
			tempDir,
			(_loaded, _total, partialSessions) => {
				if (partialSessions) controller.abort();
			},
			controller.signal,
		);

		await expect(listing).rejects.toMatchObject({ name: "AbortError" });
		await expect(SessionManager.listAll(undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("SessionManager.setSessionFile with corrupted files", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `session-test-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("defers empty-file initialization: open keeps bytes, first append writes the header", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm = SessionManager.open(emptyFile, tempDir);

		// Opening must not mutate transcript bytes (deferred until owner/guard setup).
		expect(sm.getSessionId()).toBeTruthy();
		expect(sm.getHeader()).toBeTruthy();
		expect(sm.getHeader()?.type).toBe("session");
		expect(readFileSync(emptyFile, "utf-8")).toBe("");

		sm.setSessionOwnershipGuarded(true); // FAULT-INJECTION: guarded ownership for the direct-manager repair path (A2 classification)
		// The first conversation append flushes the deferred header rewrite.
		sm.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		const content = readFileSync(emptyFile, "utf-8");
		const lines = content.trim().split("\n").filter(Boolean);
		expect(lines.length).toBe(2);
		const header = JSON.parse(lines[0]);
		expect(header.type).toBe("session");
		expect(header.id).toBe(sm.getSessionId());
		expect(JSON.parse(lines[1]).type).toBe("message");
	});

	it("throws and preserves non-empty file without valid header", () => {
		const noHeaderFile = join(tempDir, "no-header.jsonl");
		const originalContent =
			'{"type":"message","id":"abc","parentId":"orphaned","timestamp":"2025-01-01T00:00:00Z","message":{"role":"assistant","content":"test"}}\n';
		writeFileSync(noHeaderFile, originalContent);

		expect(() => SessionManager.open(noHeaderFile, tempDir)).toThrow(
			`Session file is not a valid ${APP_NAME} session: ${noHeaderFile}`,
		);
		expect(readFileSync(noHeaderFile, "utf-8")).toBe(originalContent);
	});

	it("throws and preserves non-session JSONL files", () => {
		const nonSessionFile = join(tempDir, "not-a-session.log");
		const originalContent = '{"type":"event","data":"not a session"}\n';
		writeFileSync(nonSessionFile, originalContent);

		expect(() => SessionManager.open(nonSessionFile, tempDir)).toThrow(
			`Session file is not a valid ${APP_NAME} session: ${nonSessionFile}`,
		);
		expect(readFileSync(nonSessionFile, "utf-8")).toBe(originalContent);
	});

	it("preserves explicit session file path when recovering from corrupted file", () => {
		const explicitPath = join(tempDir, "my-session.jsonl");
		writeFileSync(explicitPath, "");

		const sm = SessionManager.open(explicitPath, tempDir);

		// The session file path should be preserved
		expect(sm.getSessionFile()).toBe(explicitPath);
	});

	it("subsequent loads see the same session once the deferred header was flushed", () => {
		const emptyFile = join(tempDir, "empty.jsonl");
		writeFileSync(emptyFile, "");

		const sm1 = SessionManager.open(emptyFile, tempDir);
		const sessionId = sm1.getSessionId();
		sm1.setSessionOwnershipGuarded(true); // FAULT-INJECTION: guarded ownership for the direct-manager repair path (A2 classification)
		sm1.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });

		const sm2 = SessionManager.open(emptyFile, tempDir);
		expect(sm2.getSessionId()).toBe(sessionId);
		expect(sm2.getHeader()?.type).toBe("session");
	});
});

describe("SessionManager session file creation", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-session-persist-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("does not create a file for a session with only setup entries", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendModelChange("anthropic", "claude-sonnet-4-6");
		session.appendThinkingLevelChange("off");

		expect(existsSync(session.getSessionFile()!)).toBe(false);
	});

	// #10000: the first prompt must survive a first turn that never produces an assistant message
	it("creates the file when the first user message is appended", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendModelChange("anthropic", "claude-sonnet-4-6");
		session.appendMessage(userMsg("first question"));

		const file = session.getSessionFile()!;
		expect(readSessionFileRoles(file)).toEqual(["session", "model_change", "user"]);
		expect(SessionManager.open(file, tempDir).buildSessionContext().messages).toHaveLength(1);
	});

	it("appends later entries to the file without rewriting earlier ones", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("first question"));
		session.appendCustomEntry("preset-state", { name: "plan" });
		session.appendMessage(assistantMsg("first answer"));

		expect(readSessionFileRoles(session.getSessionFile()!)).toEqual(["session", "user", "custom", "assistant"]);
	});

	// #10166, #10661, #11460: a failed write must not leave later entries pointing to a missing parent
	it("does not keep an entry in memory when writing it fails", () => {
		const session = SessionManager.create(tempDir, tempDir);
		const firstId = session.appendMessage(userMsg("first question"));
		const file = session.getSessionFile()!;

		chmodSync(file, 0o444);
		expect(() => session.appendMessage(assistantMsg("lost answer"))).toThrow();
		expect(session.getLeafId()).toBe(firstId);
		expect(session.getEntries().map((entry) => entry.id)).toEqual([firstId]);

		chmodSync(file, 0o644);
		// V5-1: the failed write latches write-failed state — retry refuses
		// typed (disk untouched) until a strict resync adopts the revision.
		expect(() => session.appendMessage(assistantMsg("second answer"))).toThrow(
			expect.objectContaining({ code: "rewriteRequiresOwnership" }),
		);
		expect(session.getLeafId()).toBe(firstId);
		session.resyncAfterGuardReacquired();
		const secondId = session.appendMessage(assistantMsg("second answer"));
		expect(session.getEntry(secondId)?.parentId).toBe(firstId);

		const reopened = SessionManager.open(file, tempDir);
		expect(reopened.getBranch().map((entry) => entry.id)).toEqual([firstId, secondId]);
	});

	it.skipIf(process.platform === "win32")("does not keep an entry in memory when creating the file fails", () => {
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir);
		const session = SessionManager.create(tempDir, sessionDir);
		const modelChangeId = session.appendModelChange("anthropic", "claude-sonnet-4-6");

		chmodSync(sessionDir, 0o555);
		try {
			expect(() => session.appendMessage(userMsg("first question"))).toThrow();
		} finally {
			chmodSync(sessionDir, 0o755);
		}
		expect(session.getLeafId()).toBe(modelChangeId);
		expect(session.getEntries().map((entry) => entry.id)).toEqual([modelChangeId]);

		session.appendMessage(userMsg("second question"));
		expect(readSessionFileRoles(session.getSessionFile()!)).toEqual(["session", "model_change", "user"]);
	});
});

describe("SessionManager listing abort", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "session-list-abort-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	// #11956
	it("does not crash when aborted after a file that is not a session was skipped", async () => {
		// Larger than one 64 KB stream chunk, so the file is still being read when the listing skips it.
		writeFileSync(join(tempDir, "other.jsonl"), `{"type":"other"}\n${"x".repeat(1024 * 1024)}\n`);
		const controller = new AbortController();
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			expect(await SessionManager.listAll(tempDir, undefined, controller.signal)).toEqual([]);
			// The session picker aborts its loads when it closes, after files were skipped.
			controller.abort();
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			process.off("uncaughtException", onUncaught);
		}
		expect(uncaught).toEqual([]);
	});
});
