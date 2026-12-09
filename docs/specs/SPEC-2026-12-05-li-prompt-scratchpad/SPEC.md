---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-05-li-prompt-scratchpad"
status: "archived"
title: "Li Prompt Scratchpad: Ctrl+G mở window riêng, TUI vẫn sống (v2.8-r2, UAT refinement 2026-12-09)"
archived_at: "2026-12-09T16:09:55+07:00"
source_file: "SPEC-2026-12-05-li-prompt-scratchpad.md"
source_sha256: "d5de1bcf4f200faf0cf28172953faf20ccc15981f3aae9deff42b706cabbba15"
implementation_ref: "6aa72f655a74aceb6c067ded6ab42ddac87f5fbb"
working_tree: "clean"
related_paths: ["packages/coding-agent/src/modes/interactive/prompt-scratchpad.ts", "packages/coding-agent/src/modes/interactive/interactive-mode.ts", "packages/coding-agent/test/prompt-scratchpad.test.ts", "packages/coding-agent/docs/settings.md"]
---

# Spec: Li Prompt Scratchpad: Ctrl+G mở window riêng, TUI vẫn sống (v2.8-r2, UAT refinement 2026-12-09)

## Context Snapshot
- Repo code: `.` (branch `li/stable`) + toolkit `../python` (phase 2; sibling repository).
- Hiện trạng Ctrl+G: `getExternalEditorCommand()` (settings.externalEditor → VISUAL → EDITOR → `notepad` win32 / `nano`); `handleOpenExternalEditor()` gọi `ui.stop()`, spawn editor blocking `stdio: inherit`, đọc lại file, `ui.start()`. Khi notepad mở, TUI Li đứng hình.
- Owner dùng Scratchpad note riêng (Ctrl+Shift+;, class `quoc-micro-scratchpad`, daemon `micro_scratchpad.ahk` persistent + toggle one-shot) — KHÔNG được đụng.
- Nền tảng micro: `micro.exe` qua shim PATH, plugin `imagepaste` (Alt-v; chỉ ép absolute khi `QUOC_MICRO_ABS_IMAGES=1`), rule Ctrl+V trong `.wezterm.lua` match foreground chứa `micro`.
- Reviews: peer wezterm (2 vòng, đo live) + Terra round 1 (22 findings) + Terra round 2 A/B (21 findings) — tất cả xử lý trong v2.3 này; owner chốt Open Questions 2026-12-05.

## Objective
Ctrl+G trong Li trên Windows (có micro + WezTerm) mở **Prompt Scratchpad instance riêng**: WezTerm window riêng (class unique per-transaction) chạy micro edit file prompt (khởi tạo với nội dung editor hiện có); TUI Li **tiếp tục render** trong lúc soạn; submit (Ctrl-Q) hoặc đóng X/Alt-F4 (best-effort) → nội dung về prompt. Multi-instance: nhiều session mở nhiều scratchpad đồng thời không chồng lấn. Detect theo PATH/env; thiếu micro → notepad như cũ. Chỉ bật khi `APP_NAME === "li"`.

## Scope (v1 — repo Li + toolkit daemon)
- Li: detect chain + builtin scratchpad flow (`external-editor.ts`, `interactive-mode.ts`, `settings-manager.ts`) + editor generation + unit tests.
- Toolkit: preset `app_presets/li_prompt_scratchpad/` (AHK daemon hotkey + toggle one-shot + VDA DLL) + manager apps.py `--li-prompt-scratchpad` + tests.
- Docs: settings/extension docs.
- Phase 2 backlog: backup chezmoi; extension-dialog Ctrl+G (giữ behavior cũ); same-GUI spawn tối ưu tốc độ mở nếu UAT thấy chậm.

## Non-goals
- Không đụng Scratchpad note (file/class/workspace/hotkey/state/daemon tách bạch).
- Không floating-sync; blocking "submit = nạp" giữ nguyên.
- Không claim TUI sống cho fallback command path; không dùng builtin cho extension dialog.

