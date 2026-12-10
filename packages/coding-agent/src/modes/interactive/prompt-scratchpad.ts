import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { stripBom } from "../../utils/text.ts";

/**
 * Prompt scratchpad (SPEC-2026-12-05): Ctrl+G opens a dedicated WezTerm window running
 * micro on a per-transaction copy of the prompt while the Li TUI keeps rendering. This
 * module owns detection, transaction state files, PowerShell launcher/wrapper generation,
 * and the spawn/consume protocol; InteractiveMode owns editor application decisions.
 */

export type PromptEditorPlan =
	| { kind: "command"; command: string; commandArgs?: string[] }
	| { kind: "builtinScratchpad"; microPath: string; weztermPath: string };

export type PromptScratchpadOutcome =
	| "submitted" // wrapper exit 0: micro exited 0, marker normal-exit
	| "best-effort-close" // wrapper exit 2: window closed via X/Alt-F4, no marker
	| "submitted-best-effort" // wrapper exit 3: micro exited non-zero but published content
	| "recovery" // wrapper exit 7: marker malformed/unreadable, content preserved
	| "launch-failure" // wrapper exit 4: window never appeared / handshake abort
	| "publish-fail" // wrapper exit 6: submit publish failed, temp preserved
	| "spawn-failed" // Li could not spawn the wrapper process
	| "failed"; // unexpected wrapper exit or unreadable submit file

export interface PromptScratchpadResult {
	status: "complete" | "failed";
	outcome: PromptScratchpadOutcome;
	/** Published prompt content (only for outcomes that published successfully). */
	content?: string;
	/** Path of the published submit file; kept as recovery when not consumed. */
	submitPath?: string;
	/** wrapper-error file path (publish-fail). */
	errorFilePath?: string;
	/** Preserved per-transaction temp dir (launch-failure / publish-fail). */
	tempDir?: string;
	/** Lock path the Li side should clean on consume (launch-failure). */
	lockPath?: string;
	message: string;
}

export interface PromptEditorPlanDeps {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	exists?: (path: string) => boolean;
	/** PATH entries in variable order; defaults to splitting PATH. */
	pathEntries?: readonly string[];
	/** Raw PATHEXT value; defaults to ".COM;.EXE;.BAT;.CMD". */
	pathExt?: string;
}

export interface ScratchpadSnapshot {
	sessionId: string;
	editorGeneration: number;
	customEditorActive: boolean;
}

export type ScratchpadApplyPlan =
	| { action: "apply"; statusMessage?: string }
	| { action: "preserve"; statusMessage: string }
	| { action: "report"; statusMessage: string; cleanupLock?: boolean };

const DEFAULT_PATH_EXT = ".COM;.EXE;.BAT;.CMD";
const WRAPPER_EXIT_SUBMITTED = 0;
const WRAPPER_EXIT_BEST_EFFORT_CLOSE = 2;
const WRAPPER_EXIT_SUBMITTED_BEST_EFFORT = 3;
const WRAPPER_EXIT_LAUNCH_FAILURE = 4;
const WRAPPER_EXIT_PUBLISH_FAIL = 6;
const WRAPPER_EXIT_RECOVERY = 7;

/**
 * Production existence check: a regular file only. Directories sharing the
 * candidate name (micro.exe as a folder) must not resolve as executables.
 */
function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Probe a PID on Windows: true alive, false gone, undefined when access is denied. */
export function probeProcessAlive(pid: number): boolean | undefined {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ESRCH") return false;
		return undefined; // EPERM and friends: identity UNKNOWN, never act on it.
	}
}

/** Generate a 128-bit transaction id: 32 lowercase hex chars, safe for WNDCLASS/FindWindow. */
export function generateTxnId(): string {
	return randomBytes(16).toString("hex");
}

/** Resolve `%LOCALAPPDATA%\quoc-li-prompt-scratchpad` (test-injectable via env). */
export function getPromptScratchpadStateDir(env: NodeJS.ProcessEnv = process.env): string {
	const localAppData = env.LOCALAPPDATA;
	const root = localAppData && localAppData.trim() !== "" ? localAppData : tmpdir();
	return join(root, "quoc-li-prompt-scratchpad");
}

/**
 * PATH-first micro resolution: walk PATH entries in variable order, and inside each entry
 * try PATHEXT extensions (falling back to the Windows default when unset). Quoted or empty
 * entries are skipped; filename matching is case-insensitive. Returns the concrete full path.
 */
export function resolveMicroPath(deps: PromptEditorPlanDeps = {}): string | undefined {
	const exists = deps.exists ?? isRegularFile;
	const env = deps.env ?? process.env;
	const pathEntries = deps.pathEntries ?? (env.PATH ?? "").split(";");
	const pathExtRaw = deps.pathExt ?? env.PATHEXT ?? DEFAULT_PATH_EXT;
	const extensions = pathExtRaw
		.split(";")
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "")
		.map((entry) => entry.toLowerCase());
	const effectiveExtensions =
		extensions.length > 0 ? extensions : DEFAULT_PATH_EXT.split(";").map((entry) => entry.toLowerCase());
	for (const rawEntry of pathEntries) {
		const entry = rawEntry.trim();
		// Skip empty and quoted entries: Windows does not search them and treating them
		// as literal directories would produce bogus resolutions.
		if (entry === "" || entry.includes('"')) continue;
		for (const extension of effectiveExtensions) {
			const candidate = join(entry, `micro${extension}`);
			if (exists(candidate)) return candidate;
		}
	}
	return undefined;
}

/**
 * WezTerm launcher resolution for the builtin scratchpad. Resolves the wezterm.exe
 * CLI FORWARDER (not wezterm-gui.exe): real-machine UAT (2026-12-07) proved that from
 * the wrapper's CREATE_NO_WINDOW PowerShell with UseShellExecute=true, launching
 * wezterm-gui.exe directly with a `-- ...` PROG suffix loses the --class override
 * (window falls back to org.wezfurlong.wezterm), while the wezterm.exe CLI path
 * (`wezterm start --class ...`) keeps it. WEZTERM_EXECUTABLE is only a hint: a
 * wezterm-gui.exe hint is converted to its sibling wezterm.exe.
 */
export function resolveWeztermLauncherPath(deps: PromptEditorPlanDeps = {}): string | undefined {
	const exists = deps.exists ?? isRegularFile;
	const env = deps.env ?? process.env;
	const standardCliPath = "C:\\Program Files\\WezTerm\\wezterm.exe";
	const fromHint = (hintPath: string): string | undefined => {
		const base = basename(hintPath).toLowerCase();
		if (base === "wezterm.exe") return exists(hintPath) ? hintPath : undefined;
		if (base === "wezterm-gui.exe") {
			const cli = join(hintPath, "..", "wezterm.exe");
			return exists(cli) ? cli : undefined;
		}
		return undefined;
	};
	const hint = env.WEZTERM_EXECUTABLE;
	if (hint && hint.trim() !== "") {
		const viaHint = fromHint(hint);
		if (viaHint) return viaHint;
	}
	if (exists(standardCliPath)) return standardCliPath;
	// Last resort: gui.exe itself still launches (class fallback caveat above).
	const standardGuiPath = "C:\\Program Files\\WezTerm\\wezterm-gui.exe";
	return exists(standardGuiPath) ? standardGuiPath : undefined;
}

/** Back-compat alias used by older call sites/tests. */
export const resolveWeztermGuiPath = resolveWeztermLauncherPath;

/**
 * Detect chain (spec section 2):
 * 1. settings.externalEditor non-empty -> command
 * 2. VISUAL || EDITOR -> command (untrimmed, matching getExternalEditorCommand behavior)
 * 3. win32 + micro + wezterm-gui -> builtinScratchpad
 * 4. win32 + micro -> command (resolved full path, not a bare name)
 * 5. platform default (notepad / nano)
 */
