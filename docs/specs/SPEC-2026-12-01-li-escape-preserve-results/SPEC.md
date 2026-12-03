---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-01-li-escape-preserve-results"
status: "archived"
title: "Không nuốt kết quả khi nhấn Esc trong Li"
archived_at: "2026-12-03T19:57:06+07:00"
source_file: "SPEC-2026-12-01-li-escape-preserve-results.md"
source_sha256: "82684f116ff066cf77d31d7760d2ebfab739690efbb8f5167332894544c055ab"
implementation_ref: "85b701a65f4e66efee38b67813449cc05b935222"
working_tree: "dirty"
related_paths: ["packages/coding-agent/src/core/agent-session.ts", "packages/coding-agent/src/modes/interactive/interactive-mode.ts", "packages/agent/src/agent.ts", "packages/agent/src/agent-loop.ts", "packages/coding-agent/docs/extensions.md", "packages/coding-agent/docs/compaction.md", "packages/coding-agent/test/suite/agent-session-escape-delivery.test.ts", "packages/coding-agent/test/interactive-mode-escape-delivery.test.ts", "packages/coding-agent/test/agent-session-interactive-compaction-queue.test.ts", "packages/agent/test/agent-loop.test.ts"]
---

# Spec: Không nuốt kết quả khi nhấn Esc trong Li