## 1. Transaction & Ownership (giải A-F2/F3/F5, B-F1/F4)
- **Mỗi Ctrl+G = 1 transaction**: `txn` = 16 byte random hex (32 ký tự `[0-9a-f]` — charset an toàn cho WNDCLASS/FindWindow, entropy 128-bit; peer r3 xác nhận class ≤256 chars không vấn đề), class + workspace `quoc-li-prompt-<txn>`, lock filename **`txn-<txn>.lock`** (per-transaction, không filename chung) tạo bằng **open O_EXCL + write nội dung đầy đủ một lần** (atomic replace temp+rename CHỈ cho các update sau; không dùng cho lần tạo). EEXIST → regenerate txn.
- State dir `%LOCALAPPDATA%\quoc-li-prompt-scratchpad\`: `txn-<txn>.lock` + `geometry-<sessionId>.ini` (duy nhất, KHÔNG có file geometry chung — FULL-F8) + `submit-<txn>.md` + `micro-exit-<txn>.txt` (marker) + `wrapper-error-<txn>.txt` + recovery.
- **Lock 2-owner schema** — định dạng **INI** (peer r4: AHK v2 không có JSON parser built-in; IniRead/IniWrite native đã verify production), UTF-8 no-BOM:
```
[txn]
id=<32-hex>
class=quoc-li-prompt-<txn>
tempDir=<path>
createdAt=<iso>
sessionId=<uuid>          ; có NGAY từ lần tạo — daemon map class→sessionId dùng field này
state=spawning|active     ; spawning = chưa handshake wrapper
[li]
pid=<n>
startTime=<epoch-ms>
[wrapper]
pid=<n>                   ; điền khi wrapper handshake; giữ nguyên sessionId qua rewrite
startTime=<epoch-ms>
```
  - Li tạo lock `state=spawning`. Sau spawn, **wrapper handshake có fencing** (giải FULL-F3): re-read lock — bị claim/quarantine (file biến mất/rename) → **ABORT không launch GUI**; hợp lệ → atomic rewrite `[wrapper]` + `state=active` (giữ nguyên mọi field khác) TRƯỚC khi launch GUI. `state=spawning` quá 30s → cleanup **QUARANTINE ONLY** (rename `.quarantine-<myTxn>`, KHÔNG kill KHÔNG xóa temp — không giết wrapper trễ; wrapper trễ re-read thấy lock đổi → tự abort, mất 1 lần Ctrl+G là chấp nhận).
  - AHK đọc lock bằng IniRead (format INI native), snapshot atomic; schema/class/sessionId không hợp lệ → skip không đoán; lock đang rename → retry bounded rồi skip.
- **Resolve latency** (giải A-F3/B-F3/FULL-F7): hotkey response và settle tách rời — daemon WinHide/WinShow gọi NGAY khi nhận hotkey (đo tới khi call thành công ≤200ms, KHÔNG gồm settle); cross-desktop move + settle 250ms×4 chạy bất đồng bộ sau đó (SetTimer) — window có thể cloak thêm ~1s rồi sáng, owner chấp nhận đổi lấy toggle tức thì.
- Submit→nạp đo 2 mốc riêng (giải LAST-4): **(i) user-facing: window đóng thực tế (marker/HWND-dead) → setText** ≤500ms (gồm poll-detect ≤250ms + publish ≤50ms + Li read/apply); **(ii) detect→apply** ghi riêng. Cả hai ghi max trên 10 lần/case (không gán ý nghĩa thống kê mạnh cho p95 với 10 mẫu); case cold/warm/1-2 window/cross-desktop; không đạt → báo owner quyết, không tự nới target.
- **Fallback chốt lại** (giải A-F5/B-F6): chỉ detect thiếu dependency TRƯỚC launch → command fallback (notepad). Mọi failure SAU launch → báo lỗi + preserve recovery, KHÔNG tự mở notepad. Daemon chết → chỉ mất hotkey, transaction chạy tiếp.
- **Identity live check**: `pid tồn tại && startTime khớp` → sống; `PID dead OR startTime khác` → chết; **không đọc được (access denied) → UNKNOWN → KHÔNG kill, không xóa** (quarantine lock bằng rename `.quarantine-<myTxn>` + báo cáo).
- **Handshake fencing atomic-rename** (giải FULL-F3 + LAST-1 TOCTOU): handshake và cleanup tranh **cùng một quyền rename atomic** trên tên gốc `txn-<txn>.lock`:
  - Wrapper handshake: `renameSync('txn-<txn>.lock', 'txn-<txn>.active-<wrapperPid>')` (target unique chứa pid → không đụng ai) → đọc/validate → atomic ghi lại lock `state=active` (rename active → tên gốc) → mới launch GUI. Rename từ tên gốc fail (ENOENT = đã bị claim/quarantine; EEXIST = anomaly) → **wrapper ABORT không launch GUI**, exit 4 (semantics "không có window" — chốt v2.8-r1), giữ temp+lock cho inspection.
  - Cleanup quarantine spawning quá hạn: `renameSync('txn-<txn>.lock', '.quarantine-<myTxn>')` — rename thành công = winner (wrapper không thể rename sau vì tên gốc đã mất) → chỉ rename đi, KHÔNG kill/xóa temp. Wrapper trễ rename fail → đọc `.quarantine-*`/mất tên gốc → **tự abort**, mất 1 lần Ctrl+G là chấp nhận.
  - Winner chết giữa claim: Ctrl+G sau quét thấy `.claiming-<pid>`/`.active-<pid>` có PID + startTime → dead → dọn theo quy trình thường (kể cả temp) → tạo lock mới.
- **Stale cleanup** (khi Ctrl+G mới quét locks): chỉ dọn khi **li chết VÀ wrapper chết** (PID trong lock + dead — revalidate ngay trước action) → taskkill /T /PID wrapperPid (tree gồm GUI; hardening: match CommandLine chứa tempDir txn) → xóa temp dir (bên dưới tempDir, không follow reparse) → xóa lock. Identity không xác minh được → deferred, giữ nguyên.
- **Wrapper tự quản lifecycle, không phụ thuộc Li `finally`** (giải A-F5): Li chết → wrapper + window tiếp tục phục vụ user; submit → wrapper publish result + dọn + exit (mục 4). Mọi vòng chờ bounded; phiên soạn của user KHÔNG có timeout.

## 2. Detect chain (Li) (giải A-F6/F8)
```
resolvePromptEditorPlan():          // chỉ khi APP_NAME === "li"
1. settings.externalEditor không rỗng → {kind:"command", command=setting}
2. VISUAL || EDITOR                   → {kind:"command", command=env}   // không trim — giữ compatibility hiện trạng (có chủ đích)
3. win32 && resolveMicro() && resolveWeztermGui() → {kind:"builtinScratchpad", microPath, weztermPath}
4. win32 && resolveMicro()            → {kind:"command", command:<resolvedMicroPath>}  // full path, KHÔNG bare name
5.                                    → {kind:"command", command:"notepad"|"nano"}
```
- `resolveMicro()`: **PATH-first** — duyệt PATH entries theo thứ tự biến, trong mỗi entry duyệt extension theo **PATHEXT thực tế** (missing → default `.COM;.EXE;.BAT;.CMD`), skip empty/quoted entries, case-insensitive; trả full path cụ thể; **revalidate mỗi lần Ctrl+G** (không cache). Nhánh 4 dùng chính path resolved (quote), không bare name.
- `resolveWeztermGui()`: `WEZTERM_EXECUTABLE` là **hint** — chỉ nhận nếu file tồn tại và basename là `wezterm-gui.exe`; vắng/sai → đường cài chuẩn `%ProgramFiles%\WezTerm\wezterm-gui.exe`; không có → builtin không khả dụng.
- Fallback semantics: detect thiếu dependency **trước launch** → command fallback; failure **sau khi launch** → báo lỗi + preserve recovery, KHÔNG tự mở notepad, KHÔNG tự ghi đè (A-F7).

## 3. Builtin flow (Li) (giải A-F1/F4/F7/F8, B-F2/F11/F12)
- `editInPromptScratchpad({promptContent, microPath, weztermPath, txn, sessionId, editorGeneration})` mới:
  - mkdtemp `pi-editor-*` → `prompt.md` khởi tạo với **nội dung editor hiện tại** (owner yêu cầu); sinh `launch_micro_scratchpad.ps1` (filename trùng — gui-startup substring bypass; nội dung riêng: set `QUOC_MICRO_ABS_IMAGES=1` + chạy micro trên prompt.md + **ghi exit marker** `micro-exit-<txn>.txt` (`normal-exit` / `exit=<code>`) atomic sau khi micro thoát) + `wrapper.ps1` (state machine, mục 4) vào cùng dir. **Li sở hữu toàn bộ launcher/wrapper per-transaction.**
  - Snapshot: `{sessionId, editorGeneration}` — KHÔNG so text (chống ABA).
  - **Editor generation counter — contract thực thi** (giải FULL-F1, chốt thiết kế): counter thuộc **InteractiveMode instance** (`this.promptEditorGeneration`), TỒN TẠI QUA editor replacement (không đặt trên component). Nguồn increment:
    - Chain callback `onChange` hiện có của editor chuẩn (packages/tui editor tự phát `onChange("")` khi submit, và mọi gõ/xóa/paste/undo đi qua buffer change → chain tăng) — không override `setText` component (không bắt đủ đường nội bộ);
    - Explicit increment tại: editor replacement (`this.editor = ...` tại interactive-mode ~3121–3187), session switch (đi và về), queue restore/dequeue, `/clear`;
    - Esc abort restore queued text đi qua `setText` (~5129) → tăng;
    - Custom editor KHÔNG quan sát được mutation (không phát onChange chuẩn) → **fail-closed**: apply tự động bị vô hiệu, kết quả luôn vào recovery + showStatus.
    - Scratchpad-apply qua path riêng không increment (hoặc increment rồi restore snapshot — chốt khi code, invariant: apply scratchpad không khiến lần Ctrl+G sau nhầm conflict).
  - So sánh + `setText` trong cùng bước synchronous, **không `await` giữa check và apply**. Generation mismatch là conflict, trừ khi cùng session, default editor vẫn active và composer hiện tại đang rỗng: khi đó không có unsent text để ghi đè, nên apply scratchpad draft (phổ biến sau khi user gửi prompt đã copy từ scratchpad). Nếu composer có nội dung, session đổi hoặc custom editor active thì giữ recovery. ABA vẫn conflict khi composer đang có unsent text. Tests: gõ/xóa/paste, submit làm rỗng composer, nhập prompt kế tiếp, ABA, replace custom editor, switch đi-về, Esc restore queue, `setEditorText` extension.
  - Spawn `powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File wrapper.ps1 …` `stdio:"ignore"` + `windowsHide:true`; KHÔNG `ui.stop()`.
  - **try/catch/finally toàn lifecycle**: mọi failure normalize `{status:"failed", message}`; `pendingScratchpad` clear trong `finally`; `requestRender` chỉ khi UI active. Không cleanup file sau spawn trừ khi wrapper đã exit (await luôn trước finally trong flow sống).
  - Hoàn tất (wrapper đã publish `submit-<txn>.md` + exit): Li đọc published file → so `{sessionId, editorGeneration}` → apply khi snapshot khớp; nếu generation lệch thì chỉ apply khi cùng session, default editor active và composer hiện tại rỗng; các conflict khác giữ recovery + showStatus "nội dung giữ tại <path>". **Li xóa recovery file sau khi consume thành công**. Li chết → published file tự nhiên là recovery. Li `finally` rmSync chỉ dọn khi wrapper đã exit và consume xong.
- `handleOpenExternalEditor()`: builtin path bỏ `ui.stop()/ui.start()`; guard `pendingScratchpad` per-instance; extension dialog Ctrl+G giữ behavior cũ (out of scope v1).

## 4. Wrapper script (PowerShell state machine) (giải A-F1/F6/F9, B-F2/F3/F5/F6/F7/F8/F9/F10)
- **DPI**: `SetProcessDpiAwareness(2)` (per-monitor v1) — check return; đã set → proceed; ghi giới hạn: chỉ đảm bảo physical pixels đo được, mixed-DPI verify trong smoke.
- **Launch**: `wezterm-gui.exe --config initial_cols=79 --config initial_rows=40 start --always-new-process --class quoc-li-prompt-<txn> --workspace quoc-li-prompt-<txn> --position active:80,60 -- powershell -File <launcher> <microPath> <prompt.md> <markerPath>` (syntax verified qua help thật round 2; smoke command thật trước ship). Giữ process handle của wezterm-gui để quản lifecycle (F8).
- **ZERO-TOUCH `.wezterm.lua`**: bypass qua launcher filename trùng; **known limitation (peer r3 bắt ghi rõ)**: filename trùng nghĩa là config layer KHÔNG phân biệt được window prompt vs scratchpad note (cả hai cùng bypass gui-startup) — phân biệt duy nhất còn lại là class unique per-transaction (đủ cho FindWindow/geometry, không đủ nếu sau này config cần xử lý riêng hai loại window — lúc đó bắt buộc sửa `.wezterm.lua`, vi phạm ràng buộc zero-touch, phải có owner OK). Preflight smoke instrument xác nhận `cmd.args` match khi ship; config reload sau này có thể bỏ bypass → window bị maximize/splits — không tuyên bố bảo đảm vĩnh viễn (B-F9).
- **Poll loop** (500ms đầu → **250ms sau khi sawWindow=true**; FindWindow theo class txn riêng): track `sawWindow` + đọc exit marker. **Marker là evidence mạnh nhất, ưu tiên trên sawWindow** (giải FULL-F5):
  - Outcome resolve (đánh giá mỗi tick, thứ tự ưu tiên):
    1. **Marker tồn tại** (dù window còn hay mất, dù sawWindow hay chưa) → đọc marker: `normal-exit` (iff micro exit code 0) → **SUBMITTED**; `exit=<N≠0>` → **SUBMITTED_BEST_EFFORT**; marker malformed/không đọc được → **RECOVERY** (không đoán).
       - Nếu window còn sống khi marker có (user mở thêm tab Ctrl+T) → đợi tự đóng ≤3s → còn sống → taskkill /T GUI (GUI riêng per-transaction, dọn đúng transaction mình).
    2. Không marker + sawWindow=true + window biến mất + GUI process exit → **BEST_EFFORT_CLOSE** (X/Alt-F4 kill conpty — launcher chết cùng không kịp ghi marker; owner chấp nhận best-effort).
    3. Không marker + chưa từng sawWindow + GUI process exit ≤15s → **LAUNCH_FAILURE** (exit 4, preserve prompt.md vào recovery, KHÔNG coi là submit).
  - Timeout 15s chờ window: kill đúng wezterm-gui process đã launch (verify identity: PID + creation time), đợi bounded exit, rồi LAUNCH_FAILURE cleanup. GUI mồ côi không tồn tại (F8).
  - **Bảng state/outcome → cleanup owner** (giải FULL-F4):
    | Outcome | Exit | Li đọc từ | Temp dir | Lock | Recovery | Li hành động |
    |---|---|---|---|---|---|---|
    | SUBMITTED | 0 | `submit-<txn>.md` | wrapper dọn sau publish | wrapper xóa | xóa sau Li apply thành công; apply fail → giữ + showStatus | auto-apply (snapshot khớp) |
    | SUBMITTED_BEST_EFFORT (marker exit≠0) | 3 | `submit-<txn>.md` | wrapper dọn | wrapper xóa | như SUBMITTED | auto-apply + showStatus cảnh báo |
    | BEST_EFFORT_CLOSE (X/Alt-F4) | 2 | `submit-<txn>.md` | wrapper dọn | wrapper xóa | như SUBMITTED | auto-apply + showStatus "save cuối" |
    | RECOVERY (marker malformed/không đọc được) | 7 | `submit-<txn>.md` | wrapper dọn sau publish | wrapper xóa | **KHÔNG bao giờ auto-apply** — giữ file + showStatus path | không đè, báo path |
    | LAUNCH_FAILURE | 4 | submit nếu publish kịp; không thì Li giữ temp dir + báo path | giữ nếu không publish kịp | Li xóa khi consume | Li giữ | không apply, báo lỗi |
    | PUBLISH_FAIL | 6 | `wrapper-error-<txn>.txt` + temp giữ | giữ | giữ | Li báo path temp | không apply, báo lỗi |
    | Li spawn fail (trước handshake) | — | Li tự giữ prompt.md trong temp rồi dọn luôn (chưa có window/data ngoài editor) | Li dọn | Li xóa | không cần | báo lỗi detect/spawn |
    | Li chết khi wrapper sống | — | wrapper publish như thường; submit file nằm đó chờ (không ai consume — giữ lại làm recovery) | wrapper dọn | wrapper xóa | giữ | (session mới có thể quét consume — phase 2, v1 giữ nguyên) |
  - Li map exit code → hành động ĐÚNG NHƯ BẢNG trên: exit 0/2/3 → auto-apply (snapshot khớp; 2/3 kèm showStatus cảnh báo/save-cuối — owner đã chốt X/Alt-F4 = best-effort chấp nhận); exit 7/4/6 → KHÔNG auto-apply, chỉ preserve + showStatus. (Chốt v2.8-r1: dòng tổng "mọi exit ≠ 0 không auto-apply" trước đây mâu thuẫn bảng — bảng chi tiết là intent đúng.)
  - Li `finally` KHÔNG xóa gì khi wrapper còn sống (await luôn trước finally trong flow sống); chỉ xóa recovery sau apply thành công.
- **Lifecycle resolve theo EXIT MARKER, không chỉ window disappearance** (giải B-F4): khi marker xuất hiện (micro exit — user Ctrl-Q chủ ý) → đợi window tự đóng ≤3s; window còn sống (vd user đã mở thêm tab shell bằng Ctrl+T) → wrapper taskkill /T GUI process đã launch (GUI riêng per-transaction, an toàn — dọn đúng transaction mình). Ngược lại window biến mất mà chưa có marker → path BEST_EFFORT_CLOSE như trên. **Poll: FindWindow vẫn match window ẩn — tuyệt đối KHÔNG dùng IsWindowVisible để kết luận đóng; close = HWND invalid/không còn window của class txn** (peer r4 đã test FindWindowW match hidden). Visibility chỉ dùng cho daemon toggle.
- **Hide (Ctrl+Alt+;) KHÔNG BAO GIỜ submit** — daemon WinHide window, process sống, wrapper tiếp tục chờ bình thường. Use case chính của owner: "lưu tạm" — ghi nháp → ẩn → prompt Li không đụng; hiện lên copy đoạn cần → ẩn → paste vào Li; chỉ Ctrl-S+Ctrl-Q hoặc X/Alt-F4 mới kết thúc transaction.
- **Marker atomic + mapping** (giải FULL-F5): launcher ghi marker atomic (temp+rename): nội dung `normal-exit` iff micro exit code 0; `exit=<N>` iff N≠0; launcher chết trước khi ghi (X/Alt-F4) → không marker → best-effort/close path; malformed marker → RECOVERY không đoán.
- **Publish protocol** (giải A-F1/B-F2 — thứ tự bắt buộc): khi outcome ≠ LAUNCH_FAILURE → atomic publish `prompt.md` → `<stateDir>\submit-<txn>.md` (copy vào temp unique **trong state dir** — same volume — flush/close → rename; bounded retry). Publish thành công → dọn temp scripts + xóa txn-<txn>.lock (update atomic) → exit tương ứng outcome. Publish thất bại → KHÔNG xóa gì, giữ temp, exit 6 + ghi path vào `wrapper-error-<txn>.txt`.
- **Geometry per-session** (thống nhất 1 source + 1 writer — giải A-F2/B-F5/FULL-F2): file duy nhất `geometry-<sessionId>.ini`; **wrapper là OWNER GHI DUY NHẤT** (tracking mỗi giây + ghi lúc submit/hide-trigger; daemon KHÔNG ghi — chỉ MoveWindow/WinShow, không hide-file; rect fresh vì tracking liên tục kể cả khi ẩn). Format INI + atomic replace (temp unique same-volume + rename + flush/close) + timestamp mỗi ghi (phòng mở rộng writer sau); last-timestamp-wins. Hai transaction cùng session không xảy ra đồng thời (pendingScratchpad chặn trong instance). Restore khi lần đầu thấy window — port helpers note (bounding virtual-screen + corner fallback 24px + clamp; giới hạn bounding-box ghi rõ); **placement cascade**: EnumWindows window class prefix `quoc-li-prompt-` sống → rect giao window prompt khác → offset +32px clamp work area (hết chỗ → overlap chấp nhận); mỗi giây `GetWindowRect` giữ rect cuối (best-effort — resize ngay trước Ctrl-Q có thể mất, chấp nhận); lỗi geometry KHÔNG chặn publish.
- **Ctrl+G cùng instance lần 2**: nếu transaction còn sống, re-show + foreground đúng window theo class; không tạo transaction/window mới. Multi-instance: N session song song bình thường.

## 5. AHK daemon prompt — **V1 (owner chốt 2026-12-05: làm luôn, không phase 2)**
- Daemon AHK persistent riêng hoàn toàn (`li_prompt_scratchpad.ahk`), KHÔNG share process/state với daemon note.
- **Hotkey toggle ẩn/hiện: `Ctrl+Alt+;` (`^!SC027` scan-code, layout-independent)** — owner chốt theo đề xuất; peer r4 probe RegisterHotKey: phím RỖNG không xung đột (WezTerm chỉ bind 4 arrow CTRL|ALT; note daemon dùng `^+SC027` khác modifier). **Config-able trong preset config.json** — caveat: layout có AltGr (US-International/EU) thì global Ctrl+Alt+; nuốt AltGr+';' của mọi app (máy này en-US thuần, an toàn). Toggle logic theo trạng thái **usable trên desktop hiện tại** = `IsWindowVisible && !DWM-cloaked && on-current-desktop` (peer r4 bắt: IsWindowVisible vẫn true cho window desktop khác bị cloak → chỉ nhìn visible sẽ hide thay vì show/move):
  - Có ≥1 window usable trên desktop hiện tại → WinHide CHỈ các window đó ngay (windows ở desktop khác giữ nguyên trạng thái — **all-or-nothing trên current desktop, mixed-state 1 hiện 1 ẩn bị hide sạch là hành vi tường minh được chấp nhận**).
  - Không có usable nào → WinShow + BringScratchpadToCurrentDesktop tất cả window hidden/cloaked, SetForeground cuối cùng cho 1 window (Windows chỉ cho 1 foreground).
- **Sequencing + generation token** (giải FULL-F9): toggle = (1) xác định tập HWND theo usable-state → (2) WinHide/WinShow ngay (hotkey-response) → (3) geometry/move deferred qua SetTimer per-hwnd với **generation token per-hwnd** — mỗi toggle tăng token; callback cũ kiểm token còn match + hwnd còn sống mới chạy, không thì tự hủy (rapid show→hide trong settle không hồi sinh window vừa ẩn). Target ≤200ms đo với tải cụ thể 1–3 window; N lớn hơn → báo scaling, không assert cố định.
- **Toggle là Win32 local — ≤200ms** (peer r4 đo live: WinHide/WinShow 0-16ms, IniWrite <1ms). **CẤM one-shot AHK per-toggle** (AHK exe startup 0.2-0.6s ăn hết budget — đo live). Trigger từ code (nếu cần sau này): command-file queue + daemon SetTimer 100ms (~100-150ms, PASS) — không dùng v1.
- **Cross-desktop**: port nguyên `BringScratchpadToCurrentDesktop` từ note — hide-before-move + Sleep 250ms settle + cloak-clear loop 4 vòng + stale-guard on-current; **same-desktop early-return** (không tốn settle); **show-all nhiều window dùng SetTimer stagger per-hwnd** (wall-time ≈250ms + epsilon thay vì N×250 tuần tự — AHK single-threaded Sleep cộng dồn); cross-desktop settle chạy bất đồng bộ sau hotkey-response (đã tách ở mục 1 Resolve latency). VDA DLL copy riêng, `LoadLibrary` đúng 1 lần lúc daemon boot; **DetectHiddenWindows true** ở header (peer r4: FindWindowW match hidden, AHK cần flag; wrapper user32 trực tiếp không cần).
- **Geometry per-session**: daemon scan lại lock dir MỖI toggle (ít file, rẻ — không cache, tránh stale map khi Ctrl+G mới sinh giữa chừng — peer r4) để map class → sessionId → **MoveWindow restore** đúng `geometry-<sessionId>.ini`; **daemon KHÔNG ghi geometry** (wrapper là owner ghi duy nhất — mục 4); lock lỗi/half-write → vẫn hide nhưng bỏ qua mapping session đó (không ghi nhầm).
- KHÔNG WH_MOUSE_LL, KHÔNG global Alt-F4 handler (giữ ràng buộc — Alt-F4/X trên prompt window vẫn là submit best-effort theo owner OK).
- Crash isolation: daemon chết chỉ mất toggle hotkey — Ctrl+G/submit hoạt động độc lập qua wrapper; mọi lỗi daemon bắt và thoát sạch.
- Deploy toolkit (v1 scope): preset `app_presets/li_prompt_scratchpad/` (config.json + daemon AHK + toggle one-shot AHK + VDA DLL) + manager apps.py `--li-prompt-scratchpad <status|start|stop|enable-startup|disable-startup|apply>` (status read-only không `--yes`; guarded thiếu `--yes` → plan + exit non-zero; registry riêng `QuocLiPromptScratchpad`; backup chezmoi **sau v1**; đọc `DIRECT_COMMAND_CONTRACT.md` khi implement).
- Startup: default **start tay**; enable-startup có sẵn trong manager nếu owner muốn bật sau.

## 5b. Non-regression constraints (bắt buộc)
1. Không giảm perf/lag/crash Li, session khác, Scratchpad note: KHÔNG thêm WH_MOUSE_LL; KHÔNG sửa `.wezterm.lua`/global config chung (launcher naming-based match); KHÔNG đụng daemon note; registry riêng nếu có startup.
2. Li core không block: poll bounded 500ms FindWindow; spawn async; không ui.stop trong builtin path.
3. Isolation crash: mọi lỗi daemon/window/wrapper bắt và preserve + báo; **fallback notepad CHỈ khi detect thiếu dependency TRƯỚC launch** — failure sau launch KHÔNG fallback, giữ recovery; daemon chết chỉ mất toggle hotkey — Ctrl+G/submit vẫn chạy; một transaction chết không ảnh hưởng transaction khác.
4. Static cost: không poll file liên tục; ini chỉ ghi lúc hide/submit; VDA LoadLibrary 1 lần.
5. Multi-instance: N session → N window độc lập, submit đúng về đúng session, không chồng lấn vị trí (cascade offset khi còn chỗ).
6. Tốc độ (owner yêu cầu): toggle ẩn/hiện ≤200ms (Win32 local); mở cold ≤3s; submit→nạp prompt ≤500ms sau khi window đóng; không busy-loop.
7. **Ctrl+G trong lúc agent đang stream (owner yêu cầu 2026-12-05): TUI không lag/đứng/crash** — tổng sync work trên main thread của handler Ctrl+G (resolve detect + sinh lock/launcher/wrapper files + spawn) ≤50ms; mọi I/O còn lại async; KHÔNG đụng stdin/stdout của TUI (stdio ignore); KHÔNG gọi `requestRender` ngoài chỗ cần; kết quả apply qua await promise (event loop không block — render TUI tiếp tục giữa chừng); stream/undo/tool output diễn ra trong khi Ctrl+G xử lý phải hiển thị trơn tru như không bấm phím.

## 6. Toolkit manager (apps.py) — **v1 scope phần daemon** (owner chốt 2026-12-05)
- Preset `app_presets/li_prompt_scratchpad/` + manager `--li-prompt-scratchpad` để deploy/start daemon hotkey (chi tiết mục 5). Launcher/wrapper prompt vẫn do Li sinh per-transaction — toolkit KHÔNG sở hữu launcher.
- Phase 2 còn lại: backup chezmoi.

## Tasks (v1)
1. Li detect chain + builtin flow + txn/lock/publish protocol + editor generation counter + wrapper/launcher generation + interactive-mode wiring + unit tests.
2. Toolkit preset `li_prompt_scratchpad` + AHK daemon hotkey `Ctrl+Alt+;` + geometry per-session + apps.py manager `--li-prompt-scratchpad` (status/start/stop/enable-startup/disable-startup/apply) + tests.
3. Docs: settings/extension docs Ctrl+G mới + hotkey + fallback + submit contract + multi-instance + per-session geometry.
4. Gates: focused vitest + root `npm run check` + `git diff --check` + toolkit pytest subset.
5. Build Li + T20 re-approve + commit/push (gate owner); apply toolkit lên máy (daemon start tay).
6. Owner UAT + archive spec.

## Acceptance
1. Ctrl+G: window riêng class `quoc-li-prompt-<txn>` mở ≤3s; **TUI render tiếp**; prompt.md khởi tạo với nội dung editor hiện có.
2. Ctrl-S + Ctrl-Q → submit; nội dung nạp đúng; `submit-<txn>.md` + lock + temp dọn sạch sau consume.
3. **Multi-instance**: 2+ session Ctrl+G đồng thời → window độc lập, không chồng lấn (cascade), submit đúng session; cùng instance Ctrl+G lần 2 khi window ẩn → re-show cùng window, không spawn trùng; stale (li+wrapper đều chết) → cleanup an toàn; **wrapper sống dù Li chết → window không bị dọn**.
4. Conflict: nếu generation đổi nhưng cùng session/default editor và composer đang rỗng, Ctrl-S+Ctrl-Q nạp draft vào composer rỗng; không ghi đè unsent text. Nếu composer có nội dung, session đổi hoặc custom editor active thì KHÔNG ghi đè, giữ `submit-<txn>.md` + showStatus. ABA vẫn conflict khi composer có unsent text.
5. Alt-v dán ảnh → markdown link **absolute** (`QUOC_MICRO_ABS_IMAGES=1`).
6. Outcome phân biệt đúng: Ctrl-Q submit vs X/Alt-F4 best-effort vs LAUNCH_FAILURE (không bao giờ coi launch failure là submit; GUI crash/dialog biến mất không submit khi main window còn; marker phân biệt).
7. Không micro → notepad; settings/VISUAL override thắng; builtin chỉ `APP_NAME==="li"`; failure sau launch KHÔNG tự mở notepad.
8. WH_MOUSE_LL hook toàn hệ không đổi; window không bị maximize/splits qua naming bypass (smoke verify).
9. Focused tests + `npm run check` + toolkit pytest subset PASS. Unit injectable (PATH fixture: giả file, dir trùng tên, .exe/.cmd/.bat, spaces, PATH đổi, PATHEXT đảo, quoted PATH; smoke: ENOENT, nonzero, signal, read failure, multi-instance, ABA, switch đi-về). Quoting test: space, `'`, `&`, `%`, Unicode qua Node→PowerShell→WezTerm→launcher layers.
10. **Hotkey `Ctrl+Alt+;`**: toggle ẩn/hiện ≤200ms; geometry per-session restore đúng; cross-desktop không cloak (4 vòng settle); daemon chết không ảnh hưởng Ctrl+G.
11. Tốc độ: mở cold ≤3s; submit→nạp ≤500ms; không busy-loop.
12. **Ctrl+G khi agent đang stream**: TUI không lag/đứng/crash — **instrument từng đoạn sync trên main thread** tách trước/sau mỗi `await`, cộng tổng ≤50ms + ghi max từng đoạn; đo thêm **event-loop delay** riêng với workload baseline (so Δ không-Ctrl+G, ngưỡng Δ ≤100ms) — báo riêng, không gộp thời gian user soạn; "stream không giật" là gate cảm quan owner trong UAT; cả 12 mục PASS mới DONE. Chuyển I/O không cần sync sang async (FULL-F6).

