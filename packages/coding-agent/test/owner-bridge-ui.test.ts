/** Typed owner-bridge questionnaire UI v1: snapshot, fencing, receipts and one-shot response behavior. */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent, SubmitUserTurnInput, SubmitUserTurnResult } from "../src/core/agent-session.ts";
import type { ExtensionRemoteQuestionnaire } from "../src/core/extensions/types.ts";
import { canonicalTranscriptIdentity } from "../src/core/session-open-lease.ts";
import {
	OwnerBridgeServer,
	type OwnerBridgeSession,
	type OwnerBridgeStatus,
} from "../src/modes/interactive/owner-bridge-server.ts";

class FakeBridgeSession implements OwnerBridgeSession {
	readonly pathHash: string;
	leaseId = "lease-owner-ui";
	ownerEpoch = 1;
	isOwner = true;
	private readonly sessionId: string;
	private readonly sessionFile: string;
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(sessionId: string, sessionFile: string) {
		this.sessionId = sessionId;
		this.sessionFile = sessionFile;
		this.pathHash = canonicalTranscriptIdentity(sessionFile).pathHash;
	}

	getSessionId(): string {
		return this.sessionId;
	}

	getSessionFile(): string {
		return this.sessionFile;
	}

	isPersisted(): boolean {
		return true;
	}

	getOwnerStatus(): OwnerBridgeStatus {
		return {
			protocolVersion: 2,
			strict: true,
			ownerKind: "tui",
			leaseId: this.leaseId,
			ownerEpoch: this.ownerEpoch,
			writerState: "idle",
			pid: process.pid,
			sessionId: this.sessionId,
			pathHash: this.pathHash,
			isOwner: this.isOwner,
			idleForHandoff: true,
			pendingWork: {},
			uiPendingCount: 1,
		};
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	beginSessionHandoff() {
		return { ok: false as const, code: "writer_conflict", message: "fake session" };
	}

	cancelSessionHandoff() {
		return { ok: true as const };
	}

	async confirmSessionHandoffClaim() {
		return { ok: false as const, code: "writer_conflict", message: "fake session" };
	}

	async submitUserTurn(_input: SubmitUserTurnInput): Promise<SubmitUserTurnResult> {
		throw new Error("owner.ui tests must not submit a prompt turn");
	}

	signalAbort(): void {}

	async waitForIdle(): Promise<void> {}
}

interface WireResponse {
	type: string;
	id?: string;
	method?: string;
	success?: boolean;
	data?: Record<string, unknown>;
	[key: string]: unknown;
}

class TestClient {
	readonly socket: Socket;
	private buffer = "";
	private readonly lines: WireResponse[] = [];
	private readonly consumed = new Set<number>();
	private readonly waiters: Array<{
		predicate: (line: WireResponse) => boolean;
		resolve: (line: WireResponse) => void;
	}> = [];