export function resolvePromptEditorPlan(options: {
	settingsEditor?: string;
	/** App gate from spec section 2: the builtin scratchpad only runs for Li. */
	appName?: string;
	deps?: PromptEditorPlanDeps;
}): PromptEditorPlan {
	const deps = options.deps ?? {};
	const env = deps.env ?? process.env;
	const platform = deps.platform ?? process.platform;
	const settingsEditor = options.settingsEditor;
	if (typeof settingsEditor === "string" && settingsEditor.trim() !== "") {
		return { kind: "command", command: settingsEditor };
	}
	const environmentEditor = env.VISUAL || env.EDITOR;
	if (environmentEditor) {
		return { kind: "command", command: environmentEditor };
	}
	if (platform === "win32") {
		const microPath = resolveMicroPath(deps);
		if (microPath !== undefined) {
			const weztermPath = resolveWeztermGuiPath(deps);
			if (weztermPath !== undefined && options.appName === "li") {
				return { kind: "builtinScratchpad", microPath, weztermPath };
			}
			// commandArgs[0] is the editor argv head; an empty array would make
			// editInExternalEditor spawn(undefined) and crash the fallback path.
			return { kind: "command", command: microPath, commandArgs: [microPath] };
		}
	}
	return { kind: "command", command: platform === "win32" ? "notepad" : "nano" };
}

export interface TxnLockFields {
	txn: string;
	tempDir: string;
	sessionId: string;
	liPid: number;
	liStartTime: number;
	/** Present once the wrapper has handed shaken; 0 while spawning. */
	wrapperPid?: number;
	wrapperStartTime?: number;
	state: "spawning" | "active";
}

/** Build the 2-owner INI lock body (spec section 1); UTF-8 no BOM, AHK IniRead native. */
export function formatTxnLockIni(fields: TxnLockFields): string {
	const lines: string[] = [
		"[txn]",
		`id=${fields.txn}`,
		`class=quoc-li-prompt-${fields.txn}`,
		`tempDir=${fields.tempDir}`,
		`createdAt=${new Date().toISOString()}`,
		`sessionId=${fields.sessionId}`,
		`state=${fields.state}`,
		"[li]",
		`pid=${fields.liPid}`,
		`startTime=${fields.liStartTime}`,
		"[wrapper]",
		`pid=${fields.wrapperPid ?? 0}`,
		`startTime=${fields.wrapperStartTime ?? 0}`,
	];
	return `${lines.join("\n")}\n`;
}

/**
 * Create the per-transaction lock with O_EXCL semantics: the file must not exist and the
 * full body is written in one pass. EEXIST means the txn id collided; callers regenerate.
 */
export function createTxnLockExclusive(lockPath: string, content: string): void {
	const fd = openSync(lockPath, "wx");
	try {
		writeSync(fd, content, 0, "utf-8");
	} finally {
		closeSync(fd);
	}
}

/** Parse a lock INI body into flat "section/key" entries; tolerant of comments and BOM. */
export function parseTxnLockIni(content: string): Map<string, string> {
	const result = new Map<string, string>();
	let section = "";
	for (const rawLine of content.split("\n")) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith(";")) continue;
		const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
		if (sectionMatch) {
			section = sectionMatch[1].trim().toLowerCase();
			continue;
		}
		const eq = line.indexOf("=");
		if (eq <= 0 || section === "") continue;
		const key = line.slice(0, eq).trim().toLowerCase();
		const value = line.slice(eq + 1).trim();
		result.set(`${section}/${key}`, value);
	}
	return result;
}

/**
 * Build the per-transaction micro launcher (filename is fixed for the gui-startup
 * bypass). The body is pure ASCII: machine paths enter as -File argv values, never
 * as embedded literals, so Windows PowerShell 5.1 reading the BOM-less file as ANSI
 * cannot corrupt a Unicode temp path.
 */
export function buildLauncherScript(): string {
	return [
		"param(",
		"  [string]$MicroPath,",
		"  [string]$PromptPath,",
		"  [string]$MarkerPath",
		")",
		"$ErrorActionPreference = 'SilentlyContinue'",
		"# Prompt scratchpad launcher: run micro on the prompt copy, then write the exit marker.",
		"$env:QUOC_MICRO_ABS_IMAGES = '1'",
		"# Ctrl+G seed (SPEC-2026-12-10): per-transaction micro config dir derived from",
		"# $PromptPath (never an embedded literal temp path); only a completed seed",
		"# (sentinel .seed-ok) may redirect MICRO_CONFIG_HOME, else inherit as-is.",
		"$cfg = Join-Path (Split-Path -Parent $PromptPath) 'micro-config'",
		"if (Test-Path (Join-Path $cfg '.seed-ok')) { $env:MICRO_CONFIG_HOME = $cfg }",
		"# C1 (SPEC-2026-12-10): cursor at end of content via micro's +LINE:COL arg;",
		"# empty/all-empty-lines file -> +1:1; read failure -> no arg (legacy head-of-file).",
		'$cursorArg = ""',
		"try {",
		"  $promptLines = [System.IO.File]::ReadAllLines($PromptPath)",
		"  $targetIndex = $promptLines.Count - 1",
		"  while ($targetIndex -ge 0 -and $promptLines[$targetIndex].Length -eq 0) { $targetIndex -= 1 }",
		"  if ($targetIndex -ge 0) {",
		'    $cursorArg = "+" + ($targetIndex + 1).ToString() + ":" + ($promptLines[$targetIndex].Length + 1).ToString()',
		"  } else {",
		'    $cursorArg = "+1:1"',
		"  }",
		"} catch {",
		'  $cursorArg = ""',
		"}",
		"$exitCode = 1",
		"try {",
		'  if ($cursorArg -ne "") {',
		"    & $MicroPath $PromptPath $cursorArg",
		"  } else {",
		"    & $MicroPath $PromptPath",
		"  }",
		"  if ($null -ne $LASTEXITCODE) { $exitCode = $LASTEXITCODE }",
		"} catch {",
		"  $exitCode = 1",
		"}",
		"$markerValue = 'normal-exit'",
		'if ($exitCode -ne 0) { $markerValue = "exit=$exitCode" }',
		"# Atomic marker write: unique temp in the same dir, then rename onto the final name.",
		"$tempMarker = \"$MarkerPath.tmp-$PID-\" + [Guid]::NewGuid().ToString('N')",
		"[System.IO.File]::WriteAllText($tempMarker, $markerValue, [System.Text.UTF8Encoding]::new($false))",
		"try {",
		"  [System.IO.File]::Move($tempMarker, $MarkerPath)",
		"} catch {",
		"  Remove-Item -LiteralPath $tempMarker -Force -ErrorAction SilentlyContinue",
		"}",
		"",
	].join("\n");
}