## Verify (v1)
- `npx vitest run` focused + `npm run check` repo Li + toolkit pytest subset (daemon manager).
- **Gates chạy đầy đủ Acceptance 1–12** (không bỏ 10–12): hotkey toggle đo ≥10 lần/case ghi max (cold/warm/1-2 window/cross-desktop, target tải 1–3 window, scaling báo nếu vượt); cross-desktop 2+ HWND nhiều desktop + rapid toggle/reentrancy + generation token tự hủy callback cũ + đóng window giữa thao tác; VDA thiếu/lỗi → báo trạng thái khi hết retry; per-HWND cloak check sau settle; marker normal/nonzero/malformed/X + launch failure + marker-trước-window permutation; mixed-DPI; hotkey registration test (báo lỗi rõ nếu bị chiếm); foreground shim log `pane:get_foreground_process_name()`; Ctrl-V text; Alt-v image; Ctrl-Q cancel-save-prompt → không submit; Ctrl+T tab shell + Ctrl+Q → marker resolve + window được dọn; **Ctrl+G giữa agent stream: đo từng đoạn sync + event-loop delay + stream không giật**; fault-injection: spawn ENOENT, publish fail, Li chết giữa handshake, lock malformed/quarantine, hai writer geometry đảo thứ tự.
- Preflight bypass verify: spawn qua launcher không bị maximize/splits (naming).