## Context Snapshot
- Project / module: Li fork, AgentSession + Agent queue + interactive TUI — `D:\pcloud\workspace\code\pi-mono-li`, branch `li/stable`.
- Related spec: `SPEC-2026-11-30-extension-message-queue-during-compaction` xử lý queue trong compaction; spec này bổ sung abort/Esc và giao điểm compaction.
- Stack / runtime: TypeScript, Node ≥22.19, npm workspace; Li/Pi dùng chung `AgentSession` và Agent loop.
- Current behavior: `Escape` lúc streaming gọi `restoreQueuedMessagesToEditor({ abort: true })`; hàm clear cả Agent queues nhưng chỉ khôi phục text trong session TUI queues. `sendCustomMessage(... triggerTurn:true)` có thể nằm riêng trong Agent queue rồi bị xoá; extension `sendUserMessage` bị nhập lẫn với queue TUI. Sender thường coi callback đã giao ngay khi Pi nhận/enqueue, chưa chắc model đã tiêu thụ.
- Hiện settings không override, `steeringMode` mặc định `one-at-a-time`; callback thường được đưa vào từng LLM request kế tiếp. Recovery do Esc batch riêng, không đổi global mode.
- Provider conversion hiện biến custom message thành user message chỉ từ `content`; `customType`, `details` và session entry ID không gửi cho LLM. Chúng thuộc session/TUI projection.
- Relevant files to read:
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts` — Escape handler, queue restore, Bash UI.
  - `packages/coding-agent/src/core/agent-session.ts` — API receipt/admission, input hooks, run/compaction lifecycle.
  - `packages/agent/src/agent.ts` và `packages/agent/src/agent-loop.ts` — queue, request-input freeze, provider conversion.
  - `packages/coding-agent/src/core/messages.ts` — custom-message → provider-message conversion.
  - `packages/coding-agent/test/suite/agent-session-queue.test.ts` — fake provider/tool harness.
  - `packages/coding-agent/test/interactive-mode-paste.test.ts` — TUI queue restoration pattern.
  - `packages/coding-agent/docs/extensions.md` — public message API semantics.
  - `packages/coding-agent/docs/compaction.md` — terminal queue precedence.
- Producer evidence: subagent-tab, peer-sessions, surf-jobs và pi-terminal-relay gửi kết quả qua `pi.sendMessage()` hoặc `pi.sendUserMessage()`; Li core là seam chung, không vá từng extension.
- Existing constraints: không đổi public ExtensionAPI signatures; giữ Escape trên editor rỗng; user TUI text đang queue vẫn về editor; foreground Bash vẫn abort được; background subagent/Surf/peer jobs không bị tự huỷ.

## Objective
- Nhấn Esc để ngắt lượt đang chạy không được làm mất external result mà Li đã nhận qua `sendMessage`/`sendUserMessage`, kể cả result đã queue trước Esc hoặc chính external trigger đã khởi chạy run đang bị huỷ.
- Trong recovery do Esc, mọi trigger-worthy result thuộc active run bị huỷ và nhận trước recovery cutoff phải vào **cùng một LLM request kế tiếp** dưới dạng message riêng. Burst 3 subagents và 12 mixed messages không được chỉ nhận item đầu hay chia thành từng request.
- No-trigger notification được persist; nếu cùng batch có trigger item thì nó cũng có mặt trong request. `nextTurn` tiếp tục chờ prompt người dùng kế tiếp.

## Scope
- In:
  - Tách nguồn TUI prompt với extension-originated messages; Esc chỉ restore TUI prompt về editor, không clear external result queue.
  - Core nhận ownership của mọi external callback ngay tại API boundary, kể cả payload đang chờ input hook/compaction admission. Batch membership gồm external trigger đã khởi chạy run khi idle, mọi callback core nhận/queue trong active run bị huỷ trước Esc, và callbacks nhận tới recovery cutoff.
  - Giữ trigger/no-trigger, `deliverAs: steer|followUp|nextTurn`, details/images/customType; trong recovery batch, `steer`/`followUp` trigger items gộp vào một request; `triggerTurn:false` không tự trigger; `nextTurn` để prompt sau.
  - Recovery cutoff là **logical request-start**: snapshot canonical AgentMessage context sau AgentSession async preflight/input gates, ngay trước các provider transforms/conversion. Callback trước cutoff vào batch; callback trong/sau provider transforms hoặc sau cutoff theo request kế tiếp. Không chạy lại arbitrary async transforms để hút callback đến muộn.
  - Tách trạng thái `received/owned`, `accepted`, `persisted`, `included-in-request`; transcript entry đã persist không append lại, nhưng event vẫn được reconcile vào provider context nếu thuộc recovery batch.
  - Escape trong compaction dùng một queue owner/barrier. `compaction_end` bàn giao TUI trước theo spec cũ; nếu bị Esc huỷ, external batch transfer đúng một lần, không race với per-entry deferred drain.
  - Giữ Bash result/cancelled status; test riêng LLM Bash tool và user `!command`.
- Out:
  - Durable recovery qua process crash/restart, distributed exactly-once, hoặc đổi protocol của peer/subagent/Surf/terminal.
  - Auto-submit lại user TUI text sau Escape.
  - Tự huỷ background subagent/Surf/peer job khi nhấn Esc.
  - Toast thuần `ctx.ui.notify()` — không phải session/Agent message và không nằm trong guarantee này.
  - Thay đổi provider-visible serialization của `customType/details`; không tự serialize metadata vào LLM prompt.
  - Li build, promotion hoặc release.

## Thuật ngữ
- `Received/owned` = API entry của `sendMessage`/`sendUserMessage` đã vào AgentSession; core snapshot payload/options + sequence ID trước async input hook hoặc compaction deferral, nên source đã giao thì queue sở hữu nó.
- `Accepted` = normal input/command gates đã chạy đúng một lần; kết quả là message được admit, bị `handled`, hoặc lỗi được báo. `transform` dùng payload đã transform.
- `Queued` = message đang chờ Session/Agent/compaction queue.
- `Persisted` = có đúng một canonical session entry; append thêm lần nữa là duplicate.
- `Included` = content marker/message xuất hiện trong provider input snapshot. `customType`, `details` và session-entry ID chỉ kiểm tra trong transcript, không kỳ vọng ở provider payload.
- `Abort epoch` = active AgentSession run mà Esc đang huỷ: gồm external trigger đã khởi chạy run khi idle, mọi external item core nhận trong run trước lúc nhấn Esc, và callback nhận trong abort/preflight tới recovery cutoff.
- `Recovery cutoff` = logical point ngay sau async AgentSession preflight/input admission, trước `transformContext`/`convertToLlm`/API-key resolution. Đây là lúc recovery input được freeze; callback sau đó được tính cho request tiếp theo.
- `Abort-recovery batch` = mọi unique external IDs received/owned trong abort epoch tới cutoff mà chưa được handled hoặc included trong một request đã settle bình thường, trừ `nextTurn`. Persisted entries lấy từ latest canonical projection; queued payload materialize một lần; không loại item chỉ vì đã persist hay đã queue trước Esc.

## Assumptions
1. Guarantee bắt đầu tại `Received/owned`; input hooks/commands hoàn tất đúng một lần trước khi recovery batch đóng. `handled` không replay; transformed payload được dùng; lỗi pre-admission báo một lần.
2. Escape huỷ current LLM generation/foreground tool như hiện tại; không huỷ job độc lập. Callback sau recovery cutoff đi theo request/queue mode bình thường.
3. Custom `triggerTurn` bỏ trống khi streaming vẫn trigger-eligible như hiện tại; khi idle, custom không có `triggerTurn:true` chỉ persist. `triggerTurn:false` không tự trigger. `nextTurn` chỉ được consume bởi prompt người dùng thật, không bởi custom/extension recovery run.
4. `sendUserMessage` đang streaming phải có `deliverAs`; `expandPromptTemplates:true` chỉ dispatch command một lần. Recovery không gọi lại input hooks trên payload đã xử lý.
5. Ngoài abort recovery, `steeringMode`/`followUpMode` giữ setting hiện tại (default one-at-a-time). Trong abort recovery, pending eligible messages batch một request; không đổi global mode.
6. Trong compaction, queue/terminal barrier của spec cũ là owner. TUI handoff giữ ưu tiên; khi compaction bị Esc huỷ, external batch chỉ drain sau terminal handoff/TUI-priority. Compaction success/failure không do Esc giữ behavior cũ.
7. Bảo đảm trong cùng process/session; không hứa qua crash/restart.

## Open Questions
- Không còn câu hỏi owner cần chốt trước review; cutoff được định nghĩa là lúc Agent freeze logical request input trước provider transforms.

## Approach
- AgentSession sở hữu coordinator cho external results trong abort epoch. TUI queue tách riêng. Không gọi `Agent.clearAllQueues()` theo cách xoá external items.
- Mỗi external event có sequence ID và trạng thái riêng `received`, `accepted`, `queued`, `persisted`, `included`. Batch membership theo unique ID nhận trong active run bị Esc huỷ, không theo việc entry đã persist hay chưa. Persisted item được lấy từ canonical projection; queued item được admit đúng một lần.
- Giữ admission barrier từ lúc run bị Esc huỷ tới recovery cutoff sau `_startRun()`/`_prepareRun()` async preflight. Input hook/command chạy một lần; mọi callback được nhận trước cutoff đều thuộc batch. Sau khi logical input freeze xong, provider transforms/conversion không mở lại batch; callback đến sau cutoff theo request kế tiếp. Không chạy lại arbitrary async context transforms.
- Recovery batch giữ từng callback thành message riêng, đúng arrival order. Nếu có trigger item, một provider request nhận mọi trigger messages và no-trigger notifications trong snapshot; chỉ no-trigger thì persist, không gọi model. `nextTurn` giữ queue riêng và không bị recovery custom/user trigger consume; chỉ prompt user thật mới lấy nó.
- Provider chỉ nhận `content` theo `convertToLlm`; `details`/`customType`/canonical entry IDs là transcript metadata. Test provider dùng marker đặt trong `content`; test session projection kiểm metadata riêng. Không thay provider behavior.
- `sendUserMessage` payload được giữ tại API receipt rồi qua input/command gates đúng một lần. `handled` không tạo prompt; `transform` dùng output đã transform; recovery không rerun side effects.
- Compaction là cùng một ownership domain: khi active/terminal dispatch, deferred compaction queue giữ external entries. `compaction_end` chuyển TUI queue trước theo contract cũ; nếu kết thúc do Esc, external entries handoff nguyên tử cho recovery coordinator, không để `_drainDeferredCompactionEntries` gọi `_startDeferredRun` từng item. TUI-priority run settle trước external batch; manual-idle compaction cancellation dùng terminal barrier, không phụ thuộc `agent_settled`. Non-Esc compaction giữ hành vi cũ.
- Foreground LLM Bash và `!command` là hai đường cancellation khác nhau: Esc vẫn abort đúng process/turn; completed output không rollback, active command ghi cancelled/partial; external callback không bị ảnh hưởng.

## Diagram

```mermaid
sequenceDiagram
    participant Ext as Peer/Sub/Surf/Terminal
    participant Core as AgentSession
    participant Prep as Run preflight
    participant Agent as Agent queue
    participant TUI as Escape
    Ext->>Core: callback; giữ ownership + sequence
    Core->>Core: input hooks một lần, không xoá khi Esc
    TUI->>Core: abort current run/tool; restore TUI text riêng
    Core->>Prep: compaction/hook/image/request preflight
    Ext->>Core: callback trước logical cutoff
    Core->>Agent: freeze một request với tất cả eligible messages
    Agent-->>Ext: callback sau cutoff -> queue thường
