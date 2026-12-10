/**
 * Owner bridge discovery publish hardening — SPEC-2026-12-07 A2 fallback
 * (parent-approved 2026-12-10). The specified handle-based GetSecurityInfo
 * primitive is not available in Node without a native FFI dependency, so this
 * suite pins the fail-closed properties actually implemented: no-symlink /
 * no-reparse publish targets, ownership-verified cleanup only, concurrent
 * startup cannot clobber a live token, and any publish-step failure results
 * in NO discovery publication. The residual swap TOCTOU race is documented in
 * docs/owner-bridge-protocol.md and is NOT claimed as A2-complete here.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSessionEvent, SubmitUserTurnInput, SubmitUserTurnResult } from "../src/core/agent-session.ts";
import { canonicalTranscriptIdentity } from "../src/core/session-open-lease.ts";
import {
	isAllowedBridgeAcePrincipal,
	OwnerBridgeServer,
	type OwnerBridgeSession,
	type OwnerBridgeStatus,
	parseBridgeIcaclsPrincipals,
} from "../src/modes/interactive/owner-bridge-server.ts";

/** Test seam: deterministic temp path so collisions/swaps can be planted. */
class FixedTempServer extends OwnerBridgeServer {
	onBeforeRename: (() => void) | undefined;
	protected override discoveryTempPath(advertisedPath: string): string {
		return `${advertisedPath}.test-fixed.tmp`;
	}
	protected override beforeDiscoveryRename(_temporaryPath: string): void {
		this.onBeforeRename?.();
	}
}

function fixedTempPath(bridgeDir: string, pathHash: string): string {
	return join(bridgeDir, `${pathHash}.json.test-fixed.tmp`);
}

class PublishFakeSession implements OwnerBridgeSession {
	readonly pathHash: string;
	private readonly sessionFile: string;
	private readonly sessionId: string;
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
			leaseId: "lease-1",
			ownerEpoch: 1,
			writerState: "idle",
			pid: process.pid,
			sessionId: this.sessionId,
			pathHash: this.pathHash,
			isOwner: true,
			idleForHandoff: true,
			pendingWork: {},
			uiPendingCount: 0,
		};
	}
	subscribe(_listener: (event: AgentSessionEvent) => void): () => void {
		return () => {};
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
	async submitUserTurn(_input: SubmitUserTurnInput): Promise<SubmitUserTurnResult> {
		return { admissionState: "scheduled", pendingWork: {} };
	}
	signalAbort(): void {}
	async waitForIdle(): Promise<void> {}
}

const roots: string[] = [];

afterEach(() => {
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function makeAgentDir(): { agentDir: string; sessionFile: string; bridgeDir: string } {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-bridge-dacl-"));
	roots.push(agentDir);
	const sessionFile = join(agentDir, "session.jsonl");
	writeFileSync(sessionFile, "", "utf8");
	return { agentDir, sessionFile, bridgeDir: join(agentDir, "owner-bridge") };
}

async function tryAuth(port: number, token: string): Promise<Record<string, unknown>> {
	const socket: Socket = createConnection(port, "127.0.0.1");
	socket.setEncoding("utf8");
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", reject);
		});
		const linePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
			let buffer = "";
			const timer = setTimeout(() => reject(new Error("auth timeout")), 3000);
			socket.on("data", (chunk: string) => {
				buffer += chunk;
				const idx = buffer.indexOf("\n");
				if (idx !== -1) {
					clearTimeout(timer);
					resolve(JSON.parse(buffer.slice(0, idx)) as Record<string, unknown>);
				}
			});
		});
		socket.write(`${JSON.stringify({ type: "auth", token })}\n`);
		return await linePromise;
	} finally {
		socket.destroy();
	}
}

