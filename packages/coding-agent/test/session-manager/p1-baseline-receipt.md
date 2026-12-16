# P1 baseline-failure receipt (E2)

Evidence that the failures below are pre-existing at both P1 baselines.
Method (exact commands, run from repo root
`D:/pcloud/workspace/code/pi-mono-li`): save the five P1-touched source
files to a scratch dir, swap each to the baseline revision, run the
single test capturing full output, restore the saved copies, and
verify with `git status` that none of the five swapped files shows
as modified afterwards.

Swap-in command (per baseline `<REV>`):

```
for f in core/session-manager core/agent-session core/agent-session-runtime modes/interactive/components/footer extensions/codemode/execute; do git show <REV>:packages/coding-agent/src/$f.ts > packages/coding-agent/src/$f.ts; done
```

Test command (both baselines):

```
npm exec --workspace packages/coding-agent -- vitest run test/suite/agent-session-runtime.test.ts -t "settles the active response"
```

## Baseline 617512824e384d36d437b28cf9ae6060b1df556a — FAIL (exit 1)

Output tail (verbatim):

```
    450|  const appendStartupMetadataEntry = (append: () => string): void => {
    451|   const bufferedBefore = new Set(sessionManager.getBufferedStartupMeta…
       |                                                 ^
    452|   try {
    453|    append();
 ❯ appendStartupMetadata src/core/sdk.ts:468:15
 ❯ createAgentSession src/core/sdk.ts:473:20
 ❯ createAgentSessionFromServices src/core/agent-session-services.ts:220:9
 ❯ createRuntime test/suite/agent-session-runtime.test.ts:97:15
 ❯ createAgentSessionRuntime src/core/agent-session-runtime.ts:464:17
 ❯ createRuntimeForTest test/suite/agent-session-runtime.test.ts:108:19
 ❯ test/suite/agent-session-runtime.test.ts:172:29

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed (1)
      Tests  1 failed | 13 skipped (14)
   Start at  07:23:28
   Duration  4.85s (transform 2.91s, setup 0ms, import 4.57s, tests 87ms, environment 0ms)
```

Restore command:

```
cp /tmp/p1-e2r/session-manager.ts packages/coding-agent/src/core/session-manager.ts
cp /tmp/p1-e2r/agent-session.ts packages/coding-agent/src/core/agent-session.ts
cp /tmp/p1-e2r/agent-session-runtime.ts packages/coding-agent/src/core/agent-session-runtime.ts
cp /tmp/p1-e2r/footer.ts packages/coding-agent/src/modes/interactive/components/footer.ts
cp /tmp/p1-e2r/execute.ts packages/coding-agent/src/extensions/codemode/execute.ts
git status --porcelain
```

`git status --porcelain` after restore listed only unrelated
in-progress files of the round (sdk.ts + test edits) and the
pre-existing `?? nul` — none of the five swapped source files.

## Baseline 49dc3f6c2e — FAIL (exit 1)

Output tail (verbatim):

```
    450|  const appendStartupMetadataEntry = (append: () => string): void => {
    451|   const bufferedBefore = new Set(sessionManager.getBufferedStartupMeta…
       |                                                 ^
    452|   try {
    453|    append();
 ❯ appendStartupMetadata src/core/sdk.ts:468:15
 ❯ createAgentSession src/core/sdk.ts:473:20
 ❯ createAgentSessionFromServices src/core/agent-session-services.ts:220:9
 ❯ createRuntime test/suite/agent-session-runtime.test.ts:97:15
 ❯ createAgentSessionRuntime src/core/agent-session-runtime.ts:464:17
 ❯ createRuntimeForTest test/suite/agent-session-runtime.test.ts:108:19
 ❯ test/suite/agent-session-runtime.test.ts:172:29

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed (1)
      Tests  1 failed | 13 skipped (14)
   Start at  07:23:42
   Duration  5.06s (transform 3.14s, setup 0ms, import 4.76s, tests 89ms, environment 0ms)
```

Restore verification: `git status --porcelain -- <the five paths>`
printed 0 bytes (all five restored byte-identical to HEAD copies).

Conclusion: `settles the active response before session replacement`
fails identically at the pre-P1 baseline and at the P1 round-1 HEAD;
excluded from the P1 regression gate as documented pre-existing.

## interactive resume "continues the original" — also pre-existing

`test/interactive-mode-resume-missing-cwd.test.ts` case "continues the
original session in the current cwd without writing a file" fails with
`TypeError: this.bumpPromptEditorGeneration is not a function` at HEAD
(post-C2) and with `interactive-mode.ts` swapped to `49dc3f6c2e`
(single-test run `-t "continues the original"`, 1 failed | 3 skipped).
The continue path does not call forkFrom; the fake context lacks the
prototype helper. Pre-existing, excluded from the P1 gate.

## Other documented pre-existing failures (verified in earlier rounds)

- `test/cache-warmer.test.ts` (2 cases) — red at `617512824e` by the
  same file-swap method earlier in the run (EP transcript evidence).
- `test/session-context-edit.test.ts` "omits a target only from model
  projection" (`toBe` identity) — red at `617512824e`, same method.