	private constructor(socket: Socket) {
		this.socket = socket;
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			this.buffer += chunk;
			let newline = this.buffer.indexOf("\n");
			while (newline !== -1) {
				const line = this.buffer.slice(0, newline);
				this.buffer = this.buffer.slice(newline + 1);
				if (line.length > 0) {
					const parsed = JSON.parse(line) as WireResponse;
					const index = this.lines.length;
					this.lines.push(parsed);
					const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(parsed));
					if (waiterIndex !== -1) {
						const waiter = this.waiters[waiterIndex];
						this.waiters.splice(waiterIndex, 1);
						this.consumed.add(index);
						waiter.resolve(parsed);
					}
				}
				newline = this.buffer.indexOf("\n");
			}
		});
	}

	static async connect(port: number): Promise<TestClient> {
		const socket = createConnection(port, "127.0.0.1");
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		return new TestClient(socket);
	}

	get received(): readonly WireResponse[] {
		return this.lines;
	}

	send(value: unknown): void {
		this.socket.write(`${JSON.stringify(value)}\n`);
	}

	sendBatch(values: readonly unknown[]): void {
		this.socket.write(values.map((value) => `${JSON.stringify(value)}\n`).join(""));
	}

	sendRaw(line: string): void {
		this.socket.write(line);
	}

	async next(predicate: (line: WireResponse) => boolean): Promise<WireResponse> {
		const existingIndex = this.lines.findIndex((line, index) => !this.consumed.has(index) && predicate(line));
		if (existingIndex !== -1) {
			this.consumed.add(existingIndex);
			return this.lines[existingIndex];
		}
		return new Promise<WireResponse>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for owner bridge frame")), 5000);
			this.waiters.push({
				predicate,
				resolve: (line) => {
					clearTimeout(timer);
					resolve(line);
				},
			});
		});
	}

	async request(frame: Record<string, unknown>): Promise<WireResponse> {
		this.send(frame);
		return this.next((line) => line.type === "response" && line.id === frame.id);
	}

	dispose(): void {
		this.socket.destroy();
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eventMatches(line: WireResponse, type: string, requestId?: string): boolean {
	if (line.type !== "owner_event" || !isRecord(line.event) || line.event.type !== type) return false;
	return requestId === undefined || line.event.requestId === requestId;
}

function simplePayload(): ExtensionRemoteQuestionnaire["payload"] {
	return {
		questions: [
			{
				question: "Choose a color",
				header: "Color",
				multiSelect: false,
				options: [{ label: "Blue" }, { label: "Green" }],
			},
		],
	};
}

function createQuestionnaire(
	payload: ExtensionRemoteQuestionnaire["payload"] = simplePayload(),
	onRemoteResult: ExtensionRemoteQuestionnaire["onRemoteResult"] = () => true,
	onRemoteActivity: ExtensionRemoteQuestionnaire["onRemoteActivity"] = () => {},
): ExtensionRemoteQuestionnaire {
	return { kind: "ask_user_question", schemaVersion: 1, payload, onRemoteResult, onRemoteActivity };
}

function simpleResult(value = "Blue"): JsonValue {
	return { answers: [{ questionIndex: 0, kind: "option", value }] };
}

async function fillReceiptStoreTo510(
	server: OwnerBridgeServer,
	client: TestClient,
	advanceClock: () => void,
	makeResponseFrame: (requestId: string, submissionId: string, result: unknown) => Record<string, unknown>,
): Promise<void> {
	let completed = 0;
	let registrationFailures = 0;
	const registerNext = (index: number): void => {
		const requestId = `capacity-${index}`;
		const registered = server.registerRemoteQuestion(requestId, createQuestionnaire(), () => {
			completed++;
			if (completed % 10 === 0) advanceClock();
			if (completed < 255) registerNext(completed);
		});
		if (!registered) registrationFailures++;
	};
	registerNext(0);
	client.sendBatch(
		Array.from({ length: 255 }, (_unused, index) =>
			makeResponseFrame(`capacity-${index}`, `submit-${index}`, simpleResult()),
		),
	);
	const lastAck = await client.next(
		(line) => line.type === "response" && line.id === "response:capacity-254:submit-254",
	);
	expect(lastAck.data?.status).toBe("accepted");
	expect(completed).toBe(255);
	expect(registrationFailures).toBe(0);
}

describe("owner bridge typed questionnaire UI v1", () => {
	let agentDir: string;
	let sessionFile: string;
	let server: OwnerBridgeServer;
	let session: FakeBridgeSession;
	const clients: TestClient[] = [];

	async function connectAuthed(): Promise<TestClient> {
		const client = await TestClient.connect(server.getPort()!);
		clients.push(client);
		const token = readFileSync(join(agentDir, "owner-bridge", `${session.pathHash}.token`), "utf8").trim();
		client.send({ type: "auth", token });
		const auth = await client.next((line) => line.type === "auth_result");
		expect(auth.success).toBe(true);
		return client;
	}

	async function connectSubscribed(): Promise<TestClient> {
		const client = await connectAuthed();
		const owner = await client.request({ type: "owner.subscribe", id: "owner-sub", protocolVersion: 2 });
		expect(owner.success).toBe(true);
		const ui = await client.request({
			type: "owner.ui.subscribe",
			id: "ui-sub",
			capability: "ask_user_question.v1",
		});
		expect(ui.success).toBe(true);
		return client;
	}

	function binding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			sessionId: session.getSessionId(),
			pathHash: session.pathHash,
			leaseId: session.leaseId,
			ownerEpoch: session.ownerEpoch,
			generation: 1,
			...overrides,
		};
	}

	function responseFrame(
		requestId: string,
		submissionId: string,
		result: unknown,
		id = `response:${requestId}:${submissionId}`,
		requestBinding: Record<string, unknown> = binding(),
	): Record<string, unknown> {
		return { type: "owner.ui.respond", id, requestId, submissionId, binding: requestBinding, result };
	}

	beforeEach(async () => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-owner-bridge-ui-"));
		mkdirSync(join(agentDir, "owner-bridge-attachments"), { recursive: true });
		sessionFile = join(agentDir, "session.jsonl");
		writeFileSync(sessionFile, "", "utf8");
		session = new FakeBridgeSession("session-owner-ui", sessionFile);
		server = new OwnerBridgeServer(agentDir, { attachmentStoreDir: join(agentDir, "owner-bridge-attachments") });
		await server.start(session);
	});

	afterEach(async () => {
		for (const client of clients.splice(0)) client.dispose();
		await server.close();
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("negotiates on the existing connection, uses canonical fingerprints, and reconciles a lost ack", async () => {
		let client = await connectAuthed();
		const unauthorized = await client.request({
			type: "owner.ui.subscribe",
			id: "ui-before-owner",
			capability: "ask_user_question.v1",
		});
		expect(unauthorized.data?.status).toBe("unauthorized");
		await client.request({ type: "owner.subscribe", id: "owner-sub", protocolVersion: 2 });
		const notNegotiated = await client.request(responseFrame("not-open", "not-open-submit", simpleResult()));
		expect(notNegotiated.data?.status).toBe("unsupported");
		const unsupported = await client.request({
			type: "owner.ui.subscribe",
			id: "ui-unsupported",
			capability: "ask_user_question.v2",
		});
		expect(unsupported.data?.status).toBe("unsupported");
		const snapshot = await client.request({
			type: "owner.ui.subscribe",
			id: "ui-sub",
			capability: "ask_user_question.v1",
		});
		const snapshotData = snapshot.data!;
		expect(snapshotData.supported).toBe(true);
		expect(snapshotData.schemaVersion).toBe(1);
		expect(snapshotData.eventSeq).toBe(0);

		let resolveCount = 0;
		const requestId = "ask-request-1";
		const questionText = "Question 🦄";
		const optionLabel = `A😀"\\${String.fromCharCode(10)}`;
		const payload: ExtensionRemoteQuestionnaire["payload"] = {
			questions: [{ question: questionText, header: "Pick", multiSelect: false, options: [{ label: optionLabel }] }],
		};
		const registered = server.registerRemoteQuestion(
			requestId,
			createQuestionnaire(payload, () => {
				resolveCount++;
				return true;
			}),
		);
		expect(registered).toBe(true);
		const requestEvent = await client.next((line) => eventMatches(line, "extension_ui_request", requestId));
		const event = requestEvent.event as Record<string, unknown>;
		expect(event.binding).toEqual(binding());
		expect(event.schemaVersion).toBe(1);
		expect(requestEvent.seq).toBe((snapshotData.eventSeq as number) + 1);

		const result: JsonValue = {
			answers: [{ questionIndex: 0, kind: "option", value: optionLabel }],
			notes: { [questionText]: "naïve" },
			overallNote: "done",
		};
		const originalFrame = responseFrame(requestId, "submission-1", result);
		client.send(originalFrame);
		const dismiss = await client.next((line) => eventMatches(line, "extension_ui_dismiss", requestId));
		// The client deliberately ignores the first ack and reconciles by retrying the exact pair after reconnect.
		const originalAck = await client.next(
			(line) => line.type === "response" && line.id === `response:${requestId}:submission-1`,
		);
		expect(originalAck.data?.status).toBe("accepted");
		expect(originalAck.data?.fingerprint).toBe("67289ed5378488c8c940132ddb424847b6459a54e1c940d3a5e5e24c196f24ae");
		expect(resolveCount).toBe(1);
		const dismissIndex = client.received.indexOf(dismiss);
		const ackIndex = client.received.indexOf(originalAck);
		expect(dismissIndex).toBeLessThan(ackIndex);
		for (let index = 0; index < 9; index++) {
			const replay = await client.request(
				responseFrame(requestId, "submission-1", result, `cached-replay-${index}`),
			);
			expect(replay.data?.status).toBe("accepted");
		}
		const rateLimitedReplay = await client.request(
			responseFrame(requestId, "submission-1", result, "cached-replay-over-limit"),
		);
		expect(rateLimitedReplay.data?.status).toBe("rate_limited");

		const closed = new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
		client.dispose();
		await closed;
		client = await connectSubscribed();
		const replay = await client.request(responseFrame(requestId, "submission-1", result, "lost-ack-retry"));
		expect(replay.data?.status).toBe("accepted");
		expect(replay.data?.fingerprint).toBe(originalAck.data?.fingerprint);
		const conflict = await client.request(
			responseFrame(requestId, "submission-1", simpleResult("Blue"), "same-id-conflict"),
		);
		expect(conflict.data?.status).toBe("submission_conflict");
		expect(resolveCount).toBe(1);
	});

	it("returns a pending request in the atomic subscribe snapshot without pre-negotiation UI events", async () => {
		const client = await connectAuthed();
		const requestId = "pending-before-subscribe";
		expect(server.registerRemoteQuestion(requestId, createQuestionnaire())).toBe(true);
		expect(client.received.some((line) => eventMatches(line, "extension_ui_request"))).toBe(false);
		await client.request({ type: "owner.subscribe", id: "owner-sub", protocolVersion: 2 });
		const snapshot = await client.request({
			type: "owner.ui.subscribe",
			id: "ui-sub",
			capability: "ask_user_question.v1",
		});
		expect(snapshot.data?.receiptCount).toBe(0);
		expect(isRecord(snapshot.data?.pendingRequest)).toBe(true);
		expect((snapshot.data?.pendingRequest as Record<string, unknown>).requestId).toBe(requestId);
	});

	it("accepts a typed cancellation and emits its terminal receipt", async () => {
		const client = await connectSubscribed();
		const requestId = "cancel-question";
		expect(server.registerRemoteQuestion(requestId, createQuestionnaire())).toBe(true);
		const cancelled = await client.request(
			responseFrame(requestId, "cancel-submission", { cancelled: true, answers: [] }),
		);
		expect(cancelled.data?.status).toBe("accepted");
		const dismiss = await client.next((line) => eventMatches(line, "extension_ui_dismiss", requestId));
		expect(isRecord(dismiss.event)).toBe(true);
		expect((dismiss.event as Record<string, unknown>).outcome).toBe("cancelled");
		const receipt = (dismiss.event as Record<string, unknown>).receipt;
		expect(isRecord(receipt)).toBe(true);
		expect((receipt as Record<string, unknown>).winningSubmissionId).toBe("cancel-submission");
	});

	it("replays by normalized fingerprint after terminal and preserves a __proto__ note", async () => {
		const client = await connectSubscribed();
		const questionText = "__proto__";
		const payload: ExtensionRemoteQuestionnaire["payload"] = {
			questions: [
				{
					question: questionText,
					header: "Choose both",
					multiSelect: true,
					options: [{ label: "Blue" }, { label: "Green" }],
				},
			],
		};
		let received: JsonValue | undefined;
		let resolveCount = 0;
		const requestId = "normalized-replay";
		expect(
			server.registerRemoteQuestion(
				requestId,
				createQuestionnaire(payload, (result) => {
					received = result;
					resolveCount++;
					return true;
				}),
			),
		).toBe(true);
		const first = {
			answers: [{ questionIndex: 0, kind: "multi", selectedLabels: ["Green", "Blue"] }],
			notes: { [questionText]: "keep this note" },
		};
		const firstAck = await client.request(responseFrame(requestId, "normalized-submit", first));
		expect(firstAck.data?.status).toBe("accepted");
		expect(isRecord(received)).toBe(true);
		expect(isRecord((received as Record<string, unknown>).notes)).toBe(true);
		const normalizedNotes = (received as Record<string, unknown>).notes as Record<string, unknown>;
		expect(Object.hasOwn(normalizedNotes, "__proto__")).toBe(true);
		expect(normalizedNotes.__proto__).toBe("keep this note");
		const retry = {
			notes: { [questionText]: "keep this note" },
			answers: [{ questionIndex: 0, kind: "multi", selectedLabels: ["Blue", "Green"] }],
		};
		const replay = await client.request(responseFrame(requestId, "normalized-submit", retry, "normalized-replay"));
		expect(replay.data?.status).toBe("accepted");
		expect(replay.data?.fingerprint).toBe(firstAck.data?.fingerprint);
		expect(replay.data?.binding).toEqual(binding());
		expect(resolveCount).toBe(1);
	});

	it("rejects a raw result body above 384 KiB even when blank notes would normalize away", async () => {
		const client = await connectSubscribed();
		const questions = Array.from({ length: 7 }, (_unused, index) => ({
			question: `Question ${index}`,
			header: `Header ${index}`,
			multiSelect: false,
			options: [{ label: "Yes" }],
		}));
		const payload: ExtensionRemoteQuestionnaire["payload"] = { questions };
		let resolveCount = 0;
		const requestId = "oversized-raw-result";
		expect(
			server.registerRemoteQuestion(
				requestId,
				createQuestionnaire(payload, () => {
					resolveCount++;
					return true;
				}),
			),
		).toBe(true);
		const answers = questions.map((_question, questionIndex) => ({ questionIndex, kind: "option", value: "Yes" }));
		const notes = Object.fromEntries(questions.map((question) => [question.question, " ".repeat(60_000)]));
		const result = { answers, notes };
		expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeGreaterThan(384 * 1024);
		const response = await client.request(responseFrame(requestId, "oversized-body", result));
		expect(response.data?.status).toBe("invalid_result");
		const validFrame = responseFrame(requestId, "oversized-frame", simpleResult());
		client.sendRaw(`${JSON.stringify(validFrame).slice(0, -1)}${" ".repeat(520 * 1024)}}\n`);
		const oversizedFrame = await client.next((line) => line.type === "response" && line.id === validFrame.id);
		expect(oversizedFrame.data?.status).toBe("invalid_result");
		expect(resolveCount).toBe(0);
	});

	it("does not replay an accepted receipt after its ten-minute TTL", async () => {
		const client = await connectSubscribed();
		let fakeNow = Date.now();
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
		try {
			const requestId = "expired-receipt";
			server.registerRemoteQuestion(requestId, createQuestionnaire());
			const first = await client.request(responseFrame(requestId, "expire-submit", simpleResult()));
			expect(first.data?.status).toBe("accepted");
			fakeNow += 10 * 60_000 + 1;
			const replay = await client.request(responseFrame(requestId, "expire-submit", simpleResult(), "after-expiry"));
			expect(replay.data?.status).toBe("already_answered");
		} finally {
			nowSpy.mockRestore();
		}
	});

	it("rejects duplicate questions and live-fences lease and owner changes before answer or activity", async () => {
		const client = await connectSubscribed();
		const duplicate: ExtensionRemoteQuestionnaire["payload"] = {
			questions: [
				{ question: "Same text", header: "A", multiSelect: false, options: [{ label: "Yes" }] },
				{ question: "Same text", header: "B", multiSelect: false, options: [{ label: "No" }] },
			],
		};
		expect(server.registerRemoteQuestion("duplicate-question", createQuestionnaire(duplicate))).toBe(false);
		const oversized: ExtensionRemoteQuestionnaire["payload"] = {
			questions: [{ question: "x".repeat(64 * 1024 + 1), header: "Large", multiSelect: false, options: [] }],
		};
		expect(server.registerRemoteQuestion("oversized-question", createQuestionnaire(oversized))).toBe(false);

		let resolved = 0;
		let activities = 0;
		const requestId = "stale-owner-request";
		expect(
			server.registerRemoteQuestion(
				requestId,
				createQuestionnaire(
					simplePayload(),
					() => {
						resolved++;
						return true;
					},
					() => activities++,
				),
			),
		).toBe(true);
		const oldBinding = binding();
		session.leaseId = "rotated-lease";
		const stale = await client.request(
			responseFrame(requestId, "stale-submission", simpleResult(), undefined, oldBinding),
		);
		expect(stale.data?.status).toBe("generation_stale");
		const staleActivity = await client.request({
			type: "owner.ui.activity",
			id: "stale-activity",
			requestId,
			binding: oldBinding,
		});
		expect(staleActivity.data?.status).toBe("generation_stale");

		session.leaseId = "lease-owner-ui";
		session.isOwner = false;
		const revoked = await client.request(
			responseFrame(requestId, "revoked-submission", simpleResult(), undefined, oldBinding),
		);
		expect(revoked.data?.status).toBe("not_owner");
		const revokedActivity = await client.request({
			type: "owner.ui.activity",
			id: "revoked-activity",
			requestId,
			binding: oldBinding,
		});
		expect(revokedActivity.data?.status).toBe("not_owner");
		expect(resolved).toBe(0);
		expect(activities).toBe(0);
		server.finishRemoteQuestion(requestId, "session_invalidated");
	});

	it("retires old owner connections and rejects responses bound to the previous session generation", async () => {
		const client = await connectSubscribed();
		let resolved = 0;
		const requestId = "retired-generation-request";
		server.registerRemoteQuestion(
			requestId,
			createQuestionnaire(simplePayload(), () => {
				resolved++;
				return true;
			}),
		);
		const oldBinding = binding();
		const nextSessionFile = join(agentDir, "session-next.jsonl");
		writeFileSync(nextSessionFile, "", "utf8");
		const nextSession = new FakeBridgeSession("session-owner-ui-next", nextSessionFile);
		const closed = new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
		await server.updateSession(nextSession);
		session = nextSession;
		await closed;
		const dismissed = await client.next((line) => eventMatches(line, "extension_ui_dismiss", requestId));
		expect(isRecord(dismissed.event)).toBe(true);
		expect((dismissed.event as Record<string, unknown>).outcome).toBe("session_invalidated");

		const replacement = await connectSubscribed();
		const stale = await replacement.request(
			responseFrame(requestId, "retired-submit", simpleResult(), "retired-response", oldBinding),
		);
		expect(stale.data?.status).toBe("generation_stale");
		expect(resolved).toBe(0);
	});

	it("rate-limits answer frames, debounces activity, and allows the same unchanged submission ID after retry delay", async () => {
		const client = await connectSubscribed();
		let fakeNow = Date.now();
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
		let resolved = 0;
		let activities = 0;
		const requestId = "rate-limited-request";
		server.registerRemoteQuestion(
			requestId,
			createQuestionnaire(
				simplePayload(),
				() => {
					resolved++;
					return true;
				},
				() => activities++,
			),
		);
		try {
			const activity = {
				type: "owner.ui.activity",
				requestId,
				binding: binding(),
			};
			expect((await client.request({ ...activity, id: "activity-1" })).data?.status).toBe("accepted");
			expect((await client.request({ ...activity, id: "activity-2" })).data?.status).toBe("rate_limited");
			fakeNow += 5_000;
			expect((await client.request({ ...activity, id: "activity-3" })).data?.status).toBe("accepted");
			expect(activities).toBe(2);

			const nullResult = await client.request(
				responseFrame(requestId, "invalid-null", { answers: [{ questionIndex: 0, kind: "option", value: null }] }),
			);
			expect(nullResult.data?.status).toBe("invalid_result");
			const floatResult = await client.request(
				responseFrame(requestId, "invalid-float", {
					answers: [{ questionIndex: 0.5, kind: "option", value: "Blue" }],
				}),
			);
			expect(floatResult.data?.status).toBe("invalid_result");
			const invalidSurrogate = await client.request(
				responseFrame(requestId, "invalid-surrogate", simpleResult(String.fromCharCode(0xd800))),
			);
			expect(invalidSurrogate.data?.status).toBe("invalid_result");
			for (let index = 0; index < 7; index++) {
				const invalid = await client.request(responseFrame(requestId, `invalid-${index}`, { answers: [] }));
				expect(invalid.data?.status).toBe("invalid_result");
			}
			const submission = responseFrame(requestId, "retry-same-id", simpleResult());
			const limited = await client.request(submission);
			expect(limited.data?.status).toBe("rate_limited");
			expect(resolved).toBe(0);
			fakeNow += 10_001;
			const retried = await client.request(submission);
			expect(retried.data?.status).toBe("accepted");
			expect(resolved).toBe(1);
		} finally {
			nowSpy.mockRestore();
		}
	});

	it("keeps the terminal reservation through a rejection at capacity", async () => {
		const client = await connectSubscribed();
		let fakeNow = Date.now();
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
		try {
			await fillReceiptStoreTo510(
				server,
				client,
				() => {
					fakeNow += 10_001;
				},
				responseFrame,
			);
			const requestId = "reserved-terminal-at-capacity";
			expect(server.registerRemoteQuestion(requestId, createQuestionnaire())).toBe(true);
			const invalid = await client.request(responseFrame(requestId, "first-bad-submit", { answers: [] }));
			expect(invalid.data?.status).toBe("invalid_result");
			const retry = await client.request(responseFrame(requestId, "edited-submit", simpleResult()));
			expect(retry.data?.status).toBe("rate_limited");

			server.finishRemoteQuestion(requestId, "answered_elsewhere");
			const dismiss = await client.next((line) => eventMatches(line, "extension_ui_dismiss", requestId));
			expect(isRecord(dismiss.event)).toBe(true);
			expect((dismiss.event as Record<string, unknown>).outcome).toBe("answered_elsewhere");
			const snapshot = await client.request({
				type: "owner.ui.subscribe",
				id: "terminal-reservation-snapshot",
				capability: "ask_user_question.v1",
			});
			expect(snapshot.data?.receiptCount).toBe(512);
		} finally {
			nowSpy.mockRestore();
		}
	});

	it("keeps a near-384-KiB pending snapshot while paging an immutable 510-receipt snapshot in 16 frames", async () => {
		const client = await connectSubscribed();
		let fakeNow = Date.now();
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
		try {
			await fillReceiptStoreTo510(
				server,
				client,
				() => {
					fakeNow += 10_001;
				},
				responseFrame,
			);

			const large = "x".repeat(64_990);
			const largePayload: ExtensionRemoteQuestionnaire["payload"] = {
				questions: [
					{
						question: `${large}q`,
						header: `${large}h`,
						multiSelect: true,
						options: [0, 1, 2, 3].map((index) => ({ label: `${large}${index}` })),
					},
				],
			};
			const largeRequestId = "capacity-large-question";
			expect(server.registerRemoteQuestion(largeRequestId, createQuestionnaire(largePayload))).toBe(true);
			const subscribe = await client.request({
				type: "owner.ui.subscribe",
				id: "capacity-snapshot",
				capability: "ask_user_question.v1",
			});
			const snapshot = subscribe.data!;
			expect(snapshot.receiptCount).toBe(510);
			const pending = snapshot.pendingRequest;
			expect(isRecord(pending)).toBe(true);
			const pendingPayload = (pending as Record<string, unknown>).payload;
			const pendingBytes = Buffer.byteLength(JSON.stringify(pendingPayload), "utf8");
			expect(pendingBytes).toBeGreaterThan(380_000);
			expect(pendingBytes).toBeLessThan(384 * 1024);
			const snapshotEventSeq = snapshot.eventSeq as number;
			const snapshotId = snapshot.snapshotId as string;
			const fetchPage = async (id: string, pageSnapshotId: string, cursor?: string) => {
				const page = await client.request({
					type: "owner.ui.receipts",
					id,
					snapshotId: pageSnapshotId,
					...(cursor ? { cursor } : {}),
					limit: 32,
				});
				expect(page.success).toBe(true);
				expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(64 * 1024);
				expect(Array.isArray(page.data?.receipts)).toBe(true);
				return {
					count: (page.data?.receipts as unknown[]).length,
					nextCursor: typeof page.data?.nextCursor === "string" ? page.data.nextCursor : undefined,
				};
			};
			const firstPage = await fetchPage("receipt-page-0", snapshotId);
			let cursor = firstPage.nextCursor;
			let pageCount = 1;
			let receiptCount = firstPage.count;

			const labelsInReverseOrder = [3, 2, 1, 0].map((index) => `${large}${index}`);
			const labelsInQuestionOrder = [0, 1, 2, 3].map((index) => `${large}${index}`);
			const largeResult = {
				answers: [{ questionIndex: 0, kind: "multi", selectedLabels: labelsInReverseOrder }],
			};
			const normalizedLargeResult = {
				answers: [{ questionIndex: 0, kind: "multi", selectedLabels: labelsInQuestionOrder }],
			};
			client.send(responseFrame(largeRequestId, "large-submit", largeResult));
			const dismiss = await client.next((line) => eventMatches(line, "extension_ui_dismiss", largeRequestId));
			const accepted = await client.next(
				(line) => line.type === "response" && line.id === `response:${largeRequestId}:large-submit`,
			);
			expect(accepted.data?.status).toBe("accepted");
			expect((dismiss.seq as number) > snapshotEventSeq).toBe(true);
			while (cursor !== undefined) {
				const page = await fetchPage(`receipt-page-${pageCount}`, snapshotId, cursor);
				receiptCount += page.count;
				cursor = page.nextCursor;
				pageCount++;
			}
			expect(pageCount).toBe(16);
			expect(receiptCount).toBe(510);

			const fullSnapshot = await client.request({
				type: "owner.ui.subscribe",
				id: "full-cap-snapshot",
				capability: "ask_user_question.v1",
			});
			expect(fullSnapshot.data?.receiptCount).toBe(512);
			let fullCursor: string | undefined;
			let fullPageCount = 0;
			let fullReceiptCount = 0;
			do {
				const page = await fetchPage(
					`full-receipt-page-${fullPageCount}`,
					fullSnapshot.data?.snapshotId as string,
					fullCursor,
				);
				fullReceiptCount += page.count;
				fullCursor = page.nextCursor;
				fullPageCount++;
			} while (fullCursor !== undefined);
			expect(fullPageCount).toBe(16);
			expect(fullReceiptCount).toBe(512);
			for (let index = 0; index < 3; index++) {
				const replay = await client.request(
					responseFrame(largeRequestId, "large-submit", largeResult, `full-replay-${index}`),
				);
				expect(replay.data?.status).toBe("accepted");
			}
			const equivalentReplay = await client.request(
				responseFrame(largeRequestId, "large-submit", normalizedLargeResult, "full-normalized-replay"),
			);
			expect(equivalentReplay.data?.status).toBe("accepted");
			const overLimit = await client.request(
				responseFrame(largeRequestId, "large-submit", largeResult, "full-replay-over-limit"),
			);
			expect(overLimit.data?.status).toBe("rate_limited");
			fakeNow += 10_001;
			const replayAtCapacity = await client.request(
				responseFrame(largeRequestId, "large-submit", normalizedLargeResult, "full-replay-after-wait"),
			);
			expect(replayAtCapacity.data?.status).toBe("accepted");
			expect(server.registerRemoteQuestion("capacity-overflow", createQuestionnaire())).toBe(false);
		} finally {
			nowSpy.mockRestore();
		}
	});
});
