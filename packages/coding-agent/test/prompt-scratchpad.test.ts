import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Editor, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import {
	buildLauncherScript,
	buildShowScratchpadScript,
	buildWrapperScript,
	cleanupStaleTxnLocks,
	createTxnLockExclusive,
	editInPromptScratchpad,
	formatTxnLockIni,
	generateTxnId,
	getPromptScratchpadStateDir,
	type PromptEditorPlanDeps,
	type PromptScratchpadResult,
	parseTxnLockIni,
	planScratchpadApply,
	resolveMicroPath,
	resolvePromptEditorPlan,
	resolveWeztermGuiPath,
	type ScratchpadSnapshot,
	wrapperSpawnArgs,
} from "../src/modes/interactive/prompt-scratchpad.ts";

function existsMock(files: Record<string, boolean>): (path: string) => boolean {
	return (path: string) => files[path.toLowerCase()] === true;
}

describe("resolveMicroPath", () => {
	it("walks PATH entries in order and resolves the first matching file", () => {
		const resolved = resolveMicroPath({
			exists: existsMock({ "c:\\bin\\micro.exe": true, "d:\\other\\micro.exe": true }),
			pathEntries: ["", '""quoted"', "C:\\bin", "D:\\Other"],
			pathExt: ".EXE",
		});
		expect(resolved).toBe(join("C:\\bin", "micro.exe"));
	});

	it("honors PATHEXT order (cmd before exe)", () => {
		const resolved = resolveMicroPath({
			exists: existsMock({ "c:\\bin\\micro.cmd": true, "c:\\bin\\micro.exe": true }),
			pathEntries: ["C:\\bin"],
			pathExt: ".CMD;.EXE",
		});
		expect(resolved).toBe(join("C:\\bin", "micro.cmd"));
	});

	it("falls back to the default PATHEXT when the variable is unset", () => {
		const resolved = resolveMicroPath({
			exists: existsMock({ "c:\\bin\\micro.bat": true }),
			pathEntries: ["C:\\bin"],
			pathExt: "",
		});
		expect(resolved).toBe(join("C:\\bin", "micro.bat"));
	});

	it("skips quoted and empty PATH entries", () => {
		const resolved = resolveMicroPath({
			exists: existsMock({ "c:\\quoted dir\\micro.exe": true, "c:\\bin\\micro.exe": true }),
			pathEntries: ['"C:\\quoted dir"', "   ", "C:\\bin"],
			pathExt: ".EXE",
		});
		expect(resolved).toBe(join("C:\\bin", "micro.exe"));
	});

	it("resolves paths containing spaces verbatim", () => {
		const resolved = resolveMicroPath({
			exists: existsMock({ "c:\\my tools\\micro.exe": true }),
			pathEntries: ["C:\\my tools"],
			pathExt: ".EXE",
		});
		expect(resolved).toBe(join("C:\\my tools", "micro.exe"));
	});

	it("ignores directories that share the candidate name (file check)", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-micro-path-"));
		const pretendDir = join(dir, "micro.exe");
		mkdirSync(pretendDir);
		try {
			const realDir = join(dir, "real");
			mkdirSync(realDir);
			writeFileSync(join(realDir, "micro.exe"), "");
			const resolved = resolveMicroPath({
				// Real filesystem check must reject the directory entry.
				exists: (path: string) => {
					try {
						return statSync(path).isFile();
					} catch {
						return false;
					}
				},
				pathEntries: [dir, realDir],
				pathExt: ".EXE",
			});
			expect(resolved).toBe(join(realDir, "micro.exe"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns undefined when nothing matches", () => {
		expect(resolveMicroPath({ exists: () => false, pathEntries: ["C:\\nowhere"] })).toBeUndefined();
		expect(resolveMicroPath({ pathEntries: [] })).toBeUndefined();
	});
});

describe("resolveWeztermGuiPath", () => {
	it("converts a WEZTERM_EXECUTABLE gui hint to the sibling wezterm.exe CLI", () => {
		const hint = "D:\\tools\\wezterm-gui.exe";
		const cli = "D:\\tools\\wezterm.exe";
		expect(resolveWeztermGuiPath({ env: { WEZTERM_EXECUTABLE: hint }, exists: (p) => p === hint || p === cli })).toBe(
			cli,
		);
	});

	it("rejects hints with the wrong basename or missing file", () => {
		const standard = "C:\\Program Files\\WezTerm\\wezterm-gui.exe";
		expect(
			resolveWeztermGuiPath({ env: { WEZTERM_EXECUTABLE: "D:\\x\\wezterm.exe" }, exists: (p) => p === standard }),
		).toBe(standard);
		expect(
			resolveWeztermGuiPath({
				env: { WEZTERM_EXECUTABLE: "D:\\x\\wezterm-gui.exe" },
				exists: (p) => p === standard,
			}),
		).toBe(standard);
	});

	it("returns undefined when no wezterm-gui exists", () => {
		expect(resolveWeztermGuiPath({ env: {}, exists: () => false })).toBeUndefined();
	});
});

describe("resolvePromptEditorPlan", () => {
	it("prefers a non-empty settings editor over everything", () => {
		const plan = resolvePromptEditorPlan({
			settingsEditor: "code -w",
			deps: { platform: "win32", env: { VISUAL: "vim" }, exists: () => true },
		});
		expect(plan).toEqual({ kind: "command", command: "code -w" });
	});

	it("falls back to VISUAL/EDITOR without trimming", () => {
		const plan = resolvePromptEditorPlan({
			deps: { platform: "win32", env: { VISUAL: " vim -f " }, exists: () => true },
		});
		expect(plan).toEqual({ kind: "command", command: " vim -f " });
	});

	it("uses the builtin scratchpad when micro and wezterm-gui are present on win32", () => {
		const micro = "C:\\bin\\micro.exe";
		const plan = resolvePromptEditorPlan({
			appName: "li",
			deps: {
				platform: "win32",
				env: {},
				exists: (p) => p === micro || p === "C:\\Program Files\\WezTerm\\wezterm-gui.exe",
				pathEntries: ["C:\\bin"],
				pathExt: ".EXE",
			},
		});
		expect(plan).toEqual({
			kind: "builtinScratchpad",
			microPath: micro,
			weztermPath: "C:\\Program Files\\WezTerm\\wezterm-gui.exe",
		});
	});

	it("falls back to the resolved micro path when wezterm-gui is missing", () => {
		const micro = "C:\\bin\\micro.exe";
		const plan = resolvePromptEditorPlan({
			deps: { platform: "win32", env: {}, exists: (p) => p === micro, pathEntries: ["C:\\bin"], pathExt: ".EXE" },
		});
		expect(plan).toEqual({ kind: "command", command: micro, commandArgs: [micro] });
	});

	it("never uses the builtin outside win32", () => {
		const plan = resolvePromptEditorPlan({
			deps: {
				platform: "linux",
				env: {},
				exists: () => true,
				pathEntries: ["C:\\bin"],
				pathExt: ".EXE",
			},
		});
		expect(plan).toEqual({ kind: "command", command: "nano" });
	});

	it("defaults to notepad on win32", () => {
		const plan = resolvePromptEditorPlan({ deps: { platform: "win32", env: {}, exists: () => false } });
		expect(plan).toEqual({ kind: "command", command: "notepad" });
	});
	it("gates the builtin scratchpad to APP_NAME === li", () => {
		const deps: PromptEditorPlanDeps = {
			platform: "win32",
			env: {},
			exists: () => true,
			pathEntries: ["C:\\bin"],
			pathExt: ".EXE",
		};
		const plan = resolvePromptEditorPlan({ appName: "pi", deps });
		// Non-Li apps get the resolved micro command fallback, never the builtin.
		expect(plan.kind).toBe("command");
		const liPlan = resolvePromptEditorPlan({ appName: "li", deps });
		expect(liPlan.kind).toBe("builtinScratchpad");
		const noNamePlan = resolvePromptEditorPlan({ deps });
		expect(noNamePlan.kind).toBe("command");
	});
});

describe("stale lock sweep", () => {
	function writeLock(
		dir: string,
		name: string,
		fields: { liPid: number; wrapperPid: number; state: string; createdAt?: string; tempDir?: string },
	): string {
		const path = join(dir, name);
		const lines = [
			"[txn]",
			"id=abc",
			"class=quoc-li-prompt-abc",
			`tempDir=${fields.tempDir ?? ""}`,
			`createdAt=${fields.createdAt ?? new Date().toISOString()}`,
			"sessionId=s",
			`state=${fields.state}`,
			"[li]",
			`pid=${fields.liPid}`,
			"startTime=1",
			"[wrapper]",
			`pid=${fields.wrapperPid}`,
			"startTime=1",
		];
		writeFileSync(path, `${lines.join("\n")}\n`, "utf-8");
		return path;
	}

	it("cleans temp and lock only when both owners are dead", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sweep-"));
		const tempDir = mkdtempSync(join(tmpdir(), "pi-sweep-temp-"));
		try {
			const lock = writeLock(dir, "txn-a.lock", { liPid: 111, wrapperPid: 222, state: "active", tempDir });
			cleanupStaleTxnLocks(dir, { probe: (pid) => pid !== 111 && pid !== 222 });
			expect(existsSync(lock)).toBe(false);
			expect(existsSync(tempDir)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps a transaction whose wrapper is still alive", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sweep-"));
		const tempDir = mkdtempSync(join(tmpdir(), "pi-sweep-temp-"));
		try {
			const lock = writeLock(dir, "txn-b.lock", { liPid: 111, wrapperPid: 222, state: "active", tempDir });
			cleanupStaleTxnLocks(dir, { probe: (pid) => pid === 222 });
			expect(existsSync(lock)).toBe(true);
			expect(existsSync(tempDir)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("quarantines a stale spawning lock by rename without killing anything", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sweep-"));
		const tempDir = mkdtempSync(join(tmpdir(), "pi-sweep-temp-"));
		try {
			const staleCreated = new Date(Date.now() - 60_000).toISOString();
			const lock = writeLock(dir, "txn-c.lock", {
				liPid: 111,
				wrapperPid: 0,
				state: "spawning",
				createdAt: staleCreated,
				tempDir,
			});
			cleanupStaleTxnLocks(dir, { probe: (pid) => pid === 111 });
			expect(existsSync(lock)).toBe(false);
			expect(existsSync(join(dir, ".quarantine-c"))).toBe(true);
			// Quarantine never deletes the temp dir (spec: quarantine only).
			expect(existsSync(tempDir)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never touches a transaction with an unknown (EPERM) identity", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-sweep-"));
		try {
			const lock = writeLock(dir, "txn-d.lock", { liPid: 111, wrapperPid: 222, state: "active" });
			cleanupStaleTxnLocks(dir, { probe: () => undefined });
			expect(existsSync(lock)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("transaction ids and locks", () => {
	it("generates 32-char lowercase hex transaction ids", () => {
		const id = generateTxnId();
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		expect(generateTxnId()).not.toBe(id);
	});

	it("formats and parses the 2-owner INI lock", () => {
		const ini = formatTxnLockIni({
			txn: "a".repeat(32),
			tempDir: "C:\\tmp\\pi-editor-x",
			sessionId: "session-1",
			liPid: 100,
			liStartTime: 1234,
			state: "spawning",
		});
		const parsed = parseTxnLockIni(ini);
		expect(parsed.get("txn/id")).toBe("a".repeat(32));
		expect(parsed.get("txn/class")).toBe(`quoc-li-prompt-${"a".repeat(32)}`);
		expect(parsed.get("txn/sessionid")).toBe("session-1");
		expect(parsed.get("txn/state")).toBe("spawning"); // keys are lowercased by the parser
		expect(parsed.get("li/pid")).toBe("100");
		expect(parsed.get("wrapper/pid")).toBe("0");
	});

	it("creates the lock exclusively (EEXIST on the second attempt)", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lock-test-"));
		try {
			const lockPath = join(dir, "txn-abc.lock");
			expect(() => createTxnLockExclusive(lockPath, "[txn]\n")).not.toThrow();
			expect(() => createTxnLockExclusive(lockPath, "[txn]\n")).toThrowError();
			const written = readFileSync(lockPath, "utf-8");
			expect(written.startsWith("[txn]\nid=") || written === "[txn]\n").toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves the state dir from LOCALAPPDATA with a tmp fallback", () => {
		expect(getPromptScratchpadStateDir({ LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" })).toBe(
			join("C:\\Users\\x\\AppData\\Local", "quoc-li-prompt-scratchpad"),
		);
		expect(getPromptScratchpadStateDir({})).toContain("quoc-li-prompt-scratchpad");
	});
});

describe("launcher script", () => {
	it("forces absolute image paste, writes an atomic exit marker, and stays path-free (argv-carried)", () => {
		const script = buildLauncherScript();
		expect(script).toContain("QUOC_MICRO_ABS_IMAGES = '1'");
		// Machine paths must never be embedded in the script body: PowerShell 5.1 reads
		// BOM-less files as ANSI, while -File argv travels through CreateProcess Unicode.
		expect(script).not.toContain(":\\");
		expect(script).toContain("normal-exit");
		expect(script).toContain("exit=$exitCode");
		// Atomic marker write: unique temp, then rename onto the final name.
		const writeIdx = script.indexOf("WriteAllText($tempMarker");
		const moveIdx = script.indexOf("[System.IO.File]::Move($tempMarker, $MarkerPath)");
		expect(writeIdx).toBeGreaterThan(-1);
		expect(moveIdx).toBeGreaterThan(writeIdx);
		// C1 (SPEC-2026-12-10): micro is invoked with the EOF cursor arg when the
		// prompt could be read; the bare legacy form remains as the read-failure path.
		expect(script).toContain("& $MicroPath $PromptPath $cursorArg");
		expect(script).toContain("    & $MicroPath $PromptPath\n");
	});

	it("places the cursor at end of content and derives the per-transaction micro config dir (SPEC-2026-12-10)", () => {
		const script = buildLauncherScript();
		// C1: EOF computed from the last non-empty line; empty file -> +1:1.
		expect(script).toContain("[System.IO.File]::ReadAllLines($PromptPath)");
		expect(script).toContain("$promptLines[$targetIndex].Length -eq 0");
		expect(script).toContain('"+1:1"');
		expect(script).toContain("($targetIndex + 1).ToString()");
		expect(script).toContain(
			"while ($targetIndex -ge 0 -and $promptLines[$targetIndex].Length -eq 0) { $targetIndex -= 1 }",
		);
		expect(script).toContain("($promptLines[$targetIndex].Length + 1).ToString()");
		// Ctrl+G seed: config dir derived from $PromptPath (no embedded temp literal);
		// MICRO_CONFIG_HOME is set only when the wrapper's seed sentinel exists.
		expect(script).toContain("$cfg = Join-Path (Split-Path -Parent $PromptPath) 'micro-config'");
		expect(script).toContain("if (Test-Path (Join-Path $cfg '.seed-ok')) { $env:MICRO_CONFIG_HOME = $cfg }");
		// BOM-less .ps1 files are read as ANSI by PowerShell 5.1: body must stay ASCII.
		expect(/^[\x00-\x7F]*$/u.test(script)).toBe(true);
	});

	it("re-show script earns foreground rights instead of a plain SetForegroundWindow (UAT 2026-12-10)", () => {
		const script = buildShowScratchpadScript();
		// A plain SetForegroundWindow from a freshly spawned PowerShell is denied by the
		// foreground lock: the window becomes visible but stays behind the Li window.
		// The script must attach to the foreground thread input queue, tap Alt via
		// keybd_event, and only then activate — and restore iconic windows properly.
		expect(script).toContain("AttachThreadInput");
		expect(script).toContain("keybd_event(0x12");
		expect(script).toContain("BringWindowToTop");
		expect(script).toContain("IsIconic($hwnd)) { [void][QLShow.N]::ShowWindow($hwnd, 9) }");
		expect(script).toContain("[void][QLShow.N]::SetForegroundWindow($hwnd)");
		// BOM-less .ps1 files are read as ANSI by PowerShell 5.1: body must stay ASCII.
		expect(/^[\x00-\x7F]*$/u.test(script)).toBe(true);
	});
});

describe("wrapper script", () => {
	const wrapperOptions = {
		stateDir: "C:\\state",
		txn: "t".repeat(32),
		tempDir: "C:\\temp\\pi-editor-1",
		microPath: "C:\\bin\\micro.exe",
		weztermPath: "C:\\Program Files\\WezTerm\\wezterm-gui.exe",
		liPid: 4242,
	};

	it("uses the per-transaction class and names files after the txn", () => {
		const script = buildWrapperScript();
		expect(script).toContain("quoc-li-prompt-");
		expect(script).toContain('txn-" + $Txn + ".lock');
		expect(script).toContain('submit-" + $Txn + ".md');
		expect(script).toContain('micro-exit-" + $Txn + ".txt');
		// Machine paths travel via -File argv, not embedded param defaults.
		expect(script).not.toContain("C:\\state");
	});

	it("carries machine values through wrapperSpawnArgs argv", () => {
		const args = wrapperSpawnArgs({ ...wrapperOptions, wrapperPath: "C:\\temp\\pi-editor-1\\wrapper.ps1" });
		expect(args).toContain("-StateDir");
		expect(args[args.indexOf("-StateDir") + 1]).toBe("C:\\state");
		expect(args[args.indexOf("-Txn") + 1]).toBe("t".repeat(32));
		expect(args[args.indexOf("-LiPid") + 1]).toBe("4242");
		expect(args[0]).toBe("-File");
	});

	it("finds the window by class via EnumWindows, never by title", () => {
		const script = buildWrapperScript();
		// FindWindowW is banned: real-machine UAT (2026-12-07) caught PS Add-Type
		// FindWindowW returning 0 for these WezTerm windows while EnumWindows saw them.
		expect(script).toContain("[QuocLiPrompt.Native]::EnumWindows($cb");
		expect(script).toContain("GetClassName($h, $sb, 256)");
		expect(script).toContain("-eq $script:__scratchTargetClass");
		expect(script).not.toMatch(/FindWindowW\(/);
	});

	it("never kills the GUI when its identity is unreadable", () => {
		const script = buildWrapperScript();
		const fnStart = script.indexOf("function Test-GuiIdentity {");
		const bodyEnd = script.indexOf("}\n}", fnStart);
		const body = script.slice(fnStart, bodyEnd === -1 ? undefined : bodyEnd + 1);
		expect(body).toContain("$null -eq $guiStartTime) { return $false }");
	});

	it("keeps the window size when cascade-placing a first open", () => {
		const script = buildWrapperScript();
		expect(script).not.toContain("MoveWindow($hwnd, (80 + $offset), (60 + $offset), 0, 0");
		expect(script).toContain("Find-CascadeOffsetFor");
		expect(script).toContain("Clamp-Rect");
	});

	it("maps only non-zero exit markers to best-effort and re-reads the marker on close", () => {
		const script = buildWrapperScript();
		expect(script).toContain("^exit=[1-9]");
		expect(script).toContain("$lateMarker = Read-MarkerOutcome");
	});

	it("handshakes with atomic-rename fencing and aborts when the claim fails", () => {
		const script = buildWrapperScript();
		const claimIdx = script.indexOf('.active-" + $PID');
		const claimMove = script.indexOf("[System.IO.File]::Move($lockPath, $claimPath)");
		expect(claimIdx).toBeGreaterThan(-1);
		expect(claimMove).toBeGreaterThan(-1);
		// Abort without launching: exit 4 straight after a failed claim.
		const catchIdx = script.indexOf("} catch {\n  # Original name is gone");
		expect(script.slice(catchIdx, catchIdx + 200)).toContain("exit 4");
		// GUI launch happens only after the fencing block.
		const launchIdx = script.indexOf("$psi.FileName = $WeztermPath");
		expect(launchIdx).toBeGreaterThan(claimMove);
	});

	it("resolves outcomes by marker first, never by window visibility", () => {
		const script = buildWrapperScript();
		const markerIdx = script.indexOf("Read-MarkerOutcome");
		// First occurrence is the function definition; the poll loop call must come
		// after the marker read inside the while(true) body.
		const windowIdx = script.indexOf("Get-ClassWindow $class", markerIdx);
		expect(markerIdx).toBeGreaterThan(-1);
		expect(windowIdx).toBeGreaterThan(markerIdx);
		expect(script).not.toContain("IsWindowVisible");
		// Malformed marker maps to recovery, never to a guessed outcome.
		expect(script).toContain('return "RECOVERY"');
	});

	it("verifies GUI identity before tree-killing", () => {
		const script = buildWrapperScript();
		expect(script).toContain("Test-GuiIdentity");
		expect(script).toContain("$probe.StartTime -eq $guiStartTime");
		expect(script).toContain('"/T", "/F", "/PID"');
	});

	it("publishes before cleanup and never publishes a launch failure", () => {
		const script = buildWrapperScript();
		const launchFailureIdx = script.indexOf('if ($outcome -eq "LAUNCH_FAILURE") {');
		const publishIdx = script.indexOf("$stream.Flush($true)");
		const tempCleanupIdx = script.indexOf("Remove-Item -LiteralPath $TempDir -Recurse -Force");
		expect(launchFailureIdx).toBeGreaterThan(-1);
		expect(publishIdx).toBeGreaterThan(launchFailureIdx);
		expect(tempCleanupIdx).toBeGreaterThan(publishIdx);
		// Publish failure keeps everything and exits 6.
		expect(script).toContain("exit 6");
	});

	it("maps outcomes to the documented exit codes", () => {
		const script = buildWrapperScript();
		expect(script).toContain('"SUBMITTED" { exit 0 }');
		expect(script).toContain('"SUBMITTED_BEST_EFFORT" { exit 3 }');
		expect(script).toContain('"BEST_EFFORT_CLOSE" { exit 2 }');
		expect(script).toContain('"RECOVERY" { exit 7 }');
		expect(script).toContain("exit 4");
	});

	it("writes per-session geometry and restores it on first sight", () => {
		const script = buildWrapperScript();
		expect(script).toContain('"geometry-" + $sessionId + ".ini"');
		expect(script).toContain("Restore-Geometry $hwnd");
		expect(script).toContain("updatedAt=$stamp");
		// Cascade placement for overlapping live scratchpad windows.
		expect(script).toContain("Find-CascadeOffset");
		expect(script).toContain("$offset += 32");
	});

	it("records geometry on rect change every poll tick, guarded sane (SPEC-2026-12-10 G1)", () => {
		const script = buildWrapperScript();
		// The 1s sample gate is gone; every 250ms poll tick samples the rect.
		expect(script).not.toContain("$nextGeometryCheck");
		expect(script).toContain("function Write-Geometry($rect)");
		expect(script).toContain("if (-not (Test-RectSane $rect)) { return $false }");
		expect(script).toContain("Test-RectSane $sampleRect");
		expect(script).toContain("$sampleRect.X -ne $lastWrittenRect.X");
		expect(script).toContain("$sampleRect.Y -ne $lastWrittenRect.Y");
		expect(script).toContain("$sampleRect.W -ne $lastWrittenRect.W");
		expect(script).toContain("$sampleRect.H -ne $lastWrittenRect.H");
		// First sane sample writes immediately; lastWrittenRect updates only on success.
		expect(script).toContain("if (Write-Geometry $sampleRect) { $lastWrittenRect = $sampleRect }");
		// Marker-time rect sample must not clobber the tracked sane rect.
		expect(script).toContain("if (Test-RectSane $markerRect) { $lastRect = $markerRect }");
		// Final outcome write is sane-guarded too (a minimized rect never poisons the ini).
		expect(script).toContain("if ($null -ne $lastRect -and (Test-RectSane $lastRect))");
		// Atomic temp write lives inside the helper try: failure returns $false so
		// poll-tick callers retry instead of dying before publish.
		const atomicIdx = script.indexOf("function Write-AtomicText");
		const tryIdx = script.indexOf("  try {", atomicIdx);
		const writeIdx = script.indexOf("[System.IO.File]::WriteAllText($temp, $text", atomicIdx);
		expect(tryIdx).toBeGreaterThan(-1);
		expect(writeIdx).toBeGreaterThan(tryIdx);
	});

	it("falls back to the newest sane geometry from any session (SPEC-2026-12-10 G2-lite)", () => {
		const script = buildWrapperScript();
		expect(script).toContain("function Find-NewestSaneGeometry");
		expect(script).toContain('-Filter "geometry-*.ini"');
		expect(script).toContain("$candidate.Name -gt $bestName");
		expect(script).toContain('$null -eq $values["updatedAt"] -or');
		// Missing/empty geometry keys skip the candidate (casts of $null/"" become 0).
		expect(script).toContain('$($values["updatedAt"])');
		expect(script).toContain('$null -eq $values["x"] -or $null -eq $values["y"]');
		expect(script).toContain("function Read-GeometryIni");
		// Own ini is read first; the cross-session fallback runs only behind the sane
		// guard on the session's own rect.
		const ownIdx = script.indexOf("$values = Read-GeometryIni $geometryPath");
		const guardIdx = script.indexOf("if (-not (Test-RectSane $rect))", ownIdx);
		const fallbackIdx = script.indexOf("$rect = Find-NewestSaneGeometry", ownIdx);
		expect(ownIdx).toBeGreaterThan(-1);
		expect(guardIdx).toBeGreaterThan(ownIdx);
		expect(fallbackIdx).toBeGreaterThan(guardIdx);
	});

	it("seeds a per-transaction micro config with Ctrl-g Save,Quit behind a sentinel (SPEC-2026-12-10)", () => {
		const script = buildWrapperScript();
		expect(script).toContain("function Resolve-MicroConfigDir");
		expect(script).toContain('"imagepaste.ps1"');
		expect(script).toContain('"colorschemes", "syntax", "plug"');
		expect(script).not.toContain('"buffers"');
		expect(script).not.toContain('"backups"');
		expect(script).toContain('-NotePropertyName "Ctrl-g" -NotePropertyValue "Save,Quit" -Force -ErrorAction Stop');
		expect(script).toContain("ConvertTo-Json -Depth 10 -ErrorAction Stop");
		// Sentinel is written last: after merge, after parse-validate of the output.
		const mergeIdx = script.indexOf("ConvertTo-Json -Depth 10 -ErrorAction Stop");
		const validateIdx = script.indexOf("$null = $seedMerged | ConvertFrom-Json -ErrorAction Stop");
		const sentinelIdx = script.indexOf('[System.IO.File]::Move($sentinelTemp, (Join-Path $seedTarget ".seed-ok"))');
		expect(mergeIdx).toBeGreaterThan(-1);
		expect(validateIdx).toBeGreaterThan(mergeIdx);
		expect(sentinelIdx).toBeGreaterThan(validateIdx);
		// Seed failure removes the partial dir; seeding happens before the GUI launch.
		expect(script).toContain("Remove-Item -LiteralPath $seedTarget -Recurse -Force");
		const seedIdx = script.indexOf("$seedTarget = Join-Path $TempDir");
		const launchIdx = script.indexOf("[System.Diagnostics.Process]::Start($psi)");
		expect(seedIdx).toBeGreaterThan(-1);
		expect(launchIdx).toBeGreaterThan(seedIdx);
		// Every seed step fails fast instead of trusting the SilentlyContinue default.
		expect(script).toContain(
			"Copy-Item -LiteralPath $srcEntry -Destination (Join-Path $seedTarget $entry) -Force -ErrorAction Stop",
		);
		expect(script).toContain(
			"Copy-Item -LiteralPath $srcEntry -Destination (Join-Path $seedTarget $entry) -Recurse -Force -ErrorAction Stop",
		);
		expect(script).toContain("$seedBindingsRaw | ConvertFrom-Json -ErrorAction Stop");
		expect(/^[\x00-\x7F]*$/u.test(script)).toBe(true);
	});
});

describe("generation counter over a real editor", () => {
	function makeEditor() {
		const fakeTui = { requestRender() {} } as unknown as TUI;
		const editor = new Editor(fakeTui, {} as EditorTheme);
		let generation = 0;
		editor.onChange = () => {
			generation += 1;
		};
		return { editor, getGeneration: () => generation };
	}

	it("bumps on typing, programmatic insert, and setText", () => {
		const { editor, getGeneration } = makeEditor();
		const before = getGeneration();
		editor.handleInput("a");
		editor.handleInput("b");
		editor.setText("replaced");
		expect(getGeneration()).toBe(before + 3);
	});

	it("applies a scratchpad draft after the prompt was submitted and the composer is empty", () => {
		const { editor } = makeEditor();
		editor.onChange = undefined;
		const generation = { value: 0 };
		editor.onChange = () => {
			generation.value += 1;
		};
		const snapshot = generation.value;
		editor.setText("draft");
		editor.handleInput("\r"); // submit: clears the editor and fires onChange("")
		editor.setText("");
		expect(generation.value).toBeGreaterThan(snapshot);
		const current: ScratchpadSnapshot = {
			sessionId: "s1",
			editorGeneration: generation.value,
			customEditorActive: false,
		};
		const snapshotAtSpawn: ScratchpadSnapshot = {
			sessionId: "s1",
			editorGeneration: snapshot,
			customEditorActive: false,
		};
		const result: PromptScratchpadResult = {
			status: "complete",
			outcome: "submitted",
			content: "scratchpad text",
			submitPath: "C:\\state\\submit-x.md",
			message: "",
		};
		expect(editor.getText()).toBe("");
		expect(planScratchpadApply(result, snapshotAtSpawn, current, editor.getText().trim() === "").action).toBe(
			"apply",
		);
	});

	it("preserves a new unsent prompt typed after the previous turn was submitted", () => {
		const { editor, getGeneration } = makeEditor();
		const snapshotAtSpawn: ScratchpadSnapshot = {
			sessionId: "s1",
			editorGeneration: getGeneration(),
			customEditorActive: false,
		};
		editor.setText("sent prompt");
		editor.handleInput("\r");
		editor.setText("new unsent prompt");
		const current: ScratchpadSnapshot = {
			sessionId: "s1",
			editorGeneration: getGeneration(),
			customEditorActive: false,
		};
		const result: PromptScratchpadResult = {
			status: "complete",
			outcome: "submitted",
			content: "scratchpad text",
			submitPath: "C:\\state\\submit-x.md",
			message: "",
		};
		expect(planScratchpadApply(result, snapshotAtSpawn, current, editor.getText().trim() === "").action).toBe(
			"preserve",
		);
	});
});

describe("planScratchpadApply", () => {
	const submitPath = "C:\\state\\submit-t.md";
	const base = { sessionId: "s1", editorGeneration: 7, customEditorActive: false };

	function submitted(overrides?: Partial<PromptScratchpadResult>): PromptScratchpadResult {
		return {
			status: "complete",
			outcome: "submitted",
			content: "new content",
			submitPath,
			message: "",
			...overrides,
		};
	}

	it("applies a clean submit", () => {
		const plan = planScratchpadApply(submitted(), base, base);
		expect(plan.action).toBe("apply");
		if (plan.action === "apply") expect(plan.statusMessage).toBeUndefined();
	});

	it("preserves on generation change when the composer contains unsent text", () => {
		const current = { ...base, editorGeneration: 9 };
		const plan = planScratchpadApply(submitted(), base, current, false);
		expect(plan.action).toBe("preserve");
		if (plan.action === "preserve") expect(plan.statusMessage).toContain(submitPath);
	});

	it("applies on generation change when the same session's composer is empty", () => {
		const current = { ...base, editorGeneration: 9 };
		const plan = planScratchpadApply(submitted(), base, current, true);
		expect(plan.action).toBe("apply");
		if (plan.action === "apply") expect(plan.statusMessage).toContain("no unsent text was overwritten");
	});

	it("preserves an ABA change when there is unsent text in the composer", () => {
		const current = { ...base, editorGeneration: base.editorGeneration + 2 };
		const plan = planScratchpadApply(submitted({ content: "" }), base, current, false);
		expect(plan.action).toBe("preserve");
	});

	it("preserves on session switch and on custom editors even when the composer is empty", () => {
		expect(planScratchpadApply(submitted(), base, { ...base, sessionId: "s2" }, true).action).toBe("preserve");
		expect(planScratchpadApply(submitted(), base, { ...base, customEditorActive: true }, true).action).toBe(
			"preserve",
		);
	});

	it("applies best-effort outcomes with a status note", () => {
		const close = planScratchpadApply(submitted({ outcome: "best-effort-close" }), base, base);
		expect(close.action).toBe("apply");
		if (close.action === "apply") expect(close.statusMessage).toBeDefined();
		const microFail = planScratchpadApply(submitted({ outcome: "submitted-best-effort" }), base, base);
		expect(microFail.action).toBe("apply");
	});

	it("never auto-applies recovery content", () => {
		const plan = planScratchpadApply(submitted({ outcome: "recovery" }), base, base);
		expect(plan.action).toBe("preserve");
		if (plan.action === "preserve") expect(plan.statusMessage).toContain("NOT loaded");
	});

	it("reports launch failures with lock cleanup and publish failures as-is", () => {
		const launch: PromptScratchpadResult = {
			status: "failed",
			outcome: "launch-failure",
			lockPath: "C:\\state\\txn-t.lock",
			tempDir: "C:\\temp",
			message: "window never appeared",
		};
		const launchPlan = planScratchpadApply(launch, base, base);
		expect(launchPlan.action).toBe("report");
		if (launchPlan.action === "report") expect(launchPlan.cleanupLock).toBe(true);

		const publish: PromptScratchpadResult = {
			status: "failed",
			outcome: "publish-fail",
			tempDir: "C:\\temp",
			message: "publish failed",
		};
		expect(planScratchpadApply(publish, base, base).action).toBe("report");

		const spawn: PromptScratchpadResult = { status: "failed", outcome: "spawn-failed", message: "ENOENT" };
		expect(planScratchpadApply(spawn, base, base).action).toBe("report");
	});
});

describe("editInPromptScratchpad fault injection", () => {
	function readDirNames(dir: string): string[] {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	}

	function fakeWrapper(
		exitCode: number | null,
		prepare?: (stateDir: string, txn: string, tempDir: string) => void,
	): (command: string, args: string[]) => ChildProcess {
		return (_command: string, args: string[]): ChildProcess => {
			const child = new EventEmitter() as ChildProcess;
			// Params travel via argv since the argv-encoding fix (Unicode-safe layers).
			const wrapperPath = args[args.indexOf("-File") + 1];
			const stateDir = args[args.indexOf("-StateDir") + 1];
			const txn = args[args.indexOf("-Txn") + 1];
			const tempDir = join(wrapperPath, "..");
			queueMicrotask(() => {
				prepare?.(stateDir, txn, tempDir);
				if (exitCode === null) {
					child.emit("error", new Error("spawn powershell.exe ENOENT"));
				} else {
					child.emit("close", exitCode);
				}
			});
			return child;
		};
	}

	async function runWith(
		exitCode: number | null,
		prepare?: (stateDir: string, txn: string, tempDir: string) => void,
		onResult?: (result: PromptScratchpadResult) => void,
	): Promise<PromptScratchpadResult> {
		const stateDir = mkdtempSync(join(tmpdir(), "pi-scratch-state-"));
		const tempRoot = mkdtempSync(join(tmpdir(), "pi-scratch-tmp-"));
		try {
			const result = await editInPromptScratchpad({
				promptContent: "original prompt",
				microPath: "C:\\bin\\micro.exe",
				weztermPath: "C:\\Program Files\\WezTerm\\wezterm-gui.exe",
				sessionId: "session-1",
				stateDir,
				tempRoot,
				spawnFn: fakeWrapper(exitCode, prepare),
			});
			onResult?.(result);
			return result;
		} finally {
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(tempRoot, { recursive: true, force: true });
		}
	}

	it("reports spawn failure (ENOENT), cleans temp and lock", async () => {
		const stateDir = mkdtempSync(join(tmpdir(), "pi-scratch-state-"));
		const tempRoot = mkdtempSync(join(tmpdir(), "pi-scratch-tmp-"));
		try {
			const result = await editInPromptScratchpad({
				promptContent: "x",
				microPath: "C:\\bin\\micro.exe",
				weztermPath: "C:\\Program Files\\WezTerm\\wezterm-gui.exe",
				sessionId: "s",
				stateDir,
				tempRoot,
				spawnFn: fakeWrapper(null),
			});
			expect(result.outcome).toBe("spawn-failed");
			expect(result.status).toBe("failed");
			// No lock file remains in the state dir.
			expect(readDirNames(stateDir).filter((name) => name.endsWith(".lock"))).toEqual([]);
			// No pi-editor temp dir remains under the test temp root.
			expect(readDirNames(tempRoot).filter((name) => name.startsWith("pi-editor-"))).toEqual([]);
		} finally {
			rmSync(stateDir, { recursive: true, force: true });
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	it("returns published content on submit (exit 0)", async () => {
		const result = await runWith(0, (stateDir, txn) => {
			writeFileSync(join(stateDir, `submit-${txn}.md`), "edited content\n", "utf-8");
		});
		expect(result.outcome).toBe("submitted");
		expect(result.content).toBe("edited content");
		expect(result.submitPath).toBeDefined();
	});

	it("still exposes content for recovery outcomes (exit 7)", async () => {
		const result = await runWith(7, (stateDir, txn) => {
			writeFileSync(join(stateDir, `submit-${txn}.md`), "kept\n", "utf-8");
		});
		expect(result.outcome).toBe("recovery");
		expect(result.content).toBe("kept");
	});

	it("maps best-effort close (exit 2) and micro-failure submit (exit 3)", async () => {
		const close = await runWith(2, (stateDir, txn) => {
			writeFileSync(join(stateDir, `submit-${txn}.md`), "saved\n", "utf-8");
		});
		expect(close.outcome).toBe("best-effort-close");
		const micro = await runWith(3, (stateDir, txn) => {
			writeFileSync(join(stateDir, `submit-${txn}.md`), "saved\n", "utf-8");
		});
		expect(micro.outcome).toBe("submitted-best-effort");
	});

	it("preserves temp + lock on launch failure (exit 4)", async () => {
		let observed = false;
		const result = await runWith(4, undefined, (r) => {
			// Assert before the harness cleans the injected temp roots.
			expect(r.outcome).toBe("launch-failure");
			expect(r.content).toBeUndefined();
			expect(r.lockPath).toBeDefined();
			expect(r.tempDir).toBeDefined();
			expect(existsSync(r.tempDir!)).toBe(true);
			expect(existsSync(r.lockPath!)).toBe(true);
			// The prompt copy stays preserved for inspection.
			expect(existsSync(join(r.tempDir!, "prompt.md"))).toBe(true);
			observed = true;
		});
		expect(observed).toBe(true);
		expect(result.outcome).toBe("launch-failure");
	});

	it("reports publish failure (exit 6) without content", async () => {
		const result = await runWith(6);
		expect(result.outcome).toBe("publish-fail");
		expect(result.content).toBeUndefined();
		expect(result.tempDir).toBeDefined();
	});

	it("maps unexpected exit codes to a generic failure", async () => {
		const result = await runWith(99);
		expect(result.outcome).toBe("failed");
		expect(result.message).toContain("99");
	});

	it("fails when the submit file is missing after a successful exit", async () => {
		const result = await runWith(0);
		expect(result.status).toBe("failed");
		expect(result.content).toBeUndefined();
	});

	it("strips BOM and trailing newline from published content", async () => {
		const result = await runWith(0, (stateDir, txn) => {
			writeFileSync(join(stateDir, `submit-${txn}.md`), "﻿bom content\n", "utf-8");
		});
		expect(result.content).toBe("bom content");
	});
});