const WRAPPER_BODY = `$ErrorActionPreference = 'SilentlyContinue'
# Prompt scratchpad wrapper state machine (SPEC-2026-12-05 section 4).
# Outcomes: 0 submitted, 2 best-effort close, 3 micro exit != 0, 4 launch failure,
# 6 publish failure, 7 recovery (marker malformed). 4/6/7 are never auto-applied (Li side).

$lockPath = Join-Path $StateDir ("txn-" + $Txn + ".lock")
$submitPath = Join-Path $StateDir ("submit-" + $Txn + ".md")
$errorPath = Join-Path $StateDir ("wrapper-error-" + $Txn + ".txt")
$promptPath = Join-Path $TempDir "prompt.md"
$markerPath = Join-Path $TempDir ("micro-exit-" + $Txn + ".txt")
$launcherPath = Join-Path $TempDir "launch_micro_scratchpad.ps1"
$class = "quoc-li-prompt-" + $Txn

# --- Win32 helpers -----------------------------------------------------------

Add-Type -Namespace QuocLiPrompt -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, System.IntPtr lParam);
public delegate bool EnumWindowsProc(System.IntPtr hWnd, System.IntPtr lParam);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(System.IntPtr hWnd, System.Text.StringBuilder sb, int maxCount);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr hWnd, out RECT rect);
[DllImport("user32.dll")] public static extern bool MoveWindow(System.IntPtr hWnd, int x, int y, int width, int height, bool repaint);
[DllImport("user32.dll")] public static extern bool IsWindow(System.IntPtr hWnd);
public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
'@

Add-Type -Namespace QuocLiPrompt -Name Dpi -MemberDefinition @'
[DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
'@

# DPI: physical pixels for GetWindowRect/MoveWindow. E_ACCESSDENIED means already set.
$null = [QuocLiPrompt.Dpi]::SetProcessDpiAwareness(2)

function Get-ClassWindow([string]$targetClass) {
  # EnumWindows + GetClassName (NOT FindWindowW): real-machine UAT caught PowerShell
  # Add-Type FindWindowW returning 0 for these WezTerm windows while python ctypes
  # saw them and PS EnumWindows saw them too (2026-12-07, spec section 4 note).
  $script:__scratchTargetClass = $targetClass
  $script:__scratchFound = [System.IntPtr]::Zero
  $cb = [QuocLiPrompt.Native+EnumWindowsProc]{
    param([System.IntPtr]$h, [System.IntPtr]$l)
    $sb = New-Object System.Text.StringBuilder 256
    [void][QuocLiPrompt.Native]::GetClassName($h, $sb, 256)
    if ($sb.ToString() -eq $script:__scratchTargetClass) { $script:__scratchFound = $h; return $false }
    return $true
  }
  [void][QuocLiPrompt.Native]::EnumWindows($cb, [System.IntPtr]::Zero)
  return $script:__scratchFound
}

function Test-HwndAlive([System.IntPtr]$hwnd) {
  if ($null -eq $hwnd -or $hwnd -eq [System.IntPtr]::Zero) { return $false }
  # Close detection is HWND invalidation only; FindWindowW matches hidden windows, so
  # visibility is never used to decide whether the window is gone.
  return [QuocLiPrompt.Native]::IsWindow($hwnd)
}

function Get-RectFor([System.IntPtr]$hwnd) {
  $rect = New-Object "QuocLiPrompt.Native+RECT"
  if (-not [QuocLiPrompt.Native]::GetWindowRect($hwnd, [ref]$rect)) { return $null }
  return @{ X = $rect.Left; Y = $rect.Top; W = ($rect.Right - $rect.Left); H = ($rect.Bottom - $rect.Top) }
}

# --- Lock helpers ------------------------------------------------------------

function Read-LockIni([string]$path) {
  if (-not [System.IO.File]::Exists($path)) { return $null }
  try {
    $lines = [System.IO.File]::ReadAllLines($path)
  } catch { return $null }
  $map = @{}
  $section = ""
  foreach ($line in $lines) {
    $trimmed = $line.Trim()
    if ($trimmed.Length -eq 0 -or $trimmed.StartsWith(";")) { continue }
    if ($trimmed.StartsWith("[") -and $trimmed.EndsWith("]")) {
      $section = $trimmed.Substring(1, $trimmed.Length - 2).Trim().ToLowerInvariant()
      continue
    }
    $eq = $trimmed.IndexOf("=")
    if ($eq -le 0 -or $section.Length -eq 0) { continue }
    # Keep the original key case: the Li writer uses camelCase schema keys and the
    # handshake rewrite must emit them back unchanged (IniRead is case-insensitive).
    $map[$section + "/" + $trimmed.Substring(0, $eq).Trim()] = $trimmed.Substring($eq + 1).Trim()
  }
  return $map
}

function Write-AtomicText([string]$path, [string]$text) {
  $dir = Split-Path -Parent $path
  $temp = Join-Path $dir ((Split-Path -Leaf $path) + ".tmp-" + $PID + "-" + [Guid]::NewGuid().ToString('N'))
  try {
    # Inside the try: a failed temp write (disk full, AV lock) returns $false so
    # callers retry next tick instead of dying mid-poll before publish.
    [System.IO.File]::WriteAllText($temp, $text, [System.Text.UTF8Encoding]::new($false))
    if ([System.IO.File]::Exists($path)) {
      # Replace performs the atomic swap onto an existing target (handshake claim rewrite);
      # a plain Move would throw on the existing claim file. [NullString]::Value passes a
	  # real null (PS $null binds to "" and Replace rejects an empty backup path).
      [System.IO.File]::Replace($temp, $path, [NullString]::Value)
    } else {
      [System.IO.File]::Move($temp, $path)
    }
    return $true
  } catch {
    Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    return $false
  }
}

# --- Handshake fencing (atomic rename on the original name) -------------------

$claimPath = Join-Path $StateDir ("txn-" + $Txn + ".active-" + $PID)
try {
  [System.IO.File]::Move($lockPath, $claimPath)
} catch {
  # Original name is gone: the lock was claimed or quarantined. Abort without GUI launch.
  exit 4
}
$ini = Read-LockIni $claimPath
if ($null -eq $ini -or $ini["txn/id"] -ne $Txn) {
  Remove-Item -LiteralPath $claimPath -Force -ErrorAction SilentlyContinue
  exit 4
}
$sessionId = $ini["txn/sessionId"]
$geometryPath = Join-Path $StateDir ("geometry-" + $sessionId + ".ini")
$ini["txn/state"] = "active"
$ini["wrapper/pid"] = "$PID"
$ini["wrapper/startTime"] = "$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
$bodyParts = New-Object "System.Collections.Generic.List[string]"
foreach ($sectionName in @("txn", "li", "wrapper")) {
  $bodyParts.Add("[" + $sectionName + "]")
  foreach ($key in ($ini.Keys | Where-Object { $_.StartsWith($sectionName + "/") } | Sort-Object)) {
    $bodyParts.Add(($key.Substring($sectionName.Length + 1)) + "=" + $ini[$key])
  }
}
if (-not (Write-AtomicText $claimPath (($bodyParts -join "\`n") + "\`n"))) {
  Remove-Item -LiteralPath $claimPath -Force -ErrorAction SilentlyContinue
  exit 4
}
try {
  [System.IO.File]::Move($claimPath, $lockPath)
} catch {
  Remove-Item -LiteralPath $claimPath -Force -ErrorAction SilentlyContinue
  exit 4
}

function Resolve-MicroConfigDir {
  # Micro's own config-dir resolution order (SPEC-2026-12-10 Ctrl+G seed):
  # MICRO_CONFIG_HOME -> XDG_CONFIG_HOME/micro -> ~/.config/micro under $HOME or %USERPROFILE%.
  if ($env:MICRO_CONFIG_HOME -and $env:MICRO_CONFIG_HOME.Trim().Length -gt 0) { return $env:MICRO_CONFIG_HOME }
  if ($env:XDG_CONFIG_HOME -and $env:XDG_CONFIG_HOME.Trim().Length -gt 0) { return (Join-Path $env:XDG_CONFIG_HOME "micro" -ErrorAction Stop) }
  $homeDir = $HOME
  if (-not $homeDir -or "$homeDir".Trim().Length -eq 0) { $homeDir = $env:USERPROFILE }
  if (-not $homeDir -or "$homeDir".Trim().Length -eq 0) { return $null }
  return (Join-Path $homeDir ".config/micro" -ErrorAction Stop)
}

# --- Per-transaction micro config seed (SPEC-2026-12-10 Ctrl+G) ----------------
# Seeds <TempDir>/micro-config from the owner's real config dir so the launcher can
# point MICRO_CONFIG_HOME at it and bind Ctrl-G to Save,Quit inside THIS scratchpad
# only. The owner's files are never modified. Sentinel .seed-ok is written last and
# atomically: its presence means "seed complete". Any failure removes the partial
# dir and the launcher falls back to the inherited config (fail-open).

$seedConfigDir = $null
$seedTarget = Join-Path $TempDir "micro-config"
try {
  $seedSource = Resolve-MicroConfigDir
  if ($null -eq $seedSource -or -not [System.IO.Directory]::Exists($seedSource)) { throw "micro config dir not found" }
  [System.IO.Directory]::CreateDirectory($seedTarget) | Out-Null
  # Authority list (SPEC-2026-12-10 Scope): copy each entry only when it exists.
  # buffers/backups are deliberately NOT copied (one-shot prompt; no file history).
  foreach ($entry in @("settings.json", "bindings.json", "imagepaste.ps1", "imagepaste_dir.txt", "init.lua")) {
    $srcEntry = Join-Path $seedSource $entry
    if ([System.IO.File]::Exists($srcEntry)) {
      Copy-Item -LiteralPath $srcEntry -Destination (Join-Path $seedTarget $entry) -Force -ErrorAction Stop
    }
  }
  foreach ($entry in @("colorschemes", "syntax", "plug")) {
    $srcEntry = Join-Path $seedSource $entry
    if ([System.IO.Directory]::Exists($srcEntry)) {
      Copy-Item -LiteralPath $srcEntry -Destination (Join-Path $seedTarget $entry) -Recurse -Force -ErrorAction Stop
    }
  }
  $seedBindingsRaw = "{}"
  $seedBindingsSource = Join-Path $seedSource "bindings.json"
  if ([System.IO.File]::Exists($seedBindingsSource)) {
    $seedBindingsRaw = [System.IO.File]::ReadAllText($seedBindingsSource)
    if ($seedBindingsRaw.Trim().Length -eq 0) { $seedBindingsRaw = "{}" }
  }
  # The raw text must be a JSON object: PS 5.1 pipeline unwrapping and the
  # collection-filter semantics of -is let []/null/arrays slip past type checks
  # (and [PSCustomObject] type-literal equality is unreliable) -- gate on the text;
  # a successful parse of a {...} document can only yield a PSCustomObject.
  if (-not $seedBindingsRaw.Trim().StartsWith("{")) { throw "bindings.json is not a JSON object" }
  $seedBindings = $seedBindingsRaw | ConvertFrom-Json -ErrorAction Stop
  if ($null -eq $seedBindings) { throw "bindings.json is not a JSON object" }
  $seedBindings | Add-Member -NotePropertyName "Ctrl-g" -NotePropertyValue "Save,Quit" -Force -ErrorAction Stop
  $seedMerged = $seedBindings | ConvertTo-Json -Depth 10 -ErrorAction Stop
  $null = $seedMerged | ConvertFrom-Json -ErrorAction Stop
  [System.IO.File]::WriteAllText((Join-Path $seedTarget "bindings.json"), $seedMerged, [System.Text.UTF8Encoding]::new($false))
  $sentinelTemp = Join-Path $seedTarget (".seed-ok.tmp-" + $PID + "-" + [Guid]::NewGuid().ToString('N'))
  [System.IO.File]::WriteAllText($sentinelTemp, "ok", [System.Text.UTF8Encoding]::new($false))
  [System.IO.File]::Move($sentinelTemp, (Join-Path $seedTarget ".seed-ok"))
  $seedConfigDir = $seedTarget
} catch {
  Remove-Item -LiteralPath $seedTarget -Recurse -Force -ErrorAction SilentlyContinue
  $seedConfigDir = $null
}

# --- Launch ------------------------------------------------------------------

$guiArguments = ('--config initial_cols=79 --config initial_rows=40 start --always-new-process --class "{0}" --workspace "{1}" --position active:80,60 -- powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "{2}" "{3}" "{4}" "{5}"' -f $class, $class, $launcherPath, $MicroPath, $promptPath, $markerPath)
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $WeztermPath
$psi.Arguments = $guiArguments
$psi.UseShellExecute = $true
$psi.WindowStyle = 'Hidden'
  # WindowStyle=Hidden hides the wezterm.exe CLI console (UAT 2026-12-08: without it
  # an orphan console window stays open next to the scratchpad for the whole session).
try {
  $gui = [System.Diagnostics.Process]::Start($psi)
} catch {
  # Never launched: temp holds only generated scripts plus the initial prompt copy.
  exit 4
}
if ($null -eq $gui) { exit 4 }
$guiPid = $gui.Id
$guiStartTime = $null
try {
  $guiStartTime = ([System.Diagnostics.Process]::GetProcessById($guiPid)).StartTime
} catch {
  $guiStartTime = $null
}

function Test-GuiIdentity {
  try {
    $probe = [System.Diagnostics.Process]::GetProcessById($guiPid)
    # Creation time unreadable -> identity UNKNOWN -> never kill (spec section 1).
    if ($null -eq $guiStartTime) { return $false }
    return $probe.StartTime -eq $guiStartTime
  } catch { return $false }
}

function Stop-GuiTree {
  # Resolve the REAL gui pid from the transaction window itself (class is per-txn
  # unique); $gui may be a gui.exe whose tree no longer matches after re-parenting.
  $h = Get-ClassWindow $class
  if (Test-HwndAlive $h) {
    $winPid = [uint32]0
    [void][QuocLiPrompt.Native]::GetWindowThreadProcessId($h, [ref]$winPid)
    if ($winPid -gt 0) {
      Start-Process -FilePath "taskkill" -ArgumentList ("/T", "/F", "/PID", "$winPid") -WindowStyle Hidden -Wait -ErrorAction SilentlyContinue
      return
    }
  }
  if (Test-GuiIdentity) {
    Start-Process -FilePath "taskkill" -ArgumentList ("/T", "/F", "/PID", "$guiPid") -WindowStyle Hidden -Wait -ErrorAction SilentlyContinue
  }
}

# --- Geometry (wrapper is the sole writer of geometry-<sessionId>.ini) --------

function Get-WorkAreaBounds {
  Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  return @{ L = $bounds.X; T = $bounds.Y; R = ($bounds.X + $bounds.Width); B = ($bounds.Y + $bounds.Height) }
}

function Test-RectSane($rect) {
  if ($null -eq $rect) { return $false }
  if ($rect.W -lt 120 -or $rect.H -lt 80) { return $false }
  $bounds = Get-WorkAreaBounds
  $cx = $rect.X + [int][Math]::Floor($rect.W / 2)
  $cy = $rect.Y + [int][Math]::Floor($rect.H / 2)
  return ($cx -ge $bounds.L -and $cx -lt $bounds.R -and $cy -ge $bounds.T -and $cy -lt $bounds.B)
}

function Write-Geometry($rect) {
  # Sole geometry writer (G1): refuses insane rects, then atomic-replaces the ini.
  if (-not (Test-RectSane $rect)) { return $false }
  $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $body = "[window]\`nx=$($rect.X)\`ny=$($rect.Y)\`nw=$($rect.W)\`nh=$($rect.H)\`nupdatedAt=$stamp\`n"
  return (Write-AtomicText $geometryPath $body)
}

function Find-CascadeOffsetFor($rect) {
  # Placement cascade: any other live quoc-li-prompt-* window overlapping $rect
  # pushes it by +32px steps; overlap is accepted when the work area is exhausted.
  $offset = 0
  $locks = Get-ChildItem -LiteralPath $StateDir -Filter "txn-*.lock" -ErrorAction SilentlyContinue
  foreach ($lockFile in $locks) {
    $otherIni = Read-LockIni $lockFile.FullName
    if ($null -eq $otherIni) { continue }
    $otherClass = $otherIni["txn/class"]
    if ($null -eq $otherClass -or $otherClass.Length -eq 0 -or $otherClass -eq $class) { continue }
    if (-not $otherClass.StartsWith("quoc-li-prompt-")) { continue }
    $otherHwnd = Get-ClassWindow $otherClass
    if (-not (Test-HwndAlive $otherHwnd)) { continue }
    $otherRect = Get-RectFor $otherHwnd
    if ($null -eq $otherRect) { continue }
    $moved = $false
    while ($true) {
      $x = $rect.X + $offset
      $y = $rect.Y + $offset
      $overlap = ($x -lt ($otherRect.X + $otherRect.W)) -and (($x + $rect.W) -gt $otherRect.X) -and
        ($y -lt ($otherRect.Y + $otherRect.H)) -and (($y + $rect.H) -gt $otherRect.Y)
      if (-not $overlap) { break }
      $offset += 32
      $moved = $true
    }
  }
  return $offset
}

function Find-CascadeOffset {
  $bounds = Get-WorkAreaBounds
  $defaultW = 79 * 8
  $defaultH = 40 * 16
  return Find-CascadeOffsetFor @{ X = 80; Y = 60; W = $defaultW; H = $defaultH }
}

function Clamp-Rect($rect) {
  $bounds = Get-WorkAreaBounds
  if ($rect.X -lt $bounds.L) { $rect.X = $bounds.L }
  if ($rect.Y -lt $bounds.T) { $rect.Y = $bounds.T }
  $maxX = $bounds.R - $rect.W
  $maxY = $bounds.B - $rect.H
  if ($rect.X -gt $maxX) { $rect.X = [Math]::Max($bounds.L, $maxX) }
  if ($rect.Y -gt $maxY) { $rect.Y = [Math]::Max($bounds.T, $maxY) }
  return $rect
}

function Read-GeometryIni([string]$path) {
  # Per-candidate read for G2-lite: a candidate mid atomic-replace (sharing
  # violation) or unreadable yields $null so the caller can skip just that file.
  try {
    $values = @{}
    foreach ($line in [System.IO.File]::ReadAllLines($path)) {
      $eq = $line.IndexOf("=")
      if ($eq -gt 0) { $values[$line.Substring(0, $eq).Trim()] = $line.Substring($eq + 1).Trim() }
    }
    return $values
  } catch { return $null }
}

function Find-NewestSaneGeometry {
  # G2-lite (SPEC-2026-12-10): newest sane rect across ALL sessions' geometry ini
  # files; ties broken by the lexicographically largest file name so the choice is
  # deterministic. Each candidate is read in its own try/catch.
  $best = $null
  $bestUpdatedAt = [long]-1
  $bestName = ""
  $candidates = @()
  try { $candidates = @(Get-ChildItem -LiteralPath $StateDir -Filter "geometry-*.ini" -ErrorAction Stop) } catch { return $null }
  foreach ($candidate in $candidates) {
    $candidateRect = $null
    try {
      $values = Read-GeometryIni $candidate.FullName
      if ($null -eq $values) { continue }
      # Missing/empty geometry keys must skip the candidate per spec:
      # [long]/[int] casts of $null or "" quietly become 0 instead of throwing.
      if ($null -eq $values["updatedAt"] -or "$($values["updatedAt"])".Trim().Length -eq 0) { continue }
      if ($null -eq $values["x"] -or $null -eq $values["y"] -or $null -eq $values["w"] -or $null -eq $values["h"]) { continue }
      $candidateUpdatedAt = [long]$values["updatedAt"]
      $candidateRect = @{ X = [int]$values["x"]; Y = [int]$values["y"]; W = [int]$values["w"]; H = [int]$values["h"] }
    } catch { continue }
    if (-not (Test-RectSane $candidateRect)) { continue }
    if ($candidateUpdatedAt -gt $bestUpdatedAt -or ($candidateUpdatedAt -eq $bestUpdatedAt -and $candidate.Name -gt $bestName)) {
      $best = $candidateRect
      $bestUpdatedAt = $candidateUpdatedAt
      $bestName = $candidate.Name
    }
  }
  return $best
}

function Restore-Geometry([System.IntPtr]$hwnd) {
  $rect = $null
  if ([System.IO.File]::Exists($geometryPath)) {
    $values = Read-GeometryIni $geometryPath
    if ($null -ne $values) {
      try {
        $rect = @{ X = [int]$values["x"]; Y = [int]$values["y"]; W = [int]$values["w"]; H = [int]$values["h"] }
      } catch { $rect = $null }
    }
  }
  if (-not (Test-RectSane $rect)) {
    # No sane own ini (missing or poisoned): fall back to the newest sane geometry
    # from any previous session instead of the launch default (G2-lite).
    $rect = Find-NewestSaneGeometry
  }
  $current = Get-RectFor $hwnd
  if (-not (Test-RectSane $rect)) {
    # First open for this session: keep the window's real size (moving with a
    # zero size would collapse it to 0x0) and place at the cascade spot, clamped.
    if ($null -eq $current) { return }
    $offset = Find-CascadeOffset
    $placed = Clamp-Rect @{ X = (80 + $offset); Y = (60 + $offset); W = $current.W; H = $current.H }
    [QuocLiPrompt.Native]::MoveWindow($hwnd, $placed.X, $placed.Y, $placed.W, $placed.H, $true) | Out-Null
    return
  }
  # Session geometry restored: still cascade when another live prompt window
  # overlaps the stored spot (spec section 4 placement cascade).
  $offset = Find-CascadeOffsetFor $rect
  if ($offset -gt 0) {
    $rect.X += $offset
    $rect.Y += $offset
  }
  $placed = Clamp-Rect $rect
  [QuocLiPrompt.Native]::MoveWindow($hwnd, $placed.X, $placed.Y, $placed.W, $placed.H, $true) | Out-Null
}

# (Geometry persistence: G1 writes on rect change every poll tick and once more at
# outcome resolution; the wrapper is the sole writer of geometry-<sessionId>.ini.)

# --- Outcome resolution (marker wins over window disappearance) ---------------

function Read-MarkerOutcome {
  if (-not [System.IO.File]::Exists($markerPath)) { return $null }
  try {
    $content = [System.IO.File]::ReadAllText($markerPath).Trim()
  } catch { return "RECOVERY" }
  if ($content -eq "normal-exit") { return "SUBMITTED" }
  if ($content -match '^exit=[1-9]\\d+$') {
    # Only non-zero exit codes map to best-effort; anything else (including a
    # nonsensical exit=0, negative codes, or garbage) falls through to RECOVERY.
    return "SUBMITTED_BEST_EFFORT"
  }
  # Malformed or unreadable marker: never guess.
  return "RECOVERY"
}

$outcome = $null
$sawWindow = $false
$hwnd = [System.IntPtr]::Zero
$windowDeadline = [DateTime]::UtcNow.AddSeconds(15)
$lastRect = $null
$lastWrittenRect = $null

while ($true) {
  $markerOutcome = Read-MarkerOutcome
  if ($null -ne $markerOutcome) {
    $outcome = $markerOutcome
    # The window may host extra tabs (Ctrl+T); give it up to 3s to close itself, then
    # tree-kill the GUI this wrapper launched (identity-verified).
    $selfCloseDeadline = [DateTime]::UtcNow.AddSeconds(3)
    while ([DateTime]::UtcNow -lt $selfCloseDeadline) {
      $hwnd = Get-ClassWindow $class
      if (-not (Test-HwndAlive $hwnd)) { break }
      Start-Sleep -Milliseconds 100
    }
    $hwnd = Get-ClassWindow $class
    if (Test-HwndAlive $hwnd) {
      # Keep the last SANE rect for the final write: a minimized/null rect here
      # must not clobber the sane rect the poll ticks already tracked.
      $markerRect = Get-RectFor $hwnd
      if (Test-RectSane $markerRect) { $lastRect = $markerRect }
      Stop-GuiTree
    }
    break
  }

  $hwnd = Get-ClassWindow $class
  if (Test-HwndAlive $hwnd) {
    if (-not $sawWindow) {
      $sawWindow = $true
      Restore-Geometry $hwnd
    }
    # G1 (SPEC-2026-12-10): sample rect every poll tick; write ini when a sane rect
    # differs from the last written one (first sane sample writes immediately, even
    # without a resize, which heals a poisoned ini on the next transaction).
    $sampleRect = Get-RectFor $hwnd
    if ($null -ne $sampleRect -and (Test-RectSane $sampleRect)) {
      $lastRect = $sampleRect
      if ($null -eq $lastWrittenRect -or $sampleRect.X -ne $lastWrittenRect.X -or $sampleRect.Y -ne $lastWrittenRect.Y -or $sampleRect.W -ne $lastWrittenRect.W -or $sampleRect.H -ne $lastWrittenRect.H) {
        if (Write-Geometry $sampleRect) { $lastWrittenRect = $sampleRect }
      }
    }
    Start-Sleep -Milliseconds 250
    continue
  }

  if ($sawWindow) {
    # Window destroyed without a marker so far: X/Alt-F4 killed the conpty and the
    # launcher died with it. Wait bounded for the GUI to exit -- but keep re-reading
    # the marker in case the launcher flushed it just before dying (its outcome
    # wins over the disappearance).
    $exitDeadline = [DateTime]::UtcNow.AddSeconds(5)
    while ([DateTime]::UtcNow -lt $exitDeadline) {
      if ($gui.HasExited) { break }
      $lateMarker = Read-MarkerOutcome
      if ($null -ne $lateMarker) {
        $outcome = $lateMarker
        break
      }
      Start-Sleep -Milliseconds 100
    }
    if ($null -eq $outcome) {
      if (-not $gui.HasExited) { Stop-GuiTree }
      $outcome = "BEST_EFFORT_CLOSE"
    }
    break
  }

  if ($gui.HasExited) {
    $outcome = "LAUNCH_FAILURE"
    break
  }
  if ([DateTime]::UtcNow -ge $windowDeadline) {
    Stop-GuiTree
    $exitDeadline = [DateTime]::UtcNow.AddSeconds(5)
    while ([DateTime]::UtcNow -lt $exitDeadline) {
      if ($gui.HasExited) { break }
      Start-Sleep -Milliseconds 100
    }
    $outcome = "LAUNCH_FAILURE"
    break
  }
  Start-Sleep -Milliseconds 500
}

if ($null -eq $outcome) { exit 4 }

if ($null -ne $lastRect -and (Test-RectSane $lastRect)) {
  Write-Geometry $lastRect | Out-Null
}

# --- Publish protocol: publish BEFORE cleanup, LAUNCH_FAILURE never publishes ---

if ($outcome -eq "LAUNCH_FAILURE") {
  # Preserve temp dir + lock; Li reports and cleans the lock on consume.
  exit 4
}

$published = $false
$publishAttempts = 0
while (-not $published -and $publishAttempts -lt 3) {
  $publishAttempts += 1
  $tempSubmit = Join-Path $StateDir ("submit-" + $Txn + ".tmp-" + $PID + "-" + [Guid]::NewGuid().ToString('N'))
  try {
    $bytes = [System.IO.File]::ReadAllBytes($promptPath)
    $stream = [System.IO.File]::Open($tempSubmit, [System.IO.FileMode]::CreateNew)
    try {
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush($true)
    } finally {
      $stream.Close()
    }
    [System.IO.File]::Move($tempSubmit, $submitPath)
    $published = $true
  } catch {
    Remove-Item -LiteralPath $tempSubmit -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 100
  }
}

if (-not $published) {
  $detail = "publish-fail; temp preserved at $TempDir"
  Write-AtomicText $errorPath $detail | Out-Null
  exit 6
}

# Publish succeeded: temp scripts go, lock goes, exit code carries the outcome.
Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue

switch ($outcome) {
  "SUBMITTED" { exit 0 }
  "SUBMITTED_BEST_EFFORT" { exit 3 }
  "BEST_EFFORT_CLOSE" { exit 2 }
  "RECOVERY" { exit 7 }
  default { exit 7 }
}
`;

