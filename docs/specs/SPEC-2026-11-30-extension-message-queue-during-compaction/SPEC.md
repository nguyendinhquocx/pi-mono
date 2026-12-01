---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-11-30-extension-message-queue-during-compaction"
status: "archived"
title: "Queue extension messages during compaction"
archived_at: "2026-12-01T11:48:04+07:00"
source_file: "SPEC-2026-11-30-extension-message-queue-during-compaction.md"
source_sha256: "8b461f9850ae1da2d34e454fc95146b788a46ab1227cda3de165b35315c2ab05"
implementation_ref: "1e63f4a7db74bef51593a84fe50ae9f219ee6f0a"
working_tree: "clean"
related_paths: ["packages/coding-agent/src/core/agent-session.ts", "packages/coding-agent/src/modes/interactive/interactive-mode.ts", "packages/coding-agent/docs/compaction.md", "packages/coding-agent/test/agent-session-compaction-message-queue.test.ts", "packages/coding-agent/test/agent-session-interactive-compaction-queue.test.ts", "packages/coding-agent/test/agent-session-auto-compaction-queue.test.ts", "packages/coding-agent/test/interactive-mode-compaction.test.ts"]
---

# Spec: Queue extension messages during compaction

## Context Snapshot
- Project / module: Li/Pi core, `D:\pcloud\workspace\code\pi-mono-li`; current branch `li/stable` at `9435d0336528f2e831e12cac4b8bcd0e4a92f1fb`.
- Stack / runtime: TypeScript, Node ≥22.19, npm workspace; Li and Pi share `AgentSession`/interactive TUI implementation.
- Current behavior: TUI prompts submitted while compaction runs are held by `InteractiveMode.compactionQueuedMessages` and flushed on `compaction_end`. Extension-originated `sendUserMessage()` during manual compaction reaches `prompt()` and is rejected; `sendCustomMessage(..., {triggerTurn:true})` checks `isStreaming`, not compaction, so an idle manual session can start `_startRun()` beside the summarizer. During an auto compaction inside an active run, custom messages may enter the Agent queue, but extension user messages without delivery mode can fail; there is no shared policy across these states.
- Desired behavior: extension results arriving during manual, auto, or overflow-recovery compaction are held until terminal success/failure/cancellation; they must not abort compaction, race a second run, or be silently dropped. Each accepted item is admitted at most once; deterministic pre-admission errors are surfaced, not blindly retried.
- Relevant files to read:
  - `packages/coding-agent/src/core/agent-session.ts` — `sendCustomMessage`, `sendUserMessage`, `prompt`, manual/auto compaction lifecycle, pending queues.
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts` — `compactionQueuedMessages`, `flushCompactionQueue`, `compaction_end`.
  - `packages/coding-agent/test/agent-session-auto-compaction-queue.test.ts` — existing Agent-level queue/compaction precedent.
  - `packages/coding-agent/test/agent-session-auto-compaction-queue.test.ts`, `packages/coding-agent/test/interactive-mode-compaction.test.ts` — deterministic queue and TUI lifecycle patterns; the API_KEY-gated `agent-session-compaction.test.ts` is reference only.
  - `packages/coding-agent/docs/compaction.md` — user-visible compaction behavior.
- Existing constraints:
  - Owner approved the core queue direction (“Queue sau khi nén”); the older compactx spec excluded core changes, so this is a new delta and must not rewrite unrelated Pi behavior.
  - Keep public `ExtensionAPI.sendMessage` / `sendUserMessage` signatures unchanged; do not alter packet format, provider APIs, or terminal cancellation semantics.
  - Before drafting, the `li/stable` checkout was clean; this working spec is the only change in this repo. Repository policy says do not commit unless owner asks and do not build/promote a Li release without the documented review/build gates.

## Objective
- A peer, subagent, ProDesk worker, or other extension result arriving during compaction must not cancel compaction, race a second LLM run against the summarizer, or disappear with a “Cannot submit a prompt while compaction is in progress” error.
- Once compaction ends, each accepted message is admitted at most once against the surviving session projection: the compacted projection on success, or the un-compacted projection on manual cancel/failure (including any overflow-recovery `context_edit` already applied).

## Scope
- In:
  - Add an internal per-session deferred-message queue for extension-originated `sendMessage` and `sendUserMessage` calls while manual/automatic compaction is active or its completion events are being dispatched.
  - Integrate the queue with `InteractiveMode`’s existing TUI compaction queue so submitted TUI prompts are transferred into the core barrier first; only after that handoff completes may any queued turn start. Extension-originated items then retain FIFO order and use existing delivery modes.
  - Drain after terminal compaction events on success, provider failure, or ESC cancellation. Preserve trigger/no-trigger behavior, `steer`/`followUp`, images, custom details, and error reporting; `nextTurn` keeps its existing deferred semantics and is not duplicated.
  - Include queued turn-triggering messages in pending/idle accounting so extensions such as context-guard do not inject a redundant continuation over an already queued result.
  - Add regression tests and document the queue/lifecycle contract.
- Out:
  - Durable persistence across process crash/restart; this is an in-memory admission queue like the existing TUI compaction queue. Do not claim crash-proof delivery.
  - Branch summarization (`/tree`), shell/terminal input, message transport retry, or changes to peer/subagent/ProDesk extension delivery protocols.
  - New public extension API or configuration setting; no changes to context-guard packet or its input-fence contract.
  - Pi package release or Li stable promotion/build. This spec covers source behavior and tests only.

## Thuật ngữ
- `Extension-originated message` = message accepted through `pi.sendMessage()` or `pi.sendUserMessage()`, including worker/peer results; not raw keyboard input.
- `Compaction-active window` = from manual/automatic compaction start until its terminal event handlers finish; includes the `compaction_end` dispatch window so TUI and extension inputs cannot start competing runs.
- `Deferred-message queue` = in-memory FIFO owned by `AgentSession`; `queued` means accepted into that memory queue, while `admitted` means appended to the transcript, put into the Agent queue, or a run has started. A pre-admission failure becomes `failed` and is reported once.
- `TUI compaction queue` = current editor-owned queue for prompts submitted while compaction is active; it remains visible/editable via existing pending-message UI.

## Assumptions
1. TUI-submitted user prompts keep priority over extension results submitted in the same compaction window; extension items preserve FIFO among themselves.
2. Flush after cancellation/failure is intentional. Manual cancellation keeps the original branch; overflow recovery may already have appended a `context_edit` omission before compaction, and that edit remains after failure/cancel.
3. A queued `triggerTurn:false` custom message is appended after compaction without starting a run; `nextTurn` keeps its current next-user-turn semantics.
4. Queue state is process-local. If Li/Pi exits before terminal compaction handling, delivery is not guaranteed; durable outbox/replay needs a separate contract.
5. Delivery means at-most-once admission, not exactly-once completion. Once the normal session/Agent path accepts an item, it is never replayed. A deterministic pre-admission failure is surfaced once; no blind retry.
6. A deferred `sendUserMessage` with explicit `deliverAs` keeps it. If omitted and a run is still active after compaction, use `followUp` so the current tool/run is not interrupted; if idle, start a normal new turn.

## Open Questions
- None for the first version. Keep the queue internal, process-local, user-TUI-first, and FIFO for extension-originated items.

## Approach
- Chọn: `AgentSession` owns a typed deferred queue plus a terminal-dispatch barrier. During manual/automatic/overflow compaction, extension send APIs enqueue immutable snapshots instead of throwing, appending into the pre-compaction transcript, or starting `_startRun()`.
- State cases are explicit: manual compact while idle → after terminal events, admit TUI prompts first then start/queue extension work; pre-prompt/overflow compaction while `_isAgentRunActive` → insert deferred items into that existing run before retry/`continue`, never call `_startRun()`; between-turn auto compaction → insert before the existing queued-message decision; cancellation/failure → process against the surviving branch.
- Keep a completion-dispatch barrier active while `compaction_end` listeners run. `InteractiveMode` registers one synchronous internal handoff participant while attached. At terminal compaction, it transfers a snapshot of its local TUI queue into `AgentSession` and acknowledges immediately after ownership transfer—not after `prompt()` or an LLM run. No participant/headless mode acknowledges an empty batch immediately; transfer error retains the local queue, emits an error, and releases the barrier without waiting forever.
- Drain after the barrier handoff. User TUI prompts are first; extension messages retain admission-order FIFO — the queue drains entries in enqueue order into the Agent's existing admission paths, while actual execution interleaving across mixed `steer`/`followUp`/`triggerTurn`/`nextTurn` modes follows the Agent's existing scheduler (no scheduler redesign). If the Agent run containing compaction is active, explicit `steer`/`followUp` items enter that run's Agent queue before its existing retry/`continue`; no `_startRun()` is started concurrently. For an unmoded deferred `sendUserMessage` while an Agent run remains active, use `followUp`; if idle, start a normal turn. Manual failure/cancel uses the original branch; overflow recovery keeps any earlier `_omitRecoveryAttempt()` context edit.
- Track each item `queued → admitting → admitted|failed`. Keep it in the active queue until normal-session append, Agent queue insertion, or run admission is confirmed. On deterministic pre-admission failure, emit one runtime error and remove it from the active queue as `failed`; do not silently drop or retry blindly. After admission, provider failure never replays it. `hasPendingMessages()`/`isIdle` cover turn-trigger items, prompt preflight, barrier/drain state, and Agent queues without an observability gap. `triggerTurn:false` custom entries append before compactx continuation; `nextTurn` stays in its existing next-prompt queue and does not alone block that continuation.
- Keep public ExtensionAPI signatures unchanged. The core owns the race; patching individual extensions would leave other producers unprotected.

## Risks
- Auto overflow recovery may already have `_omitRecoveryAttempt()` context edits before compaction; cancellation does not restore those edits, and the queue must not create a false compaction entry.
- The barrier must cover pre-prompt `_prepareRun`, active between-turn auto compaction, terminal event dispatch, TUI handoff, and asynchronous prompt admission; overflow `willRetry` queues into the existing run before its `continue`.
- `sendUserMessage` has asynchronous input hooks/auth/image normalization. Define success as session/Agent admission, not completion of an LLM turn; deterministic pre-admission failure must surface once and clear pending state.
- Pending accounting must include trigger-turn queue items and prompt preflight, but not treat only `nextTurn` or `triggerTurn:false` as a blocking turn; no gaps between queue→Agent queue→active run.
- The process-local queue may be lost on crash. Do not report durable delivery or exactly-once completion.
- A queued extension `sendUserMessage` must be deferred before input hooks/command dispatch while compacting; after terminal state, it re-enters the normal handler/auth/image path once.

## Task List

### Task 1: Core deferred-message admission
- Acceptance:
  - During active manual/automatic/overflow compaction and completion dispatch, extension `sendUserMessage` and `sendCustomMessage` do not abort compaction, throw solely because compaction is active, or start an independent agent run. `sendUserMessage` reaches normal input hooks/command dispatch only after compaction ends.
  - Each queued item is snapshotted once; `triggerTurn`, `display`, `details`, images, explicit `steer`/`followUp`, and `nextTurn` semantics survive. A deferred no-mode `sendUserMessage` uses `followUp` only if an Agent run remains active at drain; if idle, it starts a normal turn. `triggerTurn:false` custom entries append after compaction without a run.
  - State transitions `queued→admitting→admitted|failed`; deterministic pre-admission failures surface once and do not wedge pending state; admitted items never replay after provider failure.
  - Pending/idle accounting has no queue/preflight/Agent-queue gap. `nextTurn` and `triggerTurn:false` alone do not block compactx continuation, but are applied before it is delivered.
  - The public ExtensionAPI type signatures remain unchanged.
- Reproduce: `cd D:/pcloud/workspace/code/pi-mono-li/packages/coding-agent && node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/agent-session-compaction-message-queue.test.ts`
- Verify: faux-provider tests cover extension `sendMessage`/`sendUserMessage` during held compaction; no concurrent run; custom no-trigger appends after compact; auth/input-hook/preflight failures surface without silent loss or retry; pending accounting tests distinguish trigger work, `nextTurn`, and no-trigger custom messages.
- Files:
  - `packages/coding-agent/src/core/agent-session.ts` — existing `sendCustomMessage`, `sendUserMessage`, `prompt`, `isIdle`, `hasPendingMessages` are the single admission boundary.
  - `packages/coding-agent/test/agent-session-compaction-message-queue.test.ts` (new, deterministic faux provider) — manual success/cancel/failure admission and no-duplicate tests.
  - `packages/coding-agent/test/agent-session-auto-compaction-queue.test.ts` — pre-prompt/overflow `willRetry` fixture; avoid the API_KEY-gated E2E `agent-session-compaction.test.ts` for new regression cases.

### Task 2: TUI handoff and terminal queue drain
- Depends on: Task 1.
- Acceptance:
  - `InteractiveMode` registers one synchronous handoff participant. On `compaction_end`, it transfers all local TUI queue items to `AgentSession` then acknowledges; the ack never waits for prompt admission or LLM response. Headless/no-participant immediately acknowledges an empty batch; detach/transfer error retains local text, reports the error, and releases the barrier without waiting forever.
  - Success, abort/ESC, and provider-error paths each drain at most once; repeated terminal events never duplicate an admitted message.
  - If TUI and extension prompts arrive together, the complete TUI batch is transferred first; no turn starts before handoff acknowledgment. Then one run at a time processes TUI messages before extension FIFO.
  - During pre-prompt/overflow compaction with `_isAgentRunActive`, explicit `steer`/`followUp` items enter that run's Agent queue before retry/`continue`; unmoded user messages become follow-up work, and `_startRun()` is not called concurrently.
- Reproduce: `cd D:/pcloud/workspace/code/pi-mono-li/packages/coding-agent && node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/agent-session-compaction-message-queue.test.ts test/agent-session-interactive-compaction-queue.test.ts test/agent-session-auto-compaction-queue.test.ts test/interactive-mode-compaction.test.ts`
- Verify: faux streams gate compaction completion; a deterministic integration uses real `AgentSession` and `InteractiveMode` with fake provider/auth and asserts handoff ack resolves after transfer, not after prompt/LLM completion. Cover manual success/cancel, pre-prompt and between-turn auto, overflow `willRetry`, retained recovery edits, headless/empty/error/detach paths, no concurrent run, and one admission per accepted item. Success asserts message follows the compaction entry; cancel/failure assert no new entry and use the surviving projection. Tests do not skip under `API_KEY`.
- Files:
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts` — existing TUI compaction input queue and `compaction_end` flush.
  - `packages/coding-agent/src/core/agent-session.ts` — terminal-state barrier and queue drain.
  - `packages/coding-agent/test/agent-session-auto-compaction-queue.test.ts`, `packages/coding-agent/test/interactive-mode-compaction.test.ts` — existing auto-queue and TUI lifecycle fixtures.
  - `packages/coding-agent/test/agent-session-interactive-compaction-queue.test.ts` (new) — real `AgentSession` + `InteractiveMode` handoff integration with faux provider/auth.

