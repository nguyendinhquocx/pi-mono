import { type Component, Container, Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ExtensionRemoteQuestionnaire, ExtensionUIContext } from "../src/core/extensions/types.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import type { OwnerBridgeUITerminalOutcome } from "../src/modes/interactive/owner-bridge-server.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

type DialogContext = {
	extensionDialogs: Component[];
	editorContainer: Container;
	editor: Component & { getText(): string; setText(text: string): void };
	focused: Component | undefined;
	ui: {
		setFocus: (component: Component) => void;
		requestRender: () => void;
		showOverlay: (component: Component) => { hide: () => void; setHidden: (hidden: boolean) => void };
	};
	overlays: Component[];
	nextBlockingOverlayId: number;
	extensionOverlays: Map<unknown, () => void>;
	programStatus: { setBlocked: ReturnType<typeof vi.fn> };
	remoteQuestionClosers: Map<string, (outcome: OwnerBridgeUITerminalOutcome) => void>;
	disposeActiveSelector: () => void;
	toggleToolOutputExpansion: () => void;
};

type DialogMethods = {
	showExtensionConfirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
	showExtensionCustom<T>(
		factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (result: T) => void) => Component,
		options?: {
			overlay?: boolean;
			onHandle?: (handle: { setHidden: (hidden: boolean) => void }) => void;
			blocked?: { kind: "permission" | "question" | "auth"; message: string };
			remoteQuestionnaire?: ExtensionRemoteQuestionnaire;
		},
	): Promise<T>;
	setCustomEditorComponent(
		factory: ((tui: unknown, theme: unknown, keybindings: unknown) => Component) | undefined,
	): void;
	resetExtensionUI(): void;
	createExtensionUIContext(): unknown;
};

function createContext(): DialogContext & DialogMethods {
	const prototype = InteractiveMode.prototype as unknown as Record<string, unknown>;
	let editorText = "";
	const editor = Object.assign(new Text("editor"), {
		getText: () => editorText,
		setText: (text: string) => {
			editorText = text;
		},
	});
	const context: DialogContext = {
		extensionDialogs: [],
		editorContainer: new Container(),
		editor,
		focused: undefined,
		ui: {
			setFocus: (component) => {
				context.focused = component;
			},
			requestRender: vi.fn(),
			showOverlay: (component) => {
				context.overlays.push(component);
				return {
					hide: () => {
						context.overlays = context.overlays.filter((overlay) => overlay !== component);
					},
					setHidden: vi.fn(),
				};
			},
		},
		overlays: [],
		nextBlockingOverlayId: 0,
		extensionOverlays: new Map(),
		programStatus: { setBlocked: vi.fn() },
		remoteQuestionClosers: new Map(),
		disposeActiveSelector: vi.fn(),
		toggleToolOutputExpansion: vi.fn(),
	};
	return new Proxy(context, {
		get(target, key, receiver) {
			if (key in target) return Reflect.get(target, key, receiver);
			const value = prototype[key as string];
			return typeof value === "function" ? value.bind(receiver) : value;
		},
	}) as DialogContext & DialogMethods;
}

function visible(context: DialogContext): string {
	expect(context.editorContainer.children).toEqual([context.focused]);
	return (context.focused?.render(80) ?? []).join("\n");
}