```

## Bỏ qua
- Không gộp payload thành một chuỗi text; phải giữ message boundary/content/details/ID.
- Không đổi global `steeringMode` sang `all`; batching chỉ áp dụng cho abort-recovery snapshot.
- Không sửa riêng từng extension để retry; core seam xử lý chung.
- Không tự serialize `customType`/`details` vào provider prompt.
- Không build/promote/release Li trong scope này.

## Risks
- Cutoff được định nghĩa trước provider transformations để tránh lặp arbitrary async hooks; callback sau cutoff đi lượt sau dù provider API chưa gửi byte đầu tiên.
- `_prepareRun()` hiện có thể consume `_pendingNextTurnMessages` ở mọi loại run; recovery run phải giữ chúng lại tới prompt user thật, cả khi trigger là custom/user extension message.
- Notification no-trigger có thể đã persist trước abort settle; cần đưa nó vào recovery context khi có trigger nhưng không append duplicate transcript entry.
- Compaction cancel có TUI-first handoff và deferred drain riêng; một coordinator phải giữ ownership qua manual-idle, pre-prompt, between-turn và overflow cases.
- Input hooks/commands có side effect; retry/recovery không được gọi chúng lần hai.
- Bash tool bị abort và interactive `!command` phải được verify riêng.
- Queue process-local; không tuyên bố crash durability.

## Task List

### Task 1: Core receipt/admission, logical cutoff và recovery batch
- Acceptance:
  - `sendCustomMessage`/extension `sendUserMessage` đều có source/sequence; TUI queue tách riêng.
  - State phân biệt `received`, `accepted`, `queued`, `persisted`, `included`. Batch bao gồm external trigger mở run khi idle + mọi message received trong run trước Esc và tới cutoff, kể cả item queued/persisted; persisted entry không append duplicate.
  - Logical cutoff ở sau AgentSession async preflight/input gates và trước provider transforms. Mọi received item trước cutoff được reconcile vào provider context; callback sau cutoff theo queue mode thường.
  - Recovery snapshot có trigger item thì trigger results + no-trigger notifications cùng vào một request, message boundaries giữ nguyên. No-trigger-only không gọi model. Burst 3 và 12 không truncate/first-only.
  - `nextTurn` chờ prompt user thật, kể cả recovery trigger kiểu custom và extension-user.
  - `sendUserMessage`: transform/handled/command dispatch đúng một lần; streaming thiếu `deliverAs` vẫn báo lỗi. Test custom `triggerTurn` true/false/undefined.
  - Provider test assert marker trong `content`; transcript test assert `customType`, details và canonical entry ID. Không giả định metadata được gửi tới LLM.
  - Recovery snapshot không đổi global queue mode; chỉ một run active.
- Reproduce: `cd /d/pcloud/workspace/code/pi-mono-li/packages/coding-agent && node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/suite/agent-session-escape-delivery.test.ts`
- Verify: fake provider asserts 3/12 unique markers in provider `content`; transcript projection asserts customType/details/entry ID once. While a tool blocks, queue two results before Esc (one Agent-queued, one no-trigger persisted after an earlier projection), inject a third during preflight; all three appear in one provider input and the persisted entry is not duplicated. Also start idle runs from `sendMessage(triggerTurn:true)` and `sendUserMessage`, abort during `before_agent_start`; the initiating external message survives once. Gate input hooks/image/request prep; callbacks during transform/convert/API-key after logical cutoff go to the next request. Queue `nextTurn` before Esc and during preflight for both custom and extension-user recovery; it is absent in recovery, then appears once on the next true user prompt. Test no-trigger-only, handled/transform/expanded-command/error.
- Files:
  - `packages/coding-agent/src/core/agent-session.ts` — reference: send APIs, deferred compaction queue, `_startRun()` preflight.
  - `packages/agent/src/agent-loop.ts` — reference: `prepareRequest` và provider input boundary.
  - `packages/agent/src/agent.ts` — reference: `PendingMessageQueue`.
  - `packages/coding-agent/src/core/messages.ts` — reference: `convertToLlm` custom content mapping.
  - `packages/coding-agent/test/suite/agent-session-queue.test.ts` — reference: `createWaitingHarness()`.
  - `packages/coding-agent/test/suite/agent-session-escape-delivery.test.ts` — new focused tests.

### Task 2: Escape, Bash và ownership với compaction
- Depends on: Task 1.
- Acceptance:
  - Normal streaming Esc abort current run; chỉ human TUI queues về editor; external results đã received trước cutoff vào recovery batch.
  - Test riêng LLM Bash tool và user `!command`: completed output không rollback; active process có cancelled/partial record, không báo success.
  - Compaction có một queue owner. `compaction_end` handoff TUI trước; Esc-cancel path transfer external batch đúng một lần, không per-entry `_startDeferredRun`. Manual-idle cancellation không dựa `agent_settled`; pre-prompt/between-turn/overflow không chạy scheduler cạnh tranh.
  - TUI-priority work settle trước external recovery batch; compaction success/provider failure không do Esc giữ behavior cũ; max một run active.
- Reproduce: `cd /d/pcloud/workspace/code/pi-mono-li/packages/coding-agent && node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/interactive-mode-escape-delivery.test.ts test/interactive-mode-paste.test.ts test/interactive-mode-compaction.test.ts test/agent-session-compaction-message-queue.test.ts test/agent-session-interactive-compaction-queue.test.ts test/agent-session-auto-compaction-queue.test.ts`
- Verify: test normal stream Esc và matrix compaction manual-idle (no `agent_settled`), pre-prompt, between-turn auto, overflow; inject callbacks before/during terminal dispatch; assert TUI priority then one external batch. Test compaction success/provider failure non-Esc unchanged; verify LLM Bash và `!command` separately.
- Files:
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts` — reference: Escape/compaction handlers and TUI queue restore.
  - `packages/coding-agent/src/core/agent-session.ts` — reference: compaction terminal dispatch/deferred drain.
  - `packages/coding-agent/src/core/tools/bash.ts` — reference: AbortSignal/process-tree cancellation.
  - `packages/coding-agent/test/interactive-mode-paste.test.ts`, `test/interactive-mode-compaction.test.ts` — existing TUI patterns.
  - `packages/coding-agent/test/interactive-mode-escape-delivery.test.ts` — new Escape integration.