/** Build the per-transaction wrapper state machine script. */
export function buildWrapperScript(): string {
	// The body is pure ASCII; machine-specific values enter as -File argv values
	// (CreateProcess is Unicode) instead of embedded param defaults, so PowerShell
	// 5.1 reading the BOM-less file as ANSI cannot corrupt a Unicode temp path.
	return (
		[
			"param(",
			"  [string]$StateDir,",
			"  [string]$Txn,",
			"  [string]$TempDir,",
			"  [string]$MicroPath,",
			"  [string]$WeztermPath,",
			"  [int]$LiPid",
			")",
			"",
		].join("\n") + WRAPPER_BODY
	);
}

/** Build the -File argv that carries machine-specific values into the wrapper. */
export function wrapperSpawnArgs(options: {
	stateDir: string;
	txn: string;
	tempDir: string;
	microPath: string;
	weztermPath: string;
	liPid: number;
	wrapperPath: string;
}): string[] {
	return [
		"-File",
		options.wrapperPath,
		"-StateDir",
		options.stateDir,
		"-Txn",
		options.txn,
		"-TempDir",
		options.tempDir,
		"-MicroPath",
		options.microPath,
		"-WeztermPath",
		options.weztermPath,
		"-LiPid",
		String(options.liPid),
	];
}

