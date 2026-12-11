/**
 * Owner bridge v2 wire behavior — SPEC-2026-12-07 A1/T2.
 * Real loopback sockets against a fake OwnerBridgeSession; the fake submit
 * mirrors the session commit fence (evaluates admissionFence at commit).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	AdmissionError,
	type AgentSessionEvent,
	type SubmitUserTurnInput,
	type SubmitUserTurnResult,
} from "../src/core/agent-session.ts";
import { canonicalTranscriptIdentity } from "../src/core/session-open-lease.ts";
import {
	OwnerBridgeServer,
	type OwnerBridgeSession,
	type OwnerBridgeStatus,
} from "../src/modes/interactive/owner-bridge-server.ts";

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void } {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

class FakeBridgeSession implements OwnerBridgeSession {
	readonly sessionId: string;
	readonly pathHash: string;
	leaseId = "lease-1";
	ownerEpoch = 1;
	isOwner = true;
	running = false;
	signalCount = 0;
	submitCalls: SubmitUserTurnInput[] = [];
	submitGate: Promise<void> | undefined;
	submitHandler: ((input: SubmitUserTurnInput) => SubmitUserTurnResult) | undefined;
	private readonly sessionFile: string;
	private readonly listeners = new Set<(event: AgentSessionEvent) => void>();

	constructor(sessionFile: string, sessionId: string) {
		this.sessionFile = sessionFile;
		this.sessionId = sessionId;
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
			writerState: this.running ? "running" : "idle",
			pid: process.pid,
			sessionId: this.sessionId,
			pathHash: this.pathHash,
			isOwner: this.isOwner,
			idleForHandoff: !this.running,
			pendingWork: this.running ? { agent_run: true } : {},
			uiPendingCount: 0,
		};
	}
	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	beginSessionHandoff() {
		return { ok: false as const, code: "writer_conflict", message: "fake" };
	}
	cancelSessionHandoff() {
		return { ok: true as const };
	}
	async confirmSessionHandoffClaim() {
		return { ok: false as const, code: "writer_conflict", message: "fake" };
	}
	signalAbort(): void {
		this.signalCount++;
	}
	async waitForIdle(): Promise<void> {}
	async submitUserTurn(input: SubmitUserTurnInput): Promise<SubmitUserTurnResult> {
		this.submitCalls.push(input);
		if (this.submitGate) await this.submitGate;
		// Mirror the session commit fence: stale binding fails at commit.
		if (input.admissionFence && !input.admissionFence()) {
			throw new AdmissionError("generation_stale", "owner generation changed before commit");
		}
		if (this.submitHandler) return this.submitHandler(input);
		if (this.running) {
			if (input.mode === "prompt") throw new AdmissionError("busy", "session is running");
			return {
				admissionState: input.mode === "steer" ? "steered" : "followUp-queued",
				pendingWork: { agent_run: true },
			};
		}
		return { admissionState: "scheduled", pendingWork: {} };
	}
}

interface WireResponse {
	type: string;
	id?: string;
	method?: string;
	success?: boolean;
	data?: Record<string, unknown>;
	error?: { code: string; message: string };
	[key: string]: unknown;
}

class TestClient {
	readonly socket: Socket;
	private buffer = "";
	private readonly lines: WireResponse[] = [];
	private readonly consumed = new Set<number>();
	private readonly waiters: Array<{ pred: (line: WireResponse) => boolean; resolve: (line: WireResponse) => void }> =
		[];
	closed = false;

	private constructor(socket: Socket) {
		this.socket = socket;
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			this.buffer += chunk;
			let idx = this.buffer.indexOf("\n");
			while (idx !== -1) {
				const line = this.buffer.slice(0, idx);
				this.buffer = this.buffer.slice(idx + 1);
				if (line.length > 0) {
					const parsed = JSON.parse(line) as WireResponse;
					const index = this.lines.length;
					this.lines.push(parsed);
					const waiterIndex = this.waiters.findIndex((waiter) => waiter.pred(parsed));
					if (waiterIndex !== -1) {
						const waiter = this.waiters[waiterIndex];
						this.waiters.splice(waiterIndex, 1);
						this.consumed.add(index);
						waiter.resolve(parsed);
					}
				}
				idx = this.buffer.indexOf("\n");
			}
		});
		socket.on("close", () => {
			this.closed = true;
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

	send(value: unknown): void {
		this.socket.write(`${JSON.stringify(value)}\n`);
	}

	sendRaw(raw: string): void {
		this.socket.write(raw);
	}

	async next(pred: (line: WireResponse) => boolean): Promise<WireResponse> {
		const existingIndex = this.lines.findIndex((line, index) => !this.consumed.has(index) && pred(line));
		if (existingIndex !== -1) {
			this.consumed.add(existingIndex);
			return this.lines[existingIndex];
		}
		return new Promise<WireResponse>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for wire line")), 5000);
			this.waiters.push({
				pred,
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

describe("owner bridge v2", () => {
	let agentDir: string;
	let storeDir: string;
	let sessionFile: string;
	let server: OwnerBridgeServer;
	let session: FakeBridgeSession;
	let client: TestClient | undefined;

	async function connectAuthed(fake: FakeBridgeSession): Promise<TestClient> {
		const c = await TestClient.connect(server.getPort()!);
		const token = readFileSync(join(agentDir, "owner-bridge", `${fake.pathHash}.token`), "utf8").trim();
		c.send({ type: "auth", token });
		const auth = await c.next((line) => line.type === "auth_result");
		expect(auth.success).toBe(true);
		return c;
	}

	function validBinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			sessionId: session.sessionId,
			pathHash: session.pathHash,
			leaseId: session.leaseId,
			ownerEpoch: session.ownerEpoch,
			generation: 1,
			...overrides,
		};
	}

	function promptFrame(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			type: "owner.prompt",
			id,
			mode: "prompt",
			text: "hello",
			source: "remote-inject",
			binding: validBinding(),
			...overrides,
		};
	}

	beforeEach(async () => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-bridge-v2-"));
		storeDir = join(agentDir, "owner-bridge-attachments");
		mkdirSync(storeDir, { recursive: true });
		sessionFile = join(agentDir, "session.jsonl");
		writeFileSync(sessionFile, "", "utf8");
		session = new FakeBridgeSession(sessionFile, "session-1");
		server = new OwnerBridgeServer(agentDir, { attachmentStoreDir: storeDir });
		await server.start(session);
	});

	afterEach(async () => {
		client?.dispose();
		await server.close();
		if (existsSync(agentDir)) rmSync(agentDir, { recursive: true, force: true });
	});

	it("advertises protocol v2 discovery with generation and pid identity; v1 subscribe is refused", async () => {
		const advertisement = JSON.parse(
			readFileSync(join(agentDir, "owner-bridge", `${session.pathHash}.json`), "utf8"),
		) as Record<string, unknown>;
		expect(advertisement.protocolVersion).toBe(2);
		expect(advertisement.generation).toBe(1);
		expect(typeof advertisement.pidStartIdentity).toBe("string");
		expect(advertisement.attachmentStoreDir).toBe(storeDir);
		const token = readFileSync(join(agentDir, "owner-bridge", `${session.pathHash}.token`), "utf8").trim();
		expect(advertisement.tokenFingerprint).toBe(
			createHash("sha256").update(token, "utf8").digest("hex").slice(0, 32),
		);

		client = await connectAuthed(session);
		const v1 = await client.request({ type: "owner.subscribe", id: "sub-v1", protocolVersion: 1 });
		expect(v1.success).toBe(false);
		expect(v1.error?.code).toBe("protocol_mismatch");
		const v2 = await client.request({ type: "owner.subscribe", id: "sub-v2", protocolVersion: 2 });
		expect(v2.success).toBe(true);
		expect(v2.data?.protocolVersion).toBe(2);
		expect(v2.data?.resync_required).toBe(true);
	});

	it("reclaims a discovery pair stranded by a dead predecessor and publishes fresh", async () => {
		const dir2 = mkdtempSync(join(tmpdir(), "pi-bridge-stale-"));
		const store2 = join(dir2, "owner-bridge-attachments");
		mkdirSync(store2, { recursive: true });
		const file2 = join(dir2, "session.jsonl");
		writeFileSync(file2, "", "utf8");
		const session2 = new FakeBridgeSession(file2, "session-stale");
		const bridgeDir2 = join(dir2, "owner-bridge");
		// First publisher creates the bridge dir with proper ACLs; then strand a
		// dead owner's pair inside it (simulating SIGKILL skipping exit cleanup).
		const first = new OwnerBridgeServer(dir2, { attachmentStoreDir: store2 });
		await first.start(session2);
		const deadToken = "ab".repeat(32);
		const deadPid = 999_991;
		const deadIdentity = "2026-01-01T00:00:00.000000Z";
		writeFileSync(join(bridgeDir2, `${session2.pathHash}.token`), `${deadToken}\n`, "utf8");
		writeFileSync(
			join(bridgeDir2, `${session2.pathHash}.json`),
			`${JSON.stringify({
				pid: deadPid,
				port: 49_152,
				tokenFingerprint: createHash("sha256").update(deadToken, "utf8").digest("hex").slice(0, 32),
				sessionId: "session-stale",
				writerState: "idle",
				protocolVersion: 2,
				generation: 1,
				pidStartIdentity: deadIdentity,
				attachmentStoreDir: store2,
			})}\n`,
			"utf8",
		);
		const inventory = {
			getProcessStartUtc: () => "2026-01-01T00:00:00.000000Z",
			isProcessAlive: (_pid: number, startUtc: string) => startUtc !== deadIdentity,
		};
		const second = new OwnerBridgeServer(dir2, { attachmentStoreDir: store2, processInventory: inventory });
		try {
			await second.start(session2);
			const advertisement = JSON.parse(
				readFileSync(join(bridgeDir2, `${session2.pathHash}.json`), "utf8"),
			) as Record<string, unknown>;
			expect(advertisement.pid).toBe(process.pid);
			const token = readFileSync(join(bridgeDir2, `${session2.pathHash}.token`), "utf8").trim();
			expect(advertisement.tokenFingerprint).toBe(
				createHash("sha256").update(token, "utf8").digest("hex").slice(0, 32),
			);
		} finally {
			await second.close().catch(() => {});
			await first.close().catch(() => {});
			rmSync(dir2, { recursive: true, force: true });
		}
	});

	it("never reclaims a discovery pair whose owner is still alive", async () => {
		const dir2 = mkdtempSync(join(tmpdir(), "pi-bridge-live-"));
		const store2 = join(dir2, "owner-bridge-attachments");
		mkdirSync(store2, { recursive: true });
		const file2 = join(dir2, "session.jsonl");
		writeFileSync(file2, "", "utf8");
		const session2 = new FakeBridgeSession(file2, "session-live");
		const bridgeDir2 = join(dir2, "owner-bridge");
		const first = new OwnerBridgeServer(dir2, { attachmentStoreDir: store2 });
		await first.start(session2);
		const liveToken = "cd".repeat(32);
		const livePid = 999_992;
		writeFileSync(join(bridgeDir2, `${session2.pathHash}.token`), `${liveToken}\n`, "utf8");
		writeFileSync(
			join(bridgeDir2, `${session2.pathHash}.json`),
			`${JSON.stringify({
				pid: livePid,
				port: 49_153,
				tokenFingerprint: createHash("sha256").update(liveToken, "utf8").digest("hex").slice(0, 32),
				sessionId: "session-live",
				writerState: "idle",
				protocolVersion: 2,
				generation: 1,
				pidStartIdentity: "2026-01-01T00:00:00.000000Z",
				attachmentStoreDir: store2,
			})}\n`,
			"utf8",
		);
		const second = new OwnerBridgeServer(dir2, {
			attachmentStoreDir: store2,
			processInventory: { getProcessStartUtc: () => "2026-01-01T00:00:00.000000Z", isProcessAlive: () => true },
		});
		try {
			await second.start(session2);
			const advertisement = JSON.parse(
				readFileSync(join(bridgeDir2, `${session2.pathHash}.json`), "utf8"),
			) as Record<string, unknown>;
			expect(advertisement.pid).toBe(livePid);
		} finally {
			await second.close().catch(() => {});
			await first.close().catch(() => {});
			rmSync(dir2, { recursive: true, force: true });
		}
	});

	it("idle wire matrix: every mode admits as scheduled with the exact envelope", async () => {
		client = await connectAuthed(session);
		for (const mode of ["prompt", "steer", "followUp"]) {
			const response = await client.request(promptFrame(`idle-${mode}`, { mode }));
			expect(response).toMatchObject({
				type: "response",
				id: `idle-${mode}`,
				method: "owner.prompt",
				success: true,
				data: { admissionState: "scheduled", pendingWork: {} },
			});
			expect(response.error).toBeUndefined();
		}
		expect(session.submitCalls.map((c) => c.mode)).toEqual(["prompt", "steer", "followUp"]);
	});

	it("running wire matrix: prompt busy, steer steered, followUp followUp-queued", async () => {
		session.running = true;
		client = await connectAuthed(session);
		const busy = await client.request(promptFrame("run-prompt", { mode: "prompt" }));
		expect(busy.success).toBe(false);
		expect(busy.error?.code).toBe("busy");
		const steered = await client.request(promptFrame("run-steer", { mode: "steer" }));
		expect(steered.data?.admissionState).toBe("steered");
		const queued = await client.request(promptFrame("run-follow", { mode: "followUp" }));
		expect(queued.data?.admissionState).toBe("followUp-queued");
	});

	it("dedupe: in-flight duplicate gets pending, admitted duplicate gets cached ack, fingerprint mismatch is invalid", async () => {
		const gate = deferred();
		session.submitGate = gate.promise;
		client = await connectAuthed(session);
		// Both frames carry the same request id, so wire acks are told apart by arrival order:
		// the duplicate (processed while in-flight) answers pending first, the original answers at commit.
		client.send(promptFrame("dup-1"));
		client.send(promptFrame("dup-1"));
		const dupResponse = await client.next((line) => line.type === "response");
		expect(dupResponse.success).toBe(true);
		expect(dupResponse.data?.admissionState).toBe("pending");

		gate.resolve();
		session.submitGate = undefined;
		const firstResponse = await client.next((line) => line.type === "response");
		expect(firstResponse.data?.admissionState).toBe("scheduled");
		expect(session.submitCalls.length).toBe(1);

		const cached = await client.request(promptFrame("dup-1"));
		expect(cached.data?.admissionState).toBe("scheduled");
		expect(session.submitCalls.length).toBe(1);

		const mismatch = await client.request(promptFrame("dup-1", { text: "different text" }));
		expect(mismatch.success).toBe(false);
		expect(mismatch.error?.code).toBe("invalid_request");
		expect(session.submitCalls.length).toBe(1);
	});

	it("strict validation rejects bad mode, source, binding and missing id without calling submit", async () => {
		client = await connectAuthed(session);
		const cases: Array<Record<string, unknown>> = [
			promptFrame("bad-mode", { mode: "yolo" }),
			promptFrame("bad-source", { source: "somewhere" }),
			promptFrame("bad-binding", { binding: validBinding({ generation: "one" }) }),
			promptFrame("bad-binding-2", { binding: validBinding({ leaseId: undefined }) }),
			{ type: "owner.prompt", mode: "prompt", text: "x", source: "remote-inject", binding: validBinding() },
		];
		for (const frame of cases) {
			const response = await client.request(frame);
			expect(response.success).toBe(false);
			expect(response.error?.code).toBe("invalid_request");
		}
		expect(session.submitCalls.length).toBe(0);
	});

	it("fence: stale generation/session/lease/epoch are generation_stale; never-owned is not_owner", async () => {
		client = await connectAuthed(session);
		const stale = await client.request(promptFrame("fence-gen", { binding: validBinding({ generation: 0 }) }));
		expect(stale.error?.code).toBe("generation_stale");
		const switched = await client.request(
			promptFrame("fence-session", { binding: validBinding({ sessionId: "other-session" }) }),
		);
		expect(switched.error?.code).toBe("generation_stale");
		const lease = await client.request(
			promptFrame("fence-lease", { binding: validBinding({ leaseId: "lease-999" }) }),
		);
		expect(lease.error?.code).toBe("generation_stale");
		const epoch = await client.request(promptFrame("fence-epoch", { binding: validBinding({ ownerEpoch: 9 }) }));
		expect(epoch.error?.code).toBe("generation_stale");
		session.isOwner = false;
		const notOwner = await client.request(promptFrame("fence-notowner"));
		expect(notOwner.error?.code).toBe("not_owner");
		session.isOwner = true;
		expect(session.submitCalls.length).toBe(0);
	});

	it("rotate during an in-flight submit kills the connection (in-flight becomes unknown); the new session admits with a fresh binding", async () => {
		const gate = deferred();
		session.submitGate = gate.promise;
		client = await connectAuthed(session);
		let inFlightResponse: WireResponse | undefined;
		void client
			.request(promptFrame("rotate-1"))
			.then((line) => {
				inFlightResponse = line;
			})
			.catch(() => {});
		const enteredAt = Date.now();
		while (session.submitCalls.length === 0 && Date.now() - enteredAt < 3000) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(session.submitCalls.length).toBe(1);

		const sessionFile2 = join(agentDir, "session2.jsonl");
		writeFileSync(sessionFile2, "", "utf8");
		const session2 = new FakeBridgeSession(sessionFile2, "session-2");
		await server.updateSession(session2);
		gate.resolve();
		await new Promise((resolve) => setTimeout(resolve, 300));
		// Rotate ended the active client socket: the in-flight ack can never arrive (host maps this to unknown).
		expect(client.closed).toBe(true);
		expect(inFlightResponse).toBeUndefined();
		expect(session.submitCalls.length).toBe(1);

		const advertisement2 = JSON.parse(
			readFileSync(join(agentDir, "owner-bridge", `${session2.pathHash}.json`), "utf8"),
		) as Record<string, unknown>;
		expect(advertisement2.generation).toBe(2);

		session = session2;
		client = await connectAuthed(session2);
		const fresh = await client.request({
			...promptFrame("rotate-2"),
			binding: {
				sessionId: session2.sessionId,
				pathHash: session2.pathHash,
				leaseId: session2.leaseId,
				ownerEpoch: session2.ownerEpoch,
				generation: 2,
			},
		});
		expect(fresh.success).toBe(true);
		expect(fresh.data?.admissionState).toBe("scheduled");
		expect(session2.submitCalls.length).toBe(1);
	});

	it("abort lane signals synchronously before the ack and never signals on a stale binding", async () => {
		client = await connectAuthed(session);
		const ack = await client.request({
			type: "owner.abort",
			id: "abort-1",
			source: "remote-inject",
			binding: validBinding(),
		});
		expect(ack.success).toBe(true);
		expect(ack.data).toEqual({ accepted: true });
		expect(session.signalCount).toBe(1);

		const duplicate = await client.request({
			type: "owner.abort",
			id: "abort-1",
			source: "remote-inject",
			binding: validBinding(),
		});
		expect(duplicate.success).toBe(true);
		expect(session.signalCount).toBe(1);

		const stale = await client.request({
			type: "owner.abort",
			id: "abort-2",
			source: "remote-inject",
			binding: validBinding({ generation: 0 }),
		});
		expect(stale.success).toBe(false);
		expect(stale.error?.code).toBe("generation_stale");
		expect(session.signalCount).toBe(1);
	});

	it("rate limit: the 11th mutation frame in 10s is rate_limited", async () => {
		client = await connectAuthed(session);
		for (let i = 0; i < 10; i++) {
			const response = await client.request(promptFrame(`rate-${i}`));
			expect(response.success).toBe(true);
		}
		const limited = await client.request(promptFrame("rate-10"));
		expect(limited.success).toBe(false);
		expect(limited.error?.code).toBe("rate_limited");
	});

	it("oversize line destroys the socket", async () => {
		client = await connectAuthed(session);
		client.sendRaw(`${"x".repeat(1024 * 1024 + 64)}\n`);
		const startedAt = Date.now();
		while (!client.closed && Date.now() - startedAt < 5000) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(client.closed).toBe(true);
	});

	it("fragmented and coalesced frames and unicode text survive intact", async () => {
		client = await connectAuthed(session);
		const frame = JSON.stringify(promptFrame("frag-1", { text: "xin chào 🌍 — độ dài" }));
		client.sendRaw(`${frame.slice(0, 17)}`);
		client.sendRaw(`${frame.slice(17, 61)}`);
		client.sendRaw(`${frame.slice(61)}\n`);
		const fragmented = await client.next((line) => line.type === "response" && line.id === "frag-1");
		expect(fragmented.success).toBe(true);
		expect(session.submitCalls.at(-1)?.text).toBe("xin chào 🌍 — độ dài");

		client.sendRaw(`${JSON.stringify(promptFrame("coal-1"))}\n${JSON.stringify(promptFrame("coal-2"))}\n`);
		const coal1 = await client.next((line) => line.type === "response" && line.id === "coal-1");
		const coal2 = await client.next((line) => line.type === "response" && line.id === "coal-2");
		expect(coal1.success).toBe(true);
		expect(coal2.success).toBe(true);
	});

	it("a second authenticated client is refused with client_limit", async () => {
		client = await connectAuthed(session);
		const second = await TestClient.connect(server.getPort()!);
		try {
			const token = readFileSync(join(agentDir, "owner-bridge", `${session.pathHash}.token`), "utf8").trim();
			second.send({ type: "auth", token });
			const rejected = await second.next((line) => line.type === "auth_result");
			expect(rejected.success).toBe(false);
			expect(rejected.error?.code).toBe("client_limit");
		} finally {
			second.dispose();
		}
	});

	it("session admission errors pass through with their wire codes", async () => {
		client = await connectAuthed(session);
		session.submitHandler = () => {
			throw new AdmissionError("slash_not_supported", "no slash on this lane");
		};
		const slash = await client.request(promptFrame("slash-1", { text: "/cmd" }));
		expect(slash.error?.code).toBe("slash_not_supported");

		session.submitHandler = () => {
			throw new AdmissionError("aborted_before_start", "aborted in preflight");
		};
		const aborted = await client.request(promptFrame("slash-2"));
		expect(aborted.error?.code).toBe("aborted_before_start");
	});

	it("strict schema rejects unknown fields at frame, binding and abort level", async () => {
		client = await connectAuthed(session);
		const extra = await client.request(promptFrame("strict-1", { data: "raw-bytes" }));
		expect(extra.error?.code).toBe("invalid_request");
		const bindingExtra = await client.request(promptFrame("strict-2", { binding: validBinding({ extra: 1 }) }));
		expect(bindingExtra.error?.code).toBe("invalid_request");
		const abortExtra = await client.request({
			type: "owner.abort",
			id: "strict-3",
			source: "remote-inject",
			binding: validBinding(),
			text: "nope",
		});
		expect(abortExtra.error?.code).toBe("invalid_request");
		expect(session.submitCalls.length).toBe(0);
		expect(session.signalCount).toBe(0);
	});

	it("abort signal throwing sync fails definitively, caches, and leaves the socket usable", async () => {
		client = await connectAuthed(session);
		let throws = 0;
		session.signalAbort = () => {
			throws++;
			throw new AdmissionError("generation_stale", "signal refused");
		};
		const frame = { type: "owner.abort", id: "abort-throw", source: "remote-inject", binding: validBinding() };
		const response = await client.request(frame);
		expect(response.success).toBe(false);
		expect(response.error?.code).toBe("generation_stale");
		const again = await client.request(frame);
		expect(again.error?.code).toBe("generation_stale");
		expect(throws).toBe(1);
		const status = await client.request({ type: "owner.status", id: "after-throw" });
		expect(status.success).toBe(true);
	});

	it("two sub-limit frames coalesced in one write are both processed", async () => {
		client = await connectAuthed(session);
		const big = "x".repeat(600_000);
		client.sendRaw(
			`${JSON.stringify(promptFrame("big-1", { text: big }))}\n${JSON.stringify(promptFrame("big-2", { text: big }))}\n`,
		);
		const r1 = await client.next((line) => line.type === "response" && line.id === "big-1");
		const r2 = await client.next((line) => line.type === "response" && line.id === "big-2");
		expect(r1.success).toBe(true);
		expect(r2.success).toBe(true);
	});

	it("dedupe at capacity refuses new work without evicting unexpired entries", async () => {
		session.submitHandler = (input) => {
			if (input.text === "fail-once") throw new AdmissionError("busy", "busy once");
			return { admissionState: "scheduled", pendingWork: {} };
		};
		client = await connectAuthed(session);
		const failed = await client.request(promptFrame("cap-failed", { text: "fail-once" }));
		expect(failed.error?.code).toBe("busy");
		for (let i = 0; i < 511; i++) {
			if (i > 0) {
				client.dispose();
				client = await connectAuthed(session);
			}
			const filled = await client.request(promptFrame(`cap-${i}`, { text: `fill-${i}` }));
			expect(filled.success).toBe(true);
		}
		session.submitHandler = undefined;
		const callsAtCap = session.submitCalls.length;
		const overflow = await client.request(promptFrame("cap-overflow"));
		expect(overflow.success).toBe(false);
		expect(overflow.error?.code).toBe("rate_limited");
		const cachedFailed = await client.request(promptFrame("cap-failed", { text: "fail-once" }));
		expect(cachedFailed.error?.code).toBe("busy");
		const cachedAdmitted = await client.request(promptFrame("cap-0", { text: "fill-0" }));
		expect(cachedAdmitted.data?.admissionState).toBe("scheduled");
		expect(session.submitCalls.length).toBe(callsAtCap);
	}, 120000);

	describe("images (rev6)", () => {
		const imageBytes = Buffer.from("fake-png-bytes-for-bridge-tests");
		let imagePath: string;

		beforeEach(async () => {
			imagePath = join(storeDir, "upload-1.png");
			writeFileSync(imagePath, imageBytes);
			client = await connectAuthed(session);
		});

		function imageRef(overrides: Record<string, unknown> = {}): Record<string, unknown> {
			return {
				path: imagePath,
				sha256: createHash("sha256").update(imageBytes).digest("hex"),
				mime: "image/png",
				size: imageBytes.length,
				...overrides,
			};
		}

		it("valid refs reach submit as verified ImageContent", async () => {
			const response = await client!.request(promptFrame("img-ok", { images: [imageRef()] }));
			expect(response.success).toBe(true);
			const images = session.submitCalls.at(-1)?.images;
			expect(images?.length).toBe(1);
			expect(images?.[0].mimeType).toBe("image/png");
			expect(Buffer.from(images![0].data, "base64").equals(imageBytes)).toBe(true);
		});

		it("sha mismatch, size mismatch, outside-store, missing, symlink and non-image mime are definitive invalid_request pre-commit", async () => {
			const outsidePath = join(agentDir, "outside.png");
			writeFileSync(outsidePath, imageBytes);
			const linkPath = join(storeDir, "link.png");
			symlinkSync(imagePath, linkPath);
			const cases: Array<{ id: string; images: unknown[] }> = [
				{ id: "img-sha", images: [imageRef({ sha256: "0".repeat(64) })] },
				{ id: "img-size", images: [imageRef({ size: imageBytes.length + 1 })] },
				{ id: "img-outside", images: [imageRef({ path: outsidePath })] },
				{ id: "img-missing", images: [imageRef({ path: join(storeDir, "nope.png") })] },
				{ id: "img-link", images: [imageRef({ path: linkPath })] },
				{ id: "img-mime", images: [imageRef({ mime: "text/plain" })] },
				{ id: "img-too-many", images: [imageRef(), imageRef(), imageRef(), imageRef(), imageRef()] },
			];
			for (const { id, images } of cases) {
				const response = await client!.request(promptFrame(id, { images }));
				expect(response.success).toBe(false);
				expect(response.error?.code).toBe("invalid_request");
			}
			expect(session.submitCalls.length).toBe(0);
		});
	});
});
