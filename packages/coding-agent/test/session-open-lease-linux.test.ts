/**
 * Linux process-start identity (`linux-v1:{bootId}:{startTicks}`) — SPEC-2026-12-07 A3/T2b.
 * Uses an injected fake /proc reader so the classification runs on any host OS.
 */
import { describe, expect, it } from "vitest";
import {
	createLinuxProcessInventory,
	formatLinuxProcessStartIdentity,
	isLinuxProcessStartIdentity,
	type LinuxProcReader,
	PROCESS_START_UNKNOWN,
	parseLeaseRecord,
	parseLinuxProcessStartIdentity,
	parseLinuxProcStatStartTicks,
} from "../src/core/session-open-lease.ts";

const BOOT_ID = "12345678-1234-1234-1234-123456789abc";

/** Build a /proc/<pid>/stat line: field 22 (starttime) at rest index 19 after the last ')'. */
function statLine(pid: number, comm: string, startTicks: string): string {
	const rest: string[] = Array.from({ length: 50 }, () => "0");
	rest[0] = "S"; // field 3: state
	rest[19] = startTicks; // field 22: starttime
	return `${pid} (${comm}) ${rest.join(" ")} 0 0`;
}

function fakeReader(overrides: Partial<LinuxProcReader> = {}): LinuxProcReader {
	return {
		readBootId: () => BOOT_ID,
		readStat: (pid) => statLine(pid, "node", "424242"),
		...overrides,
	};
}

function enoent(): Error {
	return Object.assign(new Error("no such file"), { code: "ENOENT" });
}

function eacces(): Error {
	return Object.assign(new Error("permission denied"), { code: "EACCES" });
}

describe("linux-v1 identity format", () => {
	it("formats and parses bootId + startTicks", () => {
		const identity = formatLinuxProcessStartIdentity(BOOT_ID, "424242");
		expect(identity).toBe(`linux-v1:${BOOT_ID}:424242`);
		expect(parseLinuxProcessStartIdentity(identity)).toEqual({ bootId: BOOT_ID, startTicks: "424242" });
		expect(isLinuxProcessStartIdentity(identity)).toBe(true);
	});

	it("rejects malformed identities", () => {
		expect(parseLinuxProcessStartIdentity("linux-v1:onlyonepart")).toBeNull();
		expect(parseLinuxProcessStartIdentity(`linux-v1:${BOOT_ID}:notanumber`)).toBeNull();
		expect(parseLinuxProcessStartIdentity("UNKNOWN")).toBeNull();
		expect(isLinuxProcessStartIdentity("2026-01-05T09:30:00.123456Z")).toBe(false);
	});

	it("parses startTicks comm-safely (spaces and parens inside comm)", () => {
		const line = statLine(99, "my (weird) proc name", "777");
		expect(parseLinuxProcStatStartTicks(line)).toBe("777");
		expect(parseLinuxProcStatStartTicks("garbage without parens")).toBeNull();
		expect(parseLinuxProcStatStartTicks("99 (x) S short")).toBeNull();
	});
});

describe("linux inventory classification", () => {
	const identity = formatLinuxProcessStartIdentity(BOOT_ID, "424242");

	it("matching identity is alive and getProcessStartUtc reproduces it", () => {
		const inventory = createLinuxProcessInventory(fakeReader());
		expect(inventory.getProcessStartUtc(123)).toBe(identity);
		expect(inventory.isProcessAlive(123, identity)).toBe(true);
	});

	it("PID reuse (same pid, different startTicks) is dead", () => {
		const inventory = createLinuxProcessInventory(fakeReader({ readStat: (pid) => statLine(pid, "node", "999999") }));
		expect(inventory.isProcessAlive(123, identity)).toBe(false);
	});

	it("reboot (different bootId) is dead", () => {
		const inventory = createLinuxProcessInventory(
			fakeReader({ readBootId: () => "87654321-4321-4321-4321-cba987654321" }),
		);
		expect(inventory.isProcessAlive(123, identity)).toBe(false);
	});

	it("ENOENT after one retry is dead; vanish-mid-read then success is alive", () => {
		const gone = createLinuxProcessInventory(
			fakeReader({
				readStat: () => {
					throw enoent();
				},
			}),
		);
		expect(gone.isProcessAlive(123, identity)).toBe(false);

		let reads = 0;
		const flaky = createLinuxProcessInventory(
			fakeReader({
				readStat: (pid) => {
					reads++;
					if (reads === 1) throw enoent();
					return statLine(pid, "node", "424242");
				},
			}),
		);
		expect(flaky.isProcessAlive(123, identity)).toBe(true);
		expect(reads).toBe(2);
	});

	it("boot-id read ENOENT (missing /proc or namespace) is unknown => alive, not dead", () => {
		const inventory = createLinuxProcessInventory(
			fakeReader({
				readBootId: () => {
					throw enoent();
				},
			}),
		);
		expect(inventory.isProcessAlive(123, identity)).toBe(true);
		expect(inventory.getProcessStartUtc(123)).toBeNull();
	});

	it("permission-denied and parse failure are unknown => alive (no death proof)", () => {
		const denied = createLinuxProcessInventory(
			fakeReader({
				readStat: () => {
					throw eacces();
				},
			}),
		);
		expect(denied.isProcessAlive(123, identity)).toBe(true);

		const garbage = createLinuxProcessInventory(fakeReader({ readStat: () => "not a stat line" }));
		expect(garbage.isProcessAlive(123, identity)).toBe(true);
		expect(garbage.getProcessStartUtc(123)).toBeNull();
	});

	it("legacy UNKNOWN and foreign-format identities stay alive (no blind migration)", () => {
		const inventory = createLinuxProcessInventory(fakeReader());
		expect(inventory.isProcessAlive(123, PROCESS_START_UNKNOWN)).toBe(true);
		expect(inventory.isProcessAlive(123, "2026-01-05T09:30:00.123456Z")).toBe(true);
	});
});

describe("lease record schema accepts linux-v1 identity", () => {
	function leaseRecord(processStart: string): Record<string, unknown> {
		return {
			lease_id: "a".repeat(32),
			session_id: "session-1",
			path_hash: "b".repeat(64),
			pid: 123,
			process_start_utc: processStart,
			runtime: "li",
			build_hash: "build",
			opened_at: "2026-12-07T00:00:00.000Z",
			lease_state: "open",
		};
	}

	it("accepts a well-formed linux-v1 process_start_utc", () => {
		const parsed = parseLeaseRecord(leaseRecord(formatLinuxProcessStartIdentity(BOOT_ID, "424242")));
		expect(parsed?.process_start_utc).toBe(`linux-v1:${BOOT_ID}:424242`);
	});

	it("rejects a malformed linux identity instead of treating it as valid", () => {
		expect(parseLeaseRecord(leaseRecord(`linux-v1:${BOOT_ID}:abc`))).toBeNull();
	});
});