## Geometry per-session
- `geometry-<sessionId>.ini` trong state dir — session nào giữ kích thước/vị trí riêng lần sau mở lại (owner yêu cầu 2026-12-05; đơn giản — làm): wrapper restore/save theo sessionId, daemon save khi hide qua mapping txn.lock → sessionId.
- Multi-instance cùng lúc: cascade offset +32px khi rect giao nhau, clamp work area (hết chỗ → chấp nhận overlap).

## Open Questions — ĐÃ CHỐT (owner 2026-12-05)
1. Hotkey: **`Ctrl+Alt+;` — làm ngay v1** (daemon + toggle hide/show + cross-desktop).
2. Daemon startup: **start tay** (enable-startup có trong manager, bật khi muốn).
3. Backup chezmoi: **sau v1**.
4. Alt-F4/X = submit best-effort: **chấp nhận**.
5. Bỏ click-title-hide (không thêm mouse hook): **chấp nhận**.
6. Launcher naming trùng `launch_micro_scratchpad.ps1`: **chấp nhận**.
7. Multi-instance: **bắt buộc** — class/workspace per-transaction `quoc-li-prompt-<txn>`.
8. Ctrl+G khi editor có nội dung: **prompt.md khởi tạo nội dung đó**.
9. Geometry per-session: **làm** (đơn giản — per-session ini file).

