import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BashOperations } from "../src/core/tools/bash.ts";
import { createBashTool } from "../src/core/tools/bash.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./suite/harness.ts";

function userTexts(context: TranscriptContext): string[] {
	return context.messages.filter((message) => message.role === "user").map((message) => getMessageText(message));
}

function makeBlockingTool(): { tool: AgentTool; waitForSecondStart: Promise<void> } {
	let firstExecutionDone = false;
	let resolveSecondStart: (() => void) | undefined;
	const waitForSecondStart = new Promise<void>((resolve) => {
		resolveSecondStart = resolve;
	});
	const tool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for Esc",
		parameters: Type.Object({}),
		execute: async (_id, _args, signal) => {
			if (!firstExecutionDone) {
				firstExecutionDone = true;
				return { content: [{ type: "text", text: "first done" }], details: {} };
			}
			resolveSecondStart?.();
			await new Promise<void>((_resolve, reject) => {
				const onAbort = () => reject(new Error("aborted"));
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
			return { content: [{ type: "text", text: "should not finish" }], details: {} };
		},
	};
	return { tool, waitForSecondStart };
}

function restoreQueuedMessagesToEditor(
	mode: InteractiveMode,
	options?: { abort?: boolean; recoverExternal?: boolean },
): number {
	const restore = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
		this: InteractiveMode,
		options?: { abort?: boolean; recoverExternal?: boolean; currentText?: string },
	) => number;
	return restore.call(mode, options);
}

function clearAllQueues(mode: InteractiveMode, reclaimExternal?: boolean): { steering: string[]; followUp: string[] } {
	const clear = Reflect.get(InteractiveMode.prototype, "clearAllQueues") as (
		this: InteractiveMode,
		reclaimExternal?: boolean,
	) => { steering: string[]; followUp: string[] };
	return clear.call(mode, reclaimExternal);
}

describe("InteractiveMode Esc delivery recovery", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		vi.restoreAllMocks();
	});

	it("restores only TUI text and recovers external user results as a separate request", async () => {
		const requests: TranscriptContext[] = [];
		const { tool, waitForSecondStart } = makeBlockingTool();
		const harness = await createHarness({ tools: [tool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				requests.push(context);
				return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("aborted provider request");
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("external delivery recovered");
			},
		]);
		const promptPromise = harness.session.prompt("start");
		await waitForSecondStart;

		await harness.session.steer("human TUI draft");
		await harness.session.sendUserMessage("external-result", { deliverAs: "steer" });

		const editor = {
			getExpandedText: () => "current editor draft",
			getText: () => "current editor draft",
			setText: vi.fn(),
		};
		const mode = {
			session: harness.session,
			compactionQueuedMessages: [] as Array<{ text: string; mode: "steer" | "followUp" }>,
			editor,
			updatePendingMessagesDisplay: vi.fn(),
			// Queue restore bumps the prompt-scratchpad generation (SPEC-2026-12-05).
			bumpPromptEditorGeneration: vi.fn(),
			clearAllQueues(reclaimExternal?: boolean) {
				return clearAllQueues(this as unknown as InteractiveMode, reclaimExternal);
			},
		} as unknown as InteractiveMode;

		const restoredCount = restoreQueuedMessagesToEditor(mode, { abort: true, recoverExternal: true });
		expect(restoredCount).toBe(1);
		expect(editor.setText).toHaveBeenCalledWith("human TUI draft\n\ncurrent editor draft");
		await harness.session.waitForIdle();
		await promptPromise;

		expect(
			requests.some((context) => userTexts(context).filter((text) => text === "external-result").length === 1),
		).toBe(true);
		expect(requests.filter((context) => userTexts(context).includes("external-result"))).toHaveLength(1);
	});

	it("aborts an LLM Bash tool and preserves partial output as an error result", async () => {
		let resolveStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			resolveStarted = resolve;
		});
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData, signal }) => {
				onData(Buffer.from("partial command output"));
				resolveStarted?.();
				await new Promise<void>((_resolve, reject) => {
					const onAbort = () => reject(new Error("aborted"));
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});
				return { exitCode: 0 };
			},
		};
		const bash = createBashTool(process.cwd(), { operations }) as unknown as AgentTool;
		const harness = await createHarness({ tools: [bash] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "long-running" }), { stopReason: "toolUse" }),
		]);
		const promptPromise = harness.session.prompt("run the bash tool");
		await started;
		await harness.session.abort();
		await promptPromise;

		const result = getToolResult(harness, "bash");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("partial command output");
		expect(getMessageText(result)).toContain("Command aborted");
	});

	it("cancels an interactive `!command` with a partial/cancelled session record", async () => {
		let resolveStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			resolveStarted = resolve;
		});
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData, signal }) => {
				onData(Buffer.from("partial user command output"));
				resolveStarted?.();
				await new Promise<void>((_resolve, reject) => {
					const onAbort = () => reject(new Error("aborted"));
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});
				return { exitCode: 0 };
			},
		};
		const harness = await createHarness();
		harnesses.push(harness);
		const commandPromise = harness.session.executeBash("long user command", undefined, { operations });
		await started;
		harness.session.abortBash();
		const result = await commandPromise;
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
		expect(result.output).toContain("partial user command output");
		const recorded = harness.session.messages.findLast((message) => message.role === "bashExecution");
		expect(recorded).toMatchObject({ command: "long user command", cancelled: true, exitCode: undefined });
		expect(recorded?.role === "bashExecution" ? recorded.output : "").toContain("partial user command output");
	});

	it("Escape cancels a foreground `!command` even when an agent run is also active", () => {
		const abortBash = vi.fn();
		const restore = vi.fn();
		const fake = {
			session: { isStreaming: true, isBashRunning: true, abortBash },
			restoreQueuedMessagesToEditor: restore,
		} as unknown as InteractiveMode;
		const handleEscape = Reflect.get(InteractiveMode.prototype, "handleEscape") as (this: InteractiveMode) => void;

		handleEscape.call(fake);

		expect(restore).toHaveBeenCalledWith({ abort: true, recoverExternal: true });
		expect(abortBash).toHaveBeenCalledTimes(1);
	});

	it("preserves completed `!command` output when a later foreground command is Escape-cancelled", async () => {
		let resolveSecondStarted: (() => void) | undefined;
		const secondStarted = new Promise<void>((resolve) => {
			resolveSecondStarted = resolve;
		});
		let firstCall = true;
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData, signal }) => {
				if (firstCall) {
					firstCall = false;
					onData(Buffer.from("first complete output"));
					return { exitCode: 0 };
				}
				onData(Buffer.from("second partial output"));
				resolveSecondStarted?.();
				await new Promise<void>((_resolve, reject) => {
					const onAbort = () => reject(new Error("aborted"));
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
				});
				return { exitCode: 0 };
			},
		};
		const harness = await createHarness();
		harnesses.push(harness);
		const first = await harness.session.executeBash("first command", undefined, { operations });
		expect(first.exitCode).toBe(0);
		expect(first.cancelled).toBeFalsy();
		const secondPromise = harness.session.executeBash("second command", undefined, { operations });
		await secondStarted;
		harness.session.abortBash();
		const second = await secondPromise;
		expect(second.cancelled).toBe(true);

		const records = harness.session.messages.filter((message) => message.role === "bashExecution");
		expect(records).toHaveLength(2);
		const firstOutput = records[0]?.role === "bashExecution" ? records[0].output : "";
		expect(firstOutput).toContain("first complete output");
		expect(firstOutput).not.toContain("second partial output");
	});
});