export interface EditInPromptScratchpadOptions {
	promptContent: string;
	microPath: string;
	weztermPath: string;
	sessionId: string;
	/** Injectable state dir (defaults to %LOCALAPPDATA%\quoc-li-prompt-scratchpad). */
	stateDir?: string;
	/** Injectable spawn for fault injection; defaults to spawning the wrapper via PowerShell. */
	spawnFn?: (command: string, args: string[]) => ChildProcess;
	/** Injectable temp root for tests. */
	tempRoot?: string;
}

/**
 * Run one scratchpad transaction: create lock + scripts, spawn the wrapper, await exit,
 * map the exit code, and read the published submit file. Never applies editor content
 * itself; the caller decides via planScratchpadApply.
 */
/**
 * Fault-injection/legacy convenience: run one transaction to completion.
 * InteractiveMode uses startPromptScratchpad directly (needs the txn metadata
 * for the re-show flow, UAT 2026-12-08).
 */
export function editInPromptScratchpad(options: EditInPromptScratchpadOptions): Promise<PromptScratchpadResult> {
	return startPromptScratchpad(options).promise;
}

export interface PromptScratchpadTransaction {
	promise: Promise<PromptScratchpadResult>;
	txn: string;
	windowClass: string;
	showScriptPath: string;
}