## External Review Brief
Lens: (a) Li ownership/publish protocol/snapshot generation; (b) wrapper state machine + Windows native; (c) UX soạn song song agent.

## Review Log
- Peer wezterm r1 (đo live): cli list không thấy pane `--always-new-process` → class poll; title bỏ; DPI bắt buộc; WEZTERM_EXECUTABLE hint; foreground shim cần apply-test; data-loss X/Alt-F4.
- Terra r1 A (e04885c8) + B (6e4a81e0): 22 findings — đã xử lý thành v2.2 (multi-instance per-transaction, snapshot identity, wrapper self-contained, marker, DPI, placement…).
- Peer wezterm r2 (non-regression): KHÔNG WH_MOUSE_LL; poll bounded; spawn async; crash isolation; zero-touch config; Ctrl-Q done-signal.
- Owner r3 (ask_user): chốt 8 Open Questions + multi-instance + editor-content init → v2.2.
- Terra r2 A (0d7392ae, NEEDS REVISION → v2.3): F1 publish protocol → mục 3/4 publish-trước-exit; F2 lock 2-owner handshake → mục 1; F3 txn 128-bit + claim serialize + quarantine → mục 1; F4 editor generation counter chống ABA → mục 3; F5 failure không xóa dữ liệu → publish + preserve → mục 3/4; F6 marker phân biệt outcome → mục 4; F7 fallback chỉ detect-before-launch + pending không timeout phiên → mục 2/3; F8 PATH-first + resolved path + quoting layers test → mục 2/Acceptance 9; F9 placement cascade → mục 4/5b.5; F10 scope residue dọn → Scope/Verify.
- Terra r2 B (9506aa43, NEEDS REVISION → v2.3): F1 cleanup mâu thuẫn → lock 2-owner mục 1; F2 handoff thứ tự → publish protocol mục 4; F3 class/dialog + marker → mục 4; F4 kill identity verify → mục 1; F5 QUOC_MICRO_ABS_IMAGES=1 → mục 3; F6 placement cascade → mục 4; F7 atomic write unique temp + rect best-effort → mục 4; F8 timeout terminate đúng GUI process → mục 4; F9 gui-startup runtime proof + known limitation → mục 4; F10 DPI contract chính xác → mục 4; F11 shim foreground/Ctrl-Q smoke → Verify.
- (chờ) Peer wezterm r3: class-name length, %TEMP% path space match, taskkill PID reuse, cmd.args format.
- Peer wezterm r3 (đo live, KHÔNG vặn): class `quoc-li-prompt-<txn>` hợp lệ (WNDCLASS ≤256 chars); substring match ăn với %TEMP% path space (cmd.args là array token post-`--`, filename không chứa space nên join không phá match); gui-startup args chứa path launcher nguyên dạng → bypass chạy đúng trong GUI process mới (evidence: scratchpad note khởi qua --always-new-process không bao giờ bị maximize/splits); taskkill /T /F theo PID+CreationTime an toàn hơn kill-HWND (không zombie powershell/cmd/conpty), hardening tùy chọn match CommandLine. 2 ghi chú đã vá: txn charset `[0-9a-f]`; known limitation config-layer indistinguishable prompt vs note → mục 1/4.
- Owner r4 (chốt 2026-12-05): (1) hotkey daemon **làm luôn v1** — `Ctrl+Alt+;` như đề xuất; (2) geometry **per-session** — mỗi session giữ kích thước/vị trí riêng (`geometry-<sessionId>.ini`, đơn giản nên làm); (3) non-regression micro/note giữ nguyên; (4) tốc độ: toggle ≤200ms, mở ≤3s, submit→nạp ≤500ms, không busy-loop → mục 5/5b/6/Geometry, Scope/Tasks, Acceptance 10/11, Open Questions.
- Peer wezterm r4 (đo live, a-e + f/g): (a) `Ctrl+Alt+;` RỖNG (RegisterHotKey probe OK; WezTerm chỉ bind arrow CTRL|ALT; note daemon khác modifier) — dùng scan-code `^!SC027`, config-able, caveat AltGr layout; (b) **INI không JSON** (AHK v2 không có JSON parser; IniRead native đã verify production) → mục 1 lock INI; (c) FindWindowW match hidden window (chỉ trả 0 khi destroyed) → wrapper close = HWND invalid, không lọc visibility; AHK cần DetectHiddenWindows true; (d) hide-all <10ms; show-all N window dùng SetTimer stagger (AHK single-threaded Sleep cộng dồn N×250); same-desktop early-return không settle → mục 5; (e) one-shot AHK per-toggle 0.22-0.6s CHẬM vì AHK startup — chỉ daemon persistent đạt ≤200ms; WinHide/Show 0-16ms, IniWrite <1ms → mục 5 + 5b.6; (f) toggle all-or-nothing mixed-state ghi tường minh; (g) daemon scan lock dir mỗi toggle, không cache → mục 5. + finding mới: lifecycle theo EXIT MARKER không chỉ window disappearance (Ctrl+T tab shell → window còn sống sau Ctrl+Q) → mục 4; Verify gates phải chạy Acceptance 10–11 → Verify.
- Terra r2 Final A (05d0896f, NEEDS REVISION → v2.5): F1 generation theo InteractiveMode instance + chain onChange + fail-closed custom editor → mục 3; F2 lock schema thêm sessionId ngay từ tạo + 1 source geometry per-session → mục 1/Geometry; F3 latency tách hotkey-response khỏi settle + poll 250ms sau sawWindow + đo protocol p95/max → mục 1 Resolve latency; F4 close = HWND invalid không dùng visibility → mục 4; F5 fallback/verify inconsistency → mục 1 Fallback + 5b.3 + Verify.
- Owner r5 (chốt 2026-12-05): Ctrl+G trong lúc agent đang thao tác không được lag/đứng/crash → mục 5b.7 + Acceptance 12 + gates đo handler/event-loop time. Sau chỉnh xong → 1 Terra review FULL lần cuối trước implement.
- Terra FULL gate v2.6 (e29311a5, NEEDS REVISION → v2.7): F1 generation contract thực thi (InteractiveMode + chain onChange mọi gõ/xóa/paste + explicit invalidation + fail-closed) → mục 3; F2 geometry 1 writer (wrapper sole owner, daemon không ghi) + bỏ last-timestamp-wins 2-writer → mục 4/Geometry/5; F3 handshake fencing (wrapper re-read trước launch, spawning quá hạn QUARANTINE ONLY không kill trễ) → mục 1; F4 bảng state/outcome → exit → recovery → cleanup owner → mục 4; F5 marker mapping atomic + priority trên sawWindow + malformed → mục 4; F6 đo 50ms instrument từng đoạn + event-loop delay riêng → Acceptance 12; F7 poll schedule + đồng hồ start tại tick phát hiện outcome + ghi max thay p95/10 mẫu → mục 1; F8 `txn-<txn>.lock` filename + O_EXCL create/write-once + bỏ window_state.ini mục 1 → mục 1; F9 toggle sequencing + generation token per-HWND + tải đo 1–3 window → mục 5. Top-3 rủi ro implement: mất/ghi đè prompt (fault-injection), race liên process (fencing + ép đảo thứ tự), responsiveness thực tế (instrumentation + UAT stream).
- Terra last-check v2.7 (e7e1a569, NEEDS REVISION → v2.8): H1 handshake/quarantine TOCTOU → atomic-rename claim cùng tên gốc (wrapper rename fail = abort; cleanup winner quarantine-only, không kill trễ) + recovery winner chết giữa claim → mục 1; H2 RECOVERY outcome contract (exit 7, KHÔNG bao giờ auto-apply, giữ file + showStatus) + bảng outcome mở rộng exit 0/2/3/4/6/7 → mục 4; H3 geometry writer mâu thuẫn (mục Geometry + 5b.4 còn ghi daemon save/ini chung) → sửa wrapper sole-writer nhất-quan-hệ; H4 latency đo user-facing window-close→setText ≤500ms + detect→apply riêng → mục 1; M5 Acceptance 12 tách sync segment quanh await + event-loop delay Δ≤100ms + stream-giật là gate cảm quan owner → Acceptance 12; M6 generation token + HWND identity check TRƯỚC MỖI side effect kể cả sau delay (SetTimer chia bước) → mục 5. Đối chiếu 9 fix vòng trước: F1 cơ bản đủ (test mutation path khi code), F5 một phần (recovery handling đã bổ sung), F7 một phần (2 mốc đo đã chốt), F8 một phần (claim rename giải quyết race handshake), F9 một phần (token xuyên suốt đã chốt).
- Terra r2 Final B (4ed31853, NEEDS REVISION → v2.5): F1 lock sessionId + UTF-8/INI parser cho AHK → mục 1; F2 toggle usable-on-current-desktop + mixed + foreground cuối 1 window → mục 5; F3 latency mâu thuẫn → mục 1 Resolve latency (tách async + đo protocol, không đạt báo owner); F4 Ctrl+T/Ctrl+W lifecycle theo marker → mục 4; F5 geometry concurrent protocol per-session + timestamp → mục Geometry; F6 gates Acceptance 10–11 + per-HWND cloak check + VDA lỗi + hotkey registration → Verify.

