# P1 baseline-failure receipt (E2)

Evidence that the failures below are pre-existing at both P1 baselines,
produced by temporarily swapping the five P1-touched source files
(`src/core/session-manager.ts`, `src/core/agent-session.ts`,
`src/core/agent-session-runtime.ts`,
`src/modes/interactive/components/footer.ts`,
`src/extensions/codemode/execute.ts`) to the baseline revision with
`git show <rev>:<path> > <path>`, running the single test, then
restoring the working copies. Working tree verified clean afterwards
(`git status --porcelain` shows only the pre-existing `?? nul`).

## agent-session-runtime settle test — FAILS at both baselines

Command (run from repo root, once per baseline after the file swap):

```
npm exec --workspace packages/coding-agent -- vitest run test/suite/agent-session-runtime.test.ts -t "settles the active response"
```

Baseline `617512824e384d36d437b28cf9ae6060b1df556a` output (tail):

```
  [
    "system",
    "user",
    "assistant",
    "toolResult",
-   "assistant",
  ]

 ❯ test/suite/agent-session-runtime.test.ts:208:62

 Test Files  1 failed (1)
      Tests  1 failed | 12 skipped (13)
   Start at  06:46:40
   Duration  13.12s (transform 3.05s, setup 0ms, import 4.70s, tests 8.25s, environment 0ms)
```

Baseline `49dc3f6c2e` output (tail): identical assertion failure at
`agent-session-runtime.test.ts:208`, `Tests 1 failed | 12 skipped (13)`.

Conclusion: `settles the active response before session replacement`
is red before P1 and at the P1 round-1 HEAD; it is excluded from the
P1 regression gate as a documented pre-existing failure, not by
comment claim alone.

## Other documented pre-existing failures (verified in earlier rounds)

- `test/cache-warmer.test.ts` (2 cases) — red at `617512824e` by the
  same file-swap method earlier in the run (EP transcript evidence).
- `test/session-context-edit.test.ts` "omits a target only from model
  projection" (`toBe` identity) — red at `617512824e`, same method.

## interactive resume "continues the original" — also pre-existing

`test/interactive-mode-resume-missing-cwd.test.ts` case "continues the
original session in the current cwd without writing a file" fails with
`TypeError: this.bumpPromptEditorGeneration is not a function` at both
HEAD (post-C2) and with `interactive-mode.ts` swapped to `49dc3f6c2e`
(single-test run `-t "continues the original"`, 1 failed | 3 skipped).
The continue path does not call forkFrom; the fake context lacks the
prototype helper. Pre-existing, excluded from the P1 gate.