describe("owner bridge discovery publish (fail-closed)", () => {
	it("publishes verifiable discovery: token file matches the advertisement fingerprint", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		const session = new PublishFakeSession(sessionFile, "session-1");
		const server = new OwnerBridgeServer(agentDir);
		await server.start(session);
		try {
			const advertisement = JSON.parse(readFileSync(join(bridgeDir, `${session.pathHash}.json`), "utf8")) as Record<
				string,
				unknown
			>;
			const token = readFileSync(join(bridgeDir, `${session.pathHash}.token`), "utf8").trim();
			expect(token.length).toBeGreaterThan(0);
			expect(advertisement.tokenFingerprint).toBe(
				createHash("sha256").update(token, "utf8").digest("hex").slice(0, 32),
			);
			expect(advertisement.pid).toBe(process.pid);
			expect(advertisement.protocolVersion).toBe(2);
			const auth = await tryAuth(advertisement.port as number, token);
			expect(auth.success).toBe(true);
		} finally {
			await server.close();
		}
		// Owned discovery is removed on close.
		expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
		expect(existsSync(join(bridgeDir, `${session.pathHash}.token`))).toBe(false);
	});

	it("close never deletes a foreign discovery file (ownership is proven by pid + fingerprint, not pid alone)", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		const session = new PublishFakeSession(sessionFile, "session-1");
		const server = new OwnerBridgeServer(agentDir);
		await server.start(session);
		const discoveryPath = join(bridgeDir, `${session.pathHash}.json`);
		const foreign = `${JSON.stringify({ pid: process.pid, tokenFingerprint: "foreign-owner" })}\n`;
		writeFileSync(discoveryPath, foreign, "utf8");
		await server.close();
		expect(readFileSync(discoveryPath, "utf8")).toBe(foreign);
	});

	it("a failure after token creation cleans up the token and publishes nothing", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		mkdirSync(bridgeDir, { recursive: true });
		const session = new PublishFakeSession(sessionFile, "session-1");
		// Occupy the temp advertisement path with a directory so the temp write
		// fails after the token file was already created.
		mkdirSync(fixedTempPath(bridgeDir, session.pathHash));
		const server = new FixedTempServer(agentDir);
		await server.start(session);
		try {
			expect(existsSync(join(bridgeDir, `${session.pathHash}.token`))).toBe(false);
			expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
		} finally {
			await server.close();
		}
	});

	it.skipIf(process.platform !== "win32")(
		"windows explicit ACE for another principal fails closed despite the owner grant",
		async () => {
			const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
			mkdirSync(bridgeDir, { recursive: true });
			const grant = spawnSync("icacls.exe", [bridgeDir, "/grant:r", "Everyone:(RX)"], { windowsHide: true });
			if (grant.status !== 0) return; // environment cannot set ACLs; nothing to assert
			// Same username, wrong domain: a distinct principal that SID/DOMAIN\user
			// verification must reject even though the user segment matches.
			if (process.env.USERNAME) {
				spawnSync("icacls.exe", [bridgeDir, "/grant:r", `FAKE-DOMAIN\\${process.env.USERNAME}:(RX)`], {
					windowsHide: true,
				});
			}
			const session = new PublishFakeSession(sessionFile, "session-1");
			const server = new OwnerBridgeServer(agentDir);
			try {
				await server.start(session);
				expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
			} finally {
				await server.close();
			}
		},
	);

	it("a symlinked bridge directory receives no publication", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		const targetDir = join(agentDir, "elsewhere");
		mkdirSync(targetDir, { recursive: true });
		symlinkSync(targetDir, bridgeDir, "junction");
		const session = new PublishFakeSession(sessionFile, "session-1");
		const server = new OwnerBridgeServer(agentDir);
		await server.start(session);
		try {
			expect(existsSync(join(targetDir, `${session.pathHash}.json`))).toBe(false);
			expect(existsSync(join(targetDir, `${session.pathHash}.token`))).toBe(false);
		} finally {
			await server.close();
		}
	});

	it("a symlinked token path blocks publication and the link target is untouched", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		mkdirSync(bridgeDir, { recursive: true });
		const session = new PublishFakeSession(sessionFile, "session-1");
		const victim = join(agentDir, "victim.txt");
		writeFileSync(victim, "do-not-touch", "utf8");
		symlinkSync(victim, join(bridgeDir, `${session.pathHash}.token`));
		const server = new OwnerBridgeServer(agentDir);
		await server.start(session);
		try {
			expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
			expect(readFileSync(victim, "utf8")).toBe("do-not-touch");
		} finally {
			await server.close();
		}
	});

	it("concurrent startup for the same session cannot clobber the live token", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		const sessionA = new PublishFakeSession(sessionFile, "session-1");
		const sessionB = new PublishFakeSession(sessionFile, "session-1");
		const serverA = new OwnerBridgeServer(agentDir);
		await serverA.start(sessionA);
		const serverB = new OwnerBridgeServer(agentDir);
		await serverB.start(sessionB);
		try {
			const tokenOnDisk = readFileSync(join(bridgeDir, `${sessionA.pathHash}.token`), "utf8").trim();
			const advertisement = JSON.parse(readFileSync(join(bridgeDir, `${sessionA.pathHash}.json`), "utf8")) as Record<
				string,
				unknown
			>;
			expect(advertisement.tokenFingerprint).toBe(
				createHash("sha256").update(tokenOnDisk, "utf8").digest("hex").slice(0, 32),
			);
			expect(advertisement.port).toBe(serverA.getPort());
			// Server B published nothing: its socket still answers auth, but with the
			// on-disk (server A) token it must reject because B rotated its own token.
			const authB = await tryAuth(serverB.getPort()!, tokenOnDisk);
			expect(authB.success).toBe(false);
		} finally {
			await serverA.close();
			await serverB.close();
		}
	});

	it("a pre-existing temp file is never truncated or unlinked (publish fails closed)", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		mkdirSync(bridgeDir, { recursive: true });
		const session = new PublishFakeSession(sessionFile, "session-1");
		const tempPath = fixedTempPath(bridgeDir, session.pathHash);
		writeFileSync(tempPath, "someone-else", "utf8");
		const server = new FixedTempServer(agentDir);
		await server.start(session);
		try {
			expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
			expect(readFileSync(tempPath, "utf8")).toBe("someone-else");
		} finally {
			await server.close();
		}
	});

	it("a symlinked temp path refuses publication and the target is untouched", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		mkdirSync(bridgeDir, { recursive: true });
		const session = new PublishFakeSession(sessionFile, "session-1");
		const victim = join(agentDir, "victim-tmp.txt");
		writeFileSync(victim, "victim-content", "utf8");
		symlinkSync(victim, fixedTempPath(bridgeDir, session.pathHash));
		const server = new FixedTempServer(agentDir);
		await server.start(session);
		try {
			expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
			expect(readFileSync(victim, "utf8")).toBe("victim-content");
		} finally {
			await server.close();
		}
	});

	it("a temp swapped between write and rename is neither renamed nor unlinked", async () => {
		const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
		mkdirSync(bridgeDir, { recursive: true });
		const session = new PublishFakeSession(sessionFile, "session-1");
		const tempPath = fixedTempPath(bridgeDir, session.pathHash);
		const server = new FixedTempServer(agentDir);
		server.onBeforeRename = () => {
			rmSync(tempPath, { force: true });
			writeFileSync(tempPath, "foreign-swap", "utf8");
		};
		await server.start(session);
		try {
			expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
			expect(readFileSync(tempPath, "utf8")).toBe("foreign-swap");
		} finally {
			await server.close();
		}
	});

	it.skipIf(process.platform !== "win32")(
		"windows identity/tooling unavailable (bogus SystemRoot) fails closed with no publication",
		async () => {
			const { agentDir, sessionFile, bridgeDir } = makeAgentDir();
			const session = new PublishFakeSession(sessionFile, "session-1");
			const savedRoot = process.env.SystemRoot;
			process.env.SystemRoot = "C:\\nonexistent-root-xyz";
			const server = new OwnerBridgeServer(agentDir);
			try {
				await server.start(session);
				expect(existsSync(join(bridgeDir, `${session.pathHash}.json`))).toBe(false);
			} finally {
				if (savedRoot !== undefined) process.env.SystemRoot = savedRoot;
				else delete process.env.SystemRoot;
				await server.close();
			}
		},
	);
});