## User test
- Owner declared UAT PASS: open speed is acceptable; `Ctrl+Alt+;` works; the scratchpad draft now returns after submitting a copied prompt. No numeric open/submit timing or item-by-item measurements were supplied; this records the owner's UAT verdict, not an independent timing measurement.
- UAT artifact: source commit `dfdfb9b3c39b17ac8e554691e42014d78fefdbd6`, build artifact `136415a25781b6b21cd313102290f8d6c7bb2824a2bb9e49a54549d62d9f0ff9`, T20 registry/canary cross-check PASS.
- The six pre-existing unconsumed submit recovery files were preserved. The generation trace used to diagnose the lost-draft behavior remains local and is not part of the archive.

## Completion gates
- [x] Owner chốt Open Questions (2026-12-05)
- [x] Peer wezterm r3 phản hồi — không vặn, 2 ghi chú đã vá (2026-12-05)
- [x] Owner chốt v2.4: hotkey daemon v1 `Ctrl+Alt+;` + geometry per-session (2026-12-05)
- [x] Focused tests 63/63 + `npm run check` + `tsc --noEmit` PASS; toolkit manager pytest 25/25 from implementation gate
- [x] Li build sạch + T20 re-approve PASS for local UAT artifact
- [x] Toolkit daemon status verified; owner enabled startup, status Startup=True and Daemon=True (PID 33208)
- [x] Owner declared UAT PASS; push and spec archive requested