### Task 3: Docs, producer audit và regression gate
- Depends on: Tasks 1–2.
- Acceptance:
  - `docs/extensions.md` phân biệt received/accepted/persisted/included và ghi cutoff/Esc; `docs/compaction.md` phân biệt Esc-cancel recovery với compaction success/provider failure thường, gồm `nextTurn` được giữ tới user prompt thật.
  - Existing compaction behavior/tests ngoài Esc giữ nguyên; chỉ cập nhật Esc-cancel expectation theo contract mới, không sửa archived compaction spec.
  - Audit read-only xác nhận subagent-tab, peer-sessions, surf-jobs, pi-terminal-relay dùng protected send APIs; không sửa transports.
  - Focused tests + `npm run check` pass; public API signatures unchanged.
- Reproduce: `cd /d/pcloud/workspace/code/pi-mono-li/packages/coding-agent && node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/suite/agent-session-escape-delivery.test.ts test/interactive-mode-escape-delivery.test.ts test/suite/agent-session-queue.test.ts test/agent-session-compaction-message-queue.test.ts test/agent-session-interactive-compaction-queue.test.ts test/agent-session-auto-compaction-queue.test.ts test/interactive-mode-compaction.test.ts && cd /d/pcloud/workspace/code/pi-mono-li && npm run check`
- Verify: full root check output; targeted test count; producer/API audit; đối chiếu docs compaction để Esc-cancel `nextTurn` exception không mâu thuẫn với normal success/failure contract; không chạy `npm test` hoặc full Vitest.
- Files:
  - `packages/coding-agent/docs/extensions.md` — update: `pi.sendMessage` / `pi.sendUserMessage` acceptance and Esc delivery contract.
  - `packages/coding-agent/docs/compaction.md` — update: phân biệt Esc-cancel recovery với normal compaction; `nextTurn` giữ tới user prompt thật trong recovery.
  - Archived compaction spec read-only: `docs/specs/SPEC-2026-11-30-extension-message-queue-during-compaction/SPEC.md`.
  - Producer audit only: `D:\pcloud\workspace\code\python\app_presets\pi\extensions\subagent-tab`, `peer-sessions`, `surf-jobs`, `pi-terminal-relay`.

