---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-23-li-tui-ask-user-remote-ui"
status: "archived"
title: "Trả lời `ask_user` của Li TUI từ LiX Desktop/Android"
archived_at: "2026-12-25T01:03:54+07:00"
source_file: "SPEC-2026-12-23-li-tui-ask-user-remote-ui.md"
source_sha256: "c7f683c1c634bdcbb3433008a811d5198a582bcb379e3dbe705df43991e20aa5"
implementation_ref: "f922172d34380f1827f4ff20cfafedac221a1c65"
working_tree: "dirty"
related_paths: ["packages/coding-agent/src/modes/interactive/owner-bridge-server.ts", "packages/coding-agent/src/modes/interactive/interactive-mode.ts", "packages/coding-agent/test/owner-bridge-ui.test.ts"]
---

# Spec: Trả lời `ask_user` của Li TUI từ LiX Desktop/Android

> **Status: UAT PASS cả 3 surface Desktop/Web/Android (owner xác nhận 2026-12-24).** Ba lỗi UAT đã sửa và deploy kiểm chứng: handshake `owner.subscribe` v2 trước `owner.ui.subscribe` (trước đây `unauthorized`), Web submit thiếu `cancelled:false` gây `invalid_result`, Desktop timeline stale do snapshot worker giả/poll race. Focused regression 183/183 + typecheck Desktop/Web PASS; review độc lập Terra PASS. Owner chốt đóng sổ 2026-12-24: các formal gates còn lại (live smoke EP/generic-negative, Android 320dp/IME/TalkBack formal matrix, PI_TIMING cặp, Web focus cue deviation, build fixture interop trong CI) được waive tường minh — khỏi làm trong đợt này; spec archive với trạng thái đó.

## Context Snapshot

- **Li TUI/core:** `D:\pcloud\workspace\code\pi-mono-li`, branch `li/stable`, baseline đọc `e65a79d5c3`.
- **LiX desktop/web/Android:** `D:\pcloud\workspace\code\android\pi-app\pi-app`, baseline đọc `72bb8ec` trên branch `li-web/fix-create-open`. Working tree có untracked `.agent-workbench/` và capture artifacts trước task; giữ nguyên, không dọn/đụng.
- **Pi extensions canonical:** `D:\pcloud\workspace\code\python`.
- **Runtime:** Li core/extensions dùng TypeScript/Node; LiX dùng Electron/React/TypeScript, Android Kotlin/Jetpack Compose, shared protocol Kotlin/TypeScript.
- **Relevant files:** Li core `packages/coding-agent/src/core/extensions/{types.ts,runner.ts}`, `packages/coding-agent/src/modes/interactive/{interactive-mode.ts,owner-bridge-server.ts}`, `packages/coding-agent/docs/owner-bridge-protocol.md`, `docs/perf-extensions.md`; Pi extension `app_presets/pi/extensions/pi-ask/{index.ts,component.ts,schema.ts,remote-answer.ts}` và `app_presets/pi/extensions/subagent-tab/{child.ts,manual-completion.ts,wezterm.ts}`; LiX host/clients nằm trong T3/T4 file lists.
- **Evidence anchors:** Li `interactive-mode.ts:2921,2950,3234`, `owner-bridge-server.ts:757,840,844,1167-1201`; Pi `pi-ask/index.ts:56,234`, `component.ts:421,1033`, `subagent-tab/child.ts:221,337-354`, `manual-completion.ts:475`; LiX `questionnaire-tool-decorator.ts:45-70`, `ui-router.ts:10-64`, `session-hub.ts:1247-1260`, Desktop `ExtensionUIHost.tsx:209-290`, `QuestionnaireDialog.tsx:44-66,140-166`, `ExtensionDialogShell.tsx:20-44`; Android `QuestionCard.kt:213`, `SessionNotifyGate.kt:34`, `RunNotifier.kt:26-54`.
- `pi-ask` gọi `ctx.ui.custom()` để mở form local. Nó hỗ trợ 1-10 câu, single/multi-select, free text, note từng câu, note chung, dán ảnh trong note và timeout sau 30 phút không thao tác. `AskPickComponent.resolveFromRemote()` có one-shot guard cho Telegram.
- Owner bridge protocol v2 ở `owner-bridge-server.ts` chở prompt/abort/status/handoff; chưa chở extension-UI request/answer. `interactive-mode.ts` dựng `ExtensionUIContext` và gọi `showExtensionCustom()`. Form custom hiện không được bridge ra host. `showExtensionCustom()` có `close()` one-shot; `uiPendingCount` hiện track select/confirm/input/editor, chưa track custom ask.
- LiX worker-owned route dùng `src/worker/questionnaire-tool-decorator.ts`, `desktop-ui-bridge.ts` và `src/main/remote/ui-router.ts`. `UiRouter` giữ pending UI, broadcast cho client của session và first-answer-wins. Desktop dùng renderer `ExtensionUIHost`/`QuestionnaireDialog`; Web dùng `apps/web/.../ExtensionDialogs.tsx`; Android dùng `QuestionCard.kt`.
- LiX worker adapter hiện trả `notes: {}`; Android/Web remote questionnaire chưa có note controls. `SessionHub` đánh dấu pending UI là `needsInput`; Android `SessionNotifyGate` cho qua loại trạng thái này và `RunNotifier` đăng local notification khi nhận event. Mobile path không có FCM sender trong source đã kiểm tra.
- LiX remote transport là kênh authenticated/E2E theo cặp host/client; Android chỉ thấy host đang pair. TUI owner bridge một process có authenticated host connection riêng; LiX gateway hợp nhất UI requests cho Desktop/Web/Android.
- Nếu Android process bị force-stop hoặc chưa kết nối khi question event phát, hiện không có push sender để đánh thức app. LiX có thể trả pending UI khi app kết nối lại và mở đúng session.
- Chia sẻ transcript JSONL không resolve lời gọi custom UI đang chờ trong process Pi khác.

## Objective

Khi primary interactive Li TUI hoặc interactive EP TUI pane trên laptop gọi `ask_user`, hiển thị cùng form trên LiX Android/Desktop/Web để owner trả lời từ xa. Kết quả typed phải quay lại đúng lời gọi `ctx.ui.custom()` đang chờ trong TUI, không biến thành prompt mới và không đụng transcript ngoài kết quả `ask_user` bình thường.

Success: owner rời laptop nhưng vẫn trả lời được từ LiX khi kết nối còn hoạt động. Form hiện gần như ngay khi `ask_user` mở. Một complete submission tiếp tục đúng session.

## Scope

### In scope

- Chỉ tool `ask_user` với questionnaire typed; không mở rộng sang mọi `ctx.ui.*`.
- Primary interactive Li TUI và interactive EP TUI pane trên laptop. EP chỉ eligible khi `subagent-tab` đã hoàn tất authoritative `claimExecutionParentOwner()` cho chính process/session/pane và cấp process-local proof với `hostKind=wezterm`; environment markers chỉ là candidate, không phải authority. Primary hoặc EP còn phải có live TUI UI context. RPC, generic/stale child hay `ctx.hasUI` đơn lẻ fail closed.
- LiX Desktop, Web và Android đang pair với cùng LiX host, cùng `sessionKey`.
- Giữ note text cho từng câu và note chung; không đưa image clipboard attachment vào MVP.
- Local TUI form vẫn hiện trong lúc remote form mở; owner có thể trả lời trên TUI hoặc một remote surface.
- Android notification khi câu hỏi đến qua một connection đang hoạt động; nếu mobile offline/app force-stopped thì catch-up lúc mở/kết nối lại, không hứa cloud push.

### Out of scope

- Generic subagent child, RPC/headless child, session của host khác/ProDesk deployment riêng, và mọi dialog khác (`select`, `confirm`, `input`, `editor`, `image_review`).
- Chia sẻ/sync draft từng câu giữa thiết bị. Mỗi surface giữ draft riêng; submit phải chứa toàn bộ form.
- Wake laptop, remote access khi LiX host/Li TUI đã tắt, FCM/push service mới, và image upload/paste trong note.

## Thuật ngữ

- **TUI owner:** Pi process đang sở hữu lời gọi `ask_user`, hiển thị form terminal và là nơi lời gọi tool sẽ được resolve.
- **LiX host:** desktop app process đang chạy remote gateway và có owner-bridge client nối tới TUI owner.
- **Remote surface:** LiX Desktop/Web/Android client được xác thực, có session tương ứng đang mở hoặc có thể mở từ inbox.
- **Complete submission:** một payload duy nhất chứa đáp án cho mọi câu và note text đã nhập; các client không ghép từng câu từ nhiều draft.
- **EP pane:** execution-parent child chạy interactive trong WezTerm, có marker manual-completion authoritative; không đồng nghĩa mọi child/subagent.
- **Pending UI:** typed UI request đang chờ owner; khác tool-call progress message hay user prompt.

## Assumptions

- Li TUI và LiX host chạy cùng profile/host filesystem và LiX đã được pair; Android kết nối vào LiX host đang sở hữu TUI session, không phải host khác.
- Li TUI process còn sống trong lúc lời gọi `ask_user` chờ. LiX không khôi phục tool call sau khi TUI process đã chết.
- Chỉ persisted TUI session có owner bridge discovery mới được route remote. Session chưa persist tiếp tục local-only.
- Kênh LiX đã authenticated/encrypted và UI gateway theo session là transport duy nhất. Android không nối trực tiếp vào Pi TUI.
- Remote form result được đưa lại qua cùng `AskPickComponent` result contract; không ghi raw draft/answer vào file ngoài transcript/tool result bình thường.
- `ask_user` chỉ có một execution active per session; nếu model gửi nhiều call thì serialized, không tạo nhiều form chồng lấn không xác định.

## Owner Decisions

Owner chốt các quyết định sau ngày 2026-12-23.

1. **Submit toàn form:** mỗi client giữ draft riêng; một client phải điền và submit đủ cả batch. First complete valid submission wins; draft chưa submit không sync giữa Android/TUI.
2. **Text notes:** giữ note từng câu + note chung. Dán/chèn ảnh trong note ngoài MVP.
3. **Session scope:** primary Li TUI + interactive EP WezTerm pane; không gồm generic child/RPC/ProDesk.

## Open Questions

Không còn owner-level open question. T0 phải xác minh ba chi tiết kỹ thuật trước khi khóa implementation contract:

1. `ExtensionUIContext.custom()` cần optional typed remote descriptor và callback local nào để remote result vào `AskPickComponent.resolveFromRemote()` mà không gọi `done()` lần hai.
2. Owner bridge v2 sẽ thêm capability handshake và event envelope nào để host cũ không nhận payload chưa hỗ trợ.
3. LiX `ui.respond` authorization phải kiểm tra `sessionKey`/client quyền nào trước khi route về TUI owner, không chỉ dựa request ID.

T0 chỉ được kết thúc khi các điểm này có schema, source anchor và test cụ thể. Đây là technical validation, không đòi thêm product decision từ owner.

## Approach

- **Chọn:** typed opt-in remote descriptor trên `ExtensionUIContext.custom()` cho questionnaire `ask_user`. `pi-ask` vẫn tạo và render local `AskPickComponent`.
- Descriptor mang JSON request và hai callback chỉ tồn tại trong process: `onRemoteResult(result)` và `onRemoteActivity()`.
- `onRemoteResult(result)` trả boolean đồng bộ. `true` nghĩa component one-shot gate đã nhận result; `false` nghĩa local/Telegram/timeout đã thắng.
- Core chỉ serialize request payload. Nó không serialize component factory hoặc callback.
- Remote result đi qua callback local, callback gọi `AskPickComponent.resolveFromRemote()`.

