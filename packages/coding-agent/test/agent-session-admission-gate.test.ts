/**
 * Shared admission gate + submitUserTurn — SPEC-2026-12-07 A0/T1.
 *
 * Covers: preflight barrier (exactly one commit), same-session nested-await
 * reentrancy rejection without deadlock, cross-session nested admission,
 * idle/running mode mapping, abort epoch at commit, generation fence,
 * bridge slash authority, queue-update emitted after the queue mutation,
 * and compaction rejection on the submit lane.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getModel,
	type ImageContent,
	type TextContent,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { AdmissionError, AgentSession, type SubmitUserTurnResult } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionFactory, InputEventResult } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function userTextsOf(messages: readonly unknown[]): string[] {
	const texts: string[] = [];
	for (const message of messages) {
		const role = (message as { role?: string }).role;
		if (role !== "user") continue;
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") texts.push(content);
		else if (Array.isArray(content)) {
			for (const part of content as Array<TextContent | ImageContent>) {
				if (part.type === "text") texts.push(part.text);
			}
		}
	}
	return texts;
}

type StreamMode = "respond" | "hang";

interface Harness {
	session: AgentSession;
	tempDir: string;
	runStarts: number;
	seenUserTexts: string[];
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

async function createHarness(options: {
	streamMode?: StreamMode;
	inputHandler?: (event: { text: string }) => Promise<InputEventResult | undefined> | InputEventResult | undefined;
	settledHandler?: () => void | Promise<void>;
	beforeAgentStartHandler?: () => void | Promise<void>;
	registerTestCommand?: boolean;
	commandRuns?: string[];
}): Promise<Harness> {
	const streamMode = options.streamMode ?? "respond";
	const tempDir = join(tmpdir(), `pi-admission-gate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(tempDir, { recursive: true });
	const harness: Harness = { session: undefined as unknown as AgentSession, tempDir, runStarts: 0, seenUserTexts: [] };

	const model = getModel("anthropic", "claude-sonnet-4-6")!;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: "Test", tools: [] },
		streamFn: (_model, context, streamOptions) => {
			harness.runStarts++;
			harness.seenUserTexts.push(...userTextsOf(context.messages));
			const signal = streamOptions?.signal;
			const stream = createAssistantMessageEventStream();
			if (streamMode === "respond") {
				setTimeout(() => {
					if (signal?.aborted) {
						stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
						return;
					}
					stream.push({ type: "start", partial: createAssistantMessage("") });
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
				}, 5);
			} else {
				queueMicrotask(() => {
					stream.push({ type: "start", partial: createAssistantMessage("") });
					const checkAbort = () => {
						if (signal?.aborted) {
							stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
						} else {
							setTimeout(checkAbort, 5);
						}
					};
					checkAbort();
				});
			}
			return stream;
		},
	});

	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	const { createModelRegistry } = await import("./model-runtime-test-utils.ts");
	const modelRegistry = await createModelRegistry(authStorage, tempDir);

	const factories: ExtensionFactory[] = [];
	if (options.inputHandler) {
		const handler = options.inputHandler;
		factories.push((pi) => {
			pi.on("input", async (event) => handler(event));
		});
	}
	if (options.settledHandler) {
		const handler = options.settledHandler;
		factories.push((pi) => {
			pi.on("agent_settled", async () => {
				await handler();
			});
		});
	}
	if (options.beforeAgentStartHandler) {
		const handler = options.beforeAgentStartHandler;
		factories.push((pi) => {
			pi.on("before_agent_start", async () => {
				await handler();
			});
		});
	}
	if (options.registerTestCommand) {
		const runs = options.commandRuns ?? [];
		factories.push((pi) => {
			pi.registerCommand("gatecmd", {
				handler: async () => {
					runs.push("gatecmd");
				},
			});
		});
	}
	const extensionsResult = factories.length > 0 ? await createTestExtensionsResult(factories) : undefined;

	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settingsManager: SettingsManager.create(tempDir, tempDir),
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader: createTestResourceLoader(extensionsResult ? { extensionsResult } : {}),
	});
	harness.session = session;
	cleanups.push(() => {
		session.dispose();
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});
	return harness;
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
	const startedAt = Date.now();
	while (!condition()) {
		if (Date.now() - startedAt > timeoutMs) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function waitForIdle(session: AgentSession): Promise<void> {
	await waitFor(() => session.isIdle);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("admission gate barrier", () => {
	it("bridge prompt during a hanging local preflight commits exactly once (busy for prompt mode)", async () => {
		const gate = deferred();
		const hookEntered = deferred();
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "local-first") {
					hookEntered.resolve();
					await gate.promise;
				}
			},
		});
		const { session } = harness;

		const local = session.prompt("local-first");
		await hookEntered.promise;

		let submitSettled = false;
		const submit = session.submitUserTurn({ text: "remote-second", mode: "prompt" });
		submit.catch(() => {}); // handler attached by expect() below; avoid unhandled rejection meanwhile
		void submit.then(
			() => {
				submitSettled = true;
			},
			() => {
				submitSettled = true;
			},
		);
		await delay(60);
		expect(submitSettled).toBe(false); // still queued on the gate behind local preflight

		gate.resolve();
		await local;
		await expect(submit).rejects.toMatchObject({ code: "busy" });
		expect(harness.runStarts).toBe(1); // exactly one run start, no double-start
		await waitForIdle(session);
	}, 15000);

	it("a second local prompt can finish preflight (handled) while a first local preflight hangs", async () => {
		// Local prompt() concurrency is preserved (#9154): only the submit lane
		// is exclusive. The second prompt's hook handles it immediately.
		const gate = deferred();
		const hookEntered = deferred();
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "waiting-local") {
					hookEntered.resolve();
					await gate.promise;
					return { action: "handled" };
				}
				return { action: "handled" };
			},
		});
		const waiting = harness.session.prompt("waiting-local");
		await hookEntered.promise;
		await harness.session.prompt("handled-immediately");
		gate.resolve();
		await waiting;
		expect(harness.runStarts).toBe(0);
	}, 15000);

	it("bridge steer during a hanging local preflight queues exactly one entry after commit", async () => {
		const gate = deferred();
		const hookEntered = deferred();
		const harness = await createHarness({
			streamMode: "hang",
			inputHandler: async (event) => {
				if (event.text === "local-first") {
					hookEntered.resolve();
					await gate.promise;
				}
			},
		});
		const { session } = harness;

		const local = session.prompt("local-first");
		await hookEntered.promise;
		const submit = session.submitUserTurn({ text: "remote-steer", mode: "steer" });
		await delay(60);
		gate.resolve();

		const result = await submit;
		expect(result.admissionState).toBe("steered");
		expect(session.getSteeringMessages()).toEqual(["remote-steer"]);
		await waitFor(() => harness.runStarts >= 1);
		expect(harness.runStarts).toBe(1);

		session.signalAbort();
		session.clearQueue();
		await local.catch(() => {});
	}, 15000);
});

describe("admission gate reentrancy", () => {
	it("hook awaiting a nested same-session submit rejects reentrant_not_supported without deadlock", async () => {
		let nestedError: unknown;
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "outer") {
					try {
						await harness.session.submitUserTurn({ text: "nested", mode: "prompt" });
					} catch (error) {
						nestedError = error;
					}
				}
			},
		});
		const watchdog = delay(12000).then(() => "deadlocked" as const);
		const outcome = await Promise.race([harness.session.prompt("outer").then(() => "done" as const), watchdog]);
		expect(outcome).toBe("done");
		expect(nestedError).toBeInstanceOf(AdmissionError);
		expect((nestedError as AdmissionError).code).toBe("reentrant_not_supported");
		expect(harness.runStarts).toBe(1);
		// G1: the rejected nested acquire must not leak admission accounting.
		expect(harness.session.getOwnerStatus().pendingWork.prompt_admission).toBe(false);
		const after = await harness.session.submitUserTurn({ text: "after-reject", mode: "prompt" });
		expect(after.admissionState).toBe("scheduled");
		await waitForIdle(harness.session);
	}, 20000);

	it("hook awaiting a nested prompt() on the same session also rejects reentrant_not_supported", async () => {
		let nestedError: unknown;
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "outer") {
					try {
						await harness.session.prompt("nested-via-prompt");
					} catch (error) {
						nestedError = error;
					}
				}
			},
		});
		await harness.session.prompt("outer");
		expect((nestedError as AdmissionError).code).toBe("reentrant_not_supported");
		expect(harness.runStarts).toBe(1);
	}, 15000);

	it("hook awaiting a submit on a DIFFERENT session is admitted independently", async () => {
		const other = await createHarness({});
		let nestedResult: SubmitUserTurnResult | undefined;
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "outer") {
					nestedResult = await other.session.submitUserTurn({ text: "other-session", mode: "prompt" });
				}
			},
		});
		await harness.session.prompt("outer");
		expect(nestedResult?.admissionState).toBe("scheduled");
		await waitForIdle(other.session);
	}, 15000);

	it("fire-and-forget submit spawned inside a hook before settle proceeds as a fresh request once the outer settles", async () => {
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "outer") {
					void harness.session
						.submitUserTurn({ text: "spawned-early", mode: "steer" })
						.then((result) => harness.seenUserTexts.push(`spawn:${result.admissionState}`))
						.catch((error: unknown) =>
							harness.seenUserTexts.push(`spawn-error:${(error as AdmissionError).code}`),
						);
				}
			},
		});
		await harness.session.prompt("outer");
		// Fresh-request outcome: scheduled if the outer run already settled, steered if still active.
		// The regression being pinned is rejection as reentrant_not_supported.
		await waitFor(() => harness.seenUserTexts.some((text) => text.startsWith("spawn")));
		const outcome = harness.seenUserTexts.find((text) => text.startsWith("spawn"));
		expect(outcome === "spawn:scheduled" || outcome === "spawn:steered").toBe(true);
	}, 15000);

	it("fire-and-forget spawn inside a >6s hook expires at the bounded deadline without leaking admission", async () => {
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "outer-slow") {
					void harness.session
						.submitUserTurn({ text: "spawned-slow", mode: "steer" })
						.then((result) => harness.seenUserTexts.push(`spawn:${result.admissionState}`))
						.catch((error: unknown) =>
							harness.seenUserTexts.push(`spawn-error:${(error as AdmissionError).code}`),
						);
					await delay(7000);
				}
			},
		});
		await harness.session.prompt("outer-slow");
		await waitFor(() => harness.seenUserTexts.some((text) => text.startsWith("spawn")));
		const outcome = harness.seenUserTexts.find((text) => text.startsWith("spawn"));
		expect(outcome).toBe("spawn-error:reentrant_not_supported");
		expect(harness.session.getOwnerStatus().pendingWork.prompt_admission).toBe(false);
		const after = await harness.session.submitUserTurn({ text: "after-deadline", mode: "prompt" });
		expect(after.admissionState).toBe("scheduled");
		await waitForIdle(harness.session);
	}, 30000);

	it("fire-and-forget submit scheduled after the outer prompt settles is a fresh request", async () => {
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "outer") {
					setTimeout(() => {
						void harness.session
							.submitUserTurn({ text: "later", mode: "prompt" })
							.then((result) => {
								harness.seenUserTexts.push(`bg:${result.admissionState}`);
							})
							.catch(() => harness.seenUserTexts.push("bg:error"));
					}, 30);
				}
			},
		});
		await harness.session.prompt("outer");
		await waitFor(() => harness.seenUserTexts.includes("bg:scheduled"));
	}, 15000);
});

describe("submitUserTurn mode mapping", () => {
	it("idle: prompt, steer and followUp all admit as scheduled", async () => {
		const harness = await createHarness({});
		for (const mode of ["prompt", "steer", "followUp"] as const) {
			await waitForIdle(harness.session);
			const result = await harness.session.submitUserTurn({ text: `idle-${mode}`, mode });
			expect(result.admissionState).toBe("scheduled");
		}
		await waitForIdle(harness.session);
		expect(harness.runStarts).toBe(3);
	}, 15000);

	it("running: prompt is busy, steer is steered, followUp is followUp-queued", async () => {
		const harness = await createHarness({ streamMode: "hang" });
		const { session } = harness;
		const running = session.prompt("long-run");
		await waitFor(() => session.isStreaming);

		await expect(session.submitUserTurn({ text: "nope", mode: "prompt" })).rejects.toMatchObject({ code: "busy" });
		const steered = await session.submitUserTurn({ text: "steer-me", mode: "steer" });
		expect(steered.admissionState).toBe("steered");
		const queued = await session.submitUserTurn({ text: "follow-me", mode: "followUp" });
		expect(queued.admissionState).toBe("followUp-queued");
		expect(session.getSteeringMessages()).toEqual(["steer-me"]);
		expect(session.getFollowUpMessages()).toEqual(["follow-me"]);

		session.signalAbort();
		session.clearQueue();
		await running.catch(() => {});
	}, 15000);
});

describe("submitUserTurn commit fences", () => {
	it("abort signaled during preflight blocks the commit (aborted_before_start)", async () => {
		const gate = deferred();
		const hookEntered = deferred();
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "doomed") {
					hookEntered.resolve();
					await gate.promise;
				}
			},
		});
		const pending = harness.session.submitUserTurn({ text: "doomed", mode: "prompt" });
		await hookEntered.promise;
		harness.session.signalAbort();
		gate.resolve();
		await expect(pending).rejects.toMatchObject({ code: "aborted_before_start" });
		expect(harness.runStarts).toBe(0);
	}, 15000);

	it("stale generation fence rejects before commit (generation_stale)", async () => {
		const harness = await createHarness({});
		await expect(
			harness.session.submitUserTurn({ text: "stale", mode: "prompt", admissionFence: () => false }),
		).rejects.toMatchObject({ code: "generation_stale" });
		expect(harness.runStarts).toBe(0);
	}, 15000);

	it("fence flipping stale during preflight still rejects at commit", async () => {
		let generationCurrent = true;
		const gate = deferred();
		const hookEntered = deferred();
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "flip") {
					hookEntered.resolve();
					await gate.promise;
				}
			},
		});
		const pending = harness.session.submitUserTurn({
			text: "flip",
			mode: "prompt",
			admissionFence: () => generationCurrent,
		});
		await hookEntered.promise;
		generationCurrent = false;
		gate.resolve();
		await expect(pending).rejects.toMatchObject({ code: "generation_stale" });
		expect(harness.runStarts).toBe(0);
	}, 15000);

	it("steer commit is fenced: generation flip during preflight rejects and nothing queues", async () => {
		const gate = deferred();
		const hookEntered = deferred();
		let generationCurrent = true;
		const harness = await createHarness({
			streamMode: "hang",
			inputHandler: async (event) => {
				if (event.text === "steer-me") {
					hookEntered.resolve();
					await gate.promise;
				}
			},
		});
		const running = harness.session.prompt("long-run");
		await waitFor(() => harness.session.isStreaming);
		const pending = harness.session.submitUserTurn({
			text: "steer-me",
			mode: "steer",
			admissionFence: () => generationCurrent,
		});
		pending.catch(() => {});
		await hookEntered.promise;
		generationCurrent = false;
		gate.resolve();
		await expect(pending).rejects.toMatchObject({ code: "generation_stale" });
		expect(harness.session.getSteeringMessages()).toEqual([]);
		harness.session.signalAbort();
		harness.session.clearQueue();
		await running.catch(() => {});
	}, 15000);

	it("steer commit honors the abort epoch: abort during preflight blocks the enqueue", async () => {
		const gate = deferred();
		const hookEntered = deferred();
		const harness = await createHarness({
			streamMode: "hang",
			inputHandler: async (event) => {
				if (event.text === "steer-abort") {
					hookEntered.resolve();
					await gate.promise;
				}
			},
		});
		const running = harness.session.prompt("long-run");
		await waitFor(() => harness.session.isStreaming);
		const pending = harness.session.submitUserTurn({ text: "steer-abort", mode: "steer" });
		pending.catch(() => {});
		await hookEntered.promise;
		harness.session.signalAbort();
		gate.resolve();
		await expect(pending).rejects.toMatchObject({ code: "aborted_before_start" });
		expect(harness.session.getSteeringMessages()).toEqual([]);
		harness.session.clearQueue();
		await running.catch(() => {});
	}, 15000);

	it("a submit deferred behind agent_settled surfaces its admission error instead of a fake handled", async () => {
		let recorded: string | undefined;
		const harness = await createHarness({
			settledHandler: () => {
				void harness.session
					.submitUserTurn({ text: "deferred-stale", mode: "prompt", admissionFence: () => false })
					.then((result) => {
						recorded = `ok:${result.admissionState}`;
					})
					.catch((error: unknown) => {
						recorded = `err:${(error as AdmissionError).code}`;
					});
			},
		});
		await harness.session.prompt("trigger-settle");
		await waitFor(() => recorded !== undefined);
		expect(recorded).toBe("err:generation_stale");
	}, 15000);

	it("agent_settled handler awaiting a deferred submit expires bounded instead of hanging", async () => {
		let recorded: string | undefined;
		const harness = await createHarness({
			settledHandler: async () => {
				try {
					const result = await harness.session.submitUserTurn({ text: "settled-await", mode: "prompt" });
					recorded = `ok:${result.admissionState}`;
				} catch (error) {
					recorded = `err:${(error as AdmissionError).code}`;
				}
			},
		});
		await harness.session.prompt("trigger-settle");
		expect(recorded).toBe("err:reentrant_not_supported");
		// The timed-out deferred admission must not start a run during drain.
		await waitForIdle(harness.session);
		expect(harness.runStarts).toBe(1);
	}, 30000);

	it("a throwing agent_settled listener does not orphan deferred admissions", async () => {
		let recorded: string | undefined;
		const harness = await createHarness({
			settledHandler: () => {
				void harness.session
					.submitUserTurn({ text: "deferred-ok", mode: "prompt" })
					.then((result) => {
						recorded = `ok:${result.admissionState}`;
					})
					.catch((error: unknown) => {
						recorded = `err:${(error as AdmissionError).code}`;
					});
			},
		});
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") throw new Error("listener boom");
		});
		await harness.session.prompt("trigger-settle");
		await waitFor(() => recorded !== undefined);
		expect(recorded).toBe("ok:scheduled");
	}, 20000);

	it("queue_update observer throws do not fail committed steer/followUp enqueues", async () => {
		const harness = await createHarness({ streamMode: "hang" });
		const { session } = harness;
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "queue_update") throw new Error("observer boom");
		});
		const running = session.prompt("long-run");
		await waitFor(() => session.isStreaming);
		const steered = await session.submitUserTurn({ text: "steer-once", mode: "steer" });
		expect(steered.admissionState).toBe("steered");
		expect(session.getSteeringMessages()).toEqual(["steer-once"]);
		const queued = await session.submitUserTurn({ text: "follow-once", mode: "followUp" });
		expect(queued.admissionState).toBe("followUp-queued");
		expect(session.getFollowUpMessages()).toEqual(["follow-once"]);
		unsubscribe();
		session.signalAbort();
		session.clearQueue();
		await running.catch(() => {});
	}, 20000);

	it("signalAbort with a stale fence throws before epoch bump or signal", async () => {
		const harness = await createHarness({ streamMode: "hang" });
		const { session } = harness;
		const running = session.prompt("long-run");
		await waitFor(() => session.isStreaming);
		expect(() => session.signalAbort(() => false)).toThrow(AdmissionError);
		try {
			session.signalAbort(() => false);
		} catch (error) {
			expect((error as AdmissionError).code).toBe("generation_stale");
		}
		expect(session.isStreaming).toBe(true); // signal never reached the run
		// Epoch untouched: a later submit still commits normally.
		const steered = await session.submitUserTurn({ text: "still-alive", mode: "steer" });
		expect(steered.admissionState).toBe("steered");
		session.signalAbort();
		session.clearQueue();
		await running.catch(() => {});
	}, 20000);

	it("submit acks scheduled at commit without waiting for run preparation", async () => {
		const gate = deferred();
		const entered = deferred();
		const harness = await createHarness({
			beforeAgentStartHandler: async () => {
				entered.resolve();
				await gate.promise;
			},
		});
		const pending = harness.session.submitUserTurn({ text: "prepare-gated", mode: "prompt" });
		pending.catch(() => {});
		await entered.promise;
		// Preparation is still blocked inside before_agent_start, yet the ack
		// must already be definitive: commit happened synchronously before it.
		const raced = await Promise.race([
			pending.then((result) => `acked:${result.admissionState}`),
			delay(1000).then(() => "still-waiting"),
		]);
		expect(raced).toBe("acked:scheduled");
		gate.resolve();
		await waitForIdle(harness.session);
		expect(harness.runStarts).toBe(1);
	}, 20000);

	it("deferred admission expiring during a slow preflight never commits", async () => {
		let recorded: string | undefined;
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "deferred-slow") await delay(7000);
			},
			settledHandler: () => {
				void harness.session
					.submitUserTurn({ text: "deferred-slow", mode: "prompt" })
					.then((result) => {
						recorded = `ok:${result.admissionState}`;
					})
					.catch((error: unknown) => {
						recorded = `err:${(error as AdmissionError).code}`;
					});
			},
		});
		await harness.session.prompt("trigger-settle");
		await waitFor(() => recorded !== undefined, 15000);
		expect(recorded).toBe("err:reentrant_not_supported");
		// Let the slow hook return and reach the commit point: expiry must win.
		await delay(2000);
		await waitForIdle(harness.session);
		expect(harness.runStarts).toBe(1);
	}, 30000);

	it("prepare failure after the scheduled ack emits agent_settled with the error message, exactly once", async () => {
		const harness = await createHarness({});
		const { session } = harness;
		(session as unknown as { _prepareRun: () => Promise<never> })._prepareRun = async () => {
			throw new Error("prepare boom");
		};
		const settledEvents: Array<{ aborted: boolean; error?: string }> = [];
		session.subscribe((event) => {
			if (event.type === "agent_settled") settledEvents.push(event);
		});
		const result = await session.submitUserTurn({ text: "prepare-fails", mode: "prompt" });
		expect(result.admissionState).toBe("scheduled");
		await waitForIdle(session);
		expect(settledEvents).toHaveLength(1);
		expect(settledEvents[0].error).toBe("prepare boom");
		expect(harness.runStarts).toBe(0);
		// Ordinary settle keeps the original shape: no error field.
		delete (session as unknown as { _prepareRun?: unknown })._prepareRun;
		await session.prompt("normal-after");
		await waitForIdle(session);
		expect(settledEvents).toHaveLength(2);
		expect(settledEvents[1].error).toBeUndefined();
	}, 20000);

	it("a throwing settle listener does not starve later listeners", async () => {
		const harness = await createHarness({});
		const { session } = harness;
		const received: string[] = [];
		session.subscribe((event) => {
			if (event.type === "agent_settled") throw new Error("first listener boom");
		});
		session.subscribe((event) => {
			if (event.type === "agent_settled") received.push("second-listener");
		});
		await session.prompt("settle-isolation");
		await waitForIdle(session);
		expect(received).toEqual(["second-listener"]);
	}, 20000);

	it("queue_update fires only after the queue mutation is visible", async () => {
		const harness = await createHarness({ streamMode: "hang" });
		const { session } = harness;
		const snapshots: Array<{ steering: string[]; agentQueued: boolean }> = [];
		session.subscribe((event) => {
			if (event.type === "queue_update") {
				snapshots.push({
					steering: [...session.getSteeringMessages()],
					agentQueued: session.agent.hasQueuedMessages(),
				});
			}
		});
		const running = session.prompt("long-run");
		await waitFor(() => session.isStreaming);
		await session.submitUserTurn({ text: "ordered-steer", mode: "steer" });
		expect(snapshots.length).toBeGreaterThan(0);
		expect(snapshots[0].steering).toContain("ordered-steer");
		// Emit happens after BOTH mutations: the agent queue already holds the message.
		expect(snapshots[0].agentQueued).toBe(true);
		session.signalAbort();
		session.clearQueue();
		await running.catch(() => {});
	}, 15000);
});

describe("submitUserTurn slash authority and compaction", () => {
	it("leading-slash text is refused on the submit lane and never executes the command", async () => {
		const commandRuns: string[] = [];
		const harness = await createHarness({ registerTestCommand: true, commandRuns });
		await expect(harness.session.submitUserTurn({ text: "/gatecmd", mode: "prompt" })).rejects.toMatchObject({
			code: "slash_not_supported",
		});
		await expect(harness.session.submitUserTurn({ text: "/skill:some-skill", mode: "prompt" })).rejects.toMatchObject(
			{ code: "slash_not_supported" },
		);
		expect(commandRuns).toEqual([]);
		expect(harness.runStarts).toBe(0);

		// Regression: the public local lane still executes extension commands.
		await harness.session.prompt("/gatecmd");
		expect(commandRuns).toEqual(["gatecmd"]);
	}, 15000);

	it("hook-transformed slash text is refused (bridge decides on post-hook text)", async () => {
		const harness = await createHarness({
			inputHandler: async (event) => {
				if (event.text === "transform-me") return { action: "transform", text: "/gatecmd now" };
			},
		});
		await expect(harness.session.submitUserTurn({ text: "transform-me", mode: "prompt" })).rejects.toMatchObject({
			code: "slash_not_supported",
		});
		expect(harness.runStarts).toBe(0);
	}, 15000);

	it("compaction in progress rejects the submit lane as compaction_rejected", async () => {
		const harness = await createHarness({});
		(harness.session as unknown as { _compactionAbortController: AbortController })._compactionAbortController =
			new AbortController();
		await expect(harness.session.submitUserTurn({ text: "during-compaction", mode: "prompt" })).rejects.toMatchObject(
			{
				code: "compaction_rejected",
			},
		);
		await expect(harness.session.prompt("during-compaction")).rejects.toThrow("compaction is in progress");
	}, 15000);
});
