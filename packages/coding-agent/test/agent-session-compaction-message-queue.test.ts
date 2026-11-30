import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { sleep } from "../src/utils/sleep.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

type GatedStreamCall = {
	/** Resolve before the stream completes; holds the provider call open while set. */
	gate?: Promise<void>;
	text?: string;
	stopReason?: "stop" | "error";
	errorMessage?: string;
};

function createGate(): { gate: Promise<void>; release: () => void } {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { gate, release };
}

function makeStreamFunction(handlers: GatedStreamCall[]) {
	return (model: Model<any>) => {
		const handler = handlers.shift() ?? {};
		const stream = createAssistantMessageEventStream();
		void Promise.resolve().then(async () => {
			if (handler.gate) await handler.gate;
			const usage = {
				input: 10,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			const stopReason = handler.stopReason ?? "stop";
			stream.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage(handler.text ?? "ok"),
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage,
					stopReason,
					...(handler.errorMessage ? { errorMessage: handler.errorMessage } : {}),
				},
			});
		});
		return stream;
	};
}

async function waitFor(condition: () => boolean, label = "condition", timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${label}`);
		await sleep(5);
	}
}

function waitForEvent(events: AgentSessionEvent[], type: AgentSessionEvent["type"]): Promise<void> {
	return waitFor(() => events.some((event) => event.type === type), type);
}

describe("AgentSession deferred compaction message queue", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let settingsManager: SettingsManager;
	let authStorage: AuthStorage;
	let tempDir: string;

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-compaction-message-queue-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });

		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			streamFn: streamSimple,
			initialState: {
				model,
				systemPrompt: "Test",
				tools: [],
			},
		});

		sessionManager = SessionManager.inMemory();
		settingsManager = SettingsManager.create(tempDir, tempDir);
		authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
	});

	afterEach(() => {
		session.dispose();
		vi.restoreAllMocks();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	function seedCompactableTranscript(): void {
		settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const model = session.model!;
		const now = Date.now();
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "message to compact" }],
			timestamp: now - 1000,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "assistant response to compact" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: now - 500,
		});
	}

	function projectionTexts(): string[] {
		return sessionManager.buildSessionProjection().messages.map((message) => {
			const content = (message as { content?: unknown }).content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			return content
				.filter((block: { type?: string }) => block.type === "text")
				.map((block: { text?: string }) => block.text ?? "")
				.join("\n");
		});
	}

	it("holds an extension sendUserMessage during manual compaction and admits it exactly once after success", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		expect(session.isCompacting).toBe(true);
		expect(session.isIdle).toBe(false);

		// Extension result arriving mid-compaction: no throw, no transcript append, no run.
		await expect(session.sendUserMessage("extension result")).resolves.toBeUndefined();
		expect(session.deferredCompactionEntryCount).toBe(1);
		expect(session.hasDeferredCompactionTriggerWork).toBe(true);
		expect(session.isStreaming).toBe(false);
		expect(projectionTexts().join("\n")).not.toContain("extension result");

		compaction.release();
		const result = await compactPromise;
		expect(result.summary.length).toBeGreaterThan(0);
		await session.waitForIdle();

		// Admitted once, after the compaction entry, on the compacted projection.
		const branch = sessionManager.getBranch();
		const compactionIndex = branch.findIndex((entry) => entry.type === "compaction");
		expect(compactionIndex).toBeGreaterThan(-1);
		const extensionEntryIndexes = branch
			.map((entry, index) => (JSON.stringify(entry).includes("extension result") ? index : -1))
			.filter((index) => index >= 0);
		expect(extensionEntryIndexes).toHaveLength(1);
		expect(extensionEntryIndexes[0]).toBeGreaterThan(compactionIndex);
		const texts = projectionTexts();
		expect(texts.filter((text) => text.includes("extension result"))).toHaveLength(1);
		// Exactly one run, started after compaction_end.
		const agentStarts = events.filter((event) => event.type === "agent_start");
		expect(agentStarts).toHaveLength(1);
		const compactionEndIndex = events.findIndex((event) => event.type === "compaction_end");
		const firstStartIndex = events.findIndex((event) => event.type === "agent_start");
		expect(firstStartIndex).toBeGreaterThan(compactionEndIndex);
		expect(session.isIdle).toBe(true);
		expect(session.deferredCompactionEntryCount).toBe(0);
	});

	it("does not start a competing run when a triggerTurn custom message arrives during manual compaction", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");

		await expect(
			session.sendCustomMessage(
				{ customType: "worker-result", content: [{ type: "text", text: "worker done" }], display: true },
				{ triggerTurn: true },
			),
		).resolves.toBeUndefined();
		// No racing run beside the summarizer.
		expect(session.isStreaming).toBe(false);
		expect(session.deferredCompactionEntryCount).toBe(1);

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		const agentStarts = events.filter((event) => event.type === "agent_start");
		expect(agentStarts).toHaveLength(1);
		const compactionEndIndex = events.findIndex((event) => event.type === "compaction_end");
		expect(events.findIndex((event) => event.type === "agent_start")).toBeGreaterThan(compactionEndIndex);
		// The custom message run happened exactly once and after the compaction entry.
		const branchTypes = sessionManager.getBranch().map((entry) => entry.type);
		expect(branchTypes[branchTypes.length - 1]).toBe("message");
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.isIdle).toBe(true);
	});

	it("admits queued triggerTurn:false custom messages after cancellation without creating a compaction entry", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");

		await session.sendCustomMessage(
			{ customType: "context-note", content: [{ type: "text", text: "kept note" }], display: false },
			{ triggerTurn: false },
		);
		expect(session.deferredCompactionEntryCount).toBe(1);

		session.abortCompaction();
		compaction.release();
		await expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await session.waitForIdle();

		// Surviving projection: no compaction entry, note appended exactly once, no run started.
		expect(sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
		const texts = projectionTexts();
		expect(texts.filter((text) => text.includes("kept note"))).toHaveLength(1);
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(0);
		expect(session.isIdle).toBe(true);
	});

	it("reports a deterministic drain admission failure once and does not wedge pending state", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");

		await session.sendUserMessage("doomed extension result");
		// Remove the model while compaction holds: drain-time preflight fails deterministically.
		(session.agent.state as { model: Model<any> | undefined }).model = undefined;

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		const errors = events.filter((event) => event.type === "compaction_queue_error");
		expect(errors).toHaveLength(1);
		expect((errors[0] as { error: string }).error).toContain("Failed to deliver a message queued during compaction");
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.isIdle).toBe(true);
	});

	it("delivers an unmoded extension sendUserMessage as followUp into the run that survived auto compaction", async () => {
		seedCompactableTranscript();
		const mainGate = createGate();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: mainGate.gate, text: "first answer" },
			{ gate: compaction.gate, text: "compacted" },
		]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		const startRunSpy = vi.spyOn(
			session as unknown as { _startRun: (trigger: unknown, onStarted?: () => void) => Promise<void> },
			"_startRun",
		);

		const runPromise = session.prompt("start work");
		await waitFor(() => session.isStreaming, "run active");

		// Simulate the between-turn auto compaction the post-run loop performs.
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("threshold", true);
		await waitFor(() => session.isCompacting, "compaction active");

		// Unmoded extension message: previously threw "Agent is already processing...".
		await expect(session.sendUserMessage("extension result")).resolves.toBeUndefined();
		await expect(session.sendUserMessage("explicit steer", { deliverAs: "steer" })).resolves.toBeUndefined();
		expect(session.deferredCompactionEntryCount).toBe(2);

		compaction.release();
		await autoPromise;
		// Both entries are admitted FIFO into the surviving run before its retry continuation.
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.agent.hasQueuedMessages()).toBe(true);
		expect(session.isStreaming).toBe(true);

		mainGate.release();
		await runPromise;
		await session.waitForIdle();

		expect(startRunSpy).toHaveBeenCalledTimes(1);
		const agentEnds = events.filter((event) => event.type === "agent_end");
		expect(agentEnds.length).toBeGreaterThan(0);
		const flattened = JSON.stringify(agentEnds);
		expect(flattened.match(/extension result/g)?.length).toBe(1);
		expect(flattened.match(/explicit steer/g)?.length).toBe(1);
		expect(session.isIdle).toBe(true);
	});

	it("keeps nextTurn semantics: not queued as trigger work, applied before the next continuation is delivered", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		const agentPromptSpy = vi.spyOn(session.agent, "prompt");

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");

		await session.sendCustomMessage(
			{ customType: "aside", content: [{ type: "text", text: "next-turn aside" }], display: false },
			{ deliverAs: "nextTurn" },
		);
		await session.sendCustomMessage(
			{ customType: "no-trigger", content: [{ type: "text", text: "no trigger custom" }], display: false },
			{ triggerTurn: false },
		);
		// nextTurn keeps its own queue; the no-trigger custom sits in the deferred queue
		// but neither counts as turn-trigger work.
		expect(session.deferredCompactionEntryCount).toBe(1);
		expect(session.hasDeferredCompactionTriggerWork).toBe(false);

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		// The queued no-trigger custom is appended once without starting a run on its own.
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(0);
		expect(projectionTexts().filter((text) => text.includes("no trigger custom"))).toHaveLength(1);
		// The nextTurn aside stays pending and is applied at the next run start, included
		// in the same request that delivers the continuation.
		await session.prompt("next question");
		await session.waitForIdle();
		const promptCalls = agentPromptSpy.mock.calls as unknown as Array<[Array<{ role: string; content: unknown }>]>;
		const startingMessages = promptCalls.at(-1)?.[0] ?? [];
		expect(JSON.stringify(startingMessages)).toContain("next-turn aside");
		expect(session.isIdle).toBe(true);
	});

	it("reports participant transfer errors once, keeps draining extension items, and releases the barrier", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate }]);

		const transferQueuedPrompts = vi.fn(() => {
			throw new Error("transfer boom");
		});
		session.registerCompactionQueueParticipant({ transferQueuedPrompts });

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("extension item");
		expect(session.hasDeferredCompactionTriggerWork).toBe(true);

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		expect(transferQueuedPrompts).toHaveBeenCalledTimes(1);
		const errors = events.filter((event) => event.type === "compaction_queue_error");
		expect(errors).toHaveLength(1);
		expect((errors[0] as { error: string }).error).toContain("transfer boom");
		expect(projectionTexts().filter((text) => text.includes("extension item"))).toHaveLength(1);
		expect(session.isIdle).toBe(true);
	});

	it("does not call a detached participant; only extension items are drained", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate }]);

		const transferQueuedPrompts = vi.fn(() => [{ text: "tui pending", mode: "steer" as const }]);
		const participant = { transferQueuedPrompts };
		session.registerCompactionQueueParticipant(participant);
		session.unregisterCompactionQueueParticipant(participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("extension item");

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		expect(transferQueuedPrompts).not.toHaveBeenCalled();
		expect(events.some((event) => event.type === "compaction_queue_error")).toBe(false);
		expect(projectionTexts().filter((text) => text.includes("extension item"))).toHaveLength(1);
		expect(projectionTexts().join("\n")).not.toContain("tui pending");
		expect(session.isIdle).toBe(true);
	});

	it("processes the full TUI handoff batch before deferred extension messages", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate }]);

		const transferredOrder: string[] = [];
		const admittedOrder: string[] = [];
		const participant = {
			transferQueuedPrompts: () => {
				transferredOrder.push("tui-1", "tui-2");
				return [
					{ text: "tui-1", mode: "followUp" as const },
					{ text: "tui-2", mode: "followUp" as const },
				];
			},
		};
		session.registerCompactionQueueParticipant(participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => {
			events.push(event);
			if (event.type === "message_start") {
				const message = (event as { message: { role: string; content: unknown } }).message;
				if (message.role === "user") admittedOrder.push(JSON.stringify(message.content));
			}
		});

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("extension item");

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		// Handoff transfer happened synchronously at the terminal event, before admission.
		expect(transferredOrder).toEqual(["tui-1", "tui-2"]);
		const texts = projectionTexts();
		expect(texts.filter((text) => text.includes("tui-1"))).toHaveLength(1);
		expect(texts.filter((text) => text.includes("tui-2"))).toHaveLength(1);
		expect(texts.filter((text) => text.includes("extension item"))).toHaveLength(1);
		expect(texts.indexOf("tui-1")).toBeLessThan(texts.indexOf("extension item"));
		// One session-level run owns both batches; the low-level Agent emits one start for
		// the TUI cycle and another for the extension continuation within that run.
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(2);
		expect(session.isIdle).toBe(true);
	});

	it("admits a turn-triggering extension message queued during manual cancellation", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("result after cancel");

		session.abortCompaction();
		compaction.release();
		await expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await session.waitForIdle();

		// Surviving projection: no compaction entry, message admitted once, one run started
		// after the terminal event.
		const branch = sessionManager.getBranch();
		expect(branch.some((entry) => entry.type === "compaction")).toBe(false);
		expect(branch.filter((entry) => JSON.stringify(entry).includes("result after cancel"))).toHaveLength(1);
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(1);
		expect(events.findIndex((event) => event.type === "agent_start")).toBeGreaterThan(
			events.findIndex((event) => event.type === "compaction_end"),
		);
		expect(session.isIdle).toBe(true);
	});

	it("delivers queued messages after provider compaction failure", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: compaction.gate, text: "partial", stopReason: "error", errorMessage: "provider exploded" },
		]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("result after failure");

		compaction.release();
		await expect(compactPromise).rejects.toThrow(/provider exploded/);
		await session.waitForIdle();

		// Compaction failed and was not persisted; the queued message is delivered once on
		// the surviving branch and its own admission did not fail.
		const branch = sessionManager.getBranch();
		expect(branch.some((entry) => entry.type === "compaction")).toBe(false);
		expect(branch.filter((entry) => JSON.stringify(entry).includes("result after failure"))).toHaveLength(1);
		expect(events.some((event) => event.type === "compaction_queue_error")).toBe(false);
		expect(session.isIdle).toBe(true);
	});

	it("starts a queued turn after auto compaction that ran while the session was idle", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		// Pre-prompt timing: auto compaction while no agent run is active.
		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("threshold", false);
		await waitFor(() => session.isCompacting, "compaction active");

		await session.sendUserMessage("queued during idle auto compaction");
		expect(session.deferredCompactionEntryCount).toBe(1);

		compaction.release();
		expect(await autoPromise).toBe(false);
		await session.waitForIdle();

		const branch = sessionManager.getBranch();
		const compactionIndex = branch.findIndex((entry) => entry.type === "compaction");
		expect(compactionIndex).toBeGreaterThan(-1);
		const entryIndexes = branch
			.map((entry, index) => (JSON.stringify(entry).includes("queued during idle auto compaction") ? index : -1))
			.filter((index) => index >= 0);
		expect(entryIndexes).toHaveLength(1);
		expect(entryIndexes[0]).toBeGreaterThan(compactionIndex);
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(1);
		expect(events.some((event) => event.type === "compaction_queue_error")).toBe(false);
		expect(session.isIdle).toBe(true);
	});

	it("keeps overflow recovery context edits and admits queued work after recovery compaction cancellation", async () => {
		seedCompactableTranscript();
		const model = session.model!;
		const now = Date.now();
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "overflow attempt" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: now - 500,
		});

		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);
		// Identity must match the persisted branch entry so recovery can append the omission.
		const overflowEntry = sessionManager.getBranch().at(-1) as unknown as {
			message: import("@earendil-works/pi-ai").AssistantMessage;
		};
		const overflowMessage = overflowEntry.message;

		const checkCompaction = (
			session as unknown as {
				_checkCompaction: (assistantMessage: import("@earendil-works/pi-ai").AssistantMessage) => Promise<boolean>;
			}
		)._checkCompaction.bind(session);
		const checkPromise = checkCompaction(overflowMessage);
		await waitFor(() => session.isCompacting, "recovery compaction active");

		await session.sendUserMessage("queued during recovery");
		session.abortCompaction();
		compaction.release();
		expect(await checkPromise).toBe(false);
		await session.waitForIdle();

		// The omission edit made before compaction stays; no compaction entry was appended;
		// the queued message was admitted once on the repaired-but-un-compacted branch.
		const branch = sessionManager.getBranch();
		expect(branch.some((entry) => entry.type === "context_edit")).toBe(true);
		expect(branch.some((entry) => entry.type === "compaction")).toBe(false);
		expect(branch.filter((entry) => JSON.stringify(entry).includes("queued during recovery"))).toHaveLength(1);
		expect(session.isIdle).toBe(true);
	});

	it("surfaces repeated drain admission failures once each and never retries them", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("first doomed message");
		await session.sendUserMessage("second doomed message");
		// Remove the model while compaction holds: every drain-time preflight fails
		// deterministically (the same _preparePrompt gate that guards auth checks).
		const seededModel = session.model!;
		(session.agent.state as { model: Model<any> | undefined }).model = undefined;

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		// Each queued item surfaces its failure exactly once and is removed from the queue.
		const errors = events.filter((event) => event.type === "compaction_queue_error");
		expect(errors).toHaveLength(2);
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.hasDeferredCompactionTriggerWork).toBe(false);
		expect(sessionManager.getBranch().some((entry) => JSON.stringify(entry).includes("doomed message"))).toBe(false);
		expect(session.isIdle).toBe(true);

		// A later terminal dispatch does not retry the failed items. A fresh tail message
		// keeps the session compactable (a trailing compaction entry would refuse compact()).
		const secondGate = createGate();
		session.agent.state.model = seededModel;
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "fresh tail" }],
			timestamp: Date.now(),
		});
		session.agent.streamFunction = makeStreamFunction([{ gate: secondGate.gate, text: "retry summary" }]);
		const secondPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		secondGate.release();
		await secondPromise;
		await session.waitForIdle();
		expect(events.filter((event) => event.type === "compaction_queue_error")).toHaveLength(2);
		expect(sessionManager.getBranch().some((entry) => JSON.stringify(entry).includes("doomed message"))).toBe(false);
	});

	it("distinguishes trigger work from nextTurn and no-trigger custom messages in pending accounting", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");

		// nextTurn alone: never enters the deferred queue, never counts as trigger work.
		expect(session.hasPendingMessages()).toBe(false);
		await session.sendCustomMessage(
			{ customType: "aside", content: [{ type: "text", text: "aside" }], display: false },
			{ deliverAs: "nextTurn" },
		);
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.hasDeferredCompactionTriggerWork).toBe(false);
		expect(session.hasPendingMessages()).toBe(false);

		// no-trigger custom: deferred but not trigger work.
		await session.sendCustomMessage(
			{ customType: "note", content: [{ type: "text", text: "note" }], display: false },
			{ triggerTurn: false },
		);
		expect(session.deferredCompactionEntryCount).toBe(1);
		expect(session.hasDeferredCompactionTriggerWork).toBe(false);
		expect(session.hasPendingMessages()).toBe(false);

		// a turn-triggering item flips the accounting so context-guard sees pending work.
		await session.sendUserMessage("trigger item");
		expect(session.deferredCompactionEntryCount).toBe(2);
		expect(session.hasDeferredCompactionTriggerWork).toBe(true);
		expect(session.hasPendingMessages()).toBe(true);

		compaction.release();
		await compactPromise;
		await session.waitForIdle();
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.hasDeferredCompactionTriggerWork).toBe(false);
	});

	it("does not duplicate admitted messages across repeated terminal compactions", async () => {
		seedCompactableTranscript();
		const firstCompaction = createGate();
		const secondCompaction = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: firstCompaction.gate, text: "first summary" },
			{ text: "in-between answer" },
			{ gate: secondCompaction.gate, text: "second summary" },
		]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const firstPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("delivered once");
		firstCompaction.release();
		await firstPromise;
		await session.waitForIdle();

		// Second terminal compaction with an empty deferred queue: dispatch runs again and
		// must not re-admit anything already delivered.
		const secondPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		secondCompaction.release();
		await secondPromise;
		await session.waitForIdle();

		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("delivered once")),
		).toHaveLength(1);
		expect(events.some((event) => event.type === "compaction_queue_error")).toBe(false);
		expect(session.isIdle).toBe(true);
	});

	it("preserves custom message details and display through the compaction queue", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		const details = { worker: "alpha", tokens: 42 };
		await session.sendCustomMessage(
			{ customType: "worker-result", content: [{ type: "text", text: "payload" }], display: true, details },
			{ triggerTurn: false },
		);
		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		const entry = sessionManager.getBranch().find((candidate) => JSON.stringify(candidate).includes("worker-result"));
		expect(entry).toBeDefined();
		const customEntry = entry as unknown as { customType?: string; display?: boolean; details?: unknown };
		expect(customEntry.customType).toBe("worker-result");
		expect(customEntry.display).toBe(true);
		expect(customEntry.details).toEqual(details);
	});

	it("preserves image attachments queued during compaction", async () => {
		seedCompactableTranscript();
		settingsManager.applyOverrides({ images: { autoResize: false } });
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		const pngBase64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
		await session.sendUserMessage([
			{ type: "text", text: "with image" },
			{ type: "image", data: pngBase64, mimeType: "image/png" },
		]);
		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		const entry = sessionManager.getBranch().find((candidate) => JSON.stringify(candidate).includes("with image"));
		expect(entry).toBeDefined();
		const messageEntry = entry as unknown as { message?: { content?: Array<{ type: string }> } };
		expect(messageEntry.message?.content?.some((block) => block.type === "image")).toBe(true);
		expect(session.isIdle).toBe(true);
	});

	it("defers triggerTurn custom messages arriving while an auto-compacted run is still streaming", async () => {
		seedCompactableTranscript();
		const mainGate = createGate();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: mainGate.gate, text: "first answer" },
			{ gate: compaction.gate, text: "compacted summary" },
		]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const runPromise = session.prompt("start work");
		await waitFor(() => session.isStreaming, "run active");

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("threshold", true);
		await waitFor(() => session.isCompacting, "compaction active");

		// While the barrier covers the streaming run, the custom message must not jump into
		// the Agent queue ahead of the TUI batch handed off at the terminal event.
		await session.sendCustomMessage(
			{ customType: "worker-result", content: [{ type: "text", text: "late worker result" }], display: true },
			{ triggerTurn: true },
		);
		await session.sendCustomMessage(
			{ customType: "worker-note", content: [{ type: "text", text: "late worker note" }], display: false },
			{ triggerTurn: false },
		);
		expect(session.deferredCompactionEntryCount).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);

		compaction.release();
		expect(await autoPromise).toBe(true);
		// Both entries are admitted to the surviving run in FIFO order; the context-only
		// custom is held in the existing pending-custom path until that run settles.
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.agent.hasQueuedMessages()).toBe(true);
		expect(session.isStreaming).toBe(true);

		mainGate.release();
		await runPromise;
		await session.waitForIdle();

		const branch = sessionManager.getBranch();
		expect(branch.filter((entry) => JSON.stringify(entry).includes("late worker result"))).toHaveLength(1);
		expect(branch.filter((entry) => JSON.stringify(entry).includes("late worker note"))).toHaveLength(1);
		expect(session.isIdle).toBe(true);
	});

	it("reports a manual terminal listener error once and still drains without a second terminal event", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const unsubscribe = session.subscribe((event) => {
			if (event.type === "compaction_end") throw new Error("listener boom");
		});
		const unsubscribeError = session.extensionRunner.onError(() => {
			throw new Error("error listener boom");
		});
		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("queued before listener boom");

		compaction.release();
		// A listener error is reported but cannot turn the already-persisted success into a
		// failure terminal. The compaction result remains successful and the queue drains.
		await expect(compactPromise).resolves.toMatchObject({ summary: expect.any(String) });
		await session.waitForIdle();
		expect(events.filter((event) => event.type === "compaction_end")).toHaveLength(1);
		expect(events.filter((event) => event.type === "compaction_end" && event.result !== undefined)).toHaveLength(1);
		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("queued before listener boom")),
		).toHaveLength(1);
		expect(session.isIdle).toBe(true);
		unsubscribe();
		unsubscribeError();
	});

	it("drains the queue when an auto terminal listener throws", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const unsubscribe = session.subscribe((event) => {
			if (event.type === "compaction_end") throw new Error("auto listener boom");
		});
		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("threshold", false);
		await waitFor(() => session.isCompacting, "compaction active");
		await session.sendUserMessage("queued during listener boom");

		compaction.release();
		// The listener throw is isolated; success remains the only terminal outcome and the
		// terminal dispatch still admits the queued message.
		expect(await autoPromise).toBe(false);
		await session.waitForIdle();
		expect(events.filter((event) => event.type === "compaction_end")).toHaveLength(1);
		expect(events.filter((event) => event.type === "compaction_end" && event.result !== undefined)).toHaveLength(1);
		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("queued during listener boom")),
		).toHaveLength(1);
		expect(session.isIdle).toBe(true);
		unsubscribe();
	});

	it("counts omitted-triggerTurn custom messages as trigger work and admits them once", async () => {
		seedCompactableTranscript();
		const mainGate = createGate();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: mainGate.gate, text: "first answer" },
			{ gate: compaction.gate, text: "compacted summary" },
		]);

		const runPromise = session.prompt("start work");
		await waitFor(() => session.isStreaming, "run active");

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("threshold", true);
		await waitFor(() => session.isCompacting, "compaction active");

		// Omitted triggerTurn while the admission will resolve to steering inside the
		// surviving run: the accounting must report pending trigger work.
		await session.sendCustomMessage({
			customType: "omitted-trigger",
			content: [{ type: "text", text: "omitted trigger result" }],
			display: true,
		});
		expect(session.deferredCompactionEntryCount).toBe(1);
		expect(session.hasDeferredCompactionTriggerWork).toBe(true);

		compaction.release();
		await autoPromise;
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.agent.hasQueuedMessages()).toBe(true);

		mainGate.release();
		await runPromise;
		await session.waitForIdle();

		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("omitted trigger result")),
		).toHaveLength(1);
		expect(session.isIdle).toBe(true);
	});

	it("admits prompts deferred during the terminal drain window TUI-first without racing", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("queued before terminal");

		// Simulate a UI submission inside the drain window: compaction already cleared, the
		// barrier still active. deferUserPrompt is what the TUI calls there now.
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "compaction_end") {
				expect(session.isCompacting).toBe(false);
				expect(session.isCompactionQueueActive).toBe(true);
				session.deferUserPrompt("submitted during drain window", "steer");
			}
		});

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		// Both items were admitted exactly once, drain item before the drain-window prompt.
		const branch = sessionManager.getBranch();
		const beforeIndex = branch.findIndex((entry) => JSON.stringify(entry).includes("queued before terminal"));
		const duringIndex = branch.findIndex((entry) => JSON.stringify(entry).includes("submitted during drain window"));
		expect(beforeIndex).toBeGreaterThan(-1);
		expect(duringIndex).toBeGreaterThan(-1);
		expect(duringIndex).toBeLessThan(beforeIndex);
		expect(branch.filter((entry) => JSON.stringify(entry).includes("submitted during drain window"))).toHaveLength(1);
		expect(session.isCompactionQueueActive).toBe(false);
		expect(session.isIdle).toBe(true);
		unsubscribe();
	});

	it("drains remaining entries at the next terminal dispatch when compaction re-activates", async () => {
		seedCompactableTranscript();
		const firstCompaction = createGate();
		const secondCompaction = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: firstCompaction.gate, text: "first summary" },
			{ gate: secondCompaction.gate, text: "second summary" },
		]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);

		// Simulate the admitted-prompt path triggering a pre-prompt auto compaction: the
		// first terminal listener starts a new compaction before the drain runs. A fresh
		// tail message keeps the session compactable (a trailing compaction entry would
		// refuse compact()).
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "compaction_end" && event.reason === "manual" && event.result) {
				sessionManager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "fresh tail for second compaction" }],
					timestamp: Date.now(),
				});
				void runAutoCompaction("threshold", false);
			}
		});

		const firstPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("first queued item");
		await session.sendUserMessage("second queued item");

		firstCompaction.release();
		await firstPromise;

		// The manual terminal dispatch broke on the re-activated compaction (gate B still
		// holds it open); both entries stay queued until the second compaction's terminal
		// dispatch drains them.
		expect(session.isCompacting).toBe(true);
		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("first queued item")),
		).toHaveLength(0);

		secondCompaction.release();
		await waitForEvent(events, "compaction_start");
		await waitFor(
			() => events.some((event) => event.type === "compaction_end" && event.reason === "threshold"),
			"threshold terminal",
		);
		await session.waitForIdle();

		const branch = sessionManager.getBranch();
		expect(branch.filter((entry) => JSON.stringify(entry).includes("first queued item"))).toHaveLength(1);
		expect(branch.filter((entry) => JSON.stringify(entry).includes("second queued item"))).toHaveLength(1);
		expect(branch.filter((entry) => entry.type === "compaction")).toHaveLength(2);
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.isIdle).toBe(true);
		unsubscribe();
	});

	it("reports an input-hook pre-admission failure once and does not retry", async () => {
		seedCompactableTranscript();
		const compaction = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compaction.gate, text: "compacted summary" }]);

		// A throwing observer must not prevent the following (interactive UI) listener from
		// receiving the original admission error.
		const unsubscribeThrowingListener = session.subscribe((event) => {
			if (event.type === "compaction_queue_error") throw new Error("queue error observer failed");
		});
		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		const inputHook = vi
			.spyOn(
				session as unknown as { _runInputHandlers: (...args: unknown[]) => Promise<unknown> },
				"_runInputHandlers",
			)
			.mockRejectedValue(new Error("input hook rejected"));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("input hook failure result");

		compaction.release();
		await compactPromise;
		await session.waitForIdle();

		expect(inputHook).toHaveBeenCalledTimes(1);
		const errors = events.filter((event) => event.type === "compaction_queue_error");
		expect(errors).toHaveLength(1);
		expect((errors[0] as { error: string }).error).toContain("input hook rejected");
		expect(
			sessionManager.getBranch().some((entry) => JSON.stringify(entry).includes("input hook failure result")),
		).toBe(false);
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.isIdle).toBe(true);
		unsubscribeThrowingListener();
	});
});