Một shape API draft là `remoteQuestionnaire: { kind: "ask_user_question", schemaVersion: 1, payload, onRemoteResult, onRemoteActivity }`. `payload` là strict JSON. Hai callback không đi qua owner bridge.
- **Li TUI:** `interactive-mode.ts` giữ pending UI registry theo request ID; local `done()` và remote response gọi cùng one-shot completion path. Owner bridge chỉ publish khi compatible LiX host subscribe; otherwise local-only.
- **Owner bridge:** protocol v2 nhận additive typed UI capability, request snapshot/event, response, dismiss và activity signal. Capability `ask_user_question.v1` độc lập với `LI_TUI_PROMPT_INJECT`; không bật prompt-injection flag để hỗ trợ answer UI. Client cũ hoặc bridge cũ thiếu capability thì remote UI không bật. `owner.prompt` giữ nguyên contract.
- **Completion seam:** `interactive-mode.ts` sở hữu một pending record cho mỗi request và đưa local result/remote result vào cùng one-shot gate. Pi ask component được đánh dấu resolved trước khi custom dialog đóng, nên Telegram, TUI và LiX không thể tạo hai tool result.
- **LiX routing:** `UiRouter` lưu `UiRequest`, canonical session và source route. Worker-owned response tiếp tục về worker manager; TUI-owned response/cancel về đúng owner bridge, không bao giờ gọi `workerManager.respondExtensionUI()`.
- **LiX Desktop:** source-aware `UiRouter` gửi TUI request qua `RemoteHostPort`/Electron IPC vào existing `ExtensionUIHost`; `ipc:extension.respondUI`/`cancelUI` route ngược vào `UiRouter` khi `source=tui-owner`, còn worker-owned IPC giữ workerManager path. Desktop panel không giả lập prompt/worker.
- **Pending limit:** register `ask_user` theo executionMode sequential; mỗi session chỉ có tối đa một batch active. Câu hỏi thứ hai chờ theo tool scheduler, không ghi đè batch đầu.
- **LiX host:** `tui-bridge-client` chuyển typed TUI request thành `UiRouter` pending entry có source riêng `tui-owner`. Gateway kiểm quyền theo session hiện tại rồi phát cho desktop renderer và các remote clients tương thích.
- **Clients:** reuse desktop `QuestionnaireDialog`, Web `ExtensionDialogs` và Android `QuestionCard`; mở rộng result schema cho text notes. Mỗi platform giữ layout native với cùng semantics.
- **Fallback:** no compatible bridge/host => TUI hiện form như cũ. Không prompt injection, không clipboard/file polling, không sidecar network server.

## User flow

1. Agent gọi `ask_user` trong persisted primary Li TUI hoặc eligible EP pane. TUI mở form local như hiện tại và tạo request ID riêng cho lần hỏi.
2. Nếu LiX host đã subscribe capability, TUI phát typed request ngay. Không đợi delay Telegram. Nếu không có host tương thích, TUI chỉ chạy local.
3. LiX host ghép request với canonical `sessionKey`. Client đang xem session hiện form; Android nền nhận notification chung nếu kết nối còn hoạt động. Inbox mở session sẽ nhận pending snapshot.
4. Mỗi surface giữ draft riêng. Owner điền toàn bộ câu trên một surface. Text note từng câu và note chung đi cùng submit; ảnh trong note không gửi.
5. Submit thắng race sẽ resolve lời gọi `ask_user` gốc. TUI đóng form local; LiX đóng form còn lại. Agent nhận một tool result rồi chạy tiếp.
6. Nếu owner defer, Android back, notification bị swipe, hoặc mạng rớt, request vẫn chờ trong TUI. TUI timeout/cancel/session rotate sẽ kết thúc request và dismiss mọi remote card.

## Diagram

```mermaid
sequenceDiagram
    participant A as Agent
    participant X as pi-ask
    participant T as Li TUI owner
    participant B as Owner Bridge
    participant L as LiX host/UiRouter
    participant D as LiX Desktop renderer
    participant M as LiX Web/Android
    A->>X: ask_user(questions)
    X->>T: local form + typed remote descriptor
    T->>B: owner_event(extension_ui_request, binding)
    B->>L: route typed TUI request, source=tui-owner
    L->>D: IPC extension-ui-request
    L->>M: ui.request(sessionKey, requestId)
    Note over T,M: Mỗi surface giữ draft riêng
    D->>L: extension.respondUI(full form)
    M->>L: ui.respond(full form + notes)
    L->>B: owner.ui.respond(requestId, submissionId, typed result, binding)
    B->>T: resolve original custom UI exactly once
    T->>X: AskPickComponent first-wins result
    X->>A: answers + notes + overallNote
    L-->>D: IPC ui.dismiss
    L-->>M: ui.dismiss
```

## Wire contract

TUI owner đăng ký typed `ask_user_question` request sau khi local component được tạo. Envelope gồm `ownerEpoch`, `seq`, `pathHash`, `sessionId`, `generation`, `requestId`, `kind`, `schemaVersion: 1` và `questions`.

`remoteQuestionnaire` trong `custom()` có năm field: `kind`, `schemaVersion`, `payload`, `onRemoteResult` và `onRemoteActivity`. `payload` là JSON; hai callback local chỉ chạy trong TUI process. API không thay chữ ký cũ của `custom()` và caller không truyền descriptor thì behavior không đổi.

Mỗi câu giữ `question`, `header`, `multiSelect` và options theo thứ tự gốc. Mỗi option chỉ có `label` và optional `description`. Request không mang component factory, local path, answer draft, note draft hay image bytes.

`UiRequest.id` giữ nguyên TUI `requestId`; không mint ID thứ hai. LiX internal pending record gắn source `tui-owner`; V1 client request thêm `schemaVersion: 1`, canonical `sessionKey`, `method: "custom"`, `kind: "ask_user_question"`. Client chỉ nhận `sessionKey`/`requestId`, không nhận owner-bridge token, lease ID hoặc raw binding.

Owner bridge giữ line limit hiện tại 1 MiB. Typed request validator giữ tối đa 10 câu và 10 options mỗi câu.

Mỗi question, option label/description, answer hoặc note tối đa 64 KiB UTF-8. Questionnaire request/result body tối đa 384 KiB UTF-8 đã serialize; mỗi complete JSON frame (envelope + binding + body sau escaping) tối đa 512 KiB, dưới bridge line limit 1 MiB. Request vượt cap giữ TUI local-only; result vượt cap không gửi, giữ draft và báo rút gọn note hoặc submit trên TUI.

Activity không mang text. Client debounce một pulse mỗi 5 giây; owner bridge cũng giới hạn một pulse mỗi 5 giây cho từng request. Owner bridge giới hạn response/cancel tổng cộng 10 frame mỗi 10 giây mỗi connection.

### Identity and authorization

- TUI-to-host binding nội bộ là `{ownerEpoch, pathHash, sessionId, leaseId, generation, requestId}`. `pathHash` liên kết discovery ad với đúng transcript identity. Lease ID chỉ ở TUI↔host bridge, không bao giờ gửi cho remote client. TUI tạo random UUID `requestId`, không recycle trong owner epoch; LiX giữ nguyên làm `UiRequest.id` và route key là `(sessionKey, source, requestId)`.
- **sessionKey privacy (quyết định ghi rõ, không cam kết suông):** `sessionKey` hiện tại của LiX là normalized session file path (`session-hub.ts` dùng `normalizeSessionFileKey`) và đã được gửi cho paired client đang authenticated từ trước tính năng này. TUI-v1 không thêm raw path field mới nào ngoài `sessionKey` sẵn có, và không được suy ra rằng client không thấy path. Câu hỏi/options/đáp án/notes vẫn tuyệt đối không đi qua summary/notification/log. Opaque client-facing session alias là hardening ngoài MVP; nếu owner muốn mức đó thì mở spec riêng, không âm thầm hứa trong spec này.
- LiX TUI-v1 client RPC giữ field tương thích hiện hữu: `ui.respond` dùng `id` (schema strict hiện tại, `id` chính là TUI `requestId`), `ui.cancel` dùng `{id}`; TUI-v1 thêm bắt buộc `sessionKey` + `submissionId` cho respond/cancel, activity thêm `sessionKey`, không có text/draft. Host map `id -> requestId` nội bộ sau khi authorize; không đổi tên field client-facing. Host xác thực paired peer/operator rồi authorize `sessionKey` trước request lookup/forward. Client không gửi hoặc quyết định `ownerEpoch`, `pathHash`, `sessionId`, `leaseId` hay `generation`. Fixture exact JSON cho respond/cancel/activity nằm ở T0, gồm cả payload bị reject khi thiếu/sai `sessionKey`.
- Sau auth, host lấy session row và pending source record canonical từ `SessionHub`/`UiRouter`, rồi kiểm `sessionKey`, `requestId`, source `tui-owner`, `ownerEpoch`, `pathHash`, `sessionId`, `leaseId` và `generation` khớp binding đang sống.
- Với legacy worker-owned RPC thiếu `sessionKey`, host chỉ được read-only resolve request ID → canonical session metadata sau operator auth, authorize session + kiểm caller đang subscribe, rồi re-lookup cùng id/source trước commit. Response body không được forward/đọc để route trước auth; legacy id-only request không bao giờ fallback sang TUI-owned.
- Host chuyển owner-bridge `owner.ui.respond` cùng binding authority `{ownerEpoch, pathHash, sessionId, leaseId, generation, requestId}`; TUI xác thực lại tất cả field với pending record ngay tại commit point. `owner.ui.activity` dùng cùng binding fence, không mang draft/text.
- RPC `ui.cancel` là client-facing entrypoint. TUI-owner cancel được forward bằng `owner.ui.respond` với `result.cancelled: true`; không định nghĩa thêm `owner.ui.cancel`. Worker-owned route giữ semantics hiện tại.

### Owner bridge methods

