import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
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
	const exists = deps.exists ?? existsSync;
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
 * WezTerm GUI resolution: WEZTERM_EXECUTABLE is only a hint — accepted when the file exists
 * and its basename is wezterm-gui.exe; otherwise fall back to the standard install path.
 */
export function resolveWeztermGuiPath(deps: PromptEditorPlanDeps = {}): string | undefined {
	const exists = deps.exists ?? existsSync;
	const env = deps.env ?? process.env;
	const standardPath = "C:\\Program Files\\WezTerm\\wezterm-gui.exe";
	const hint = env.WEZTERM_EXECUTABLE;
	if (hint && hint.trim() !== "" && basename(hint).toLowerCase() === "wezterm-gui.exe" && exists(hint)) {
		return hint;
	}
	if (exists(standardPath)) return standardPath;
	return undefined;
}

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
	const microPath = resolveMicroPath(deps);
	if (platform === "win32" && microPath !== undefined) {
		const weztermPath = resolveWeztermGuiPath(deps);
		if (weztermPath !== undefined) {
			return { kind: "builtinScratchpad", microPath, weztermPath };
		}
		return { kind: "command", command: microPath, commandArgs: [] };
	}
	return { kind: "command", command: platform === "win32" ? "notepad" : "nano" };
}

/** Escape a literal for a single-quoted PowerShell string ('' for '). */
export function psSingleQuote(value: string): string {
	return value.replace(/'/g, "''");
}

/**
 * Quote a token for a raw Windows CreateProcess command line (no cmd.exe involved):
 * double quotes with embedded-quote escaping. Windows paths cannot contain quotes, so the
 * escape path exists for argument text only.
 */
export function winQuoteArg(value: string): string {
	if (value !== "" && !/[\s"]/.test(value)) return value;
	return `"${value.replace(/"/g, '\\"')}"`;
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

/** Build the per-transaction micro launcher (filename is fixed for the gui-startup bypass). */
export function buildLauncherScript(options: { microPath: string; promptPath: string; markerPath: string }): string {
	return [
		"param(",
		`  [string]$MicroPath = '${psSingleQuote(options.microPath)}',`,
		`  [string]$PromptPath = '${psSingleQuote(options.promptPath)}',`,
		`  [string]$MarkerPath = '${psSingleQuote(options.markerPath)}'`,
		")",
		"$ErrorActionPreference = 'SilentlyContinue'",
		"# Prompt scratchpad launcher: run micro on the prompt copy, then write the exit marker.",
		"$env:QUOC_MICRO_ABS_IMAGES = '1'",
		"$exitCode = 1",
		"try {",
		"  & $MicroPath $PromptPath",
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
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr FindWindowW(string className, string windowName);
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
  $hwnd = [QuocLiPrompt.Native]::FindWindowW($null, $targetClass)
  if ($null -eq $hwnd -or $hwnd -eq [System.IntPtr]::Zero) { return [System.IntPtr]::Zero }
  return $hwnd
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
  [System.IO.File]::WriteAllText($temp, $text, [System.Text.UTF8Encoding]::new($false))
  try {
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

# --- Launch ------------------------------------------------------------------

$guiArguments = ('--config initial_cols=79 --config initial_rows=40 start --always-new-process --class "{0}" --workspace "{1}" --position active:80,60 -- powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "{2}" "{3}" "{4}" "{5}"' -f $class, $class, $launcherPath, $MicroPath, $promptPath, $markerPath)
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $WeztermPath
$psi.Arguments = $guiArguments
$psi.UseShellExecute = $false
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
    if ($null -eq $guiStartTime) { return $true }
    return $probe.StartTime -eq $guiStartTime
  } catch { return $false }
}

function Stop-GuiTree {
  if (-not (Test-GuiIdentity)) { return }
  # Tree-kill the GUI this wrapper launched; identity (PID + creation time) is verified
  # above so a recycled PID can never be killed.
  Start-Process -FilePath "taskkill" -ArgumentList ("/T", "/F", "/PID", "$guiPid") -WindowStyle Hidden -Wait -ErrorAction SilentlyContinue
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

function Find-CascadeOffset {
  # Placement cascade: any other live quoc-li-prompt-* window overlapping the default
  # spot pushes us by +32px; overlap is accepted when the work area is exhausted.
  $offset = 0
  $defaultX = 80
  $defaultY = 60
  $defaultW = 79 * 8
  $defaultH = 40 * 16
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
    $x = $defaultX + $offset
    $y = $defaultY + $offset
    $overlap = ($x -lt ($otherRect.X + $otherRect.W)) -and (($x + $defaultW) -gt $otherRect.X) -and
      ($y -lt ($otherRect.Y + $otherRect.H)) -and (($y + $defaultH) -gt $otherRect.Y)
    if ($overlap) { $offset += 32 }
  }
  return $offset
}

function Restore-Geometry([System.IntPtr]$hwnd) {
  $rect = $null
  if ([System.IO.File]::Exists($geometryPath)) {
    try {
      $lines = [System.IO.File]::ReadAllLines($geometryPath)
      $values = @{}
      foreach ($line in $lines) {
        $eq = $line.IndexOf("=")
        if ($eq -gt 0) { $values[$line.Substring(0, $eq).Trim()] = $line.Substring($eq + 1).Trim() }
      }
      $rect = @{ X = [int]$values["x"]; Y = [int]$values["y"]; W = [int]$values["w"]; H = [int]$values["h"] }
    } catch { $rect = $null }
  }
  if (Test-RectSane $rect) {
    [QuocLiPrompt.Native]::MoveWindow($hwnd, $rect.X, $rect.Y, $rect.W, $rect.H, $true) | Out-Null
    return
  }
  $offset = Find-CascadeOffset
  [QuocLiPrompt.Native]::MoveWindow($hwnd, (80 + $offset), (60 + $offset), 0, 0, $true) | Out-Null
}

function Save-Geometry([System.IntPtr]$hwnd) {
  $rect = Get-RectFor $hwnd
  if ($null -eq $rect) { return }
  if ($rect.W -le 0 -or $rect.H -le 0) { return }
  $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $body = "[window]\`nx=$($rect.X)\`ny=$($rect.Y)\`nw=$($rect.W)\`nh=$($rect.H)\`nupdatedAt=$stamp\`n"
  Write-AtomicText $geometryPath $body | Out-Null
}

# --- Outcome resolution (marker wins over window disappearance) ---------------

function Read-MarkerOutcome {
  if (-not [System.IO.File]::Exists($markerPath)) { return $null }
  try {
    $content = [System.IO.File]::ReadAllText($markerPath).Trim()
  } catch { return "RECOVERY" }
  if ($content -eq "normal-exit") { return "SUBMITTED" }
  if ($content -match '^exit=\\d+$') {
    $code = [int]($content.Substring(5))
    if ($code -eq 0) { return "SUBMITTED" }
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
$nextGeometryCheck = [DateTime]::UtcNow.AddSeconds(1)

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
      $lastRect = Get-RectFor $hwnd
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
    if ([DateTime]::UtcNow -ge $nextGeometryCheck) {
      $lastRect = Get-RectFor $hwnd
      $nextGeometryCheck = [DateTime]::UtcNow.AddSeconds(1)
    }
    Start-Sleep -Milliseconds 250
    continue
  }

  if ($sawWindow) {
    # Window destroyed without a marker: X/Alt-F4 killed the conpty and the launcher
    # died with it. Best-effort close, content still published from prompt.md.
    $exitDeadline = [DateTime]::UtcNow.AddSeconds(5)
    while ([DateTime]::UtcNow -lt $exitDeadline) {
      if ($gui.HasExited) { break }
      Start-Sleep -Milliseconds 100
    }
    if (-not $gui.HasExited) { Stop-GuiTree }
    $outcome = "BEST_EFFORT_CLOSE"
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

if ($null -ne $lastRect) {
  $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $body = "[window]\`nx=$($lastRect.X)\`ny=$($lastRect.Y)\`nw=$($lastRect.W)\`nh=$($lastRect.H)\`nupdatedAt=$stamp\`n"
  Write-AtomicText $geometryPath $body | Out-Null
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
export function buildWrapperScript(options: {
	stateDir: string;
	txn: string;
	tempDir: string;
	microPath: string;
	weztermPath: string;
	liPid: number;
}): string {
	// Machine-specific values enter as param defaults so the body stays environment-free.
	const header = [
		"param(",
		`  [string]$StateDir = '${psSingleQuote(options.stateDir)}',`,
		`  [string]$Txn = '${psSingleQuote(options.txn)}',`,
		`  [string]$TempDir = '${psSingleQuote(options.tempDir)}',`,
		`  [string]$MicroPath = '${psSingleQuote(options.microPath)}',`,
		`  [string]$WeztermPath = '${psSingleQuote(options.weztermPath)}',`,
		`  [int]$LiPid = ${options.liPid}`,
		")",
		"",
	].join("\n");
	return `${header}${WRAPPER_BODY}`;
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
export async function editInPromptScratchpad(options: EditInPromptScratchpadOptions): Promise<PromptScratchpadResult> {
	const stateDir = options.stateDir ?? getPromptScratchpadStateDir();
	let spawned: SpawnedWrapper;
	try {
		spawned = prepareTransaction(options, stateDir);
	} catch (error) {
		return {
			status: "failed",
			outcome: "failed",
			message: `Failed to prepare prompt scratchpad: ${errorMessage(error)}`,
		};
	}

	const { child, lockPath, tempDir, txn } = spawned;
	const submitPath = join(stateDir, `submit-${txn}.md`);
	const errorFilePath = join(stateDir, `wrapper-error-${txn}.txt`);
	const exitCode = await new Promise<number | null>((resolve) => {
		child.on("error", () => resolve(null));
		child.on("close", (code) => resolve(typeof code === "number" ? code : null));
	});

	if (exitCode === null) {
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
					message: `Prompt scratchpad finished (exit ${exitCode}) but its published content is unreadable.`,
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
				message:
					"Prompt scratchpad window never appeared; the prompt is unchanged and the transaction files are preserved for inspection.",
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

interface SpawnedWrapper {
	child: ChildProcess;
	lockPath: string;
	tempDir: string;
	txn: string;
}

function prepareTransaction(options: EditInPromptScratchpadOptions, stateDir: string): SpawnedWrapper {
	mkdirSync(stateDir, { recursive: true });
	const tempDir = mkdtempSync(join(options.tempRoot ?? tmpdir(), "pi-editor-"));
	const promptPath = join(tempDir, "prompt.md");
	writeFileSync(promptPath, options.promptContent, "utf-8");

	let txn = "";
	let lockPath = "";
	// Regenerate on the (astronomically unlikely) EEXIST collision; the launcher embeds
	// the marker name, so it is rewritten alongside each candidate txn.
	for (let attempt = 0; attempt < 5; attempt += 1) {
		txn = generateTxnId();
		const markerPath = join(tempDir, `micro-exit-${txn}.txt`);
		const launcherPath = join(tempDir, "launch_micro_scratchpad.ps1");
		writeFileSync(
			launcherPath,
			buildLauncherScript({ microPath: options.microPath, promptPath, markerPath }),
			"utf-8",
		);
		lockPath = join(stateDir, `txn-${txn}.lock`);
		try {
			createTxnLockExclusive(
				lockPath,
				formatTxnLockIni({
					txn,
					tempDir,
					sessionId: options.sessionId,
					liPid: process.pid,
					liStartTime: Date.now(),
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

	const wrapperPath = join(tempDir, "wrapper.ps1");
	writeFileSync(
		wrapperPath,
		buildWrapperScript({
			stateDir,
			txn,
			tempDir,
			microPath: options.microPath,
			weztermPath: options.weztermPath,
			liPid: process.pid,
		}),
		"utf-8",
	);

	const spawnFn =
		options.spawnFn ??
		((command: string, args: string[]) =>
			spawn(command, args, { stdio: "ignore", windowsHide: true, detached: true }));
	const child = spawnFn("powershell.exe", [
		"-NoLogo",
		"-NoProfile",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		wrapperPath,
	]);
	return { child, lockPath, tempDir, txn };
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
 * and setText) so the generation cannot change underneath the decision.
 */
export function planScratchpadApply(
	result: PromptScratchpadResult,
	snapshot: ScratchpadSnapshot,
	current: ScratchpadSnapshot,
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