### Task 3: Contract docs and regression verification
- Depends on: Tasks 1–2.
- Acceptance:
  - `docs/compaction.md` states that submitted UI and extension messages are held during compaction and delivered after terminal success/cancel/failure; it documents process-local crash limitation.
  - Focused tests and `npm run check` pass; no API schema changes or changed public method signature.
- Reproduce: `cd D:/pcloud/workspace/code/pi-mono-li && npm run check && cd packages/coding-agent && node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/agent-session-compaction-message-queue.test.ts test/agent-session-interactive-compaction-queue.test.ts test/agent-session-auto-compaction-queue.test.ts test/interactive-mode-compaction.test.ts`
- Verify: new tests use faux auth/provider/promise gates and assert executed test count; `npm run check` and scoped diff check pass. Do not run `npm test` or the full Vitest suite.
- Files:
  - `packages/coding-agent/docs/compaction.md` — existing manual/auto compaction lifecycle docs.
  - Tests listed in Tasks 1–2.

## Checkpoints
- After Task 1: queued message admission succeeds in manual compaction tests; no concurrent run or pre-compaction append.
- After Task 2: terminal success/cancel/failure and `willRetry` admit queued work at most once; TUI-first ordering and compactx no-duplicate behavior pass.
- Before completion: focused tests + `npm run check` PASS; D→C runtime deploy is not in scope; no Li build/promotion without its separate gate.

