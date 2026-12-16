# P1 baseline-failure receipt (E2)

Evidence that the failures below are pre-existing at both P1 baselines.
Method (exact commands, run from repo root
`D:/pcloud/workspace/code/pi-mono-li`): back up the six P1-touched
source files, swap EACH to the baseline revision (all six — a partial
swap leaves a hybrid checkout whose failure mode is unrelated
compatibility breakage, not the settle assertion), run the single
test capturing full output, restore the backups, and verify with
`git status` that none of the six swapped files shows as modified.

Backup command (once, before any swap):

```
mkdir -p /tmp/p1-e2r2
cp packages/coding-agent/src/core/session-manager.ts packages/coding-agent/src/core/agent-session.ts packages/coding-agent/src/core/agent-session-runtime.ts packages/coding-agent/src/core/sdk.ts packages/coding-agent/src/modes/interactive/components/footer.ts packages/coding-agent/src/extensions/codemode/execute.ts /tmp/p1-e2r2/
```

Swap-in command (per baseline `<REV>`):

```
for f in core/session-manager core/agent-session core/agent-session-runtime core/sdk modes/interactive/components/footer extensions/codemode/execute; do git show <REV>:packages/coding-agent/src/$f.ts > packages/coding-agent/src/$f.ts; done
```

Test command (both baselines):

```
npm exec --workspace packages/coding-agent -- vitest run test/suite/agent-session-runtime.test.ts -t "settles the active response"
```

Restore command (both baselines):

```
cp /tmp/p1-e2r2/session-manager.ts packages/coding-agent/src/core/session-manager.ts
cp /tmp/p1-e2r2/agent-session.ts packages/coding-agent/src/core/agent-session.ts
cp /tmp/p1-e2r2/agent-session-runtime.ts packages/coding-agent/src/core/agent-session-runtime.ts
cp /tmp/p1-e2r2/sdk.ts packages/coding-agent/src/core/sdk.ts
cp /tmp/p1-e2r2/footer.ts packages/coding-agent/src/modes/interactive/components/footer.ts
cp /tmp/p1-e2r2/execute.ts packages/coding-agent/src/extensions/codemode/execute.ts
git status --porcelain -- packages/coding-agent/src/core/session-manager.ts packages/coding-agent/src/core/agent-session.ts packages/coding-agent/src/core/agent-session-runtime.ts packages/coding-agent/src/core/sdk.ts packages/coding-agent/src/modes/interactive/components/footer.ts packages/coding-agent/src/extensions/codemode/execute.ts
```

Restore verification output: empty (0 bytes) after the 49dc run;
after the 6175 run the same scoped status was likewise empty for the
six paths (unrelated in-progress files elsewhere in the tree were
not part of the swap set).

## Baseline 617512824e384d36d437b28cf9ae6060b1df556a — FAIL (exit 1)

Output tail (verbatim):

```
    "assistant",
    "toolResult",
-   "assistant",
  ]

 ❯ test/suite/agent-session-runtime.test.ts:208:62
    206|    .getEntries()
    207|    .filter((entry) => entry.type === "message");
    208|   expect(outgoingEntries.map((entry) => entry.message.role)).toEqual([
       |                                                              ^
    209|    "system",
    210|    "user",

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed (1)
      Tests  1 failed | 13 skipped (14)
   Start at  07:35:06
   Duration  14.58s (transform 3.52s, setup 0ms, import 5.58s, tests 8.76s, environment 0ms)
```

## Baseline 49dc3f6c2e — FAIL (exit 1)

Output tail (verbatim):

```
    "assistant",
    "toolResult",
-   "assistant",
  ]

 ❯ test/suite/agent-session-runtime.test.ts:208:62
    206|    .getEntries()
    207|    .filter((entry) => entry.type === "message");
    208|   expect(outgoingEntries.map((entry) => entry.message.role)).toEqual([
       |                                                              ^
    209|    "system",
    210|    "user",

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed (1)
      Tests  1 failed | 13 skipped (14)
   Start at  07:35:29
   Duration  13.61s (transform 3.02s, setup 0ms, import 4.68s, tests 8.68s, environment 0ms)
```

Conclusion: `settles the active response before session replacement`
fails with the identical assertion at the pre-P1 baseline and at the
P1 round-1 HEAD; excluded from the P1 regression gate as documented
pre-existing.

## interactive resume "continues the original" — also pre-existing

`test/interactive-mode-resume-missing-cwd.test.ts` case "continues the
original session in the current cwd without writing a file" fails with
`TypeError: this.bumpPromptEditorGeneration is not a function` at HEAD
(post-C2) and with `interactive-mode.ts` swapped to `49dc3f6c2e`
(single-test run `-t "continues the original"`, 1 failed | 3 skipped).
The continue path does not call forkFrom; the fake context lacks the
prototype helper. Pre-existing, excluded from the P1 gate.

## Not re-proven by this receipt (explicitly downgraded)

- `test/cache-warmer.test.ts` (2 cases) and
  `test/session-context-edit.test.ts` "omits a target only from model
  projection": earlier EP rounds reported them red at `617512824e`
  via the same swap method, but this receipt does NOT re-prove them.
  Treat as reported/unverified until re-run with captured output.