## Checkpoints
- After Task 1: burst 12 mixed content markers in one provider request at cutoff; transcript metadata one entry per ID; nextTurn/hooks not consumed/replayed wrong.
- After Task 2: Esc restores only TUI text, aborts foreground process, compaction cancellation has one queue owner/TUI precedence.
- Before completion: focused tests + root `npm run check` PASS; no commit/build/promotion.

## External Review Brief
### Reviewer cần phán
- Does batch membership include callback entries queued before Esc, plus arrivals before cutoff?
- Is cutoff a stable logical request-input boundary before async provider transformations, and are messages during those transformations explicitly classified as next request?
- Are received/accepted/persisted/included distinct; can already-persisted notifications be included without duplicate transcript entries?
- Does recovery exclude `nextTurn` until an actual user prompt, even when the recovery trigger is custom or extension-user input?
- Does compaction terminal barrier stay single-owner, TUI-first and avoid competing drain on manual-idle/pre-prompt/between-turn/overflow Esc?
- Are input hook transform/handled/command side effects once, trigger defaults correct, and Bash routes separate?
- Do provider tests inspect content markers while session tests inspect customType/details/entry IDs, respecting `convertToLlm` behavior?
- Do focused Vitest commands follow repo `AGENTS.md` and avoid `npm test`?
- Does `docs/compaction.md` distinguish Esc-cancel batch and nextTurn exception from normal compaction delivery without changing the archived contract?
### Reviewer nên đọc trước
- Spec này; `agent-session.ts`, `agent-loop.ts`, `interactive-mode.ts`, `tools/bash.ts`, `messages.ts`; `docs/extensions.md`, `docs/compaction.md`; queue/compaction/Escape tests; archived compaction spec.
### Reviewer không cần phán
- No extension transport rewrite, crash durability, toast-only `ctx.ui.notify()`, Li build/promotion/release.

