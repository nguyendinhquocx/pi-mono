import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Model, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

/** Text of every user-role message in a provider request input snapshot (post convertToLlm). */
function providerUserTexts(context: TranscriptContext): string[] {
	return context.messages.filter((message) => message.role === "user").map((message) => getMessageText(message));
}

/** How many provider requests contain the marker in a user-role message. */
function countMarkerAcrossRequests(requests: TranscriptContext[], marker: string): number {
	return requests.reduce((count, context) => {
		return count + providerUserTexts(context).filter((text) => text === marker).length;
	}, 0);
}

/** Custom-message transcript entries, in branch order. */
function customEntries(
	harness: Harness,
): Array<{ id: string; customType: string; content: unknown; details: unknown }> {
	return harness.sessionManager
		.getBranch()
		.filter((entry): entry is Extract<typeof entry, { type: "custom_message" }> => entry.type === "custom_message")
		.map((entry) => ({ id: entry.id, customType: entry.customType, content: entry.content, details: entry.details }));
}

function customText(entry: { content: unknown }): string {
	if (typeof entry.content === "string") return entry.content;
	return (entry.content as Array<{ type: string; text?: string }>)
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
}

function seedCompactableTranscript(harness: Harness): void {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const model = harness.session.model!;
	const timestamp = Date.now();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "old message to compact" }],
		timestamp: timestamp - 1000,
	});
	harness.sessionManager.appendMessage({
		...fauxAssistantMessage("old assistant response"),
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: timestamp - 500,
	});
}

/**
 * Harness whose `wait` tool returns immediately on its first execution and blocks until
 * released (or aborts) on later executions — the streaming window where Esc lands.
 */
async function createBlockingHarness(options?: { extensionFactories?: Array<(pi: ExtensionAPI) => void> }): Promise<{
	harness: Harness;
	release: () => void;
	waitForSecondTool: Promise<void>;
	promptPromise: Promise<void>;
}> {
	let firstExecutionDone = false;
	let releaseSecond: (() => void) | undefined;
	const secondBlocked = new Promise<void>((resolve) => {
		releaseSecond = resolve;
	});
	const waitTool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for release",
		parameters: Type.Object({}),
		execute: async (_id, _args, signal) => {
			if (!firstExecutionDone) {
				firstExecutionDone = true;
				return { content: [{ type: "text", text: "first done" }], details: {} };
			}
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => reject(new Error("aborted"));
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
				secondBlocked.then(() => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				});
			});
			return { content: [{ type: "text", text: "second done" }], details: {} };
		},
	};
	const harness = await createHarness({
		tools: [waitTool],
		extensionFactories: options?.extensionFactories,
	});
	const waitForSecondTool = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait" && firstExecutionDone) {
				unsubscribe();
				resolve();
			}
		});
	});
	return {
		harness,
		release: () => releaseSecond?.(),
		waitForSecondTool,
		promptPromise: harness.session.prompt("start"),
	};
}

