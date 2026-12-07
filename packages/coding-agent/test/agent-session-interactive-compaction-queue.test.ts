import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { sleep } from "../src/utils/sleep.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

type GatedStreamCall = {
	gate?: Promise<void>;
	text?: string;
	message?: AssistantMessage;
};

function createGate(): { gate: Promise<void>; release: () => void; released: () => boolean } {
	let release!: () => void;
	let released = false;
	const gate = new Promise<void>((resolve) => {
		release = () => {
			released = true;
			resolve();
		};
	});
	return { gate, release, released: () => released };
}

function makeStreamFunction(handlers: GatedStreamCall[], requests?: TranscriptContext[]) {
	return (model: Model<any>, context: TranscriptContext, _options?: SimpleStreamOptions) => {
		requests?.push(context);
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
			const responseMessage = handler.message ?? fauxAssistantMessage(handler.text ?? "ok");
			stream.push({
				type: "done",
				reason:
					responseMessage.stopReason === "toolUse" ||
					responseMessage.stopReason === "length" ||
					responseMessage.stopReason === "deferred"
						? responseMessage.stopReason
						: "stop",
				message: {
					...responseMessage,
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage,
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

/** Real InteractiveMode transfer logic driven by a plain TUI-like holder. */
function createTuiHolder(items: Array<{ text: string; mode: "steer" | "followUp" }>) {
	const holder = {
		compactionQueuedMessages: items,
		updatePendingMessagesDisplay: vi.fn(),
	};
	const transferQueuedPrompts = Reflect.get(InteractiveMode.prototype, "transferQueuedPrompts") as (
		this: typeof holder,
	) => Array<{ text: string; mode: "steer" | "followUp" }>;
	return {
		holder,
		participant: {
			transferQueuedPrompts: () => transferQueuedPrompts.call(holder),
		},
	};
}

describe("AgentSession + InteractiveMode compaction queue handoff", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let settingsManager: SettingsManager;
	let tempDir: string;

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-interactive-compaction-queue-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });

		const model = getModel("anthropic", "claude-sonnet-4-6")!;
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
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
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

	function admittedUserTexts(events: AgentSessionEvent[]): string[] {
		return events
			.filter((event) => event.type === "message_start")
			.map((event) => (event as { message: { role: string; content: unknown } }).message)
			.filter((message) => message.role === "user")
			.map((message) => JSON.stringify(message.content));
	}

	it("hands the TUI batch to the session first and acknowledges the transfer without waiting for the LLM", async () => {
		seedCompactableTranscript();
		const mainGate = createGate();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: compactionGate.gate, text: "compacted summary" },
			{ gate: mainGate.gate, text: "answer one" },
			{ text: "answer two" },
			{ text: "answer three" },
		]);

		const tui = createTuiHolder([
			{ text: "tui prompt one", mode: "followUp" },
			{ text: "tui prompt two", mode: "followUp" },
		]);
		session.registerCompactionQueueParticipant(tui.participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("extension item");

		compactionGate.release();
		await compactPromise;

		// The synchronous transfer completed and acknowledged the handoff: the TUI queue is
		// empty and compaction() returned while the admitted run is still waiting on the LLM.
		expect(tui.holder.compactionQueuedMessages).toEqual([]);
		expect(session.isStreaming).toBe(true);
		expect(mainGate.released()).toBe(false);

		mainGate.release();
		await session.waitForIdle();

		const branch = sessionManager.getBranch();
		const compactionIndex = branch.findIndex((entry) => entry.type === "compaction");
		expect(compactionIndex).toBeGreaterThan(-1);
		const indexOfText = (text: string) => branch.findIndex((entry) => JSON.stringify(entry).includes(text));
		const tuiOne = indexOfText("tui prompt one");
		const tuiTwo = indexOfText("tui prompt two");
		const extensionIndex = indexOfText("extension item");
		expect(tuiOne).toBeGreaterThan(compactionIndex);
		expect(tuiTwo).toBeGreaterThan(tuiOne);
		expect(extensionIndex).toBeGreaterThan(tuiTwo);
		// Each accepted item was admitted exactly once.
		for (const text of ["tui prompt one", "tui prompt two", "extension item"]) {
			expect(branch.filter((entry) => JSON.stringify(entry).includes(text))).toHaveLength(1);
		}
		// One session-level run owns both batches; the low-level Agent emits a start for
		// the TUI cycle and another for the extension continuation within that run.
		expect(events.filter((event) => event.type === "agent_start")).toHaveLength(2);
		expect(session.isIdle).toBe(true);
	});

	it("Esc-cancelled compaction transfers TUI first, then one external batch", async () => {
		seedCompactableTranscript();
		const requests: TranscriptContext[] = [];
		const compactionGate = createGate();
		const tuiGate = createGate();
		session.agent.convertToLlm = convertToLlm;
		session.agent.streamFunction = makeStreamFunction(
			[
				{ gate: compactionGate.gate, text: "cancelled summary" },
				{ gate: tuiGate.gate, text: "TUI handled" },
				{ text: "external batch handled" },
			],
			requests,
		);

		const tui = createTuiHolder([{ text: "TUI priority prompt", mode: "followUp" }]);
		session.registerCompactionQueueParticipant(tui.participant);
		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		const compactPromise = session.compact().catch(() => undefined);
		await waitForEvent(events, "compaction_start");
		await session.sendCustomMessage(
			{ customType: "subagent", content: "external-subagent-result", display: true, details: { id: "sub-1" } },
			{ triggerTurn: true },
		);
		await session.sendCustomMessage(
			{ customType: "notification", content: "external-no-trigger-note", display: true, details: { id: "note" } },
			{ triggerTurn: false },
		);
		await session.sendUserMessage("external-user-result", { deliverAs: "steer" });

		// Simulate Esc during manual compaction. It must cancel compaction, preserve TUI-first
		// ownership, and batch external results rather than starting one run per callback.
		session.abortCompactionForEscape();
		compactionGate.release();
		await compactPromise;
		await waitFor(() => requests.length >= 2, "TUI-priority request started");

		const requestText = (context: TranscriptContext) => JSON.stringify(context.messages);
		expect(requestText(requests[1])).toContain("TUI priority prompt");
		expect(requestText(requests[1])).not.toContain("external-subagent-result");
		expect(requestText(requests[1])).not.toContain("external-user-result");
		expect(tui.holder.compactionQueuedMessages).toEqual([]);

		tuiGate.release();
		await waitFor(() => requests.length >= 3, "external batch request started");
		await session.waitForIdle();
		expect(requests).toHaveLength(3);
		expect(requestText(requests[2])).toContain("external-subagent-result");
		expect(requestText(requests[2])).toContain("external-no-trigger-note");
		expect(requestText(requests[2])).toContain("external-user-result");
		for (const marker of ["external-subagent-result", "external-no-trigger-note", "external-user-result"]) {
			expect(requests.filter((context) => requestText(context).includes(marker))).toHaveLength(1);
		}
		expect(session.isIdle).toBe(true);
		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("external-subagent-result")),
		).toHaveLength(1);
	});

	it("Esc-cancelled automatic overflow compaction also drains one external batch after TUI work", async () => {
		seedCompactableTranscript();
		const requests: TranscriptContext[] = [];
		const compactionGate = createGate();
		const tuiGate = createGate();
		session.agent.convertToLlm = convertToLlm;
		session.agent.streamFunction = makeStreamFunction(
			[
				{ gate: compactionGate.gate, text: "cancelled overflow summary" },
				{ gate: tuiGate.gate, text: "overflow TUI handled" },
				{ text: "overflow external batch" },
			],
			requests,
		);
		const tui = createTuiHolder([{ text: "overflow TUI prompt", mode: "steer" }]);
		session.registerCompactionQueueParticipant(tui.participant);
		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const compactionPromise = runAutoCompaction("overflow", false);
		await waitForEvent(events, "compaction_start");
		await session.sendCustomMessage(
			{ customType: "surf", content: "overflow-surf-result", display: true, details: { id: "surf" } },
			{ triggerTurn: true },
		);
		await session.sendCustomMessage(
			{ customType: "note", content: "overflow-notification", display: true, details: { id: "note" } },
			{ triggerTurn: false },
		);

		session.abortCompactionForEscape();
		compactionGate.release();
		expect(await compactionPromise).toBe(false);
		await waitFor(() => requests.length >= 1, "automatic TUI-first request");
		const requestText = (context: TranscriptContext) => JSON.stringify(context.messages);
		expect(requestText(requests[0])).toContain("overflow TUI prompt");
		expect(requestText(requests[0])).not.toContain("overflow-surf-result");

		tuiGate.release();
		await waitFor(
			() => requests.some((context) => requestText(context).includes("overflow-surf-result")),
			"automatic external-batch request",
		);
		await session.waitForIdle();
		expect(requests).toHaveLength(2);
		expect(requestText(requests[1])).toContain("overflow-surf-result");
		expect(requestText(requests[1])).toContain("overflow-notification");
		expect(session.isIdle).toBe(true);
	});

	it("acknowledges an empty TUI batch immediately in headless mode and drains extension items", async () => {
		seedCompactableTranscript();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compactionGate.gate, text: "compacted summary" }]);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("headless extension item");

		compactionGate.release();
		const result = await compactPromise;
		expect(result.summary.length).toBeGreaterThan(0);
		await session.waitForIdle();

		expect(events.some((event) => event.type === "compaction_queue_error")).toBe(false);
		const texts = sessionManager
			.buildSessionProjection()
			.messages.map((message) => JSON.stringify((message as { content?: unknown }).content))
			.join("\n");
		expect(texts.match(/headless extension item/g)?.length).toBe(1);
		expect(session.isIdle).toBe(true);
	});

	it("retains the local TUI queue when the transfer throws and still drains extension items", async () => {
		seedCompactableTranscript();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compactionGate.gate, text: "compacted summary" }]);

		const tui = createTuiHolder([{ text: "tui retained", mode: "steer" }]);
		const participant = {
			transferQueuedPrompts: vi.fn(() => {
				throw new Error("handoff failed");
			}),
		};
		session.registerCompactionQueueParticipant(participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("extension item");

		compactionGate.release();
		await compactPromise;
		await session.waitForIdle();

		// Transfer error: the local TUI queue is retained for editing, the error is reported
		// once, and the barrier was released (session reached idle).
		expect(tui.holder.compactionQueuedMessages).toEqual([{ text: "tui retained", mode: "steer" }]);
		const errors = events.filter((event) => event.type === "compaction_queue_error");
		expect(errors).toHaveLength(1);
		expect((errors[0] as { error: string }).error).toContain("handoff failed");
		expect(sessionManager.getBranch().some((entry) => JSON.stringify(entry).includes("tui retained"))).toBe(false);
		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("extension item")),
		).toHaveLength(1);
		expect(session.isIdle).toBe(true);
	});

	it("keeps TUI prompts local after detach and drains only extension items", async () => {
		seedCompactableTranscript();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compactionGate.gate, text: "compacted summary" }]);

		const tui = createTuiHolder([{ text: "tui detached", mode: "steer" }]);
		const transferSpy = vi.spyOn(tui.participant, "transferQueuedPrompts");
		session.registerCompactionQueueParticipant(tui.participant);
		session.unregisterCompactionQueueParticipant(tui.participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("extension item");

		compactionGate.release();
		await compactPromise;
		await session.waitForIdle();

		expect(transferSpy).not.toHaveBeenCalled();
		expect(tui.holder.compactionQueuedMessages).toEqual([{ text: "tui detached", mode: "steer" }]);
		expect(
			sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes("extension item")),
		).toHaveLength(1);
		expect(session.isIdle).toBe(true);
	});

	it("processes TUI work before extension work after overflow willRetry", async () => {
		seedCompactableTranscript();
		const mainGate = createGate();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: mainGate.gate, text: "first answer" },
			{ gate: compactionGate.gate, text: "compacted summary" },
		]);

		const tui = createTuiHolder([
			{ text: "tui steer item", mode: "steer" },
			{ text: "tui followUp item", mode: "followUp" },
		]);
		session.registerCompactionQueueParticipant(tui.participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		const startRunSpy = vi.spyOn(
			session as unknown as { _startRun: (trigger: unknown, onStarted?: () => void) => Promise<void> },
			"_startRun",
		);
		const followUpSpy = vi.spyOn(session.agent, "followUp");
		const steerSpy = vi.spyOn(session.agent, "steer");
		const continueSpy = vi.spyOn(session.agent, "continue");

		const runPromise = session.prompt("start work");
		await waitFor(() => session.isStreaming, "run active");

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("overflow", true);
		await waitFor(() => session.isCompacting, "compaction active");

		await session.sendUserMessage("extension followUp item", { deliverAs: "followUp" });
		await session.sendUserMessage("extension steer item", { deliverAs: "steer" });

		compactionGate.release();
		const willRetry = await autoPromise;
		expect(willRetry).toBe(true);
		// Handoff admits the TUI batch into the surviving run first. Extension work stays
		// deferred until that TUI run has fully settled.
		expect(tui.holder.compactionQueuedMessages).toEqual([]);
		expect(session.deferredCompactionEntryCount).toBe(2);
		expect(session.getSteeringMessages()).toEqual(["tui steer item"]);
		expect(session.getFollowUpMessages()).toEqual(["tui followUp item"]);
		expect(session.isStreaming).toBe(true);
		expect(startRunSpy).toHaveBeenCalledTimes(1);

		mainGate.release();
		await runPromise;
		await session.waitForIdle();

		const userTexts = admittedUserTexts(events).map((content) => {
			try {
				return (JSON.parse(content) as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
			} catch {
				return content;
			}
		});
		const tuiSteerIndex = userTexts.findIndex((text) => text.includes("tui steer item"));
		const tuiFollowUpIndex = userTexts.findIndex((text) => text.includes("tui followUp item"));
		const extensionFollowUpIndex = userTexts.findIndex((text) => text.includes("extension followUp item"));
		const extensionSteerIndex = userTexts.findIndex((text) => text.includes("extension steer item"));
		expect(tuiSteerIndex).toBeGreaterThan(-1);
		expect(tuiFollowUpIndex).toBeGreaterThan(tuiSteerIndex);
		expect(extensionFollowUpIndex).toBeGreaterThan(tuiFollowUpIndex);
		expect(extensionSteerIndex).toBeGreaterThan(tuiFollowUpIndex);
		expect(userTexts.filter((text) => text.includes("tui steer item"))).toHaveLength(1);
		expect(userTexts.filter((text) => text.includes("tui followUp item"))).toHaveLength(1);
		expect(userTexts.filter((text) => text.includes("extension followUp item"))).toHaveLength(1);
		expect(userTexts.filter((text) => text.includes("extension steer item"))).toHaveLength(1);
		const extensionFollowUpCall = followUpSpy.mock.calls.findIndex(([message]) =>
			JSON.stringify((message as unknown as { content?: unknown }).content).includes("extension followUp item"),
		);
		const extensionSteerCall = steerSpy.mock.calls.findIndex(([message]) =>
			JSON.stringify((message as unknown as { content?: unknown }).content).includes("extension steer item"),
		);
		expect(extensionFollowUpCall).toBeGreaterThan(-1);
		expect(extensionSteerCall).toBeGreaterThan(-1);
		const extensionFollowUpOrder = followUpSpy.mock.invocationCallOrder[extensionFollowUpCall]!;
		const extensionSteerOrder = steerSpy.mock.invocationCallOrder[extensionSteerCall]!;
		expect(extensionSteerOrder).toBeGreaterThan(extensionFollowUpOrder);
		expect(continueSpy.mock.invocationCallOrder.some((order) => order > extensionSteerOrder)).toBe(true);
		expect(startRunSpy).toHaveBeenCalledTimes(1);
		expect(session.isIdle).toBe(true);
	});

	it("keeps the transfer atomic when the TUI display refresh throws", () => {
		const holder = {
			compactionQueuedMessages: [{ text: "tui keep", mode: "steer" as const }],
			updatePendingMessagesDisplay: vi.fn(() => {
				throw new Error("render exploded");
			}),
		};
		const transferQueuedPrompts = Reflect.get(InteractiveMode.prototype, "transferQueuedPrompts") as (
			this: typeof holder,
		) => Array<{ text: string; mode: "steer" | "followUp" }>;

		// Ownership transfer must succeed (and hand the items to the session) even when the
		// pending-messages display refresh throws, or the items would exist nowhere.
		expect(transferQueuedPrompts.call(holder)).toEqual([{ text: "tui keep", mode: "steer" }]);
		expect(holder.compactionQueuedMessages).toEqual([]);
	});

	it("registers and unregisters the compaction queue participant across rebind and stop", () => {
		const firstSession = {
			registerCompactionQueueParticipant: vi.fn(),
			unregisterCompactionQueueParticipant: vi.fn(),
		};
		const secondSession = {
			registerCompactionQueueParticipant: vi.fn(),
			unregisterCompactionQueueParticipant: vi.fn(),
		};
		const fakeThis = {
			compactionQueueParticipant: { transferQueuedPrompts: () => [] },
			compactionQueueParticipantSession: undefined as unknown | undefined,
			session: firstSession,
			// Instance methods live on the prototype; mirror the method the helper calls.
			unregisterCompactionQueueParticipant() {
				Reflect.get(InteractiveMode.prototype, "unregisterCompactionQueueParticipant").call(fakeThis);
			},
		};
		const register = Reflect.get(InteractiveMode.prototype, "registerCompactionQueueParticipant") as (
			this: typeof fakeThis,
		) => void;
		const unregister = Reflect.get(InteractiveMode.prototype, "unregisterCompactionQueueParticipant") as (
			this: typeof fakeThis,
		) => void;

		register.call(fakeThis);
		expect(firstSession.registerCompactionQueueParticipant).toHaveBeenCalledWith(fakeThis.compactionQueueParticipant);

		// Rebinding moves the participant from the old session to the new one.
		fakeThis.session = secondSession;
		register.call(fakeThis);
		expect(firstSession.unregisterCompactionQueueParticipant).toHaveBeenCalledWith(
			fakeThis.compactionQueueParticipant,
		);
		expect(secondSession.registerCompactionQueueParticipant).toHaveBeenCalledWith(
			fakeThis.compactionQueueParticipant,
		);

		// stop() detaches from the session.
		unregister.call(fakeThis);
		expect(secondSession.unregisterCompactionQueueParticipant).toHaveBeenCalledWith(
			fakeThis.compactionQueueParticipant,
		);
		expect(fakeThis.compactionQueueParticipantSession).toBeUndefined();
	});

	it("acknowledges an empty registered TUI batch while an extension item waits", async () => {
		seedCompactableTranscript();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([{ gate: compactionGate.gate, text: "compacted summary" }]);

		const tui = createTuiHolder([]);
		session.registerCompactionQueueParticipant(tui.participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));

		const compactPromise = session.compact();
		await waitForEvent(events, "compaction_start");
		await session.sendUserMessage("extension item with empty batch");

		compactionGate.release();
		await compactPromise;
		await session.waitForIdle();

		// The empty batch is acknowledged through the real transfer; the waiting extension
		// item drains without duplication.
		expect(
			sessionManager
				.getBranch()
				.filter((entry) => JSON.stringify(entry).includes("extension item with empty batch")),
		).toHaveLength(1);
		expect(events.some((event) => event.type === "compaction_queue_error")).toBe(false);
		expect(session.isIdle).toBe(true);
	});

	it("defers a late extension result behind a TUI-only batch until that batch settles", async () => {
		seedCompactableTranscript();
		const mainGate = createGate();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: mainGate.gate, text: "first answer" },
			{ gate: compactionGate.gate, text: "compacted summary" },
		]);

		const tui = createTuiHolder([{ text: "tui-only followUp", mode: "followUp" }]);
		session.registerCompactionQueueParticipant(tui.participant);
		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		const runPromise = session.prompt("start work");
		await waitFor(() => session.isStreaming, "run active");

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("overflow", true);
		await waitFor(() => session.isCompacting, "compaction active");

		compactionGate.release();
		await autoPromise;
		// No extension item existed at handoff time, but the in-flight TUI batch must keep
		// the deferral barrier open for a result arriving afterwards.
		expect(session.deferredCompactionEntryCount).toBe(0);
		expect(session.isCompactionQueueActive).toBe(true);
		await expect(session.sendUserMessage("late result without mode")).resolves.toBeUndefined();
		expect(session.deferredCompactionEntryCount).toBe(1);
		expect(session.agent.hasQueuedMessages()).toBe(true);

		mainGate.release();
		await runPromise;
		await session.waitForIdle();

		const deliveredUserTexts = admittedUserTexts(events).map((content) => {
			try {
				return (JSON.parse(content) as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n");
			} catch {
				return content;
			}
		});
		const tuiIndex = deliveredUserTexts.findIndex((text) => text.includes("tui-only followUp"));
		const extensionIndex = deliveredUserTexts.findIndex((text) => text.includes("late result without mode"));
		expect(tuiIndex).toBeGreaterThan(-1);
		expect(extensionIndex).toBeGreaterThan(tuiIndex);
		expect(session.isIdle).toBe(true);
	});

	it("processes a TUI follow-up before a later extension steer", async () => {
		seedCompactableTranscript();
		const mainGate = createGate();
		const compactionGate = createGate();
		session.agent.streamFunction = makeStreamFunction([
			{ gate: mainGate.gate, text: "first answer" },
			{ gate: compactionGate.gate, text: "compacted summary" },
		]);

		const tui = createTuiHolder([{ text: "tui followUp item", mode: "followUp" }]);
		session.registerCompactionQueueParticipant(tui.participant);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => events.push(event));
		const startRunSpy = vi.spyOn(
			session as unknown as { _startRun: (trigger: unknown, onStarted?: () => void) => Promise<void> },
			"_startRun",
		);
		const queueOrder: string[] = [];
		const queueText = (message: unknown) => JSON.stringify((message as { content?: unknown }).content);
		const originalFollowUp = session.agent.followUp.bind(session.agent);
		const originalSteer = session.agent.steer.bind(session.agent);
		vi.spyOn(session.agent, "followUp").mockImplementation((message) => {
			queueOrder.push(queueText(message));
			originalFollowUp(message);
		});
		vi.spyOn(session.agent, "steer").mockImplementation((message) => {
			queueOrder.push(queueText(message));
			originalSteer(message);
		});

		const runPromise = session.prompt("start work");
		await waitFor(() => session.isStreaming, "run active");

		const runAutoCompaction = (
			session as unknown as {
				_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
			}
		)._runAutoCompaction.bind(session);
		const autoPromise = runAutoCompaction("threshold", true);
		await waitFor(() => session.isCompacting, "compaction active");

		await session.sendUserMessage("ext followUp result", { deliverAs: "followUp" });
		await session.sendUserMessage("ext steer result", { deliverAs: "steer" });

		compactionGate.release();
		await autoPromise;
		// A new extension result arriving while the TUI batch is still running must join
		// behind the older deferred extension entries, not jump into the Agent steer queue.
		expect(session.isCompactionQueueActive).toBe(true);
		await session.sendUserMessage("late ext result", { deliverAs: "steer" });

		// TUI follow-up must be fully processed before any extension entry is admitted,
		// even though the later extension requests a higher-priority steer mode.
		expect(session.getFollowUpMessages()).toEqual(["tui followUp item"]);
		expect(session.getSteeringMessages()).toEqual([]);
		expect(session.deferredCompactionEntryCount).toBe(3);
		expect(startRunSpy).toHaveBeenCalledTimes(1);

		mainGate.release();
		await runPromise;
		await session.waitForIdle();

		const deliveredUserTexts = admittedUserTexts(events).map((content) => {
			try {
				const parsed = JSON.parse(content) as Array<{ text?: string }>;
				return parsed.map((block) => block.text ?? "").join("\\n");
			} catch {
				return content;
			}
		});
		const tuiIndex = deliveredUserTexts.findIndex((text) => text.includes("tui followUp item"));
		const extensionIndexes = [
			deliveredUserTexts.findIndex((text) => text.includes("ext followUp result")),
			deliveredUserTexts.findIndex((text) => text.includes("ext steer result")),
			deliveredUserTexts.findIndex((text) => text.includes("late ext result")),
		];
		expect(tuiIndex).toBeGreaterThan(-1);
		for (const extensionIndex of extensionIndexes) expect(extensionIndex).toBeGreaterThan(tuiIndex);
		// Despite separate Agent queues, the session enqueued mixed extension modes in FIFO
		// order before the next continue/retry decision.
		expect(queueOrder).toHaveLength(4);
		expect(queueOrder[0]).toContain("tui followUp item");
		expect(queueOrder[1]).toContain("ext followUp result");
		expect(queueOrder[2]).toContain("ext steer result");
		expect(queueOrder[3]).toContain("late ext result");
		expect(startRunSpy).toHaveBeenCalledTimes(1);
		expect(session.isIdle).toBe(true);
	});
});
