import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness } from "./harness.ts";

/**
 * P1 step-5 spike (c) + fallback-branch contract (SPEC-2026-12-15).
 *
 * The "propagate token through Agent run" spike gate cannot pass in this
 * implementation because the pending-initialization transaction it would
 * carry a token for was not built (the Windows guard-transition primitive
 * itself was proven feasible at OS level, see EP receipt). Per spec, the
 * fallback acceptance branch is selected wholesale: no caller-visible
 * transaction token, no dedupe-by-token claim, no retryPendingInitialization
 * caller API. This test locks the observable fallback surface: a persist
 * refusal during a real prompt run surfaces through the baseline error
 * channels with no token-bearing field, and the refused entry is not
 * persisted (no silent duplicate on the next prompt either).
 */
describe("P1 fallback branch: persist refusal during a run carries no transaction token", () => {
	it("prompt with message_end persistence refused surfaces a baseline-shaped error without token fields", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-p1-fallback-"));
		const persistedManager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({ sessionManager: persistedManager });
		try {
			const events: AgentSessionEvent[] = [];
			harness.session.subscribe((event) => events.push(event));

			// FAULT-INJECTION gate: allow prompt-admission + setup appends +
			// the user-message persist, refuse from the assistant persist at
			// message_end onward. (Counting, because _persist checks the gate
			// after the entry is already pushed in RAM.)
			let gateCalls = 0;
			let refusals = 0;
			harness.sessionManager.setWriteGate(() => {
				gateCalls++;
				if (gateCalls <= 4) return undefined;
				refusals++;
				return "spike-injected persist refusal";
			});

			let promptError: unknown;
			try {
				await harness.session.prompt("hello fallback spike");
				await harness.session.agent.waitForIdle();
			} catch (error) {
				promptError = error;
			} finally {
				harness.sessionManager.setWriteGate(undefined);
			}

			const errorLike = [
				...(promptError !== undefined ? [promptError] : []),
				...events
					.filter((e) => e.type === "agent_end")
					.flatMap((e) => e.messages.filter((m) => m.role === "assistant")),
			];
			const serialized = JSON.stringify(errorLike, (_key, value) =>
				value instanceof Error ? { name: value.name, message: value.message } : value,
			);
			// The gate really refused the assistant persistence, and the refusal
			// surfaced observably (thrown error or agent_end error surface)
			// through baseline channels.
			expect(refusals).toBeGreaterThan(0);
			const errorSurface = `${promptError instanceof Error ? `${promptError.name}: ${promptError.message}` : String(promptError ?? "")} ${serialized}`;
			expect(errorLike.length).toBeGreaterThan(0);
			expect(/spike-injected persist refusal|SessionWriteGatedError|session data lock/.test(errorSurface)).toBe(
				true,
			);
			// Fallback branch: no caller token/delivery dedupe channel exists.
			expect(serialized).not.toMatch(/transactionToken|pendingToken|retryPendingInitialization/i);
			// The user entry persisted; the refused assistant entry did not.
			const entries = harness.sessionManager.getEntries();
			expect(entries.some((e) => e.type === "message" && e.message.role === "user")).toBe(true);
			expect(entries.filter((e) => e.type === "message" && e.message.role === "assistant")).toHaveLength(0);

			// Next prompt (gate cleared) succeeds exactly once: the refused
			// assistant is not duplicated into the transcript afterwards.
			await harness.session.prompt("second hello after refusal");
			await harness.session.agent.waitForIdle();
			const afterEntries = harness.sessionManager.getEntries();
			expect(afterEntries.filter((e) => e.type === "message" && e.message.role === "user")).toHaveLength(2);
			expect(afterEntries.filter((e) => e.type === "message" && e.message.role === "assistant")).toHaveLength(1);

			// Disk proof (persisted harness): the JSONL transcript itself holds
			// exactly the two user entries and one assistant entry, and a fresh
			// manager reopening it sees the same ids.
			const sessionFile = persistedManager.getSessionFile()!;
			const diskEntries = readFileSync(sessionFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { type: string; id?: string; message?: { role?: string } })
				.filter((e) => e.type === "message");
			expect(diskEntries.filter((e) => e.message?.role === "user")).toHaveLength(2);
			expect(diskEntries.filter((e) => e.message?.role === "assistant")).toHaveLength(1);
			const reopened = SessionManager.open(sessionFile);
			expect(reopened.getEntries().map((e) => e.id)).toEqual(afterEntries.map((e) => e.id));
		} finally {
			harness.cleanup();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