describe("AgentSession Esc delivery (abort recovery)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("delivers a 15-item mixed burst in ONE recovery request, each marker exactly once", async () => {
		const requests: TranscriptContext[] = [];
		let extensionApi: ExtensionAPI | undefined;
		const waiting = await createBlockingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		const { harness, waitForSecondTool, promptPromise, release } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovery handled the batch");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("next real user turn");
			},
		]);

		await waitForSecondTool;
		// Mixed burst while the second tool blocks: 12 subagent-style results, a context-only
		// notification, an extension user follow-up — plus one nextTurn aside that must NOT join.
		for (let index = 1; index <= 12; index++) {
			extensionApi?.sendMessage({
				customType: `subagent-${((index - 1) % 3) + 1}`,
				content: `result-${index}`,
				display: true,
				details: { id: `r${index}` },
			});
		}
		extensionApi?.sendMessage(
			{ customType: "note", content: "no-trigger-note", display: true, details: { id: "note" } },
			{ triggerTurn: false },
		);
		await harness.session.sendUserMessage("user-follow-up", { deliverAs: "followUp" });
		extensionApi?.sendMessage(
			{ customType: "aside", content: "next-turn-aside", display: true },
			{ deliverAs: "nextTurn" },
		);

		// Esc: TUI-only queue restore, abort, then recover everything owned before the cutoff.
		harness.session.clearQueueForAbort();
		void harness.session.abortForEscape();
		await harness.session.waitForIdle();

		for (let index = 1; index <= 12; index++) {
			expect(countMarkerAcrossRequests(requests, `result-${index}`), `result-${index} exactly once`).toBe(1);
		}
		expect(countMarkerAcrossRequests(requests, "no-trigger-note")).toBe(1);
		expect(countMarkerAcrossRequests(requests, "user-follow-up")).toBe(1);
		expect(countMarkerAcrossRequests(requests, "next-turn-aside")).toBe(0);

		// Transcript keeps exactly one canonical entry per delivered item, with metadata.
		const entries = customEntries(harness);
		for (let index = 1; index <= 12; index++) {
			const matching = entries.filter((entry) => customText(entry) === `result-${index}`);
			expect(matching, `one transcript entry for result-${index}`).toHaveLength(1);
			expect(matching[0]?.customType).toBe(`subagent-${((index - 1) % 3) + 1}`);
			expect(matching[0]?.details).toEqual({ id: `r${index}` });
			expect(matching[0]?.id).toBeTruthy();
		}
		// Canonical entry IDs remain one-per-result, with no repeated appends.
		const resultEntryIds = entries.filter((entry) => /^result-\d+$/.test(customText(entry))).map((entry) => entry.id);
		expect(new Set(resultEntryIds).size).toBe(12);
		// The extension user follow-up persists as a user message entry exactly once.
		expect(
			harness.session.messages.filter(
				(message) => message.role === "user" && getMessageText(message) === "user-follow-up",
			),
		).toHaveLength(1);
		expect(entries.filter((entry) => customText(entry) === "next-turn-aside")).toHaveLength(0);

		// The kept nextTurn aside joins the next real user prompt, exactly once.
		await harness.session.prompt("real user turn");
		expect(countMarkerAcrossRequests(requests, "next-turn-aside")).toBe(1);
		expect(customEntries(harness).filter((entry) => customText(entry) === "next-turn-aside")).toHaveLength(1);

		release();
		await promptPromise;
		expect(harness.session.isIdle).toBe(true);
	});

	it("keeps the external initiating message once when Esc lands during before_agent_start", async () => {
		const requests: TranscriptContext[] = [];
		let releasePreflight: (() => void) | undefined;
		const preflightBlocked = new Promise<void>((resolve) => {
			releasePreflight = resolve;
		});
		let resolveEntered: (() => void) | undefined;
		const entered = new Promise<void>((resolve) => {
			resolveEntered = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						resolveEntered?.();
						await preflightBlocked;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("initiator recovered");
			},
		]);

		const runPromise = harness.session.sendCustomMessage(
			{
				customType: "initiator",
				content: "initiator-result",
				display: true,
				details: { id: "init" },
			},
			{ triggerTurn: true },
		);
		await entered;
		void harness.session.abortForEscape();
		releasePreflight?.();
		await runPromise;
		await harness.session.waitForIdle();

		// The run never produced a settled request; the recovery request is the only one and it
		// contains the initiating delivery exactly once.
		expect(requests).toHaveLength(1);
		expect(providerUserTexts(requests[0]).filter((text) => text === "initiator-result")).toHaveLength(1);
		const entries = customEntries(harness);
		expect(entries.filter((entry) => customText(entry) === "initiator-result")).toHaveLength(1);
		expect(entries[0]?.details).toEqual({ id: "init" });
	});

	it("keeps a sendUserMessage-initiated run's message once when Esc lands during before_agent_start", async () => {
		const requests: TranscriptContext[] = [];
		let releasePreflight: (() => void) | undefined;
		const preflightBlocked = new Promise<void>((resolve) => {
			releasePreflight = resolve;
		});
		let resolveEntered: (() => void) | undefined;
		const entered = new Promise<void>((resolve) => {
			resolveEntered = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						resolveEntered?.();
						await preflightBlocked;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("user initiator recovered");
			},
		]);

		const runPromise = harness.session.sendUserMessage("user-initiator-result");
		await entered;
		void harness.session.abortForEscape();
		releasePreflight?.();
		await runPromise;
		await harness.session.waitForIdle();

		expect(requests).toHaveLength(1);
		expect(providerUserTexts(requests[0]).filter((text) => text === "user-initiator-result")).toHaveLength(1);
	});

	it("includes callbacks received during recovery before_agent_start preflight in the frozen request", async () => {
		const requests: TranscriptContext[] = [];
		let releaseRecoveryPreflight: (() => void) | undefined;
		const recoveryPreflight = new Promise<void>((resolve) => {
			releaseRecoveryPreflight = resolve;
		});
		let resolveRecoveryEntered: (() => void) | undefined;
		const recoveryEntered = new Promise<void>((resolve) => {
			resolveRecoveryEntered = resolve;
		});
		let extensionApi: ExtensionAPI | undefined;
		const waiting = await createBlockingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.on("before_agent_start", async (event) => {
						if (event.messageType !== "custom") return;
						resolveRecoveryEntered?.();
						await recoveryPreflight;
					});
				},
			],
		});
		const { harness, waitForSecondTool, promptPromise, release } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovery batch complete");
			},
		]);

		await waitForSecondTool;
		extensionApi?.sendMessage({ customType: "first", content: "received-before-esc", display: true });
		harness.session.clearQueueForAbort();
		void harness.session.abortForEscape();
		await recoveryEntered;

		extensionApi?.sendMessage({ customType: "during", content: "received-during-preflight", display: true });
		await harness.session.sendUserMessage("user-during-preflight", { deliverAs: "followUp" });
		releaseRecoveryPreflight?.();
		await harness.session.waitForIdle();

		const recoveryRequest = requests.find((context) => providerUserTexts(context).includes("received-before-esc"));
		expect(recoveryRequest).toBeDefined();
		for (const marker of ["received-before-esc", "received-during-preflight", "user-during-preflight"]) {
			expect(providerUserTexts(recoveryRequest!).filter((text) => text === marker)).toHaveLength(1);
		}
		for (const marker of ["received-before-esc", "received-during-preflight", "user-during-preflight"]) {
			expect(countMarkerAcrossRequests(requests, marker)).toBe(1);
		}

		release();
		await promptPromise;
	});

	it("waits for an input hook that began before Esc and recovers only its transformed payload", async () => {
		const requests: TranscriptContext[] = [];
		let resolveInputEntered: (() => void) | undefined;
		const inputEntered = new Promise<void>((resolve) => {
			resolveInputEntered = resolve;
		});
		let releaseInput: (() => void) | undefined;
		const inputGate = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const waiting = await createBlockingHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.source !== "extension" || event.text !== "raw-before-esc") return;
						resolveInputEntered?.();
						await inputGate;
						return { action: "transform", text: "transformed-after-esc" };
					});
				},
			],
		});
		const { harness, waitForSecondTool, promptPromise, release } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovered transformed input");
			},
		]);

		await waitForSecondTool;
		const admission = harness.session.sendUserMessage("raw-before-esc", { deliverAs: "steer" });
		await inputEntered;
		let resolveOriginalRunSettled: (() => void) | undefined;
		const originalRunSettled = new Promise<void>((resolve) => {
			resolveOriginalRunSettled = resolve;
		});
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "agent_settled" && event.aborted) {
				unsubscribe();
				resolveOriginalRunSettled?.();
			}
		});
		harness.session.clearQueueForAbort();
		const abort = harness.session.abortForEscape();
		await originalRunSettled;
		expect(harness.session.isStreaming).toBe(false);
		expect(harness.session.isIdle).toBe(false);
		expect(harness.session.hasPendingMessages()).toBe(true);
		releaseInput?.();
		await admission;
		await abort;
		await harness.session.waitForIdle();

		const recovered = requests.find((context) => providerUserTexts(context).includes("transformed-after-esc"));
		expect(recovered).toBeDefined();
		expect(providerUserTexts(recovered!).filter((text) => text === "transformed-after-esc")).toHaveLength(1);
		expect(countMarkerAcrossRequests(requests, "transformed-after-esc")).toBe(1);
		expect(countMarkerAcrossRequests(requests, "raw-before-esc")).toBe(0);
		release();
		await promptPromise;
	});

	it("routes a callback injected during provider transforms to the NEXT request", async () => {
		const requests: TranscriptContext[] = [];
		let extensionApi: ExtensionAPI | undefined;
		let injected = false;
		const waiting = await createBlockingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.on("context", (event) => {
						// Runs inside transformContext — after the logical request freeze. Only fire in
						// the recovery request, whose context already carries the batched result.
						if (injected) return;
						const hasBatch = event.messages.some(
							(message) => message.role === "custom" && getMessageText(message) === "before-esc",
						);
						if (!hasBatch) return;
						injected = true;
						extensionApi?.sendMessage({
							customType: "late",
							content: "late-after-cutoff",
							display: true,
							details: { id: "late" },
						});
					});
				},
			],
		});
		const { harness, waitForSecondTool, promptPromise, release } = waiting;
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovery first");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovery second");
			},
		]);

		await waitForSecondTool;
		extensionApi?.sendMessage({
			customType: "result",
			content: "before-esc",
			display: true,
			details: { id: "early" },
		});
		harness.session.clearQueueForAbort();
		void harness.session.abortForEscape();
		await harness.session.waitForIdle();

		// The frozen recovery request excludes the late callback; the next request carries it once.
		const recoveryIndex = requests.findIndex((context) => providerUserTexts(context).includes("before-esc"));
		expect(recoveryIndex).toBeGreaterThan(0);
		expect(providerUserTexts(requests[recoveryIndex]).filter((text) => text === "late-after-cutoff")).toHaveLength(0);
		expect(countMarkerAcrossRequests(requests, "late-after-cutoff")).toBe(1);

		release();
		await promptPromise;
	});

	it("persists a no-trigger-only recovery snapshot without an extra model call", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const waiting = await createBlockingHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		const { harness, waitForSecondTool, promptPromise, release } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
		]);

		await waitForSecondTool;
		const callsBefore = harness.faux.state.callCount;
		extensionApi?.sendMessage(
			{ customType: "note", content: "silent-note", display: true, details: { id: "note" } },
			{ triggerTurn: false },
		);
		harness.session.clearQueueForAbort();
		void harness.session.abortForEscape();
		await harness.session.waitForIdle();

		// No phantom post-abort request ran; the no-trigger snapshot was persisted only.
		expect(harness.faux.state.callCount).toBe(callsBefore);
		const matching = customEntries(harness).filter((entry) => customText(entry) === "silent-note");
		expect(matching).toHaveLength(1);
		expect(matching[0]?.details).toEqual({ id: "note" });

		release();
		await promptPromise;
	});

	it("snapshots sendUserMessage image objects at API receipt while input hooks are async", async () => {
		const requests: TranscriptContext[] = [];
		let resolveInputEntered: (() => void) | undefined;
		const inputEntered = new Promise<void>((resolve) => {
			resolveInputEntered = resolve;
		});
		let releaseInput: (() => void) | undefined;
		const inputGate = new Promise<void>((resolve) => {
			releaseInput = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.source === "extension") {
							resolveInputEntered?.();
							await inputGate;
						}
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("image received");
			},
		]);
		const originalImage = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
			mimeType: "image/png",
		};
		const sendPromise = harness.session.sendUserMessage([
			{ type: "text", text: "describe receipt image" },
			originalImage,
		]);
		await inputEntered;
		originalImage.data = "mutated-after-receipt";
		originalImage.mimeType = "text/plain";
		releaseInput?.();
		await sendPromise;

		const userMessage = requests[0]?.messages.find((message) => message.role === "user");
		expect(userMessage).toBeDefined();
		const imageBlocks =
			userMessage?.role === "user" && Array.isArray(userMessage.content)
				? userMessage.content.filter((part) => part.type === "image")
				: [];
		expect(imageBlocks).toHaveLength(1);
		expect(imageBlocks[0]?.mimeType).toBe("image/png");
		expect(imageBlocks[0]?.data).not.toBe("mutated-after-receipt");
	});

	it("keeps an omitted custom trigger idle when manual compaction is Escape-cancelled", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		seedCompactableTranscript(harness);
		let releaseSummary: (() => void) | undefined;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		let resolveSummaryStarted: (() => void) | undefined;
		const summaryStarted = new Promise<void>((resolve) => {
			resolveSummaryStarted = resolve;
		});
		let recoveryCalls = 0;
		harness.setResponses([
			async () => {
				resolveSummaryStarted?.();
				await summaryGate;
				return fauxAssistantMessage("summary cancelled by Esc");
			},
			(_context) => {
				recoveryCalls++;
				return fauxAssistantMessage("must not run for idle omitted trigger");
			},
		]);
		let resolveCompactionStart: (() => void) | undefined;
		const compactionStarted = new Promise<void>((resolve) => {
			resolveCompactionStart = resolve;
		});
		harness.session.subscribe((event) => {
			if (event.type === "compaction_start") resolveCompactionStart?.();
		});
		const compact = harness.session.compact().catch(() => undefined);
		await compactionStarted;
		await summaryStarted;
		await harness.session.sendCustomMessage({
			customType: "idle-notification",
			content: "idle-omitted-trigger",
			display: true,
			details: { id: "idle-note" },
		});
		harness.session.abortCompactionForEscape();
		releaseSummary?.();
		await compact;
		await harness.session.waitForIdle();

		expect(recoveryCalls).toBe(0);
		const entries = customEntries(harness).filter((entry) => customText(entry) === "idle-omitted-trigger");
		expect(entries).toHaveLength(1);
		expect(entries[0]?.details).toEqual({ id: "idle-note" });
		expect(harness.session.isIdle).toBe(true);
	});

	it("continues the async compaction batch after one admission failure and collects callbacks before cutoff", async () => {
		const requests: TranscriptContext[] = [];
		let extensionApi: ExtensionAPI | undefined;
		let resolveBatchInputEntered: (() => void) | undefined;
		const batchInputEntered = new Promise<void>((resolve) => {
			resolveBatchInputEntered = resolve;
		});
		let releaseBatchInput: (() => void) | undefined;
		const batchInputGate = new Promise<void>((resolve) => {
			releaseBatchInput = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.on("input", async (event) => {
						if (event.source !== "extension" || event.text !== "batch-user") return;
						resolveBatchInputEntered?.();
						await batchInputGate;
						pi.sendMessage(
							{ customType: "late-callback", content: "callback-from-admission", display: true },
							{ triggerTurn: true },
						);
						return { action: "transform", text: "transformed-batch-user" };
					});
					pi.on("before_agent_start", (event) => {
						if (event.messageType === "custom") resolveTriggerReady?.(getMessageText(event.message));
					});
				},
			],
		});
		harnesses.push(harness);
		seedCompactableTranscript(harness);
		let releaseSummary: (() => void) | undefined;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		let resolveSummaryStarted: (() => void) | undefined;
		const summaryStarted = new Promise<void>((resolve) => {
			resolveSummaryStarted = resolve;
		});
		let resolveTriggerReady: ((text: string) => void) | undefined;
		const triggerReady = new Promise<string>((resolve) => {
			resolveTriggerReady = resolve;
		});
		harness.setResponses([
			async () => {
				resolveSummaryStarted?.();
				await summaryGate;
				return fauxAssistantMessage("summary cancelled by Esc");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("batch response");
			},
		]);
		const compactStarted = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsubscribe();
					resolve();
				}
			});
		});
		const compact = harness.session.compact().catch(() => undefined);
		await compactStarted;
		await summaryStarted;

		// The first deferred user item deliberately fails; a later trigger and no-trigger note
		// must remain in the batch and still reach the one provider request.
		const originalPreparePrompt = Reflect.get(harness.session, "_preparePrompt") as (
			...args: unknown[]
		) => Promise<unknown>;
		Reflect.set(harness.session, "_preparePrompt", async (text: string, ...args: unknown[]) => {
			if (text === "batch-failure") throw new Error("forced batch admission failure");
			return Reflect.apply(originalPreparePrompt, harness.session, [text, ...args]) as Promise<unknown>;
		});
		await harness.session.sendUserMessage("batch-failure", { deliverAs: "steer" });
		await extensionApi?.sendMessage(
			{ customType: "idle-note", content: "batch-no-trigger-note", display: true },
			{ triggerTurn: false },
		);
		await extensionApi?.sendMessage(
			{ customType: "early-trigger", content: "first-trigger", display: true },
			{ triggerTurn: true },
		);
		const originalImage = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
			mimeType: "image/png",
		};
		await harness.session.sendUserMessage([{ type: "text", text: "batch-user" }, originalImage], {
			deliverAs: "followUp",
		});
		originalImage.data = "mutated-after-receipt";

		harness.session.abortCompactionForEscape();
		releaseSummary?.();
		await batchInputEntered;
		// The preflight hook itself emits a new callback while the collector is awaiting it.
		releaseBatchInput?.();
		await compact;
		await harness.session.waitForIdle();
		const triggerText = await triggerReady;
		expect(triggerText).toBe("first-trigger");
		const queueErrors = harness.eventsOfType("compaction_queue_error");
		expect(queueErrors).toHaveLength(1);
		expect(queueErrors[0]?.error).toContain("forced batch admission failure");
		expect(requests).toHaveLength(1);
		const providerTexts = providerUserTexts(requests[0]!);
		for (const marker of [
			"first-trigger",
			"batch-no-trigger-note",
			"transformed-batch-user",
			"callback-from-admission",
		]) {
			expect(providerTexts.filter((text) => text === marker)).toHaveLength(1);
		}
		expect(providerTexts.includes("batch-failure")).toBe(false);
		const providerImages = requests[0]!.messages.flatMap((message) =>
			message.role === "user" && Array.isArray(message.content)
				? message.content.filter((part) => part.type === "image")
				: [],
		);
		expect(providerImages).toHaveLength(1);
		expect(providerImages[0]?.data).not.toBe("mutated-after-receipt");
		expect(providerImages[0]?.mimeType).toBe("image/png");
	});

	it("pre-prompt automatic compaction Escape keeps TUI steering ahead of external recovery", async () => {
		const requests: TranscriptContext[] = [];
		let releaseSummary: (() => void) | undefined;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		let resolveMainStarted: (() => void) | undefined;
		const mainStarted = new Promise<void>((resolve) => {
			resolveMainStarted = resolve;
		});
		let releaseMain: (() => void) | undefined;
		const mainGate = new Promise<void>((resolve) => {
			releaseMain = resolve;
		});
		const harness = await createHarness();
		harnesses.push(harness);
		seedCompactableTranscript(harness);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		const internals = harness.session as unknown as {
			_checkCompaction: () => Promise<boolean>;
			_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
		};
		let injectPrePromptCompaction = true;
		vi.spyOn(internals, "_checkCompaction").mockImplementation(async () => {
			if (injectPrePromptCompaction) {
				injectPrePromptCompaction = false;
				await internals._runAutoCompaction("threshold", false);
			}
			return false;
		});
		harness.session.agent.finishTurn = async () => ({ action: "end" });
		harness.session.registerCompactionQueueParticipant({
			transferQueuedPrompts: () => [{ text: "pre-prompt TUI steering", mode: "steer" }],
		});
		harness.setResponses(
			Array.from({ length: 8 }, () => async (context) => {
				const serialized = JSON.stringify(context.messages);
				if (serialized.includes("context summarization assistant")) {
					await summaryGate;
					return fauxAssistantMessage("cancelled pre-prompt summary");
				}
				if (serialized.includes("pre-prompt external result")) {
					requests.push(context);
					return fauxAssistantMessage("external batch handled");
				}
				requests.push(context);
				resolveMainStarted?.();
				await mainGate;
				return fauxAssistantMessage("main prompt handled");
			}),
		);
		const compactionStarted = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const run = harness.session.prompt("pre-prompt real user input");
		await compactionStarted;
		await harness.session.sendCustomMessage(
			{ customType: "peer", content: "pre-prompt external result", display: true, details: { id: "peer" } },
			{ triggerTurn: true },
		);
		await harness.session.sendCustomMessage(
			{ customType: "note", content: "pre-prompt no-trigger note", display: true },
			{ triggerTurn: false },
		);
		harness.session.abortCompactionForEscape();
		releaseSummary?.();
		await mainStarted;
		const requestText = (context: TranscriptContext) => JSON.stringify(context.messages);
		const mainRequest = requests[0]!;
		expect(requestText(mainRequest)).toContain("pre-prompt real user input");
		expect(requestText(mainRequest)).toContain("pre-prompt TUI steering");
		expect(requestText(mainRequest)).not.toContain("pre-prompt external result");
		expect(requests).toHaveLength(1);

		releaseMain?.();
		await run;
		await harness.session.waitForIdle();
		const externalRequests = requests.filter((context) =>
			requestText(context).includes("pre-prompt external result"),
		);
		expect(externalRequests).toHaveLength(1);
		expect(requestText(externalRequests[0]!)).toContain("pre-prompt no-trigger note");
		expect(harness.session.isIdle).toBe(true);
	});

	it("between-turn automatic compaction Escape settles the TUI follow-up before external recovery", async () => {
		const requests: TranscriptContext[] = [];
		let releaseSummary: (() => void) | undefined;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		let resolveTuiStarted: (() => void) | undefined;
		const tuiStarted = new Promise<void>((resolve) => {
			resolveTuiStarted = resolve;
		});
		let releaseTui: (() => void) | undefined;
		const tuiGate = new Promise<void>((resolve) => {
			releaseTui = resolve;
		});
		const harness = await createHarness();
		harnesses.push(harness);
		seedCompactableTranscript(harness);
		let thresholdChecks = 0;
		const sessionInternals = harness.session as unknown as {
			_exceedsCompactionThreshold(model: Model<any>, projection: unknown): boolean;
		};
		vi.spyOn(sessionInternals, "_exceedsCompactionThreshold").mockImplementation(() => thresholdChecks++ === 0);
		harness.session.agent.finishTurn = async ({ message }) => {
			const text = getMessageText(message);
			if (text === "between-turn first response") return { action: "continue" };
			if (text === "between-turn TUI response") return { action: "end" };
			return undefined;
		};
		harness.session.registerCompactionQueueParticipant({
			transferQueuedPrompts: () => [{ text: "between-turn TUI follow-up", mode: "followUp" }],
		});
		harness.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("between-turn first response");
			},
			async () => {
				await summaryGate;
				return fauxAssistantMessage("cancelled between-turn summary");
			},
			async (context) => {
				requests.push(context);
				resolveTuiStarted?.();
				await tuiGate;
				return fauxAssistantMessage("between-turn TUI response");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("between-turn external batch");
			},
		]);
		const compactionStarted = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const run = harness.session.prompt("between-turn work");
		await compactionStarted;
		await harness.session.sendCustomMessage(
			{ customType: "peer", content: "between-turn external result", display: true, details: { id: "peer" } },
			{ triggerTurn: true },
		);
		await harness.session.sendCustomMessage(
			{ customType: "note", content: "between-turn no-trigger note", display: true, details: { id: "note" } },
			{ triggerTurn: false },
		);
		harness.session.abortCompactionForEscape();
		releaseSummary?.();
		await tuiStarted;
		const requestText = (context: TranscriptContext) => JSON.stringify(context.messages);
		const tuiRequest = requests.find((context) => requestText(context).includes("between-turn TUI follow-up"));
		expect(tuiRequest).toBeDefined();
		expect(requestText(tuiRequest!)).not.toContain("between-turn external result");
		expect(requests.some((context) => requestText(context).includes("between-turn external result"))).toBe(false);

		releaseTui?.();
		await run;
		await harness.session.waitForIdle();
		const externalRequests = requests.filter((context) =>
			requestText(context).includes("between-turn external result"),
		);
		expect(externalRequests).toHaveLength(1);
		expect(requestText(externalRequests[0]!)).toContain("between-turn no-trigger note");
		expect(harness.session.isIdle).toBe(true);
	});

	it("does not replay a delivery consumed by a retry that settled before a later Esc", async () => {
		const requests: TranscriptContext[] = [];
		let resolveToolStarted: (() => void) | undefined;
		const toolStarted = new Promise<void>((resolve) => {
			resolveToolStarted = resolve;
		});
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for Esc after retry success",
			parameters: Type.Object({}),
			execute: async (_id, _args, signal) => {
				resolveToolStarted?.();
				await new Promise<void>((_resolve, reject) => {
					const onAbort = () => reject(new Error("aborted"));
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});
				return { content: [{ type: "text", text: "not reached" }], details: {} };
			},
		};
		const harness = await createHarness({ tools: [waitTool] });
		harnesses.push(harness);
		harness.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
		harness.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("unexpected recovery replay");
			},
		]);

		const run = harness.session.sendCustomMessage(
			{ customType: "worker", content: "retry-consumed-result", display: true, details: { id: "retry" } },
			{ triggerTurn: true },
		);
		await toolStarted;
		await harness.session.abortForEscape();
		await run;

		expect(requests).toHaveLength(2);
		expect(providerUserTexts(requests[1]).filter((text) => text === "retry-consumed-result")).toHaveLength(1);
		expect(customEntries(harness).filter((entry) => customText(entry) === "retry-consumed-result")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
	});

	it("dispatches an expanded extension command once and never replays it as a prompt", async () => {
		let commandRuns = 0;
		const waiting = await createBlockingHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("recovery-test", {
						description: "Count command dispatches",
						handler: async () => {
							commandRuns++;
						},
					});
				},
			],
		});
		const { harness, waitForSecondTool, promptPromise, release } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
		]);

		await waitForSecondTool;
		await harness.session.sendUserMessage("/recovery-test run", {
			deliverAs: "steer",
			expandPromptTemplates: true,
		});
		expect(commandRuns).toBe(1);
		harness.session.clearQueueForAbort();
		void harness.session.abortForEscape();
		await harness.session.waitForIdle();
		expect(commandRuns).toBe(1);
		expect(
			harness.session.messages.some(
				(message) => message.role === "user" && getMessageText(message).includes("/recovery-test"),
			),
		).toBe(false);

		release();
		await promptPromise;
	});

	it("carries a mid-run persisted notification exactly once, without a duplicate transcript entry", async () => {
		const requests: TranscriptContext[] = [];
		let sessionRef: Harness["session"] | undefined;
		let firstExecutionDone = false;
		let releaseSecond: (() => void) | undefined;
		const secondBlocked = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		const harness = await createHarness({
			tools: [
				{
					name: "wait",
					label: "Wait",
					description: "Wait",
					parameters: Type.Object({}),
					execute: async (_id, _args, signal) => {
						if (!firstExecutionDone) {
							firstExecutionDone = true;
							// Persist a context-only notification mid-run; the turn_end flush persists it.
							await sessionRef?.sendCustomMessage(
								{ customType: "note", content: "mid-run-note", display: true, details: { id: "note" } },
								{ triggerTurn: false },
							);
							return { content: [{ type: "text", text: "first done" }], details: {} };
						}
						await new Promise<void>((resolve, reject) => {
							const onAbort = () => reject(new Error("aborted"));
							if (signal?.aborted) onAbort();
							else signal?.addEventListener("abort", onAbort, { once: true });
							secondBlocked.then(() => {
								signal?.removeEventListener("abort", onAbort);
								resolve();
							});
						});
						return { content: [{ type: "text", text: "second done" }], details: {} };
					},
				},
			],
		});
		harnesses.push(harness);
		sessionRef = harness.session;

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovered");
			},
		]);
		const promptPromise = harness.session.prompt("start");
		// Wait for the second tool execution (the first turn already flushed/persisted the note).
		await new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start" && event.toolName === "wait" && firstExecutionDone) {
					unsubscribe();
					resolve();
				}
			});
		});
		expect(customEntries(harness).filter((entry) => customText(entry) === "mid-run-note")).toHaveLength(1);

		// One queued trigger result + Esc while the second tool blocks.
		await harness.session.sendCustomMessage({
			customType: "result",
			content: "queued-result",
			display: true,
			details: { id: "r1" },
		});
		void harness.session.abortForEscape();
		await harness.session.waitForIdle();

		// The note lives on the transcript, so its projected history appears in later request
		// contexts. The guarantees under test: appended exactly once, carried by the settled
		// pre-Esc request, never re-APPENDED by recovery (single transcript entry), and the
		// delivery record reconciles through its canonical entry id so recovery never
		// re-materializes it.
		const recoveryIndex = requests.findIndex((context) => providerUserTexts(context).includes("queued-result"));
		expect(recoveryIndex).toBeGreaterThan(0);
		const settledNoteIndex = requests.findIndex((context) => providerUserTexts(context).includes("mid-run-note"));
		expect(settledNoteIndex).toBeGreaterThan(-1);
		expect(settledNoteIndex).toBeLessThan(recoveryIndex);
		expect(providerUserTexts(requests[settledNoteIndex]).filter((text) => text === "mid-run-note")).toHaveLength(1);
		expect(customEntries(harness).filter((entry) => customText(entry) === "mid-run-note")).toHaveLength(1);
		expect(countMarkerAcrossRequests(requests, "queued-result")).toBe(1);
		await promptPromise;
		releaseSecond?.();
	});

	it("does not replay handled input or pre-admission errors, and delivers the transformed payload once", async () => {
		const requests: TranscriptContext[] = [];
		let hookRuns = 0;
		const waiting = await createBlockingHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						hookRuns++;
						if (event.source !== "extension") return;
						return { action: "transform", text: `transformed:${event.text}` };
					});
				},
			],
		});
		const { harness, waitForSecondTool, promptPromise, release } = waiting;
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovered");
			},
		]);

		await waitForSecondTool;
		// Streaming without deliverAs still throws; its delivery is never replayed into recovery.
		await expect(harness.session.sendUserMessage("no-delivery")).rejects.toThrow();

		// Transformed payload queued before Esc.
		await harness.session.sendUserMessage("queued-raw", { deliverAs: "steer" });
		const hooksBeforeEsc = hookRuns;
		harness.session.clearQueueForAbort();
		void harness.session.abortForEscape();
		await harness.session.waitForIdle();

		const recoveryRequest = requests.find((context) => providerUserTexts(context).includes("transformed:queued-raw"));
		expect(recoveryRequest).toBeDefined();
		expect(countMarkerAcrossRequests(requests, "transformed:queued-raw")).toBe(1);
		expect(countMarkerAcrossRequests(requests, "queued-raw")).toBe(0);
		// Input hooks ran exactly once for the queued delivery — recovery never reruns them.
		expect(hookRuns).toBe(hooksBeforeEsc);

		// Handled input: hooks consumed the payload; no prompt exists, nothing queued, session idle.
		const handledHarness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.source !== "extension" || event.text !== "swallow") return;
						return { action: "handled" };
					});
				},
			],
		});
		harnesses.push(handledHarness);
		await expect(handledHarness.session.sendUserMessage("swallow", { deliverAs: "steer" })).resolves.toBeUndefined();
		expect(handledHarness.session.isIdle).toBe(true);
		expect(handledHarness.session.hasPendingMessages()).toBe(false);

		release();
		await promptPromise;
	});

	it("delivers externals stranded by a TUI interrupt in ONE batch after the TUI settles", async () => {
		const requests: TranscriptContext[] = [];
		let resolveStrandEntered: (() => void) | undefined;
		const strandEntered = new Promise<void>((resolve) => {
			resolveStrandEntered = resolve;
		});
		let releaseStrand: (() => void) | undefined;
		const strandGate = new Promise<void>((resolve) => {
			releaseStrand = resolve;
		});
		let releaseSummary: (() => void) | undefined;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		let resolveSummaryStarted: (() => void) | undefined;
		const summaryStarted = new Promise<void>((resolve) => {
			resolveSummaryStarted = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.source !== "extension") return;
						if (event.text === "strand-1") return { action: "transform", text: "stranded-1" };
						if (event.text === "strand-2") {
							resolveStrandEntered?.();
							await strandGate;
							return { action: "transform", text: "stranded-2" };
						}
						return;
					});
				},
			],
		});
		harnesses.push(harness);
		seedCompactableTranscript(harness);
		harness.setResponses([
			async () => {
				resolveSummaryStarted?.();
				await summaryGate;
				return fauxAssistantMessage("summary cancelled by Esc");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("tui settled");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("stranded batch delivered");
			},
		]);
		const compactStarted = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "compaction_start") {
					unsubscribe();
					resolve();
				}
			});
		});
		const compact = harness.session.compact().catch(() => undefined);
		await compactStarted;
		await summaryStarted;
		await harness.session.sendUserMessage("strand-1", { deliverAs: "steer" });
		await harness.session.sendUserMessage("strand-2", { deliverAs: "steer" });

		harness.session.abortCompactionForEscape();
		releaseSummary?.();
		// The collector has taken strand-1 and is awaiting strand-2's input hook. A TUI prompt
		// interrupts collection. The TUI run must settle first, then both stranded externals
		// reach the ONE batch request instead of stranding forever. The gate must be released
		// before awaiting `compact`: the compaction promise resolves only after the drain
		// (which is waiting on the hook) completes.
		await strandEntered;
		harness.session.deferUserPrompt("tui-now", "followUp");
		releaseStrand?.();
		await compact;
		await harness.session.waitForIdle();

		const tuiIndex = requests.findIndex((context) => providerUserTexts(context).includes("tui-now"));
		const batchIndex = requests.findIndex((context) => providerUserTexts(context).includes("stranded-1"));
		expect(tuiIndex).toBeGreaterThan(-1);
		expect(batchIndex).toBeGreaterThan(tuiIndex);
		expect(providerUserTexts(requests[batchIndex]).filter((text) => text === "stranded-2")).toHaveLength(1);
		expect(countMarkerAcrossRequests(requests, "stranded-1")).toBe(1);
		expect(countMarkerAcrossRequests(requests, "stranded-2")).toBe(1);
		expect(countMarkerAcrossRequests(requests, "strand-1")).toBe(0);
		expect(countMarkerAcrossRequests(requests, "strand-2")).toBe(0);
		expect(harness.session.isIdle).toBe(true);
	});

	it("an explicit queue clear releases dropped delivery records so recovery cannot re-deliver them", async () => {
		const requests: TranscriptContext[] = [];
		const { harness, release, waitForSecondTool, promptPromise } = await createBlockingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("recovered");
			},
		]);
		await waitForSecondTool;
		await harness.session.sendUserMessage("drop-me", { deliverAs: "steer" });
		harness.session.clearQueue();
		await harness.session.sendCustomMessage({
			customType: "result",
			content: "keep-me",
			display: true,
			details: { id: "keep" },
		});
		void harness.session.abortForEscape();
		await harness.session.waitForIdle();

		expect(countMarkerAcrossRequests(requests, "drop-me")).toBe(0);
		expect(countMarkerAcrossRequests(requests, "keep-me")).toBe(1);
		await promptPromise;
		release();
	});

	it("waitForIdle resolves when an in-flight admission finishes handled without starting a run", async () => {
		let resolveHookEntered: (() => void) | undefined;
		const hookEntered = new Promise<void>((resolve) => {
			resolveHookEntered = resolve;
		});
		let releaseHook: (() => void) | undefined;
		const hookGate = new Promise<void>((resolve) => {
			releaseHook = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.source !== "extension" || event.text !== "slow-swallow") return;
						resolveHookEntered?.();
						await hookGate;
						return { action: "handled" };
					});
				},
			],
		});
		harnesses.push(harness);
		const admission = harness.session.sendUserMessage("slow-swallow", { deliverAs: "steer" });
		await hookEntered;
		expect(harness.session.isIdle).toBe(false);
		const idlePromise = harness.session.waitForIdle();
		releaseHook?.();
		await admission;
		await idlePromise;
		expect(harness.session.isIdle).toBe(true);
		expect(harness.session.hasPendingMessages()).toBe(false);
	});

	it("a repeated Esc during the recovery run demotes deliveries to nextTurn instead of re-running", async () => {
		const requests: TranscriptContext[] = [];
		let releaseRecovery: (() => void) | undefined;
		const recoveryGate = new Promise<void>((resolve) => {
			releaseRecovery = resolve;
		});
		let resolveRecoveryStarted: (() => void) | undefined;
		const recoveryStarted = new Promise<void>((resolve) => {
			resolveRecoveryStarted = resolve;
		});
		const { harness, release, waitForSecondTool, promptPromise } = await createBlockingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				resolveRecoveryStarted?.();
				return new Promise((resolve) => {
					void recoveryGate.then(() => resolve(fauxAssistantMessage("recovered", { stopReason: "aborted" })));
				});
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("after next prompt");
			},
		]);
		await waitForSecondTool;
		await harness.session.sendCustomMessage({
			customType: "result",
			content: "held-result",
			display: true,
			details: { id: "held" },
		});
		const first = harness.session.abortForEscape();
		await recoveryStarted;
		// Second Esc while the recovery batch run itself is active: really stop.
		const second = harness.session.abortForEscape();
		releaseRecovery?.();
		await first;
		await second;
		await harness.session.waitForIdle();
		// Run1's second request plus the aborted recovery attempt — no re-run after the stop.
		expect(requests).toHaveLength(2);

		// Content is preserved: the next real user prompt carries the demoted delivery.
		await harness.session.prompt("next");
		release();
		await promptPromise;
		expect(requests).toHaveLength(3);
		expect(providerUserTexts(requests[2]).filter((text) => text === "held-result")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
	});

	it("a repeated Esc while recovery is pending skips the recovery run entirely", async () => {
		const requests: TranscriptContext[] = [];
		const { harness, release, waitForSecondTool, promptPromise } = await createBlockingHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("after next prompt");
			},
		]);
		await waitForSecondTool;
		await harness.session.sendCustomMessage({
			customType: "result",
			content: "pending-result",
			display: true,
			details: { id: "pending" },
		});
		void harness.session.abortForEscape();
		// Second Esc lands while recovery is still pending (no batch started yet).
		await harness.session.abortForEscape();
		await harness.session.waitForIdle();
		expect(requests).toHaveLength(1);

		await harness.session.prompt("next");
		release();
		await promptPromise;
		expect(requests).toHaveLength(2);
		expect(providerUserTexts(requests[1]).filter((text) => text === "pending-result")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
	});
});
