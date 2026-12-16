import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { parseSessionTranscriptStrict, SessionManager } from "../src/core/session-manager.ts";

describe("createAgentSession session manager defaults", () => {
	let tempDir: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-sdk-session-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		cwd = join(tempDir, "project");
		agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("uses agentDir for the default persisted session path", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
		});

		const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
		const expectedSessionDir = join(agentDir, "sessions", safePath);
		const sessionDir = session.sessionManager.getSessionDir();
		const sessionFile = session.sessionManager.getSessionFile();

		expect(sessionDir).toBe(expectedSessionDir);
		// Windows joins with backslashes; compare against the platform separator.
		expect(sessionFile?.startsWith(`${expectedSessionDir}${sep}`)).toBe(true);

		session.dispose();
	});

	it("keeps an explicit sessionManager override", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			sessionManager,
		});

		expect(session.sessionManager).toBe(sessionManager);
		expect(session.sessionManager.isPersisted()).toBe(false);

		session.dispose();
	});

	it("derives cwd from an explicit sessionManager when cwd is omitted", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const sessionCwd = join(tempDir, "session-project");
		mkdirSync(sessionCwd, { recursive: true });
		const sessionManager = SessionManager.inMemory(sessionCwd);
		const { session } = await createAgentSession({
			agentDir,
			model: model!,
			sessionManager,
		});

		expect(session.sessionManager).toBe(sessionManager);
		// buildSystemPrompt normalizes cwd backslashes to forward slashes.
		expect(session.systemPrompt).toContain(`<cwd>\n${sessionCwd.replace(/\\/g, "/")}\n</cwd>`);

		if (process.platform === "win32") {
			// Git Bash's pwd prints POSIX-style paths that Node's realpathSync
			// cannot lstat directly; the pwd check is a POSIX-shell integration.
			session.dispose();
			return;
		}
		const bashTool = session.agent.state.tools.find((tool) => tool.name === "bash");
		expect(bashTool).toBeTruthy();
		const result = await bashTool!.execute("test", { command: "pwd" });
		const output = result.content
			.filter((item): item is { type: "text"; text: string } => item.type === "text")
			.map((item) => item.text)
			.join("");

		expect(realpathSync(output.trim())).toBe(realpathSync(sessionCwd));

		session.dispose();
	});

	it("C5 startup metadata buffers instead of throwing on pending migration+newline, then replays in order after guard", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();
		// Legacy v1 transcript: no ids, no thinking entry, NO trailing newline
		// -> migration rewrite + newline repair both pending at open.
		const sessionFile = join(tempDir, "legacy.jsonl");
		const legacyLines = [
			JSON.stringify({ type: "session", id: "c5legacy", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "hello", timestamp: 1 },
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "hi" }],
					timestamp: 2,
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-6",
					stopReason: "stop",
				},
			}),
		];
		writeFileSync(sessionFile, legacyLines.join("\n")); // no trailing newline
		const sessionManager = SessionManager.open(sessionFile, agentDir);
		expect(sessionManager.getDeferredRepairKinds()).toMatchObject({ migrationRewrite: true, trailingNewline: true });

		// Non-strict create must not throw: thinking metadata buffers in order.
		const { session } = await createAgentSession({ cwd, agentDir, model: model!, sessionManager });
		try {
			expect(sessionManager.hasBufferedStartupMetadata()).toBe(true);
			const buffered = sessionManager.getEntries().filter((e) => e.type === "thinking_level_change");
			expect(buffered).toHaveLength(1);
			// Snapshot the full buffer-time chain (ids + parentIds) pre-bind:
			// disk after replay must reproduce it verbatim, not a re-chained copy.
			const chainBefore = sessionManager
				.getEntries()
				.map((e) => ({ id: e.id, parentId: e.parentId ?? null, type: e.type }));
			const userEntry = chainBefore.find((e) => e.type === "message")!;
			const assistantBefore = chainBefore.find((e) => e.type === "message" && e.id !== userEntry.id)!;
			expect(assistantBefore.parentId).toBe(userEntry.id);

			// Guard acquisition at bind publishes repairs and lands the buffer.
			await session.bindExtensions({});
			expect(sessionManager.hasBufferedStartupMetadata()).toBe(false);

			const reopened = SessionManager.open(sessionFile, agentDir);
			const entries = reopened.getEntries();
			expect(entries.filter((e) => e.type === "thinking_level_change")).toHaveLength(1);
			const thinking = entries.find((e) => e.type === "thinking_level_change")!;
			// Order fixed at buffer time: [user, assistant, thinking] chain —
			// thinking's parent is exactly the migrated assistant entry.
			const assistant = entries.find((e) => e.type === "message" && e.message.role === "assistant")!;
			expect(thinking.parentId).toBe(assistant.id);
			expect(reopened.getLeafId()).toBe(thinking.id);
			expect(entries.map((e) => e.type)).toEqual(["message", "message", "thinking_level_change"]);
			for (const entry of entries) {
				if (entry.parentId) expect(reopened.getEntry(entry.parentId)).toBeDefined();
			}
			// Buffer-time chain survives on disk verbatim (no re-chaining):
			const diskEntries = parseSessionTranscriptStrict(readFileSync(sessionFile, "utf8")).entries;
			const diskThinking = diskEntries.find((e) => e.type === "thinking_level_change")!;
			expect(diskThinking.id).toBe(thinking.id);
			expect(diskThinking.parentId).toBe(assistant.id);
			expect(diskEntries.map((e) => ({ id: e.id, parentId: e.parentId ?? null, type: e.type }))).toEqual(
				chainBefore,
			);
			expect(() => parseSessionTranscriptStrict(readFileSync(sessionFile, "utf8"))).not.toThrow();
		} finally {
			await (session as unknown as { _sessionAccessGuard?: { release: () => Promise<void> } })._sessionAccessGuard
				?.release()
				.catch(() => undefined);
			session.dispose();
		}
	});

	it("exposes current session state to the built-in bash tool", async () => {
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			thinkingLevel: "high",
		});
		expect(session.sessionFile).toBeTruthy();
		expect(session.systemPrompt).toContain(
			"You can inspect PI_* environment variables for current model and session details.",
		);

		const bashTool = session.agent.state.tools.find((tool) => tool.name === "bash");
		expect(bashTool).toBeTruthy();
		const result = await bashTool!.execute("test", {
			command: `printf '%s\\n' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_PROVIDER" "$PI_MODEL" "$PI_REASONING_LEVEL"`,
		});
		const output = result.content
			.filter((item): item is { type: "text"; text: string } => item.type === "text")
			.map((item) => item.text)
			.join("");

		expect(output.trim().split("\n")).toEqual([
			session.sessionId,
			session.sessionFile,
			model!.provider,
			model!.id,
			session.thinkingLevel,
		]);

		session.dispose();
	});
});