/**
 * Start a transaction and return the async result alongside the identifiers the
 * interactive mode needs to re-show the window on a second Ctrl+G (UAT 2026-12-08).
 */
export function startPromptScratchpad(options: EditInPromptScratchpadOptions): PromptScratchpadTransaction {
	const stateDir = options.stateDir ?? getPromptScratchpadStateDir();
	let spawned: SpawnedWrapper;
	try {
		spawned = prepareTransaction(options, stateDir);
	} catch (error) {
		return {
			promise: Promise.resolve({
				status: "failed",
				outcome: "failed",
				message: `Failed to prepare prompt scratchpad: ${errorMessage(error)}`,
			}),
			txn: "",
			windowClass: "",
			showScriptPath: "",
		};
	}
	const promise = runPromptScratchpadTransaction(options, stateDir, spawned);
	return { promise, txn: spawned.txn, windowClass: spawned.windowClass, showScriptPath: spawned.showScriptPath };
}

async function runPromptScratchpadTransaction(
	_options: EditInPromptScratchpadOptions,
	stateDir: string,
	spawned: SpawnedWrapper,
): Promise<PromptScratchpadResult> {
	// (moved into runPromptScratchpadTransaction via startPromptScratchpad)

	const { child, lockPath, tempDir, txn } = spawned;
	const submitPath = join(stateDir, `submit-${txn}.md`);
	const errorFilePath = join(stateDir, `wrapper-error-${txn}.txt`);
	// "error" = the process never started (ENOENT and friends); a close with a
	// signal (or a null code after startup) means the wrapper RAN and was killed —
	// those are different worlds with different cleanup ownership.
	const exitInfo = await new Promise<
		{ kind: "spawn-error" } | { kind: "close"; code: number | null; signal: NodeJS.Signals | null }
	>((resolve) => {
		let settled = false;
		const settle = (
			value: { kind: "spawn-error" } | { kind: "close"; code: number | null; signal: NodeJS.Signals | null },
		): void => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		child.on("error", () => settle({ kind: "spawn-error" }));
		child.on("close", (code, signal) => settle({ kind: "close", code, signal }));
	});

	if (exitInfo.kind === "spawn-error") {
		// Spawn itself failed (ENOENT etc.): no window, no user data beyond the initial
		// editor copy — clean the per-transaction files and report.
		cleanupDir(tempDir);
		removeFileQuiet(lockPath);
		return {
			status: "failed",
			outcome: "spawn-failed",
			message: "Failed to launch the prompt scratchpad wrapper process.",
		};
	}
	const { code: exitCode, signal: exitSignal } = exitInfo;

	if (typeof exitCode !== "number") {
		// The wrapper was terminated by a signal after it started: the GUI (and micro
		// with the user's edits) may still be alive independently, and the wrapper may
		// have been mid-publish. Preserve everything and point at the recovery paths;
		// deleting temp/lock here could destroy the only copy of the draft.
		return {
			status: "failed",
			outcome: "failed",
			submitPath,
			tempDir,
			lockPath,
			message: `Prompt scratchpad wrapper was terminated (${exitSignal ?? "unknown signal"}); the edited copy is preserved at ${tempDir} and its publish target at ${submitPath}.`,
		};
	}

	switch (exitCode) {
		case WRAPPER_EXIT_SUBMITTED:
		case WRAPPER_EXIT_BEST_EFFORT_CLOSE:
		case WRAPPER_EXIT_SUBMITTED_BEST_EFFORT:
		case WRAPPER_EXIT_RECOVERY: {
			const content = readPublishedContent(submitPath);
			if (content === undefined) {
				return {
					status: "failed",
					outcome: "failed",
					submitPath,
					message: `Prompt scratchpad finished (exit ${exitCode}) but its published content is unreadable; the recovery file is kept at ${submitPath}.`,
				};
			}
			const outcome = outcomeFromExit(exitCode);
			return {
				status: "complete",
				outcome,
				content,
				submitPath,
				message: `Prompt scratchpad finished: ${outcome}.`,
			};
		}
		case WRAPPER_EXIT_LAUNCH_FAILURE:
			return {
				status: "failed",
				outcome: "launch-failure",
				lockPath,
				tempDir,
				message: `Prompt scratchpad window never appeared; the prompt is unchanged. Transaction files are preserved at ${tempDir} for inspection.`,
			};
		case WRAPPER_EXIT_PUBLISH_FAIL:
			return {
				status: "failed",
				outcome: "publish-fail",
				errorFilePath,
				tempDir,
				message: `Prompt scratchpad could not publish its content; the edited copy is preserved at ${tempDir}.`,
			};
		default:
			return {
				status: "failed",
				outcome: "failed",
				message: `Prompt scratchpad wrapper exited with unexpected code ${exitCode}; the prompt is unchanged.`,
			};
	}
}