## External Review Brief
### Reviewer cần phán
- Queue ownership có thật sự chặn cả `sendUserMessage` rejection lẫn `sendCustomMessage` concurrent `_startRun` khi `isStreaming` false nhưng compaction active không?
- Completion barrier có bao phủ manual, auto, overflow, cancellation, failure và `willRetry` mà không flush trùng không?
- TUI-first ordering, existing `steer`/`followUp`/`nextTurn`, `triggerTurn:false`, images/details và custom message persistence có semantics rõ, không bị mất/lặp không?
- `hasPendingMessages`/`isIdle` accounting có ngăn context-guard continuation cạnh tranh mà không wedge session sau terminal event không?
- Tests có deterministically gate race giữa `compaction_end`, TUI queue, extension message, and `before_agent_start` không?
- Process-local crash limitation and at-most-once admission boundary are explicit; no durable/exactly-once completion claim?
### Reviewer nên đọc trước
- Spec này; `agent-session.ts` relevant methods; `interactive-mode.ts` compaction queue; `agent-session-auto-compaction-queue.test.ts`; `interactive-mode-compaction.test.ts`; `docs/compaction.md`.
### Reviewer không cần phán
- Không đổi public extension API, message transport, peer/subagent/prodesk protocol, branch summarization, or durable outbox; không build/promote Li.

## User Test
- Khi đang compact trong Li/Pi, để một extension-originated peer/subagent result tới: không thấy compaction bị abort hay lỗi prompt; sau terminal compact, agent nhận kết quả đúng một lần trong context mới.
- Submit một prompt từ TUI trong cùng cửa sổ: prompt TUI chạy trước; kết quả extension theo sau, không có hai lượt chạy đồng thời.
- Nhấn Esc khi compaction đang chạy: compact bị hủy như hiện tại, nhưng queued result vẫn được nhận sau đó một lần trong context cũ.

## Completion Gates
- [ ] Core/TUI focused tests PASS.
- [ ] `npm run check` PASS.
- [ ] `docs/compaction.md` mô tả behavior và process-local crash boundary.
- [ ] No public API signature changed; no durable delivery claim.
- [ ] Owner review/approve spec trước implementation; repo policy says no commit/build promotion unless separately requested.