describe("icacls principal parsing", () => {
	const dir = "C:\\tmp\\owner-bridge";

	it("keeps whitespace-bearing principals intact", () => {
		const output = [
			`${dir} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)`,
			"\tDOMAIN\\user name:(OI)(CI)(F)",
			"Successfully processed 1 files; Failed processing 0 files",
		].join("\r\n");
		expect(parseBridgeIcaclsPrincipals(output, dir)).toEqual(["NT AUTHORITY\\SYSTEM", "DOMAIN\\user name"]);
	});

	it("recognizes builtin principals by name and by SID", () => {
		const allowed = new Set([
			"nt authority\\system",
			"builtin\\administrators",
			"s-1-5-18",
			"*s-1-5-18",
			"s-1-5-32-544",
		]);
		expect(isAllowedBridgeAcePrincipal("NT AUTHORITY\\SYSTEM", allowed)).toBe(true);
		expect(isAllowedBridgeAcePrincipal("*S-1-5-18", allowed)).toBe(true);
		expect(isAllowedBridgeAcePrincipal("S-1-5-32-544", allowed)).toBe(true);
		expect(isAllowedBridgeAcePrincipal("DOMAIN\\user name", allowed)).toBe(false);
	});

	it("a malformed continuation line (no rights group) poisons the list", () => {
		const output = [`${dir} DOMAIN\\owner:(OI)(CI)(F)`, "DOMAIN\\attacker:RX"].join("\r\n");
		const principals = parseBridgeIcaclsPrincipals(output, dir);
		const allowed = new Set(["domain\\owner"]);
		expect(principals).toHaveLength(2);
		expect(principals.every((p) => isAllowedBridgeAcePrincipal(p, allowed))).toBe(false);
	});

	it("localized output without ACE lines yields no principals (fail-closed upstream)", () => {
		expect(parseBridgeIcaclsPrincipals("Datei wurde erfolgreich verarbeitet: 1", dir)).toEqual([]);
	});

	it("splits every ACE on a line; a second foreign ACE is seen and rejected", () => {
		const line = `${dir} DOMAIN\\owner:(OI)(CI)(F) DOMAIN\\attacker:(RX)`;
		const principals = parseBridgeIcaclsPrincipals(line, dir);
		expect(principals).toEqual(["DOMAIN\\owner", "DOMAIN\\attacker"]);
		const allowed = new Set(["domain\\owner"]);
		expect(principals.every((p) => isAllowedBridgeAcePrincipal(p, allowed))).toBe(false);
	});

	it("an unparseable ACE segment poisons the principal list", () => {
		const output = [`${dir} DOMAIN\\owner:(OI)(CI)(F)`, "DOMAIN\\broken:(OI"].join("\r\n");
		const principals = parseBridgeIcaclsPrincipals(output, dir);
		const allowed = new Set(["domain\\owner"]);
		// owner + broken principal + malformed sentinel: verification must reject.
		expect(principals).toHaveLength(3);
		expect(principals.every((p) => isAllowedBridgeAcePrincipal(p, allowed))).toBe(false);
	});
});