function outcomeFromExit(exitCode: number): PromptScratchpadOutcome {
	switch (exitCode) {
		case WRAPPER_EXIT_SUBMITTED:
			return "submitted";
		case WRAPPER_EXIT_BEST_EFFORT_CLOSE:
			return "best-effort-close";
		case WRAPPER_EXIT_SUBMITTED_BEST_EFFORT:
			return "submitted-best-effort";
		case WRAPPER_EXIT_LAUNCH_FAILURE:
			return "launch-failure";
		case WRAPPER_EXIT_PUBLISH_FAIL:
			return "publish-fail";
		case WRAPPER_EXIT_RECOVERY:
			return "recovery";
		default:
			return "failed";
	}
}

/**
 * Ctrl+G while a transaction is already open (e.g. the window was hidden via the
 * daemon hotkey): re-show + foreground the per-transaction window instead of
 * refusing. Runs async, off the sync-budget path (UAT 2026-12-08).
 */
export function buildShowScratchpadScript(): string {
	return [
		"param([string]$Class)",
		"$ErrorActionPreference = 'SilentlyContinue'",
		"Add-Type -Namespace QLShow -Name N -MemberDefinition @'",
		'[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, System.IntPtr lParam);',
		"public delegate bool EnumWindowsProc(System.IntPtr hWnd, System.IntPtr lParam);",
		'[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(System.IntPtr hWnd, System.Text.StringBuilder sb, int maxCount);',
		'[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr hWnd);',
		'[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr hWnd);',
		'[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow);',
		'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd);',
		'[DllImport("user32.dll")] public static extern bool BringWindowToTop(System.IntPtr hWnd);',
		'[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();',
		'[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint pid);',
		'[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
		'[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
		'[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);',
		"'@",
		"$script:target = $Class",
		"$script:found = [System.IntPtr]::Zero",
		"$cb = [QLShow.N+EnumWindowsProc]{",
		"  param([System.IntPtr]$h, [System.IntPtr]$l)",
		"  $sb = New-Object System.Text.StringBuilder 256",
		"  [void][QLShow.N]::GetClassName($h, $sb, 256)",
		"  if ($sb.ToString() -eq $script:target) { $script:found = $h; return $false }",
		"  return $true",
		"}",
		"[void][QLShow.N]::EnumWindows($cb, [System.IntPtr]::Zero)",
		"if ($script:found -ne [System.IntPtr]::Zero) {",
		"  $hwnd = $script:found",
		"  if ([QLShow.N]::IsIconic($hwnd)) { [void][QLShow.N]::ShowWindow($hwnd, 9) }",
		"  elseif (-not [QLShow.N]::IsWindowVisible($hwnd)) { [void][QLShow.N]::ShowWindow($hwnd, 5) }",
		"  [void][QLShow.N]::BringWindowToTop($hwnd)",
		"  # Foreground-lock workaround (UAT 2026-12-10): a plain SetForegroundWindow from this",
		"  # freshly spawned PowerShell is denied, leaving the window shown but behind the Li",
		"  # window. Attach to the foreground thread's input queue and tap Alt (fake keybd_event)",
		"  # to earn foreground rights, then activate. Verified against a hidden WezTerm window.",
		"  $fgHwnd = [QLShow.N]::GetForegroundWindow()",
		"  $fgPid = [uint32]0",
		"  $fgThread = [QLShow.N]::GetWindowThreadProcessId($fgHwnd, [ref]$fgPid)",
		"  $curThread = [QLShow.N]::GetCurrentThreadId()",
		"  $attached = $false",
		"  if ($fgThread -ne 0 -and $fgThread -ne $curThread) { $attached = [QLShow.N]::AttachThreadInput($curThread, $fgThread, $true) }",
		"  [QLShow.N]::keybd_event(0x12, 0, 0, [System.UIntPtr]::Zero)",
		"  [QLShow.N]::keybd_event(0x12, 0, 2, [System.UIntPtr]::Zero)",
		"  [void][QLShow.N]::SetForegroundWindow($hwnd)",
		"  if ($attached) { [void][QLShow.N]::AttachThreadInput($curThread, $fgThread, $false) }",
		"}",
	].join("\n");
}

interface SpawnedWrapper {
	child: ChildProcess;
	lockPath: string;
	tempDir: string;
	txn: string;
	windowClass: string;
	showScriptPath: string;
}

export interface StaleSweepDeps {
	/** PID probe: true alive, false gone, undefined unknown (never acted on). */
	probe?: (pid: number) => boolean | undefined;
	now?: () => number;
}

const SPAWNING_QUARANTINE_MS = 30_000;

/**
 * Spec section 1 stale sweep, run before each fresh Ctrl+G creates its lock:
 * - both owners dead -> delete temp dir + lock file;
 * - spawning lock older than 30s with a live Li -> quarantine by rename only
 *   (winner-only rename; never kill, never delete the temp dir);
 * - orphan claim files (`.active-<pid>`) whose wrapper is dead -> clean like a
 *   dead transaction;
 * - any identity UNKNOWN or a live wrapper -> leave untouched (wrapper owns its
 *   lifecycle even after Li died).
 */
export function cleanupStaleTxnLocks(stateDir: string, deps: StaleSweepDeps = {}): void {
	const probe = deps.probe ?? probeProcessAlive;
	const now = deps.now ?? Date.now;
	let entries: string[];
	try {
		entries = readdirSync(stateDir);
	} catch {
		return;
	}
	for (const name of entries) {
		const fullPath = join(stateDir, name);
		if (!statFileSync(fullPath)) continue;
		const ini = parseTxnLockIniContent(fullPath);
		if (ini === undefined) continue;
		const tempDir = ini.get("txn/tempdir");
		const liPid = numberOrZero(ini.get("li/pid"));
		const wrapperPid = numberOrZero(ini.get("wrapper/pid"));

		if (name.includes(".active-")) {
			// Orphan claim file: the original lock name is gone, so the owner either
			// completed the handshake (then a fresh .lock exists again — skip while the
			// wrapper lives) or died mid-claim.
			const wrapperAlive = wrapperPid > 0 ? probe(wrapperPid) : false;
			if (wrapperAlive !== false) continue; // alive or UNKNOWN -> untouched
			if (typeof tempDir === "string") cleanupDir(tempDir);
			removeFileQuiet(fullPath);
			continue;
		}
		if (!name.startsWith("txn-") || !name.endsWith(".lock")) continue;

		if (liPid === process.pid) continue; // our own in-flight transaction
		const liAlive = liPid > 0 ? probe(liPid) : false;
		if (liAlive === undefined) continue; // identity UNKNOWN -> deferred
		// pid=0 means the wrapper never handed shook: no owner to probe, and a live
		// Li with a stale spawning lock is exactly the quarantine case.
		const wrapperAlive = wrapperPid > 0 ? probe(wrapperPid) : false;
		if (wrapperAlive === undefined) continue;

		if (liAlive) {
			// Li still lives: quarantine only a stale "spawning" lock (wrapper never
			// handshook within 30s). Rename is the single-winner action; nothing is killed.
			const createdAtMs = Date.parse(ini.get("txn/createdat") ?? "");
			const state = ini.get("txn/state");
			if (state !== "spawning" || Number.isNaN(createdAtMs) || now() - createdAtMs < SPAWNING_QUARANTINE_MS)
				continue;
			try {
				renameSync(fullPath, join(stateDir, `.quarantine-${name.slice(4, -5)}`));
			} catch {
				// Losing the race is fine: the wrapper claimed it first.
			}
			continue;
		}

		// Li is dead: only clean when the wrapper is dead too (spec: wrapper owns the
		// window and publishes even after Li dies).
		if (wrapperPid > 0 && wrapperAlive) continue;
		if (typeof tempDir === "string") cleanupDir(tempDir);
		removeFileQuiet(fullPath);
	}
}