describe("InteractiveMode extension dialogs", () => {
	beforeAll(() => initTheme("dark"));

	// Regression for #11166: a second dialog replaced the first one and the first promise never settled.
	it("shows the earlier confirm again after the later one is answered", async () => {
		const context = createContext();
		const first = context.showExtensionConfirm("First", "first dialog");
		const second = context.showExtensionConfirm("Second", "second dialog");

		expect(visible(context)).toContain("Second");
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-dialog", {
			kind: "permission",
			message: "Second",
		});
		context.focused?.handleInput?.("\x1b");
		await expect(second).resolves.toBe(false);

		expect(visible(context)).toContain("First");
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-dialog", {
			kind: "permission",
			message: "First",
		});
		context.focused?.handleInput?.("\r");
		await expect(first).resolves.toBe(true);
		expect(context.focused).toBe(context.editor);
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-dialog", undefined);
	});

	it("removes a hidden dialog when its signal aborts", async () => {
		const context = createContext();
		const controller = new AbortController();
		const first = context.showExtensionConfirm("First", "first dialog", { signal: controller.signal });
		const second = context.showExtensionConfirm("Second", "second dialog");

		controller.abort();
		await expect(first).resolves.toBe(false);
		expect(visible(context)).toContain("Second");

		context.focused?.handleInput?.("\r");
		await expect(second).resolves.toBe(true);
		expect(context.focused).toBe(context.editor);
	});

	// Regression for #9909: a second inline custom component replaced the first one and the first promise never settled.
	it("stacks concurrent inline custom components", async () => {
		const context = createContext();
		const dones: Array<(result: string) => void> = [];
		const open = (label: string) =>
			context.showExtensionCustom<string>((_tui, _theme, _keybindings, done) => {
				dones.push(done);
				return new Text(label);
			});
		const first = open("custom one");
		const second = open("custom two");
		await vi.waitFor(() => expect(dones).toHaveLength(2));
		await vi.waitFor(() => expect(visible(context)).toContain("custom two"));

		dones[1]("two");
		await expect(second).resolves.toBe("two");
		expect(visible(context)).toContain("custom one");

		dones[0]("one");
		await expect(first).resolves.toBe("one");
		expect(context.focused).toBe(context.editor);
	});

	it("shows a confirm opened from an inline custom component and then restores the component", async () => {
		const context = createContext();
		let confirmed: Promise<boolean> | undefined;
		let done: ((result: string) => void) | undefined;
		const custom = context.showExtensionCustom<string>((_tui, _theme, _keybindings, finish) => {
			done = finish;
			return Object.assign(new Text("custom form"), {
				handleInput: () => {
					confirmed = context.showExtensionConfirm("Discard?", "discard changes");
				},
			});
		});
		await vi.waitFor(() => expect(visible(context)).toContain("custom form"));

		context.focused?.handleInput?.("x");
		expect(visible(context)).toContain("Discard?");
		context.focused?.handleInput?.("\x1b");
		await expect(confirmed).resolves.toBe(false);

		expect(visible(context)).toContain("custom form");
		done?.("kept");
		await expect(custom).resolves.toBe("kept");
		expect(context.focused).toBe(context.editor);
	});

	// Regression for #11428: inline custom dialogs could not report blocked program status.
	it("reports blocked status for an inline custom component that opts in", async () => {
		const context = createContext();
		const dones: Array<(result: string) => void> = [];
		const first = context.showExtensionCustom<string>(
			(_tui, _theme, _keybindings, done) => {
				dones.push(done);
				return new Text("approval");
			},
			{ blocked: { kind: "permission", message: "Approve?" } },
		);
		await vi.waitFor(() => expect(visible(context)).toContain("approval"));
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-dialog", {
			kind: "permission",
			message: "Approve?",
		});

		const loader = context.showExtensionCustom<string>((_tui, _theme, _keybindings, done) => {
			dones.push(done);
			return new Text("loading");
		});
		await vi.waitFor(() => expect(visible(context)).toContain("loading"));
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-dialog", undefined);

		dones[1]("loaded");
		await expect(loader).resolves.toBe("loaded");
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-dialog", {
			kind: "permission",
			message: "Approve?",
		});

		dones[0]("yes");
		await expect(first).resolves.toBe("yes");
		expect(context.focused).toBe(context.editor);
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-dialog", undefined);
	});

	// Regression for #11816: overlays ignored the blocked option.
	it("reports blocked status for each opted-in overlay until it is done, also while hidden", async () => {
		const context = createContext();
		const dones: Array<(result: string) => void> = [];
		const handles: Array<{ setHidden: (hidden: boolean) => void }> = [];
		const open = (text: string, blocked?: { kind: "question"; message: string }) =>
			context.showExtensionCustom<string>(
				(_tui, _theme, _keybindings, done) => {
					dones.push(done);
					return new Text(text);
				},
				{ overlay: true, onHandle: (handle) => handles.push(handle), blocked },
			);

		const first = open("first", { kind: "question", message: "First?" });
		await vi.waitFor(() => expect(context.overlays).toHaveLength(1));
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-overlay:0", {
			kind: "question",
			message: "First?",
		});

		const second = open("second", { kind: "question", message: "Second?" });
		await vi.waitFor(() => expect(context.overlays).toHaveLength(2));
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-overlay:1", {
			kind: "question",
			message: "Second?",
		});

		const loader = open("loading");
		await vi.waitFor(() => expect(context.overlays).toHaveLength(3));
		dones[2]("loaded");
		await expect(loader).resolves.toBe("loaded");

		handles[0].setHidden(true);
		dones[1]("two");
		await expect(second).resolves.toBe("two");
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-overlay:1", undefined);

		dones[0]("one");
		await expect(first).resolves.toBe("one");
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-overlay:0", undefined);
		expect(context.programStatus.setBlocked).toHaveBeenCalledTimes(4);
	});

	// Regression for #11816: /reload and session switches drop overlays without calling done().
	it("clears overlay blocked status when the extension UI is reset", async () => {
		const context = createContext();
		Object.assign(context, {
			clearExtensionTerminalInputListeners: vi.fn(),
			setExtensionFooter: vi.fn(),
			setExtensionHeader: vi.fn(),
			clearExtensionWidgets: vi.fn(),
			footerDataProvider: { clearExtensionStatuses: vi.fn() },
			footer: { invalidate: vi.fn() },
			setCustomEditorComponent: vi.fn(),
			setupAutocompleteProvider: vi.fn(),
			defaultEditor: {},
			updateTerminalTitle: vi.fn(),
			setWorkingIndicator: vi.fn(),
			setHiddenThinkingLabel: vi.fn(),
		});
		void context.showExtensionCustom<string>(() => new Text("question"), {
			overlay: true,
			blocked: { kind: "question", message: "Question?" },
		});
		await vi.waitFor(() => expect(context.overlays).toHaveLength(1));
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-overlay:0", {
			kind: "question",
			message: "Question?",
		});

		context.resetExtensionUI();
		expect(context.programStatus.setBlocked).toHaveBeenLastCalledWith("extension-overlay:0", undefined);
		expect(context.extensionOverlays.size).toBe(0);
		expect(context.overlays).toHaveLength(0);
	});

	// Regression for #11431: replacing the editor while a dialog was open hid the dialog and left it unanswerable.
	it("keeps an open dialog visible when the editor component is replaced", async () => {
		const context = createContext();
		(context as unknown as { defaultEditor: unknown }).defaultEditor = context.editor;
		const confirmed = context.showExtensionConfirm("Title", "Continue?");
		const customEditor: Component & { getText(): string; setText(text: string): void } = {
			render: () => ["custom editor"],
			invalidate: () => {},
			getText: () => "",
			setText: () => {},
		};
		context.setCustomEditorComponent(() => customEditor);

		expect(visible(context)).toContain("Title");
		context.focused?.handleInput?.("\r");
		await expect(confirmed).resolves.toBe(true);
		expect(context.focused).toBe(customEditor);
		expect(context.editorContainer.children).toEqual([customEditor]);
	});

	it("routes a remote result through the component's one-shot close and counts one pending UI", async () => {
		const context = createContext();
		const session = { incrementUiPending: vi.fn(), decrementUiPending: vi.fn() };
		let done: ((result: string) => void) | undefined;
		let registered: ExtensionRemoteQuestionnaire | undefined;
		let onTerminal: ((outcome: OwnerBridgeUITerminalOutcome) => void) | undefined;
		let requestId = "";
		const bridge = {
			registerRemoteQuestion: (
				id: string,
				questionnaire: ExtensionRemoteQuestionnaire,
				terminal: (outcome: OwnerBridgeUITerminalOutcome) => void,
			) => {
				requestId = id;
				registered = questionnaire;
				onTerminal = terminal;
				return true;
			},
			finishRemoteQuestion: vi.fn(),
		};
		const descriptor: ExtensionRemoteQuestionnaire = {
			kind: "ask_user_question",
			schemaVersion: 1,
			payload: {
				questions: [{ question: "Color?", header: "Color", multiSelect: false, options: [{ label: "Blue" }] }],
			},
			onRemoteResult: () => {
				done?.("remote result");
				return true;
			},
			onRemoteActivity: vi.fn(),
		};
		Object.assign(context, { ownerBridgeServer: bridge });
		Object.defineProperty(context, "session", { value: session, configurable: true });
		const ui = context.createExtensionUIContext() as ExtensionUIContext;
		const pending = ui.custom<string>(
			(_tui, _theme, _keybindings, finish) => {
				done = finish;
				return new Text("remote question");
			},
			{ remoteQuestionnaire: descriptor },
		);
		await vi.waitFor(() => expect(registered).toBeDefined());
		expect(session.incrementUiPending).toHaveBeenCalledTimes(1);
		expect(session.decrementUiPending).not.toHaveBeenCalled();

		const accepted = registered!.onRemoteResult({ answers: [] });
		expect(accepted).toBe(true);
		onTerminal?.("accepted");
		await expect(pending).resolves.toBe("remote result");
		done?.("local late result");
		expect(bridge.finishRemoteQuestion).not.toHaveBeenCalled();
		expect(session.decrementUiPending).toHaveBeenCalledTimes(1);
		expect(requestId).not.toBe("");
	});

	it("lets a local result or timeout settle once before a remote answer", async () => {
		for (const scenario of [
			{ value: "local", outcome: "answered_elsewhere" as const },
			{ value: undefined, outcome: "expired" as const },
		]) {
			const context = createContext();
			let done: ((result: string | undefined) => void) | undefined;
			let registered: ExtensionRemoteQuestionnaire | undefined;
			let onTerminal: ((outcome: OwnerBridgeUITerminalOutcome) => void) | undefined;
			const bridge = {
				registerRemoteQuestion: (
					_id: string,
					questionnaire: ExtensionRemoteQuestionnaire,
					terminal: (outcome: OwnerBridgeUITerminalOutcome) => void,
				) => {
					registered = questionnaire;
					onTerminal = terminal;
					return true;
				},
				finishRemoteQuestion: vi.fn((_id: string, outcome: OwnerBridgeUITerminalOutcome) => onTerminal?.(outcome)),
			};
			const descriptor: ExtensionRemoteQuestionnaire = {
				kind: "ask_user_question",
				schemaVersion: 1,
				payload: {
					questions: [
						{ question: "Continue?", header: "Continue", multiSelect: false, options: [{ label: "Yes" }] },
					],
				},
				onRemoteResult: (result) => {
					done?.(result as string);
					return true;
				},
				onRemoteActivity: vi.fn(),
			};
			Object.assign(context, { ownerBridgeServer: bridge });
			Object.defineProperty(context, "session", {
				value: { incrementUiPending: vi.fn(), decrementUiPending: vi.fn() },
				configurable: true,
			});
			const ui = context.createExtensionUIContext() as ExtensionUIContext;
			const pending = ui.custom<string | undefined>(
				(_tui, _theme, _keybindings, finish) => {
					done = finish;
					return new Text("question");
				},
				{ remoteQuestionnaire: descriptor },
			);
			await vi.waitFor(() => expect(registered).toBeDefined());
			done?.(scenario.value);
			await expect(pending).resolves.toBe(scenario.value);
			expect(bridge.finishRemoteQuestion).toHaveBeenCalledTimes(1);
			expect(bridge.finishRemoteQuestion).toHaveBeenCalledWith(expect.any(String), scenario.outcome);
			expect(registered!.onRemoteResult("remote late result")).toBe(false);
		}
	});

	it("dismisses remote UI before disposing it when extension UI resets", async () => {
		const context = createContext();
		const order: string[] = [];
		let done: ((result: string | undefined) => void) | undefined;
		let onTerminal: ((outcome: OwnerBridgeUITerminalOutcome) => void) | undefined;
		const bridge = {
			registerRemoteQuestion: (
				_id: string,
				_questionnaire: ExtensionRemoteQuestionnaire,
				terminal: (outcome: OwnerBridgeUITerminalOutcome) => void,
			) => {
				onTerminal = terminal;
				return true;
			},
			finishRemoteQuestion: vi.fn((_id: string, outcome: OwnerBridgeUITerminalOutcome) => {
				order.push(`dismiss:${outcome}`);
				onTerminal?.(outcome);
			}),
		};
		const descriptor: ExtensionRemoteQuestionnaire = {
			kind: "ask_user_question",
			schemaVersion: 1,
			payload: {
				questions: [{ question: "Review?", header: "Review", multiSelect: false, options: [{ label: "Approve" }] }],
			},
			onRemoteResult: () => false,
			onRemoteActivity: () => {},
		};
		Object.assign(context, {
			ownerBridgeServer: bridge,
			clearExtensionTerminalInputListeners: vi.fn(),
			setExtensionFooter: vi.fn(),
			setExtensionHeader: vi.fn(),
			clearExtensionWidgets: vi.fn(),
			footerDataProvider: { clearExtensionStatuses: vi.fn() },
			footer: { invalidate: vi.fn() },
			setCustomEditorComponent: vi.fn(),
			setupAutocompleteProvider: vi.fn(),
			defaultEditor: {},
			updateTerminalTitle: vi.fn(),
			setWorkingIndicator: vi.fn(),
			setHiddenThinkingLabel: vi.fn(),
		});
		Object.defineProperty(context, "session", {
			value: { incrementUiPending: vi.fn(), decrementUiPending: vi.fn() },
			configurable: true,
		});
		const ui = context.createExtensionUIContext() as ExtensionUIContext;
		const pending = ui.custom<string | undefined>(
			(_tui, _theme, _keybindings, finish) => {
				done = finish;
				return Object.assign(new Text("question"), { dispose: () => order.push("dispose") });
			},
			{ remoteQuestionnaire: descriptor },
		);
		await vi.waitFor(() => expect(context.extensionDialogs).toHaveLength(1));

		context.resetExtensionUI();
		await expect(pending).resolves.toBeUndefined();
		expect(done).toBeDefined();
		expect(bridge.finishRemoteQuestion).toHaveBeenCalledTimes(1);
		expect(order).toEqual(["dismiss:session_invalidated", "dispose"]);
	});

	it("settles and decrements local-only questionnaires on reset", async () => {
		for (const hasBridge of [false, true]) {
			const context = createContext();
			const session = { incrementUiPending: vi.fn(), decrementUiPending: vi.fn() };
			const bridge = {
				registerRemoteQuestion: vi.fn(() => false),
				finishRemoteQuestion: vi.fn(),
			};
			Object.assign(context, {
				...(hasBridge ? { ownerBridgeServer: bridge } : {}),
				clearExtensionTerminalInputListeners: vi.fn(),
				setExtensionFooter: vi.fn(),
				setExtensionHeader: vi.fn(),
				clearExtensionWidgets: vi.fn(),
				footerDataProvider: { clearExtensionStatuses: vi.fn() },
				footer: { invalidate: vi.fn() },
				setCustomEditorComponent: vi.fn(),
				setupAutocompleteProvider: vi.fn(),
				defaultEditor: {},
				updateTerminalTitle: vi.fn(),
				setWorkingIndicator: vi.fn(),
				setHiddenThinkingLabel: vi.fn(),
			});
			Object.defineProperty(context, "session", { value: session, configurable: true });
			const ui = context.createExtensionUIContext() as ExtensionUIContext;
			const disposed = vi.fn();
			const descriptor: ExtensionRemoteQuestionnaire = {
				kind: "ask_user_question",
				schemaVersion: 1,
				payload: {
					questions: [
						{ question: "Duplicate candidate?", header: "Choice", multiSelect: false, options: [{ label: "A" }] },
					],
				},
				onRemoteResult: () => false,
				onRemoteActivity: () => {},
			};
			const pending = ui.custom<string | undefined>(
				(_tui, _theme, _keybindings, _finish) => Object.assign(new Text("local question"), { dispose: disposed }),
				{ remoteQuestionnaire: descriptor },
			);
			await vi.waitFor(() => expect(context.extensionDialogs).toHaveLength(1));
			expect(session.incrementUiPending).toHaveBeenCalledTimes(1);
			if (hasBridge) await vi.waitFor(() => expect(bridge.registerRemoteQuestion).toHaveBeenCalledTimes(1));

			context.resetExtensionUI();
			await expect(pending).resolves.toBeUndefined();
			expect(session.decrementUiPending).toHaveBeenCalledTimes(1);
			expect(disposed).toHaveBeenCalledTimes(1);
			expect(bridge.finishRemoteQuestion).not.toHaveBeenCalled();
		}
	});

	it("does not register a remote overlay that closes synchronously from onHandle", async () => {
		const context = createContext();
		const session = { incrementUiPending: vi.fn(), decrementUiPending: vi.fn() };
		let done: ((result: string) => void) | undefined;
		const bridge = {
			registerRemoteQuestion: vi.fn(() => true),
			finishRemoteQuestion: vi.fn(),
		};
		const descriptor: ExtensionRemoteQuestionnaire = {
			kind: "ask_user_question",
			schemaVersion: 1,
			payload: {
				questions: [{ question: "Overlay?", header: "Overlay", multiSelect: false, options: [{ label: "Yes" }] }],
			},
			onRemoteResult: () => false,
			onRemoteActivity: () => {},
		};
		Object.assign(context, { ownerBridgeServer: bridge });
		Object.defineProperty(context, "session", { value: session, configurable: true });
		const ui = context.createExtensionUIContext() as ExtensionUIContext;
		const pending = ui.custom<string>(
			(_tui, _theme, _keybindings, finish) => {
				done = finish;
				return new Text("overlay question");
			},
			{
				overlay: true,
				onHandle: () => done?.("closed before registration"),
				remoteQuestionnaire: descriptor,
			},
		);

		await expect(pending).resolves.toBe("closed before registration");
		expect(bridge.registerRemoteQuestion).not.toHaveBeenCalled();
		expect(bridge.finishRemoteQuestion).not.toHaveBeenCalled();
		expect(context.overlays).toHaveLength(0);
		expect(session.decrementUiPending).toHaveBeenCalledTimes(1);
	});

	it("does not resurrect a typed custom dialog whose async factory resolves after reset", async () => {
		const context = createContext();
		const session = { incrementUiPending: vi.fn(), decrementUiPending: vi.fn() };
		let resolveFactory!: (component: Component & { dispose?(): void }) => void;
		const factoryPromise = new Promise<Component & { dispose?(): void }>((resolve) => {
			resolveFactory = resolve;
		});
		const bridge = {
			registerRemoteQuestion: vi.fn(() => true),
			finishRemoteQuestion: vi.fn(),
		};
		Object.assign(context, {
			ownerBridgeServer: bridge,
			clearExtensionTerminalInputListeners: vi.fn(),
			setExtensionFooter: vi.fn(),
			setExtensionHeader: vi.fn(),
			clearExtensionWidgets: vi.fn(),
			footerDataProvider: { clearExtensionStatuses: vi.fn() },
			footer: { invalidate: vi.fn() },
			setCustomEditorComponent: vi.fn(),
			setupAutocompleteProvider: vi.fn(),
			defaultEditor: {},
			updateTerminalTitle: vi.fn(),
			setWorkingIndicator: vi.fn(),
			setHiddenThinkingLabel: vi.fn(),
		});
		Object.defineProperty(context, "session", { value: session, configurable: true });
		const ui = context.createExtensionUIContext() as ExtensionUIContext;
		const disposed = vi.fn();
		const descriptor: ExtensionRemoteQuestionnaire = {
			kind: "ask_user_question",
			schemaVersion: 1,
			payload: {
				questions: [
					{ question: "Pending factory?", header: "Wait", multiSelect: false, options: [{ label: "No" }] },
				],
			},
			onRemoteResult: () => false,
			onRemoteActivity: () => {},
		};
		const pending = ui.custom<string | undefined>(
			() => factoryPromise.then((component) => Object.assign(component, { dispose: disposed })),
			{ remoteQuestionnaire: descriptor },
		);

		context.resetExtensionUI();
		await expect(pending).resolves.toBeUndefined();
		const lateComponent = new Text("late question");
		resolveFactory(lateComponent);
		await vi.waitFor(() => expect(disposed).toHaveBeenCalledTimes(1));
		expect(context.extensionDialogs).toHaveLength(0);
		expect(bridge.registerRemoteQuestion).not.toHaveBeenCalled();
		expect(bridge.finishRemoteQuestion).not.toHaveBeenCalled();
		expect(session.incrementUiPending).toHaveBeenCalledTimes(1);
		expect(session.decrementUiPending).toHaveBeenCalledTimes(1);
	});
});