## Review Log
- Round 1: both Terra NEEDS REVISION. Findings: cutoff, nextTurn, compaction, input semantics, test commands and Bash paths.
- Re-review 1: Acceptance/Test NEEDS REVISION — provider input carries content, not custom metadata; batch membership must include messages received/queued before Esc; persisted entries need ID reconciliation.
- Re-review 1: Architecture/Race NEEDS REVISION — context conversion can invalidate a physical-dispatch cutoff; persisted events can be omitted; compaction/input ownership needs exact boundary.
- Parent verified/patch: provider content markers and transcript metadata now have separate assertions; batch includes events received before Esc and reconciles persisted IDs; cutoff is explicitly the logical input-freeze before provider transforms; compaction/input-hook/Bash boundaries are explicit.
- Re-review 2: both Terra NEEDS REVISION. Additional findings: queued callbacks before Esc must be in the batch; logical cutoff must not claim to include events during arbitrary provider transforms; metadata is transcript-only; input ownership and compaction drain precedence must be explicit.
- Parent patch after re-review 2: abort epoch starts with the active run (including its external initiating message) and retains pre-Esc received/queued events; provider-content markers are asserted separately from canonical transcript metadata. Cutoff is defined before arbitrary async provider transforms; late callbacks follow the next request. Received/accepted/persisted/included are separate; compaction retains a single TUI-first owner.
- Final pair: Terra Acceptance/Test APPROVED; Terra Architecture/Delivery NEEDS REVISION — yêu cầu cập nhật `docs/compaction.md`. Parent đã vá Task 3: document Esc-cancel batch/nextTurn exception riêng; normal compaction success/provider-failure và archived spec giữ nguyên.
- One additional review pair was owner-authorized and has now run; another review after this docs patch requires owner direction. No code has been implemented.