- Existing `owner.subscribe` protocol-v2 handshake vẫn là bước đầu trên socket; `owner.ui.subscribe` là additive capability negotiation trên chính socket đó, không tạo connection thứ hai. Request `{type:"owner.ui.subscribe", id, capability:"ask_user_question.v1"}`; response dùng existing `{type:"response", id, method, success, data|error}` envelope. Data trả `supported`, `schemaVersion`, `ownerEpoch`, `eventSeq`, `snapshotId`, optional single `pendingRequest` và `receiptCount`. Pending request body ≤384 KiB; response frame ≤512 KiB. TUI chỉ phát `extension_ui_request`/`extension_ui_dismiss` sau khi cùng connection đã negotiated capability; client cũ không thấy event type lạ.
- Snapshot request/receipt view + `eventSeq` được chốt atomically. Event trước cursor nằm trong snapshot; event sau cursor tới qua stream. `snapshotId` ghim owner epoch/cursor và immutable receipt list trong 60s. `owner.ui.receipts` lấy page `{snapshotId,cursor?,limit≤32}`; mỗi response chứa metadata-only receipt page, tối đa 64 KiB, `nextCursor?`. Không cắt receipt: hết TTL thì host subscribe snapshot mới. Event phát trong lúc page fetch vẫn có `seq>eventSeq` và được xử lý qua stream. TUI phát existing outer `{type:"owner_event", owner_epoch, seq, event}` với payload event type `extension_ui_request` hoặc `extension_ui_dismiss`; payload mang `pathHash`, `sessionId`, `leaseId`, `generation`, `requestId` và owner epoch. `leaseId` chỉ nằm trên authenticated owner bridge. `owner_epoch_changed` invalidate binding/cursor rồi buộc resubscribe.
- LiX trả lời qua `{type:"owner.ui.respond", id, requestId, submissionId, binding:{ownerEpoch,pathHash,sessionId,leaseId,generation}, result}`. Owner server kiểm current authenticated host, binding, request state và response fingerprint rồi trả existing `response` envelope. `data.status="accepted"` bao gồm exact `requestId`, `submissionId`, fingerprint và binding.
- `submissionId` do LiX tạo trước lần send đầu và giữ nguyên cùng payload qua mọi retry. Fingerprint là SHA-256 trên canonical JSON của validated result theo thuật toán khóa cứng sau (không để mỗi repo tự chọn): UTF-8; object keys sắp xếp tăng dần theo Unicode code point; không whitespace; string escape tối thiểu JSON (`"`, `\`, ký tự điều khiển dạng `\u00XX` chữ thường); array giữ nguyên thứ tự; field vắng khác `null` - validator reject `null` ở mọi field của result; number chỉ được là số nguyên (result hợp lệ không chứa số thực, gặp số thực thì `invalid_result`). Thuật toán được khóa bằng test vectors cross-language ở T0 (TypeScript và Kotlin cùng tính ra một hash trên cùng fixture, gồm Unicode ngoài BMP, escape và key order). Fingerprint chỉ tính sau khi validator đã chuẩn hóa (bỏ note rỗng, giữ `selectedLabels` theo option order). Cùng ID + cùng fingerprint trả cached ack; cùng ID + payload khác trả `submission_conflict`. Binding được kiểm trước dedupe lookup.
- TUI giữ tối đa 512 submission/terminal receipts trong 10 phút, kèm accounting giữ chỗ (reservation) để commit không bao giờ hết slot giữa chừng: khi register một pending request, TUI giữ trước 1 slot terminal cho request đó (slot này không receipt nào khác chiếm được, kể cả reject/retry của request khác); trước khi xử lý một submission, TUI giữ tiếp 1 slot submission receipt cho lần submit đó. Request mới chỉ remote-eligible khi còn ít nhất 2 slot trống ngoài các slot đã giữ; hết chỗ thì local-only fail-closed, không evict receipt chưa hết hạn. Submission bị reject trước commit (`invalid_result`/`rate_limited`/`submission_conflict`) vẫn tiêu thụ slot submission đã giữ nhưng không bao giờ được chiếm slot terminal đã giữ của request đang mở. Test bắt buộc ở gần capacity: request mở khi còn đúng 1 slot trống ngoài reservation, reject liên tiếp, retry sửa draft, local winner, remote winner, hết TTL giải phóng slot.
- Submission receipt gồm `requestId`, `submissionId`, fingerprint, ack outcome và full internal binding. Terminal receipt gồm `requestId`, binding, outcome, `winningSubmissionId` (bắt buộc đối với outcome `accepted`/`cancelled` từ remote; vắng đối với winner local/Telegram), `fingerprint` (bắt buộc khi có `winningSubmissionId`, vắng khi không có) và `expiresAt`. Hai schema này là fixture riêng ở T0; receipt page chỉ mang metadata, không mang result/note body.
- `onRemoteResult()` gọi `resolveFromRemote()` đồng bộ; callback `true` chốt one-shot result. TUI ghi terminal receipt trước khi gửi ack/event; `interactive-mode` không tự phát remote dismiss từ callback `done()` trước receipt. Ack `accepted` chỉ phát sau callback `true`; submission khác sau commit trả `already_answered` và không gọi callback lần hai.
- `extension_ui_dismiss` mang `{requestId,binding,outcome,receipt?}`. `outcome` là `accepted`, `cancelled`, `answered_elsewhere`, `expired`, `generation_stale` hoặc `owner_closed`; remote `accepted/cancelled` receipt có winning `submissionId` + fingerprint, local/Telegram winner không có winning ID.
- Ack và terminal `extension_ui_dismiss` event có thể tới hai thứ tự, nhưng cả hai trỏ cùng receipt. Event mang `outcome` + binding + receipt; `accepted/cancelled` chỉ chứng minh submission của client nếu `winningSubmissionId` **và** fingerprint khớp. `answered_elsewhere`/expiry/owner-close là terminal nhưng không phải success của submission đó. Bare dismiss không chứng minh client thắng.
- Receipt store đầy khi entries chưa expiry thì request remote mới fail closed local-only; không evict receipt còn hạn. Transport mất sau send không phải reject hay success mà là client state `UNKNOWN`.
- LiX gửi `{type:"owner.ui.activity", id, requestId, binding:{ownerEpoch,pathHash,sessionId,leaseId,generation}}`; không gửi draft text. Explicit client RPC `ui.cancel` đi qua `owner.ui.respond` với `result.cancelled: true` và cancellation `submissionId`, cùng auth/binding fence. TUI bỏ signal sai session/generation. Client và server giới hạn activity một pulse mỗi 5 giây/request.
- **Client RPC `ui.activity` (khóa tại Wave 0/T3, hiện chưa tồn tại trong `methods.ts`/`Methods.kt`):** method `ui.activity`, params strict `{id, sessionKey}` (`id` = `UiRequest.id`), result strict `{accepted: boolean}`, role `operator`. Host authorize `sessionKey` trước, resolve binding server-side, forward `owner.ui.activity` chỉ khi pending record là `tui-owner` và binding còn sống; `accepted:true` chỉ khi TUI xác nhận đã reset timer, ngược lại `false` (kể cả request worker-owned - activity với worker là no-op `false`, không lỗi). Client cũ không gọi method này thì activity đơn giản không được gửi, timeout gốc vẫn chạy. Fixture exact JSON cho `ui.activity` (hợp lệ, sai session, worker-owned) nằm ở T0; Lane C thêm method vào `packages/shared/remote/methods.ts` và xử lý trong `rpc.ts`, D3 mirror vào `Methods.kt`/`RemoteApi.kt` từ fixture đó để `FixtureRoundTripTest` không lệch (fixture messages phải có entry `ui.activity` khớp table).
- **Desktop IPC ack shape (khóa tại Wave 0/T3):** `ipc:extension.respondUI` và `ipc:extension.cancelUI` trả `{ok: true, accepted: boolean, status?, retryAfterMs?}` khi đã tới UiRouter/owner; `ok:false` chỉ cho lỗi IPC/transport nội bộ. `accepted:true` chỉ khi owner ack `accepted` (hoặc cached ack khớp); các status reject (`invalid_result`, `rate_limited`, `submission_conflict`, ...) map nguyên trạng về renderer. Renderer **không** được `clearAfterRespond()` ngay khi gọi IPC (hành vi hiện tại trong `extension-ui-host.tsx`): form chuyển `SUBMITTING`, chỉ đóng khi `accepted` hoặc terminal dismiss; IPC timeout/treo thì vào `UNKNOWN` như client remote. Quyền gửi activity từ Desktop đi qua channel mới `ipc:extension.activityUI` cùng ack shape rút gọn `{ok, accepted}`.
- Owner bridge revalidates live `session.getOwnerStatus()` (không cache): cùng session object, generation, `sessionId`, `isOwner=true`, `leaseId`, `ownerEpoch` và `pathHash` trước response/cancel callback và trước activity timer reset. Pending-record binding match thôi chưa đủ. Lease change/ownership loss trả `generation_stale`/`not_owner`; không resolve, reset timeout hay dismiss thành success.
- `owner.ui.receipts` pages chứa submission/terminal receipts metadata `{requestId,binding,outcome,expiresAt}`; submission receipt còn có `submissionId` + `fingerprint` (không kèm result body). Host phải đọc đủ pages cho snapshot trước khi tuyên bố receipt không tồn tại.
- Ack phân biệt `accepted`, `already_answered`, `expired`, `generation_stale`, `not_owner`, `invalid_result`, `submission_conflict`, `rate_limited`, `unauthorized` và `unsupported`. `not_owner` là wire status riêng (live fence thấy mất ownership/lease khác với stale generation/request): client xử lý như terminal dismiss không-thành-công - đóng surface, giữ draft tại chỗ không submit lại, không retry cùng submission, hiện trạng thái session đã đổi chủ; không resolve TUI. Transport failure sau khi send tạo `UNKNOWN` ở LiX, không phải wire ack. T0 fixture khóa exact JSON field names, TTL 10 phút, capacity 512, same-ID replay/conflict và snapshot receipts.
- LiX client RPC giữ field `accepted: boolean` để tương thích; TUI-owned request thêm `status` và optional `retryAfterMs`. `accepted: true` chỉ khi owner xác nhận callback đã nhận result. Worker-owned route giữ contract hiện tại.
- Bridge cũ trả unsupported/unknown method. LiX host đánh dấu route unsupported và giữ local-only. Không bump protocol major.

### Response

LiX client RPC (`ui.respond`, tương thích schema hiện hữu) gửi `{id, sessionKey, submissionId, result}`, trong đó `id` là TUI `requestId`. Host authorize rồi map `id -> requestId` và forward đúng một envelope duy nhất `{type: "owner.ui.respond", id, requestId, submissionId, binding: {ownerEpoch, pathHash, sessionId, leaseId, generation}, result}` sau khi tự resolve binding authority; không dùng dạng field phẳng ở bất kỳ đoạn nào khác của spec. `ui.cancel` gửi `{id, sessionKey, submissionId}` và đi qua cùng envelope với `result.cancelled: true`. Với submission bình thường, `answers[]` có đúng một row cho mỗi `questionIndex`; cancellation có `cancelled: true`, `answers: []`, không notes và không `overallNote`.

Single-select dùng `{questionIndex, kind: "option", value: allowedLabel}` hoặc `{questionIndex, kind: "custom", text: nonBlankText}`. Multi-select dùng `{questionIndex, kind: "multi", selectedLabels: string[], customText?: string}`; `selectedLabels` phải theo thứ tự option gốc. `notes` là map theo source question text; `overallNote` là text optional.

**Duplicate question text (giới hạn kế thừa, xử lý fail-closed):** result contract hiện hữu của `AskPickComponent.buildResult()` key answers/notes theo `q.question`, nên hai câu trùng text sẽ ghi đè nhau ngay cả trên TUI local. Remote không được hứa parity cho batch này: nếu batch có hai câu cùng `question` text, TUI đăng ký request ở trạng thái local-only (không phát remote descriptor), giữ nguyên hành vi local hiện hữu và ghi limitation này trong log nội bộ; không đổi result contract hiện hữu trong MVP. T0/T2 phải có test roundtrip hai câu trùng text khẳng định remote không bật và local behavior không đổi.

TUI adapter convert từng answer row sang result shape hiện có: multi-select giữ selected labels theo option order gốc rồi nối custom text cuối, giống `AskPickComponent.getAnswerText()`/`buildResult()`. Câu multi hợp lệ nếu có ít nhất một selected label hoặc custom text không trắng. Câu single không cho đồng thời option value và custom text.

Validator từ chối row thiếu/trùng, index ngoài range, label lạ, kind không khớp câu, answer rỗng và unknown field. Note rỗng được bỏ; note khác rỗng giữ nguyên nội dung. `overallNote` theo cùng quy tắc. Remote result không mang `imageAttachments`.

TUI owner kiểm schema, questions gốc, request ID, canonical session, owner epoch/generation và request state tại commit point. Unknown field/kind hoặc stale binding fail closed. First valid complete result gọi `AskPickComponent.resolveFromRemote()` một lần. Answer sau nhận `already_answered`, `expired` hoặc `generation_stale`; không tạo prompt/turn mới.

LiX `UiRouter` giữ state `OPEN`, `SUBMITTING`, `UNKNOWN` và `RESOLVED` cho mỗi request. Mỗi lần người dùng submit một snapshot payload, client tạo một `submissionId`; payload của ID đó bất biến. Matching ack/terminal receipt chốt request; client chỉ được show submission của mình accepted khi ID + fingerprint khớp.

Lỗi xác định trước send trả state về `OPEN` và giữ draft. `invalid_result` và `rate_limited` là reject chắc chắn trước commit; form còn editable. Nếu người dùng bấm Retry mà không đổi payload, giữ cùng ID/payload (rate limit chờ `retryAfterMs`); nếu sửa draft, lần submit kế tạo ID mới. Mất kết nối sau send giữ `UNKNOWN`; không edit, không dismiss và không tự tạo ID mới. `submission_conflict` cũng vào `UNKNOWN` để lấy receipt. Khi reconnect, matching receipt quyết định outcome; nếu request còn pending và client còn exact ID/payload, retry cùng cặp. Nếu ID/payload đã mất sau host/client restart, không tự đoán/retry: chỉ được tạo full submission mới sau khi đủ cả ba điều kiện (barrier chống in-flight cũ) - (1) connection cũ đã bị retire: host đóng subscription/socket cũ và TUI đánh dấu connection đó retired, mọi operation xử lý trên connection đã retired đều fail tại commit point (kiểm identity của connection đang xử lý, không chỉ binding); (2) host lấy atomic pending+receipt snapshot mới trên connection mới với `eventSeq` sau barrier; (3) snapshot khẳng định request còn pending và không có terminal receipt cho submission cũ. Thiếu một điều kiện thì giữ `UNKNOWN`, không cho gửi mới. Test bắt buộc: pause một submission trước commit bằng test gate, ngắt socket, reconnect + snapshot, thả gate - operation cũ phải bị reject tại commit và không resolve TUI; chỉ sau đó submission mới mới hợp lệ. `ownerEpoch` đổi cũng qua cùng barrier bằng resubscribe. `unauthorized` đóng remote surface nhưng không cancel TUI; `expired`/`generation_stale`/`already_answered` là terminal dismiss.

Nếu local TUI/Telegram thắng khi LiX đang `SUBMITTING`, owner trả `already_answered`. LiX dismiss form và không retry bằng submission ID mới.

### Cancellation and activity

- Nút `Hủy câu hỏi` là đường cancel remote duy nhất. Nếu draft có nội dung, lần bấm đầu mở confirm; confirm mới gửi `cancelled: true`. Form rỗng có thể huỷ ngay.
- Android System Back khi IME mở chỉ đóng IME. Khi IME đóng, Back defer form, giữ draft và hiện affordance `Mở lại`. Desktop modal Escape/X/backdrop defer; Web inline Escape defer và outside-click không tự đóng. Không dismissal nào cancel hoặc làm mất draft.
- `Mở lại` trong session đang mở xoá defer đúng request ID. Tapping Inbox/session row mở đúng session, xoá defer flag và hiện pending form. Notification swipe chỉ clear notification.
- TUI giữ inactivity timeout 30 phút. Chọn option, nhập text hoặc sửa note từ xa gửi activity signal chỉ chứa request ID, debounce tối đa một lần mỗi 5 giây. Không gửi draft text. Callback local reset timer của component.
- Nếu activity route lỗi, timeout gốc vẫn có hiệu lực. Local completion, remote completion, cancellation, timeout và session invalidation xoá pending request, phát dismiss tối đa một lần.

## Bỏ qua

- Không thay transcript writer, session manager hoặc MCP lifecycle.
- Không thay worker-owned questionnaire route ngoài việc mở rộng result type để giữ notes.
- Không gửi remote answer qua `owner.prompt`, không sync per-question drafts và không thêm FCM.

## Lifecycle / State Machine

Mỗi `requestId` trong một TUI process đi qua các state sau:

- `OPEN_LOCAL_ONLY`: form hiển thị ở TUI, không có owner bridge UI capability tương thích.
- `OPEN_LOCAL_AND_REMOTE`: form hiển thị ở TUI và LiX UiRouter giữ typed request.
- `RESOLVED_LOCAL` hoặc `RESOLVED_REMOTE`: một complete submission thắng và TUI tool continuation nhận result.
- `CANCELLED`, `TIMED_OUT`, `SESSION_INVALIDATED`, `OWNER_CLOSED`: form không còn trả lời được; remote surfaces nhận dismiss và TUI promise settle đúng một lần.

Trong lúc TUI còn `OPEN_LOCAL_AND_REMOTE`, LiX `UiRouter` có state riêng `OPEN → SUBMITTING → RESOLVED`, hoặc `UNKNOWN` khi send đã xảy ra nhưng chưa có proof. `UNKNOWN` không làm TUI resolve/dismiss; chỉ matching ack hoặc terminal receipt mới chốt. `invalid_result`/`rate_limited` trả `OPEN` và cho sửa; retry không đổi payload dùng lại ID, sửa payload dùng ID mới. `submission_conflict` giữ `UNKNOWN` để reconcile.

Không khôi phục state từ transcript text. Khi LiX host reconnect, pending snapshot + receipts đến từ owner bridge còn sống. Khi TUI process thoát, request trong memory hết hiệu lực và answer cũ bị từ chối.

## UX Baseline

- Keyboard: Desktop/Web focus order follows câu hỏi, lựa chọn, note, submit. Enter kích hoạt control đang focus. Android theo Compose focus/back behavior.
- Focus: focus bàn phím nhìn thấy rõ; lựa chọn có radio/checkbox semantics; note có label. Lỗi được announce mà không xoá draft.
- Accessibility: control expose name, role, selected/disabled state; TalkBack announces option label and checked state. Android touch target tối thiểu 48dp.
- Viewport: Android 320dp width dùng một cột, scroll form hiện tại và không cắt controls/submit. Web không tràn ngang từ 320 đến 1440 CSS px.
- States: pending, submitting, unknown acknowledgement, validation error, answered elsewhere, timeout, disconnected và deferred khác nhau, có đường recovery.
- Khi đang `SUBMITTING`, disable duplicate submit/cancel và giữ nguyên form tới definitive owner ack. Khi transport rơi vào `UNKNOWN`, freeze payload/draft, không cho tạo submission ID mới; show reconcile/retry cùng ID+payload. Escape/Back/outside-click không dismiss khi submit/unknown đang chờ.
- Khi form `OPEN` bị defer bằng Escape/Back/`Để sau`, giữ draft và trả keyboard focus về opener; nếu opener đã unmount, focus row `Mở lại` trong session. Outside-click không cướp focus khỏi target vừa click. Cancel chỉ nút `Hủy câu hỏi` có confirm khi draft khác rỗng.
- Direction/evidence: đây là LiX Operate utility; giữ neutral light/dark surfaces và Android Compose token `Pi.c` theo `D:\pcloud\workspace\knowledge\project-profiles\lix.md`. Đây là project-specific exception với Owner UI Baseline white-first; không đổi global principle và không thêm palette.
- Selection/note: reuse `QuestionCard`, `Pi.t` và Web controls; selected state dùng control token hiện có + weight/marker và checked semantics, nhìn khác keyboard focus. Note field reuse input style, không bọc thêm card chrome.
- Platform behavior: Android Back đầu đóng IME; Back tiếp theo defer, không cancel. Desktop là modal `QuestionnaireDialog`: Escape/X/backdrop defer; outside-click không cướp focus khỏi click target. Web là inline `ExtensionDialogs` region, không modal/backdrop; Escape defer, outside-click không tự đóng. Chỉ nút `Hủy câu hỏi` mới cancel. Keyboard/IME không che submit.
- Copy and privacy: action gọi đúng tên; không phơi owner-bridge diagnostics. Notification chỉ báo cần input, không chứa câu hỏi/đáp án/note.

## UX Contract

### Question form

- **Surface brief:** mở rộng questionnaire LiX hiện có theo Quick/code-first route; không tạo app shell hay visual world mới. Flow là mở form chờ, trả lời toàn bộ trên một thiết bị, thêm note nếu cần, rồi submit một lần.
- **States:** pending request, current question/progress, all answered/review, submitting, validation error with draft retained, answered elsewhere, timeout, session invalidation, defer và explicit cancel.
- **Android:** reuse docked `QuestionCard`/step tabs; thêm action `Ghi chú` per question và note chung gần submit. Back đóng IME trước; Back khi IME đóng defer form và hiện `Mở lại`.
- **Desktop:** reuse `ExtensionUIHost` + modal `QuestionnaireDialog`/`ExtensionDialogShell`, semantic controls, notes cạnh câu hỏi + note chung gần submit. X/Escape/backdrop/`Để sau` defer; Escape trả focus về opener hoặc pending row `Mở lại`. TUI-owned request không link nhầm worker tool-call row; suspension giữ request/draft trong cùng session.
- **Web:** reuse inline `ExtensionDialogs` region, không modal/backdrop. Notes cạnh câu hỏi + note chung gần submit. Có `Để sau`/`Hủy câu hỏi`; Escape defer về row `Mở lại`; outside-click không dismiss và giữ focus trên target vừa click.
- Draft defer lưu trong client store theo request ID qua unmount/remount cùng process. `SUBMITTING`/`UNKNOWN` giữ payload bất biến cho tới ack/reconcile. App force-stop/restart có thể mất draft cục bộ; pending request vẫn còn và owner có thể nhập lại.
- Explicit `Hủy câu hỏi` cancel. Nếu draft có câu trả lời/note, yêu cầu confirm; form rỗng có thể hủy ngay.
- **View/State Matrix:**

| Surface/state | What the owner sees | Answer/dismiss behavior | Recovery |
|---|---|---|---|
| Li TUI local | Existing tabbed form | Full submit or explicit cancel | Existing local timeout |
| LiX Desktop foreground | Existing modal `QuestionnaireDialog` with notes | Full submit; Escape/X/backdrop/`Để sau` defer; confirmed cancel only | `Mở lại` restores same-process draft + focus |
| LiX Web foreground | Inline `ExtensionDialogs` region with notes | Full submit; Escape/`Để sau` defer; outside-click leaves form open; confirmed cancel only | Pending row restores same-process draft |
| Android foreground | Existing step `QuestionCard` with notes | Full submit, defer, or confirmed cancel | `Mở lại` restores same-process draft |
| Android background | One generic notification per request ID | Tap opens correct session; notification never submits | Gateway snapshot restores pending form |
| Android disconnected | No immediate alert | No implicit cancel | Manual reconnect catches up if TUI/LiX remain live |
| Deferred in open session | Compact pending row with `Mở lại` | Reopen clears defer for this request only | Restore per-client draft + focus |
| Submitting/unknown ack | Busy/awaiting confirmation state | Block duplicate submit, edit, cancel and dismissal; reconcile/retry same submission ID | Owner receipt resolves or marks answered/expired |
| Generic child/RPC/ProDesk | No remote UI in this scope | Existing behavior only | No remote catch-up |
- **Skills:** `flow`, `ui-design`, `mobile-responsive` cho Web, `pi-build-extension` cho Li core/extension và `li-perf` cho startup/import budget.
- **Visual Ref:** existing desktop `D:\pcloud\workspace\code\android\pi-app\pi-app\src\renderer\src\features\extension-ui\questionnaire-dialog.tsx` + `D:\pcloud\workspace\code\android\pi-app\pi-app\src\renderer\src\features\extension-ui\extension-dialog-shell.tsx`, Web `D:\pcloud\workspace\code\android\pi-app\pi-app\apps\web\src\workbench\ExtensionDialogs.tsx`, and Android `D:\pcloud\workspace\code\android\pi-app\pi-app\apps\mobile\androidApp\src\main\kotlin\dev\pi\remote\app\ui\session\QuestionCard.kt`. Preserve existing LiX Operate design system; no new concept artifact.
- **Reproduce:** launch LiX dev host and pair it with a persistent Li TUI owner session. Invoke `ask_user` with three typed questions, one multi-select and one note.
- **Verify:** test TUI local form, LiX Desktop/Web dialog and Android `QuestionCard`. Capture Android foreground, background notification/reopen and IME open/closed states.

## Risks / Trade-offs

- LiX worker-owned `ask_user` path differs from TUI-owned path. Source-aware UiRouter pending record is mandatory; routing TUI answer to `workerManager.respondExtensionUI()` would do nothing or hit a wrong session.
- First-submit-wins is whole-form only. It intentionally does not support answering Q1 on Android and Q2/Q3 on TUI without submitting twice; each surface has independent draft.
- Text notes get parity; image attachment is deferred. TUI local image paste remains unchanged, but an Android/Web answer cannot carry image bytes in MVP.
- Mobile background notifications are local notifications from an active remote connection, not push after process death. If connection is gone, pending catch-up happens when the app reconnects/opens; no guarantee of alert while offline.
- TUI owner bridge has one authenticated host client and strict bindings. New feature must be additive/capability-negotiated; old versions remain local-only, never “remote started” falsely.
- Current TUI owner bridge is security-sensitive and uses a strict JSONL protocol. Do not widen it to arbitrary `ctx.ui.custom` factories or raw prompts.
- EP panes are child TUI sessions, but generic children also set `PI_SUBAGENT_TAB_CHILD=1`. Include only manual-completion EP + WezTerm using authoritative env/binding; test negative generic/RPC.
- Local, LiX remote and Telegram can race. All must converge through the same component one-shot resolver and give truthful acknowledgements.
- Remote activity signal is control-only, debounced, no note/draft content. If it fails, the form still expires under the TUI's original timer.
- User-data/notification privacy: do not place question/options/notes in notification text or logs; only show full form inside authenticated session UI.

## Task List

### T0: Freeze typed contract and prove the completion seam

- **Files:** `packages/coding-agent/src/core/extensions/types.ts`, `packages/coding-agent/src/core/extensions/runner.ts`, `packages/coding-agent/src/modes/interactive/interactive-mode.ts`, `packages/coding-agent/src/modes/interactive/owner-bridge-server.ts`, new `packages/coding-agent/test/owner-bridge-ui.test.ts`, `packages/coding-agent/docs/extensions.md`, `packages/coding-agent/docs/owner-bridge-protocol.md`.
- **Work:** add an optional typed questionnaire descriptor and local `onRemoteResult`/`onRemoteActivity` callbacks to `custom()` options. Preserve existing calls. Verify `showExtensionCustom.close()` can serve as the local/remote one-shot completion boundary.
- **Acceptance:** descriptor is strict JSON and bounded. Unknown kinds remain local-only. A remote answer reaches the existing component resolver, not a new prompt. Pending UI count increments and decrements once. Capability negotiation keeps old clients safe.
- **Verify:** from Git Bash in `packages/coding-agent`, run `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/owner-bridge-v2.test.ts test/interactive-mode-extension-dialogs.test.ts test/owner-bridge-ui.test.ts`; race tests cover local-first, remote-first, close and timeout. Do not invoke the package `test` script or full Vitest directly.
- Measure Li startup before source changes with `PI_TIMING=1 li -p "reply ok" 3>&1 | grep -E "TOTAL|resources"` ×3. Record median, per-extension import wall time and `LI_EXT_SNAPSHOT` per `docs/perf-extensions.md`. Do not change loading strategy unless `pi-ask` exceeds the 100ms import budget.

### T1: Owner bridge protocol and TUI owner lifecycle

- **Files:** `owner-bridge-server.ts`, `interactive-mode.ts`, owner bridge protocol docs and focused tests.
- **Wire:** `owner.ui.subscribe` returns supported schema/version + active pending snapshot; TUI pushes `owner_event` payload kinds `extension_ui_request`/`extension_ui_dismiss`; `owner.ui.respond` and `owner.ui.activity` require authenticated current binding + request ID. LiX normalizes these to existing client `ui.request`/`ui.dismiss` events. Old bridge gets unsupported/unknown method and remains local-only.
- **Acceptance:** subscribe snapshot and live event sequence have no gap. At response/cancel commit and before activity, TUI checks same session object + live owner status (`isOwner`, `leaseId`, `ownerEpoch`, `pathHash`, generation), not only the pending record's cached binding.
- Local submit, remote submit, timeout, session rotation, lease loss and dismiss settle once. Remote activity resets the existing inactivity deadline only after the same live owner fence, without carrying content.
- `resetExtensionUI()` - kể cả đường `/reload` (`handleReloadCommand`) - phải đánh dấu terminal `session_invalidated` và phát `extension_ui_dismiss` cho mọi pending remote request gắn với dialog bị gỡ **trước khi** dispose component; không để remote card sống sót trỏ vào component đã dispose (session/generation có thể không đổi qua reload).
- **Verify:** subscribe gap, disconnect/reconnect, stale request after session rotation, lease/owner revocation with stale pending record, duplicate, malformed/oversized result, timeout and no-subscriber cases. Test same-ID/same-fingerprint cached ack, same-ID/different-fingerprint conflict, event-before-ack, lost ack after commit, local/Telegram winner, host restart during submit with and without client-held ID/payload, `rate_limited` unchanged retry vs edited draft/new ID, 10-minute expiry and 512-receipt full-cap behavior including terminal-slot reservation (request reserve slot terminal + submission reserve slot riêng; reject/retry không chiếm slot terminal của request đang mở; hết chỗ thì local-only, không evict). Snapshot test: pending payload gần 384 KiB + 512 receipts, fetch đủ 16 pages (≤32 receipts/page, ≤64 KiB/frame), Unicode/JSON escaping và event phát khi đang paginate; resubscribe nếu snapshot TTL hết. Test field/body/frame dưới/đúng/vượt cap; giữ 1 MiB bridge-line guard.

### T2: `pi-ask` typed opt-in and result parity

- **Files:** `D:\pcloud\workspace\code\python\app_presets\pi\extensions\pi-ask\{index.ts,component.ts,schema.ts,remote-answer.ts,README.md,tsconfig.check.json}`, `D:\pcloud\workspace\code\python\app_presets\pi\extensions\subagent-tab\{child.ts,manual-completion.ts}`, new `D:\pcloud\workspace\code\python\app_presets\pi\extensions\shared\execution-parent-ui-proof.ts`, `component.test.ts`, `remote-answer.test.ts`, new `remote-ui.test.ts` and proof tests.
- **Work:** primary TUI eligible with live `ctx.hasUI` + owner bridge. EP route reads `getManualCompletionUiProof()` from the process-local provider; `subagent-tab/child.ts` publishes proof only after `claimExecutionParentOwner()` succeeds, binding same process/session/pane and `hostKind=wezterm`. Getter returns no proof after claim/owner binding is no longer current. It never trusts inherited env markers alone; missing proof means local-only. Remote result adapter calls `resolveFromRemote()` and preserves existing tool result.
- Giữ nguyên gate Telegram follow-up hiện tại cho child sessions. Pi-ask and subagent-tab share only this narrow in-process proof; no token/proof leaves the TUI process or enters LiX. Primary + valid manual EP only.
- **Acceptance:** no bridge/compatible host/proof means unchanged local behavior. Generic child with inherited markers, RPC, non-Li Pi and `subagent-tab` claim failure remain local-only. Remote text notes reach normal tool result; duplicate answer is rejected.
- Khai báo tool `executionMode: "sequential"` để một session TUI không mở nhiều questionnaire chồng lấn.
- **Verify:** run full `pi-ask` suite + TypeScript check. From Python repo root also run `node --experimental-strip-types --test app_presets/pi/extensions/subagent-tab/execution-parent-ui-proof.test.ts`. Tests cover inherited env but claim rejected, mismatched session/token/pane, valid WezTerm claim, local/Telegram/LiX/timeout race and notes roundtrip.

### T3: LiX host bridge and source-aware UI routing

- **Files (Lane C sở hữu - host + TS shared schema là nguồn sự thật duy nhất):** `src/main/remote/tui-bridge-client.ts`, new `src/main/remote/tui-ui-subscriptions.ts`, new `src/main/remote/__tests__/tui-ui-subscriptions.test.ts`, `src/main/remote/ui-router.ts`, new `src/main/remote/__tests__/ui-router.test.ts`, `session-hub.ts`, `session-file-watcher.ts`, `gateway.ts`, `rpc.ts`, `connection.ts`, `host-port.ts`, `remote-host-electron.ts`, `remote-gateway-service.ts`, `src/main/ipc/handlers/extension-ui.ts`, `src/main/worker-manager-pool.ts`, `packages/shared/remote/{methods.ts,ui.ts,timeline.ts}`, `packages/shared/ipc-channels.ts`, `src/preload/index.ts`, `src/worker/questionnaire-types.ts`, `src/worker/questionnaire-tool-decorator.ts`, `src/worker/questionnaire-tool-decorator.test.ts` and relevant existing tests. Lane C **không** sở hữu bất kỳ file Kotlin/Android nào và không sở hữu renderer file; desktop IPC handler phía main thuộc Lane C, phía renderer thuộc D1 theo payload đã khóa ở Wave 0, notification Android thuộc D3.
- **Work:** start `TuiOwnerSubscriptionManager` cùng LiX gateway. Gateway start và lần đầu `session.watchList` chạy một snapshot reconcile: liệt kê owner-bridge ads live rồi map path hash sang session rows thuộc allowlisted projects. Trước khi tin ad, reuse `BridgeClient` probe/auth/status check hiện có để verify process identity, token ownership, `pathHash`, `sessionId` và generation; discovery metadata đơn lẻ không cấp authority.
- `SessionFileWatcher.onBridgeDiscoveryChange` thêm subscription khi ad mới xuất hiện và dọn khi ad biến mất. `session.open` gọi `ensureSubscribed` làm fallback. Initial reconcile bắt TUI đã chạy trước LiX host.
- TUI mới xuất hiện sau khi host chạy được phát hiện bởi discovery poll hiện có, chu kỳ 3 giây (`session-file-watcher.ts`). Extend poll result bằng `onBridgeDiscoverySweep(livePathHashes)` mỗi full tick để manager thấy ad ổn định khi socket rớt; không thêm timer.
- Khi socket disconnect hoặc `ownerEpoch` đổi, manager invalidate binding/cursor cũ, đánh dấu route retryable và **không** cho rằng `BridgeClient` tự reconnect. Mỗi existing sweep gọi `ensureVerified` + capability handshake cho ad còn sống nhưng chưa subscribed; snapshot phải tới trước khi nhận live events.
- Retry piggyback trên cùng 3 giây discovery tick với per-`pathHash` backoff 3s, 6s, 12s, 30s rồi tối đa mỗi 60s cho tới khi ad biến mất/gateway đóng. Bound latency 5 giây ở mục Performance chỉ áp cho first successful discovery khi probe slot trống ngay (≤4 concurrent, chưa từng lỗi/backoff, LAN ổn định); đường reconnect/backoff đo và báo cáo riêng theo p50/p95, không dùng bound 5 giây làm gate cho đường này. Tối đa một probe per owner per backoff slot, 4 concurrent toàn host. Healthy socket không bị probe; không có per-session timer/loop mới. Probe lỗi vẫn local-only; successful reconnect dùng snapshot/receipts. Ad biến mất thì dispose subscription, pending LiX route và UI card.
- `TuiOwnerSubscriptionManager` reuse process-shared `BridgeClient`/connection registry theo `pathHash`; không tạo socket thứ hai vì owner bridge chỉ nhận một authenticated client. Giới hạn 64 live owners và 4 probe/handshake song song. Không quét transcript lịch sử. Không thêm timer.
- Capability độc lập với `LI_TUI_PROMPT_INJECT`; không mở prompt/abort injection.
- Desktop local path cũng qua source-aware `UiRouter`: `RemoteHostPort` gửi typed request/dismiss qua `ipc:extension-ui-request`/`ipc:extension-ui-dismiss`; `ipc:extension.respondUI`/`cancelUI` route về UiRouter khi source `tui-owner`, workerManager chỉ cho worker source. Renderer form không bind nhầm worker/tool-call row; `ExtensionUIHost` giữ suspended TUI request và hiện pending `Mở lại` row trong đúng session.
- Lane C sở hữu `packages/shared/ipc-channels.ts` và `src/preload/index.ts` (thêm channel `ipc:extension.activityUI` khi cần) cùng handler phía main; D1 sở hữu `src/renderer/src/lib/ipc-client.ts` phía renderer. Không lane client nào tự thêm channel ngoài ownership này.
- **Mount point Desktop `Mở lại`:** pending row của TUI-owned request render trong session pane tại `ComposerDock` (cạnh `HelpBar`/`Composer` trong `src/renderer/src/app/app.tsx`), bằng component `TuiPendingAskRow` export từ `src/renderer/src/features/extension-ui/`, chỉ hiện khi `historySessionFile` của pane khớp `sessionKey` của request. `ExtensionUIHost` ở root chỉ render modal khi có active request; row nằm trong pane-session nên đúng session kể cả khi modal đã defer. D1 sở hữu `app.tsx` cho mount point này.
- **Store separation:** `extension-ui-store.ts` giữ suspended TUI request trong state riêng keyed theo `sessionKey` + `requestId`, tách khỏi cơ chế worker (`timelineItemId`, `pruneStaleSuspension()`, `resetForSessionContext()`): các hàm worker đó không được xóa/hủy TUI suspended state thiếu `timelineItemId` hay khi đổi session context. TUI suspended chỉ bị xóa bởi terminal dismiss khớp `sessionKey`+`requestId` hoặc chính owner bấm hủy có confirm.
- Remote compatibility dùng `host.hello.caps.uiKinds`: client V1 khai báo `ask_user_question.v1`; host giữ caps theo connection. TUI request có `schemaVersion:1`, chỉ broadcast/pending snapshot/needsInput notification cho client V1; client cũ không nhận UI card/notification từ TUI. Legacy worker `ask_user_question`/response contract giữ nguyên.
- RPC `ui.respond`/`ui.cancel` thêm `sessionKey`/`submissionId` optional về schema để client cũ worker route còn hợp lệ; source `tui-owner` bắt buộc đủ field. TUI route authorize canonical `sessionKey` trước request lookup. Legacy worker route: sau authenticated operator role, chỉ đọc route index để lấy canonical `sessionKey`, authorize và xác minh caller đang subscribe session, sau đó re-lookup cùng source/id trước commit; không đọc/forward response payload trước auth, không route id-only sang TUI.
- **Worker parity conversion (khóa ở T0 bằng fixture riêng, test tới tool result):** TUI-v1 dùng shape `selectedLabels`/`customText`; legacy worker dùng shape hiện hữu (`answer` string cho single, `selected` labels cho multi, `src/worker/questionnaire-types.ts`). Adapter theo `source` trong UiRouter/worker decorator giữ wire legacy cho worker route nhưng mở rộng additive: worker result được phép mang `notes` **và** `overallNote`, multi được ghép custom text cuối (hiện decorator chỉ đọc `selected` và luôn trả `notes: {}` - phải sửa trong T3/T4). Bổ sung `overallNote?: string` vào `src/worker/questionnaire-types.ts` và truyền qua `toPiAskResult()` trong `questionnaire-tool-decorator.ts` để note chung không rơi mất trên worker-owned route (đối xứng `pi-ask/index.ts` đã hỗ trợ `overallNote`). Client mới (Web/Android/Desktop) với multi phải giữ cả selected labels lẫn custom text, không xóa selection khi nhập custom như behavior hiện tại. Test matrix old/new client x worker-bridge/TUI-owner chấm tới tool result cuối (labels theo option order + custom cuối + notes đủ), không chỉ payload UI.
- Compatibility matrix: old LiX host + any client → no TUI owner route, local form only, worker UI unchanged; new host + old TUI bridge + any client → `owner.ui.subscribe` unsupported, local form only; new host + V1 TUI bridge + legacy client missing `ask_user_question.v1` → no TUI card/notification, worker UI uses legacy contract; new host + V1 client + old TUI bridge → local-only TUI; new host + V1 client + V1 TUI bridge → full route. Worker-owned `UiResponse`/`ui.cancel` wire shape remains compatible across host/client versions.
- Pending record giữ `source=tui-owner`. Request/dismiss mark dirty session row bằng canonical normalized `sessionKey` qua SessionHub list-flush hiện có; chỉ compatible V1 clients nhận `pendingUiRequestId`, `pendingUiSource` và `needsInput` transition/notification. Legacy clients không thấy TUI UI pending hoặc notification; worker-owned summaries giữ behavior cũ.
- `HubClient` lưu `uiKinds` của từng connection (từ `host.hello.caps`); `UiRouter.pendingFor()`, `SessionHub.open()`, `summaryFor()` và list-flush đều lọc TUI-owned request theo capability của đúng client đó - client thiếu `ask_user_question.v1` không nhận TUI `pendingUi` trong snapshot mở session lẫn watch-list updates, kể cả khi hai client cùng xem một session.
- `SessionHub.summaryFor` phải branch theo source **trước** `uiPreview()`: với `tui-owner`, `preview` là fixed generic text hoặc absent, tuyệt đối không lấy question/options/answer/note; worker-owned request tiếp tục dùng `uiPreview()` như hiện tại.
- *(Phần Android của mục này do D3 sở hữu và implement - xem T4; Lane C chỉ khóa message shape `pendingUiRequestId`/`pendingUiSource` từ host.)* TUI-origin `RunNotifier` dùng fixed generic title/body (“Li đang chờ câu trả lời” / “Mở LiX để trả lời”); không đưa session title, preview, question, options, answer, note hay path lên lock screen. Notification identity là `{tag:"tui-ui:<requestId>", id:sessionKey.hashCode()}`. `PendingIntent` identity dùng action riêng + opaque data URI phân biệt `source + hash(sessionKey) + requestId`; extras chỉ mang routing payload, không làm identity. Không dựa vào `FLAG_UPDATE_CURRENT`/extras hoặc hash đơn lẻ để phân biệt request. Worker-owned identity giữ behavior cũ.
- `SessionNotifyGate` cho qua first-sight pending snapshot theo key `{sessionKey, pendingUiRequestId}`, kể cả không có `wasStatus`; cùng key không repost trong một app process, request ID mới notify riêng. TUI terminal/dismiss cancel đúng `{tag,id}`; OS swipe chỉ dismiss notification, không đổi pending state. App restart có thể phát lại tối đa một notification từ pending snapshot còn sống.
- App nền nhận generic notification cho request mới khi permission được cấp. App foreground đang mở đúng session hiện form; foreground ở màn khác chỉ cập nhật Inbox, không đăng system notification. Notification permission bị từ chối thì không lỗi submit, pending vẫn catch-up qua Inbox/reconnect. Tap notification mở session + request ID đúng và clear defer riêng request đó; reopen row trong session mounted cũng reveal đúng card.
- **Acceptance:** request TUI không khởi động LiX worker cho transcript đó. Answer không rơi nhầm worker/session. LiX start trước hay sau TUI đều discover/subscribe được; session chưa open trong LiX vẫn cập nhật Inbox/`needsInput`.
- Host restart dựng lại pending request từ bounded subscribe snapshot và recent receipts từ cursor pages. TUI owner exit dọn subscription. Vượt cap thì route local-only, không báo remote success giả.
- **Verify:** initial reconcile, TUI-before/after-host, owner ad appeared/vanished, session chưa mở, socket drop khi ad không đổi và không có `session.open`/prompt, ownerEpoch rotation, host restart during submit, desktop IPC request/response/dismiss via source route without workerManager, remote client first-wins against Desktop, multiple clients, old/new host-client compatibility matrix, cross-session auth cho respond/cancel/activity, lease revoke giữa subscribe và submit, event-before-ack, matching/mismatched terminal receipt, first-sight notification, request-ID dedupe, reopen-after-defer, cap/parallel probes, event-gap snapshot, activity spam/coalescing và races. Dùng question sentinel nhạy cảm để assert nó không xuất hiện trong serialized `SessionSummary`, `notificationText`, title/body hoặc logs; kiểm worker-owned preview không đổi. Test notification permission denied, swipe, tap mở đúng session/request và reconnect; two sequential TUI requests in one session and worker/TUI notifications must have distinct PendingIntent action/data identity.

### T4: LiX Desktop/Web/Android notes and pending UI

- **Files theo lane con, ownership theo đường dẫn cụ thể (không lane nào sửa file của lane khác):** shared worker types thuộc Lane C: `packages/shared/remote/{ui.ts,methods.ts,timeline.ts}` (đã khóa ở T3), `src/worker/questionnaire-types.ts`, `src/worker/questionnaire-tool-decorator.ts`. D1 Desktop: `src/renderer/src/features/extension-ui/{extension-ui-host.tsx,questionnaire-dialog.tsx,questionnaire-options.tsx,questionnaire-footer.tsx,extension-dialog-shell.tsx,questionnaire-model.ts}` + new `TuiPendingAskRow` component export từ `extension-ui/`, `src/renderer/src/stores/extension-ui-store.ts` (state TUI suspended tách riêng theo `sessionKey` như T3), `src/renderer/src/lib/extension-ui-channel.ts`, `src/renderer/src/lib/ipc-client.ts`, `src/renderer/src/app/app.tsx` (chỉ mount point `ComposerDock`), tests trong `__tests__/` + new `e2e/ask-user-focus.spec.ts` (electron). D2 Web: `apps/web/src/workbench/ExtensionDialogs.tsx`, `apps/web/src/workbench/Workbench.tsx` (nơi gửi `ui.respond`/`ui.cancel`/`ui.activity` bằng `id`), `apps/web/src/workbench/timeline-store.ts`, `apps/web/src/workbench/workbench-store.ts` (xử lý `ui.request`/`ui.dismiss`, `dismissUi`, state notes/defer), `apps/web/src/transport/host-connection.ts` (khai báo `caps.uiKinds` - hiện đang hardcode rỗng), `apps/web/src/extensions/ExtensionDialogs.test.tsx` + tests. D3 Android sở hữu **toàn bộ** `apps/mobile/**` cần thiết: `shared/.../protocol/{Ui.kt,Timeline.kt,Methods.kt}`, `androidApp/.../ui/session/{QuestionCard.kt,SessionScreen.kt}`, `RemoteRepository.kt`, `SessionNotifyGate.kt`, `RunNotifier.kt`, `MainActivity.kt`, new Compose `QuestionCardTest.kt` và notification tests - kể cả notification/PendingIntent vốn mô tả ở T3, D3 là owner duy nhất của phần Android đó.
- **Work:** thêm note text từng câu và note chung vào result schema. Multi-select giữ selected labels khi nhập custom text. Giữ validation và option order.
- **Format branching theo `schemaVersion` (bắt buộc ở cả 3 client):** khi `request.schemaVersion === 1` (TUI-owned), client gửi result dạng TUI-v1 (`value`/`text`/`selectedLabels`/`customText`, không trường `null`, kèm `notes`/`overallNote`). Khi request thiếu `schemaVersion` (legacy worker-owned), giữ shape legacy hiện hữu (`answer`/`selected`) cộng additive `notes`/`overallNote`/`customText`. Tuyệt đối không gửi shape legacy (`answer: null` + `selected`) lên TUI-owner - TUI validator sẽ reject `invalid_result`. New Web/Android clients advertise `ask_user_question.v1` through existing `host.hello.caps.uiKinds` while retaining legacy `ask_user_question` for worker-owned dialogs.
- Desktop `ExtensionUIHost` nhận source-aware TUI request qua IPC; TUI-owned response/cancel đi qua UiRouter, không gọi `workerManager` và không gắn vào worker tool row. Defer giữ request/draft, pending `Mở lại` row thuộc đúng session.
- Summary mang `pendingUiRequestId`/`pendingUiSource`; privacy và notification dedupe theo source/request identity tuân theo T3, không dùng TUI question làm summary preview.
- Inbox/session open hiện pending state. Defer ẩn surface nhưng giữ draft per-client; cùng request có affordance `Mở lại`. Draft sống qua unmount/remount trong cùng process, không đảm bảo qua force-stop/app restart. Full response xoá notification và defer state đúng request.
- **Acceptance:** single, multi và custom answers cùng notes map giống TUI. Multi-select có thể mang selected labels và custom text cùng lúc. Câu chưa trả lời không được submit. Android Compose semantics expose selected/checked state (không chỉ `clickable(role=...)`); TalkBack đọc label + state và touch target ≥48dp.
- Test multi-select có hai option labels và custom text trong cùng câu. Result giữ option order gốc rồi custom text cuối.
- T4 thêm action gắn nhãn rõ `Để sau` và `Hủy câu hỏi`. Cancel sau confirm nếu draft có nội dung; chỉ cancel đi qua LiX `ui.cancel` rồi owner bridge `owner.ui.respond(cancelled: true)`. Desktop modal Escape/X/backdrop defer; Web inline region Escape defer, outside click giữ form mở và focus ở target click; Android Back đầu đóng IME, Back tiếp defer. TUI-owned Desktop form không gắn nhầm worker row; suspend tạo đúng pending `Mở lại` row. Notification swipe/disconnect không cancel.
- Defer/reopen cùng process giữ draft; force-stop có thể xoá draft local nhưng pending request vẫn còn.
- **UX Contract:** xem “Question form” phía trên. Giữ LiX dialogs và `QuestionCard`; thêm text notes không tạo chrome luôn hiện.
- **Skills:** `flow`, `ui-design`, `mobile-responsive` cho Web; chỉ route Android Compose skill nếu primitive hiện có không đủ.
- **Visual Ref:** desktop `QuestionnaireDialog`/`ExtensionDialogShell`, Web `ExtensionDialogs.tsx` và Android `QuestionCard.kt` đã dẫn ở trên.
- **Reproduce:** pair LiX Android với TUI session rồi gọi form 3 câu. Lặp lại trên LiX Web và Desktop (desktop modal + inline web region).
- **Verify:** Desktop `QuestionnaireDialog` unit + Electron Playwright; Web dialog tests/typecheck + real-browser focus flow; Android shared protocol + Compose/Robolectric và emulator/device đặt 320dp, IME mở/đóng, Back lần 1/2, TalkBack selected state, ≥48dp target, scroll note/submit. Desktop test phải mở form, duyệt Tab/focus cues, defer bằng Escape trả focus về opener hoặc `Mở lại` nếu opener unmount; outside-click giữ focus target và draft; thử với dirty draft và `SUBMITTING`/`UNKNOWN`. Web test riêng: Escape defer tới `Mở lại`, outside-click không dismiss/cướp focus, dirty draft retained. Nếu chỉ Robolectric/screenshot thì device case ghi `unverified`, không claim visual UAT PASS.

### T5: Cross-project regression and integration gate

- **Files:** focused tests above plus end-to-end fixtures/harness; maintenance receipt only after implementation.
- **Acceptance:** primary TUI and manual EP WezTerm scenarios pass; generic child/RPC/ProDesk remain unchanged; TUI local/Telegram/LiX first-wins; no remote route means local form still fully functional; no per-session polling added.
- **Verify commands:** from Li repo root run `./test.sh` for non-e2e package tests, then `npm run check`. Focused red/green uses package-root Vitest paths; do not run `npm test` or full Vitest directly.
- From `app_presets/pi/extensions/pi-ask`, run `node --experimental-strip-types --test component.test.ts remote-answer.test.ts remote-ui.test.ts`, then the README typecheck `npx tsc -p tsconfig.check.json`.
- From Python repo root, run `node --experimental-strip-types --test app_presets/pi/extensions/subagent-tab/execution-parent-ui-proof.test.ts` for the manual-EP eligibility proof.
- Repeat the same `PI_TIMING` ×3 and `LI_EXT_SNAPSHOT` after implementation, in-pair with T0. Compare startup median and `pi-ask` import time; preserve the 100ms import budget.
- LiX focused suites: `npm run test:unit -- src/worker/questionnaire-tool-decorator.test.ts src/main/remote/__tests__/tui-bridge-client.test.ts src/main/remote/__tests__/gateway.test.ts src/main/remote/__tests__/ui-router.test.ts src/renderer/src/features/extension-ui/__tests__/questionnaire-dialog.test.tsx src/renderer/src/features/extension-ui/__tests__/extension-ui-host.test.tsx apps/web/src/extensions/ExtensionDialogs.test.tsx`; then `npm run test:e2e -- e2e/ask-user-focus.spec.ts`, `npm run typecheck`, `npm run web:typecheck` and `npm run web:build`.
- Android from `apps/mobile`: `gradlew.bat :shared:jvmTest :androidApp:testDebugUnitTest`, then an actual device/emulator test.
- Pair LiX Desktop, Web and Android to a laptop TUI over LAN/overlay. Before any release, capture actual Desktop/Web/Android screens for the acceptance states (including 320dp + IME/TalkBack) and obtain owner visual UAT approval; fresh Li candidate build and release gate require separate implementation approval.

## Performance and resource budget

- The route is event-driven. No ask pending means no UI event and no additional timer. A pending ask adds one bounded request, one response, one dismiss and debounced activity signals.
- T0 ghi 30 mẫu worker-owned hiện tại: request-to-render và submit-to-resolution trên một LAN setup ổn định. Sau implementation, T5 ghi 30 mẫu TUI-owned trên cùng host/client/device.
- Khi owner socket đã subscribe, target p95 request-to-visible và submit-to-TUI-resolution tối đa 2 giây trên LAN ổn định.
- Khi TUI owner mới xuất hiện sau LiX host, form hiện tối đa 5 giây trên LAN **chỉ trong điều kiện first successful discovery**: probe slot trống ngay, chưa từng lỗi/backoff, không queue chờ probe. Bound gồm một discovery poll 3 giây và bridge handshake. Đường reconnect/backoff (probe lỗi, quá 4 concurrent, ad flapping) đo p50/p95 riêng và báo cáo, không áp bound 5 giây.
- Hai target chưa được đo. Nếu baseline T0 không đạt, owner phải duyệt bound mới trước khi acceptance gate có hiệu lực.
- Overlay/VPN latency is reported separately. It is not a hard gate until the test network is stable.
- No new polling loop or busy-wait is allowed. Verify zero extra bridge events and no periodic CPU work when no form is pending.

## Checkpoints

1. After T0/T1, freeze JSON schema/compatibility and pass TUI race/binding tests before client changes.
2. After T2/T3, run source-aware routing + result roundtrip tests before visual work.
3. After T4, verify actual Android/Web/Desktop rendering and no note loss.
4. Terra rounds 1-2 và vòng full lần cuối đều NEEDS REVISION; toàn bộ findings đã vá và tự kiểm tra trong spec. Giữ DRAFT chờ owner chốt; không tự dispatch thêm vòng review khi owner chưa yêu cầu.

## User Test

| Hành động | Kết quả kỳ vọng | Chuẩn nhìn / xác nhận |
|---|---|---|
| Mở primary Li TUI, pair LiX Android, để run chạy rồi gọi `ask_user` 3 câu | Form hiện khi request tới, không chờ Telegram delay | Đúng session/title; câu và options đúng thứ tự; lock-screen notification không lộ nội dung |
| Mở cùng session trên LiX Desktop, defer modal đang có draft bằng Escape/backdrop | Form không cancel; khi resume đúng `Mở lại` row còn draft và focus hợp lý | TUI tool chưa resolve; Desktop IPC route không gọi workerManager |
| Trên LiX Web, focus region bằng keyboard, Tab qua controls, Escape rồi click ngoài | Escape defer tới `Mở lại`; click ngoài không dismiss/cướp focus khỏi target | Draft giữ nguyên; `SUBMITTING`/`UNKNOWN` không dismiss |
| Ở cùng một câu multi-select, chọn hai option, nhập thêm custom text, thêm note Q1 và note chung, rồi submit Android | Agent tiếp tục đúng TUI session với labels theo option order, custom text cuối và notes đủ | Tool result khớp TUI; local form đóng; không có prompt/turn thứ hai |
| Submit trên TUI khi remote card còn mở | TUI thắng; Android/Web/Desktop dismiss | Một result duy nhất; remote draft không gửi sau dismiss |
| Chọn một option trên Android rồi defer, sau đó mở TUI | Remote draft không merge; TUI form vẫn pending và cần hoàn tất ở đó | Hành vi đúng contract draft độc lập |
| Android disconnect rồi reconnect khi TUI vẫn chờ | Pending form catch-up từ TUI snapshot còn sống | Request chưa hết hạn hiện lại; request cũ sau timeout/rotate bị từ chối |
| Lặp lại trên manual EP WezTerm và generic child | EP route remote; generic child giữ behavior cũ | `sessionKey` đúng EP; không hiện nhầm ở parent |
| LiX host tắt hoặc bridge cũ không hỗ trợ capability | TUI local form chạy bình thường | Không báo remote thành công giả; không thêm delay do network |

**Câu hỏi UAT Y/N:**

1. Form có hiện trong đúng session không?
2. Câu, option, multi-select và free text có khớp form TUI không?
3. Note từng câu và note chung có tới agent đầy đủ không?
4. TUI thắng thì remote card đóng; remote thắng thì TUI form đóng không?
5. Defer, back, notification swipe hoặc disconnect có giữ câu hỏi chờ, không huỷ nhầm không?

## External Review Brief

### Reviewer cần phán

- **Architecture/security:** typed custom-UI seam, owner bridge protocol, session/owner fencing, source-aware routing, first-wins, compatibility, reconnect và cancellation/timeout races.
- **UI/flow riêng:** LiX Android/Desktop/Web có reuse surface coherent không; notes, notification, defer và cancel có rõ không; Android hẹp/IME có dùng được không.
- **Test/verification:** wire contract, background/reconnect, concurrency, EP identity, session auth, regression và latency đo được.

### Reviewer nên đọc trước

- `D:\pcloud\workspace\code\pi-mono-li\packages\coding-agent\src\core\extensions\types.ts`
- `D:\pcloud\workspace\code\pi-mono-li\packages\coding-agent\src\core\extensions\runner.ts`
- `D:\pcloud\workspace\code\pi-mono-li\packages\coding-agent\src\modes\interactive\interactive-mode.ts`
- `D:\pcloud\workspace\code\pi-mono-li\packages\coding-agent\src\modes\interactive\owner-bridge-server.ts`
- `D:\pcloud\workspace\code\pi-mono-li\packages\coding-agent\docs\owner-bridge-protocol.md`
- `D:\pcloud\workspace\code\python\app_presets\pi\extensions\pi-ask\{index.ts,component.ts,schema.ts,remote-answer.ts}`
- `D:\pcloud\workspace\code\python\app_presets\pi\extensions\subagent-tab\{child.ts,manual-completion.ts,wezterm.ts}`
- `D:\pcloud\workspace\code\android\pi-app\pi-app\src\worker\{questionnaire-tool-decorator.ts,desktop-ui-bridge.ts,questionnaire-types.ts}`
- `D:\pcloud\workspace\code\android\pi-app\pi-app\src\main\remote\{tui-bridge-client.ts,ui-router.ts,session-hub.ts,rpc.ts,session-file-watcher.ts}`
- `D:\pcloud\workspace\code\android\pi-app\pi-app\src\main\ipc\handlers\extension-ui.ts`, `D:\pcloud\workspace\code\android\pi-app\pi-app\src\main\remote-host-electron.ts`
- `D:\pcloud\workspace\code\android\pi-app\pi-app\src\renderer\src\features\extension-ui\{extension-ui-host.tsx,questionnaire-dialog.tsx,extension-dialog-shell.tsx,questionnaire-model.ts}`
- `D:\pcloud\workspace\code\android\pi-app\pi-app\apps\mobile\androidApp\src\main\kotlin\dev\pi\remote\app\ui\session\QuestionCard.kt`
- `D:\pcloud\workspace\code\android\pi-app\pi-app\apps\web\src\workbench\ExtensionDialogs.tsx`
- `D:\pcloud\workspace\knowledge\project-profiles\lix.md`, `D:\pcloud\workspace\knowledge\DESIGN_PRINCIPLES.md` Owner UI Baseline, `D:\.claude\skills\ui-design\references\owner_ui_contract.md` dialog/a11y rules.

### Reviewer không cần phán

- Không implement code, sửa runtime hoặc release.
- Không mở rộng mặc định sang shared drafts, image paste, generic subagents, RPC hoặc ProDesk.

## Execution Strategy

- **Task hiện tại chỉ viết spec + review lần cuối.** Hai Terra reviewer vòng 1 và vòng 2 đều trả NEEDS REVISION; parent đã đọc actual reports, đối chiếu source và vá spec. Owner sau đó yêu cầu đọc lại full spec, chốt execution strategy và bắn một vòng Terra review full lần cuối trước khi báo owner chốt làm. Spec giữ DRAFT tới khi vòng cuối có verdict thực tế; implementation vẫn cần owner authorization riêng sau review.
- **Implementation dự kiến:** xem chiến lược wave/lane bên dưới. Li build/promotion và LiX release cần gate/approval riêng. Spec approval không tự cấp quyền ship.

#### Chiến lược thực thi (wave/lane)

Nguyên tắc: khóa seam dùng chung (`wire contract + descriptor API`) trước, sau đó song song theo repo vì file ownership không giao nhau; parent giữ integration và mọi merge. Không song song mù trước khi contract freeze vì T3/T4 sẽ phải làm lại khi shape đổi.

| Wave | Lane | Repo / ownership | Phụ thuộc | Đầu ra / gate |
|---|---|---|---|---|
| 0 | Contract freeze (T0) | **Parent sở hữu spike cross-repo**: Li side `types.ts`/`runner.ts` descriptor + Python side chạy test với `AskPickComponent` thật (node test trong `pi-ask`) để chứng minh seam thật, không mock callback suông. Bàn giao dứt điểm: artifact Wave 0 là fixture JSON + báo cáo spike commit vào Li repo; Lane A bắt đầu từ commit đó và là owner duy nhất của `interactive-mode.ts`/`owner-bridge-server.ts` từ Wave 1 | Không | JSON schema + fixture khóa: request/result/ack statuses (gồm `not_owner`), envelope `binding` lồng duy nhất, client field `id`, caps 384/512 KiB, receipt paging/TTL/capacity/reservation, canonical fingerprint + test vectors, `host.hello.caps.uiKinds`, fixture riêng TUI-v1 vs legacy worker. Spike chứng minh `onRemoteResult -> resolveFromRemote()` thật one-shot, không gọi `done()` hai lần. Baseline: `PI_TIMING` x3 + 30 mẫu worker-owned. Gate: fixtures + spike thật pass; spike fail thì **dừng để sửa thiết kế**, không coi local-only là đạt |
| 1 | A: Li core (T1) | `pi-mono-li`: `owner-bridge-server.ts`, `interactive-mode.ts`, protocol docs/tests | Wave 0 | Subscribe snapshot không gap, live fence tại commit, ack/receipt/dismiss đúng thứ tự. Verify bằng focused Vitest (không `npm test`) |
| 1 | B: Pi extensions (T2) | `python`: `pi-ask/*`, `subagent-tab/{child,manual-completion}`, new `shared/execution-parent-ui-proof.ts` | Wave 0 (descriptor API) | Primary + EP WezTerm eligible; generic/RPC fail-closed; notes roundtrip. Verify `pi-ask` suite + typecheck + proof test |
| 1 | C: LiX host (T3) | `pi-app`: `tui-bridge-client`, new `tui-ui-subscriptions`, `ui-router`, `session-hub`, `rpc/gateway/connection/host-port`, desktop IPC handler phía main, `packages/shared/remote/*` (TS schema là nguồn sự thật), `ipc-channels.ts`/`preload`, `src/worker/questionnaire-{types,tool-decorator}.ts`. **Không sở hữu file Kotlin/Android hay renderer** | Wave 0 (mock/stub bridge client theo fixture) | Source-aware routing, discovery sweep/reconnect + connection-retirement barrier, auth trước lookup, privacy branch trong `summaryFor`, worker/TUI adapter theo `source`. Contract test chạy với stub bridge trước khi Lane A xong |
| 2 | D1/D2/D3: clients (T4) | Ownership theo đường dẫn: D1 Desktop `renderer/.../extension-ui` + `app.tsx` (mount `ComposerDock`) + `ipc-client.ts` + e2e; D2 Web `apps/web/**` gồm `Workbench.tsx`; D3 Android **toàn bộ** `apps/mobile/**` gồm Kotlin protocol + `RunNotifier`/`SessionNotifyGate`/PendingIntent. `ipc-channels.ts`/`preload` thuộc Lane C | Wave 0 fixtures + TS schema của Lane C (Kotlin types do D3 mirror từ fixture đã khóa, không chờ Lane C code xong) | Notes + defer/cancel/focus từng surface. D1/D2 chạy song song ngay sau Wave 0; D3 bắt đầu sau khi fixture cross-language (fingerprint vectors) khóa, một owner duy nhất cho mọi file Kotlin |
| 3 | Integration (T5) | Parent solo, không worker tự merge | Wave 1 + 2 | Cross-repo e2e thật (primary + EP + generic negative), race local/Telegram/LiX, `./test.sh` + `npm run check`, LiX suites, Android device 320dp/IME/TalkBack, đo perf cặp với baseline. Parent tự vá finding trong scope rồi chạy lại verify |
| 4 | Ship gate | Parent | T5 PASS + owner visual UAT | Li build/promotion và LiX release là gate riêng, không tự suy từ spec approval |

- **Song song hợp lệ:** Wave 1 ba lane khác repo, ownership disjoint tuyệt đối; Wave 2 ba client khác thư mục trong cùng repo LiX. Lane A/B/C dùng EP Luna (mỗi repo một EP, tránh writer-lock cùng cây); Wave 2 dùng generic sub Luna disjoint + parent tích hợp, hoặc một EP LiX làm tuần tự Desktop -> Web -> Android nếu cần giảm rủi ro tích hợp.
- **Tuần tự bắt buộc:** Wave 0 trước mọi lane; TS shared schema (Lane C) khóa trước khi D3 viết Kotlin mirror; T5 sau cùng. File ownership theo đường dẫn cụ thể như bảng - lane nào cũng không sửa file của lane khác; cần đổi shared schema thì quay lại Wave 0/Lane C. Không lane nào tự merge/push.
- **Review gate (bắt buộc, không tùy chọn):** fresh read-only Terra security/protocol review sau Wave 1 và UI/flow review sau Wave 2 là gate trước final integration verdict; parent phải xác minh từng finding bằng source/test rồi mới vá. Thiếu một trong hai review này thì Wave đó chưa được coi là xong. T4/T5 visual evidence (screenshot thật Desktop/Web/Android) là gate trước báo DONE, không thay bằng unit test.
- **Fallback khi lane trễ/fail:** các lane còn lại vẫn verify được bằng fixture/stub của Wave 0; lane fail không chặn local TUI vì mọi route đều fail-closed local-only. Spike Wave 0 fail là điểm dừng cứng duy nhất ở đầu.

## Completion Gates

- [x] Owner choices: full-form submit, text notes, primary TUI + EP WezTerm scope; owner chot lam 2026-12-24.
- [x] Context/wire contract/race/fallback/file boundaries da doi chieu source va implementation that.
- [x] Acceptance/test cover auth, stale binding, race, reconnect, timeout, EP identity negative; fingerprint vectors TS/Kotlin khop.
- [x] UX Baseline/Contract da implement o Desktop/Web/Android; owner UAT live PASS ca 3 surface 2026-12-24 (primary flow).
- [x] Terra/Hydrogen spec rounds + gate 1 + gate 2 (security APPROVED-for-T5; UI findings da fix) + UAT4 re-review Terra PASS.
- [x] Live paired smoke EP/generic-negative + Android formal matrix + PI_TIMING: OWNER WAIVED 2026-12-24 (khỏi làm) — đợt đóng bằng owner UAT PASS primary flow; formal matrix không chạy, ghi nhận tường minh thay cho bỏ qua âm thầm.
- [x] Web focus cue deviation (global styles.css outline): OWNER WAIVED 2026-12-24 cùng đợt — giữ nguyên shared CSS hiện hành.
- [x] Commit/push patch UAT4 (LiX) sau UAT PASS; release/package chinh thuc van la gate rieng.