function statFileSync(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function parseTxnLockIniContent(path: string): Map<string, string> | undefined {
	try {
		return parseTxnLockIni(readFileSync(path, "utf-8"));
	} catch {
		return undefined;
	}
}

function numberOrZero(value: string | undefined): number {
	const parsed = Number.parseInt(value ?? "0", 10);
	return Number.isNaN(parsed) ? 0 : parsed;
}

function prepareTransaction(options: EditInPromptScratchpadOptions, stateDir: string): SpawnedWrapper {
	mkdirSync(stateDir, { recursive: true });
	// Spec section 1: a fresh Ctrl+G sweeps the lock dir before creating its own lock;
	// failures here never block the new transaction (fail-open scan, fail-closed locks).
	try {
		cleanupStaleTxnLocks(stateDir);
	} catch {
		// Sweep is best effort.
	}
	const tempDir = mkdtempSync(join(options.tempRoot ?? tmpdir(), "pi-editor-"));
	const promptPath = join(tempDir, "prompt.md");
	writeFileSync(promptPath, options.promptContent, "utf-8");

	// Launcher body is machine-independent (paths arrive via -File argv from the
	// wrapper), so it is written once regardless of txn collisions.
	writeFileSync(join(tempDir, "launch_micro_scratchpad.ps1"), buildLauncherScript(), "utf-8");
	const showScriptPath = join(tempDir, "show-scratchpad.ps1");
	writeFileSync(showScriptPath, buildShowScratchpadScript(), "utf-8");

	let txn = "";
	let lockPath = "";
	// Regenerate on the (astronomically unlikely) EEXIST collision.
	for (let attempt = 0; attempt < 5; attempt += 1) {
		txn = generateTxnId();
		lockPath = join(stateDir, `txn-${txn}.lock`);
		lockPath = join(stateDir, `txn-${txn}.lock`);
		try {
			createTxnLockExclusive(
				lockPath,
				formatTxnLockIni({
					txn,
					tempDir,
					sessionId: options.sessionId,
					liPid: process.pid,
					// Process start time derived from uptime — comparable against a later
					// PID-reuse probe, unlike a plain Date.now() stamp.
					liStartTime: Date.now() - Math.round(process.uptime() * 1000),
					state: "spawning",
				}),
			);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST" || attempt === 4) {
				cleanupDir(tempDir);
				throw error;
			}
		}
	}

	const windowClass = `quoc-li-prompt-${txn}`;
	const wrapperPath = join(tempDir, "wrapper.ps1");
	try {
		writeFileSync(wrapperPath, buildWrapperScript(), "utf-8");

		const spawnFn =
			options.spawnFn ??
			((command: string, args: string[]) =>
				// detached:true is FORBIDDEN here (UAT 2026-12-07): PowerShell spawned with
				// node detached exits ~0 instantly without running the script at all. Without
				// it the wrapper still outlives a normal Li exit (no job object kills it),
				// satisfying the Li-dead wrapper-alive contract (spec section 1 A-F5).
				spawn(command, args, { stdio: "ignore", windowsHide: true }));
		const child = spawnFn("powershell.exe", [
			"-NoLogo",
			"-NoProfile",
			"-ExecutionPolicy",
			"Bypass",
			...wrapperSpawnArgs({
				stateDir,
				txn,
				tempDir,
				microPath: options.microPath,
				weztermPath: options.weztermPath,
				liPid: process.pid,
				wrapperPath,
			}),
		]);
		return { child, lockPath, tempDir, txn, windowClass, showScriptPath };
	} catch (error) {
		// Failure after the lock exists (wrapper write, spawn throw): the transaction
		// never reached the wrapper, so nothing outside this temp dir owns the data —
		// clean both instead of leaking a dead lock into the state dir.
		cleanupDir(tempDir);
		removeFileQuiet(lockPath);
		throw error;
	}
}

function readPublishedContent(submitPath: string): string | undefined {
	try {
		return stripBom(readFileSync(submitPath, "utf-8")).replace(/\n$/, "");
	} catch {
		return undefined;
	}
}

function cleanupDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// Cleanup is best effort; the wrapper or recovery keeps the data otherwise.
	}
}

function removeFileQuiet(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// Best effort.
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Decide what the interactive mode should do with a finished scratchpad transaction.
 * Pure so the conflict policy is unit-testable without instantiating InteractiveMode.
 * The caller must check-then-apply synchronously (no await between planScratchpadApply
 * and setText) so the generation cannot change underneath the decision. The optional
 * composer-empty proof defaults to false, so callers without live editor state fail closed.
 */
export function planScratchpadApply(
	result: PromptScratchpadResult,
	snapshot: ScratchpadSnapshot,
	current: ScratchpadSnapshot,
	currentComposerEmpty = false,
): ScratchpadApplyPlan {
	const hasRecoveryPath = result.submitPath !== undefined;
	switch (result.outcome) {
		case "submitted":
		case "submitted-best-effort":
		case "best-effort-close": {
			if (result.content === undefined) {
				return { action: "report", statusMessage: result.message };
			}
			const conflict =
				current.customEditorActive ||
				current.sessionId !== snapshot.sessionId ||
				current.editorGeneration !== snapshot.editorGeneration;
			if (conflict) {
				// A stale generation is safe to apply only when the same session/default
				// editor is still active and has no unsent text to overwrite. This lets a
				// user submit a copied prompt while continuing to draft in the scratchpad.
				const canApplyToEmptyComposer =
					currentComposerEmpty && !current.customEditorActive && current.sessionId === snapshot.sessionId;
				if (canApplyToEmptyComposer) {
					return {
						action: "apply",
						statusMessage:
							"Composer is empty; the saved scratchpad draft was loaded, and no unsent text was overwritten.",
					};
				}
				return {
					action: "preserve",
					statusMessage: hasRecoveryPath
						? `Scratchpad content kept at ${result.submitPath} (the prompt changed while you were editing).`
						: "Scratchpad content kept for recovery (the prompt changed while you were editing).",
				};
			}
			if (result.outcome === "best-effort-close") {
				return {
					action: "apply",
					statusMessage: "Scratchpad window closed without Ctrl-Q — last saved content loaded.",
				};
			}
			if (result.outcome === "submitted-best-effort") {
				return { action: "apply", statusMessage: "Micro exited non-zero — last saved content loaded." };
			}
			return { action: "apply" };
		}
		case "recovery":
			return {
				action: "preserve",
				statusMessage: hasRecoveryPath
					? `Scratchpad exit marker was unreadable — content kept at ${result.submitPath}; it was NOT loaded into the prompt.`
					: "Scratchpad exit marker was unreadable; content was NOT loaded into the prompt.",
			};
		case "launch-failure":
			return { action: "report", statusMessage: result.message, cleanupLock: true };
		case "publish-fail":
			return { action: "report", statusMessage: result.message };
		default:
			// spawn-failed, unknown exits, and unreadable submits are all report-only.
			return { action: "report", statusMessage: result.message };
	}
}