## User Test
- 3 subagents already queued before Esc: one next LLM request contains all 3 content results; no artifact reminder needed.
- Repeat peer/Surf/terminal relay + burst 12: each content marker once; transcript metadata retained; no-trigger included only if batch has trigger.
- Callback after logical recovery cutoff goes to a later request; `nextTurn` stays out until a real user prompt.
- Queue TUI text then Esc: text remains in editor; external batch is separate.
- Cancel compaction with Esc: TUI queue keeps existing priority, external results are batched once afterwards; `nextTurn` waits for a real user prompt. Normal compaction success/failure is unchanged.
- LLM Bash and `!command`: completed output remains; active command becomes cancelled/partial.

## Completion Gates
- [ ] Two Terra reviewers APPROVED the current spec; one approval exists, architecture doc finding needs a final check after patch. Any further review round requires owner direction.
- [ ] `docs/compaction.md` distinguishes Esc-cancel batch/nextTurn exception from normal success/failure; archived compaction spec remains unchanged.
- [ ] Burst ≥3 per-source / ≥12 mixed in one provider request at cutoff; no loss/duplicate; transcript metadata one entry per item.
- [ ] Async gates, nextTurn, compaction Esc matrix, input hooks, both Bash paths PASS.
- [ ] Focused suites + root `npm run check` PASS; no `npm test`/full suite.
- [ ] Public API unchanged; no process-crash durability claim.
- [ ] No commit/build/promote/release Li without separate gate.
## Implementation & UAT Receipt (2026-12-03)
- Implementation: EP handoff rounds + parent repair rounds; final commits `946d8d4667` (implementation + fresh-review findings) and `85b701a65f` (UAT regression fix: repeated Esc demotes recovery deliveries to nextTurn), both pushed to `li/stable`.
- Fresh review batch 94531f5a (both NEEDS REVISION, all fixed with parent source verification): Review A ownership/races — batch-collector strand after TUI interrupt (P1), epoch-scoped reclaim, plain clearQueue release of dropped records, agent.ts docstring; Review B spec/coverage — canonicalEntryId for directly appended custom notes, recovery/batch image normalization moved after `before_agent_start` (once-per-record guard), `isIdle` accounts for Agent queues, `waitForIdle` resolves when an admission ends handled.
- UAT regression + fix: repeated Esc re-ran trigger-eligible externals (peer advisory) forever. Now a repeated Esc (recovery pending or aborting the running recovery batch) demotes remaining epoch deliveries to `nextTurn` — content preserved for the next real user prompt; no further provider request. First Esc keeps the single recovery request per this spec. `_pendingNextTurnMessages` widened to `AgentMessage`.
- Final gates: escape-delivery 21/21, interactive-mode-escape PASS, interactive-compaction-queue + auto-compaction 18, compaction-message-queue PASS, agent-session-queue 16, agent-loop 42/42, root `npm run check` PASS, `git diff --check` PASS. Builds `ed6f6c9e9224` (946d8d4667) and `64fdad0cd4ba` (85b701a65f) with T20 re-approval per rebuild; `li --version` matched receipt both times.
- Owner UAT (2026-12-03): PASS — Esc recovery single request, repeated-Esc hard stop with nextTurn preservation, idle trigger, compaction Esc cancel, Bash partial/cancelled semantics.
- Known gaps (accepted): no e2e for cross-epoch queued followUp (`finishTurn` action:end not exposed by the harness; predicate-level fix reviewed); no model-switch ordering test for recovery image normalization.
