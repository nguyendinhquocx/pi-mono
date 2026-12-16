# P1 baseline-failure receipt (E2)

Evidence that the failures below are pre-existing at both P1 baselines.
Method (exact commands, run from repo root
`D:/pcloud/workspace/code/pi-mono-li`): compute the FULL set of files
that differ between the baseline and HEAD under `src/` plus the one
suite file the test lives in (a partial swap leaves a hybrid checkout
whose failure mode is unrelated compatibility breakage, not the
settle assertion), back them up, swap EACH to the baseline revision,
run the single test capturing full output, restore the backups, and
verify with `git status` that none of the swapped files shows as
modified afterwards. This is a scoped full-diff swap, NOT a pristine
independent checkout: surrounding repo state and `node_modules`
remain at HEAD (package manifests/lockfiles do not differ between
the revisions — verified via `git diff --name-only <rev> HEAD --
packages/coding-agent/package.json package.json package-lock.json`
printing nothing). Untracked/inert files (this receipt, the
resident-eviction suite) are not imported by the runtime suite.

File set for 617512824e (`git diff --name-only 617512824e384d36d437b28cf9ae6060b1df556a HEAD -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts packages/coding-agent/test/suite/harness.ts`):

```
packages/coding-agent/src/core/agent-session-runtime.ts
packages/coding-agent/src/core/agent-session.ts
packages/coding-agent/src/core/sdk.ts
packages/coding-agent/src/core/session-manager.ts
packages/coding-agent/src/core/transcript-write-guard.ts
packages/coding-agent/src/extensions/codemode/execute.ts
packages/coding-agent/src/main.ts
packages/coding-agent/src/modes/interactive/components/footer.ts
packages/coding-agent/src/modes/interactive/interactive-mode.ts
packages/coding-agent/test/suite/agent-session-runtime.test.ts
```

File set for 49dc3f6c2e (`git diff --name-only 49dc3f6c2e HEAD -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts packages/coding-agent/test/suite/harness.ts`):

```
packages/coding-agent/src/core/agent-session-runtime.ts
packages/coding-agent/src/core/agent-session.ts
packages/coding-agent/src/core/sdk.ts
packages/coding-agent/src/core/session-manager.ts
packages/coding-agent/src/core/transcript-write-guard.ts
packages/coding-agent/src/main.ts
packages/coding-agent/src/modes/interactive/interactive-mode.ts
packages/coding-agent/test/suite/agent-session-runtime.test.ts
```

Tag mapping: `6175` = `617512824e384d36d437b28cf9ae6060b1df556a`
(file list: `/tmp/p1-e2r3/files-6175.txt`), `49dc` = `49dc3f6c2e`
(file list: `/tmp/p1-e2r3/files-49dc.txt`). All loops below are
fail-fast (`|| exit 1` / `&&` guards): a failed command aborts the
sequence before any further file is touched, and swap writes go to
a temp file first so a failing `git show` never truncates the
destination. Note: the runs recorded above executed the equivalent
loops with post-hoc status verification; these hardened forms are
the safe reproduction procedure going forward.

```
mkdir -p /tmp/p1-e2r3 && git diff --name-only 617512824e384d36d437b28cf9ae6060b1df556a HEAD -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts packages/coding-agent/test/suite/harness.ts > /tmp/p1-e2r3/files-6175.txt && git diff --name-only 49dc3f6c2e HEAD -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts packages/coding-agent/test/suite/harness.ts > /tmp/p1-e2r3/files-49dc.txt
```

Backup command — HISTORICAL as-run form (once, before any swap;
files-6175.txt is the superset; every listed file byte-compared,
fail-fast). The trap-guarded wrapper further below supersedes this
as the safe reproduction procedure:

```
while IFS= read -r f; do mkdir -p "/tmp/p1-e2r3/backup/$(dirname "$f")" && cp "$f" "/tmp/p1-e2r3/backup/$f" && cmp "$f" "/tmp/p1-e2r3/backup/$f" || exit 1; done < /tmp/p1-e2r3/files-6175.txt
```

Swap-in commands — HISTORICAL as-run form (concrete per tag,
temp-file + mv, fail-fast; superseded by the trap wrapper below):

```
while IFS= read -r f; do git show 617512824e384d36d437b28cf9ae6060b1df556a:"$f" > "$f.tmp-swap" && mv "$f.tmp-swap" "$f" || exit 1; done < /tmp/p1-e2r3/files-6175.txt
while IFS= read -r f; do git show 49dc3f6c2e:"$f" > "$f.tmp-swap" && mv "$f.tmp-swap" "$f" || exit 1; done < /tmp/p1-e2r3/files-49dc.txt
```

Test command (both baselines; HISTORICAL as-run form — in the wrapper
below its exit status is captured and re-exited after restore):

```
npm exec --workspace packages/coding-agent -- vitest run test/suite/agent-session-runtime.test.ts -t "settles the active response"
```

Restore procedure (concrete per tag): each file is restored via a
same-filesystem temp copy that is byte-compared against the backup
BEFORE `mv` replaces the target, and the whole swap/test sequence
runs under a `trap ... EXIT` wrapper so an interruption at any step
(git show, mv, or the test run) still triggers restore; restore
failure is reported loudly on stderr and exits 99 instead of being
masked by the interrupted step's status. Refusing to overwrite an
existing backup dir guards against clobbering the only good copies.
LIMITATION (same claim, read together): an EXIT trap CANNOT run
after SIGKILL, a hard process/machine death, or if the restore
itself is interrupted — those leave swapped files in place. Manual
recovery then (all artifacts live INSIDE the interrupted run's own
backup dir, never shared fixed paths): (1) the interrupted run is
the `/tmp/p1-e2r3/backup-*` directory with the HIGHEST epoch
suffix in its NAME (select by numeric epoch suffix, never by
mtime — an older backup touched recently must not win); if the
wrapper's creation-time `BACKUP_DIR=... RUN_ID=...` log line
survives, that printed path is authoritative. Verify ITS
`BACKUP-COMPLETE` marker (written only after backup + pre-swap
status snapshot completed) — if the newest dir lacks the marker,
its backup is incomplete: report that, never fall back to an older
backup (its snapshot belongs to a different run). Let RUN_ID be
the epoch suffix of that dir's name. (2) For each path in that
dir's `files.txt`, restore via same-filesystem temp
(`$f.restore-tmp.$RUN_ID`): copy backup -> temp, `cmp` temp vs
backup (destination matches backup by construction once the
verified temp is `mv`ed over it). (3) Remove THIS run's own temp
leftovers per listed path, each gated individually: for
`$f.tmp-swap.$RUN_ID` (swap phase) and `$f.restore-tmp.$RUN_ID`
(restore phase) leftovers from a mid-step death, delete only if
that path's destination currently `cmp`-matches its backup — the
run-id suffix ties the temp to this run (a foreign same-named
temp without the suffix is never touched). (4) Capture scoped
`git status` into that same backup
dir and `cmp` it against its `status-before.txt`; only after that
matches may the backup dir be deleted.
(The recorded historical runs used the equivalent explicit
swap/run/restore commands above plus post-hoc status verification;
this wrapper is the hardened reproduction form.)

```
BACKUP_DIR=/tmp/p1-e2r3/backup-$(date +%s)
test ! -e "$BACKUP_DIR" || { echo "backup dir exists, refusing to overwrite: $BACKUP_DIR" >&2; exit 1; }
mkdir -p "$BACKUP_DIR" || exit 1
RUN_ID=$(basename "$BACKUP_DIR" | sed 's/^backup-//')
echo "BACKUP_DIR=$BACKUP_DIR RUN_ID=$RUN_ID"
cp /tmp/p1-e2r3/files-6175.txt "$BACKUP_DIR/files.txt" || exit 1
while IFS= read -r f; do mkdir -p "$BACKUP_DIR/$(dirname "$f")" && cp "$f" "$BACKUP_DIR/$f" && cmp "$f" "$BACKUP_DIR/$f" || exit 1; done < "$BACKUP_DIR/files.txt" || exit 1
STATUS_BEFORE_FILE="$BACKUP_DIR/status-before.txt"
STATUS_AFTER_FILE="$BACKUP_DIR/status-after.txt"
git status --porcelain -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts > "$STATUS_BEFORE_FILE" || exit 1
: > "$BACKUP_DIR/BACKUP-COMPLETE" || exit 1
restore_all() {
  local rc=$?
  trap - EXIT
  local failed=0
  local list_file="$BACKUP_DIR/files.txt"
  [ -r "$list_file" ] || failed=1
  if [ "$failed" -eq 0 ]; then
    while IFS= read -r f; do cp "$BACKUP_DIR/$f" "$f.restore-tmp.$RUN_ID" && cmp "$f.restore-tmp.$RUN_ID" "$BACKUP_DIR/$f" && mv "$f.restore-tmp.$RUN_ID" "$f" || failed=1; done < "$list_file" || failed=1
  fi
  if [ "$failed" -eq 0 ]; then
    # Drop only THIS run's temp leftovers (run-id-suffixed temps of listed
    # paths), each gated on its own destination cmp-matching the backup
    # (restored destinations match by construction via the cmp-verified
    # mv above); foreign temps without this run's suffix stay untouched.
    while IFS= read -r f; do for t in "$f.tmp-swap.$RUN_ID" "$f.restore-tmp.$RUN_ID"; do if [ -e "$t" ] && cmp -s "$f" "$BACKUP_DIR/$f"; then rm -f "$t" || failed=1; fi; done; done < "$list_file" || failed=1
  fi
  git status --porcelain -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts > "$STATUS_AFTER_FILE" || failed=1
  cmp -s "$STATUS_BEFORE_FILE" "$STATUS_AFTER_FILE" || { echo "scoped status differs before/after restore" >&2; failed=1; }
  if [ "$failed" -ne 0 ]; then echo "RESTORE FAILED — backups intact at $BACKUP_DIR" >&2; exit 99; fi
  exit $rc
}
trap restore_all EXIT
while IFS= read -r f; do git show 617512824e384d36d437b28cf9ae6060b1df556a:"$f" > "$f.tmp-swap.$RUN_ID" && mv "$f.tmp-swap.$RUN_ID" "$f" || exit 1; done < "$BACKUP_DIR/files.txt"
npm exec --workspace packages/coding-agent -- vitest run test/suite/agent-session-runtime.test.ts -t "settles the active response"; TEST_RC=$?
# EXIT trap restores all files here and re-exits with $TEST_RC (the test's
# own status), so a failing test still fails the wrapper after restore.
# (49dc run: same wrapper with files-49dc.txt and rev 49dc3f6c2e.)
exit $TEST_RC
```

(49dc run: identical wrapper with `files-49dc.txt` and rev `49dc3f6c2e`;
its restore verification printed the same 0-byte scoped status.)

Restore verification output (both baselines): `0` bytes from
`wc -c` on that scoped status; full `git status --porcelain`
afterwards shows only the pre-existing `?? nul`.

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
      Tests  1 failed | 12 skipped (13)
   Start at  07:42:33
   Duration  13.67s (transform 3.16s, setup 0ms, import 4.91s, tests 8.58s, environment 0ms)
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
      Tests  1 failed | 12 skipped (13)
   Start at  07:42:52
   Duration  13.12s (transform 3.01s, setup 0ms, import 4.70s, tests 8.23s, environment 0ms)
```

Key assertion line (verbatim from both captured logs):
`AssertionError: expected [ 'system', 'user', 'assistant', …(1) ] to deeply equal [ 'system', 'user', 'assistant', …(2) ]`

Conclusion: `settles the active response before session replacement`
fails with the identical assertion in scoped full-diff-swap baseline
checkouts at both revisions (environment at HEAD, per limitation
above); excluded from the P1 regression gate as documented
pre-existing within that scope.

## interactive resume "continues the original" — reported/unverified

`test/interactive-mode-resume-missing-cwd.test.ts` case "continues the
original session in the current cwd without writing a file" was
observed failing with `TypeError: this.bumpPromptEditorGeneration is
not a function` at HEAD (post-C2) and in a single-baseline partial
swap (`interactive-mode.ts` to `49dc3f6c2e`, single-test run
`-t "continues the original"`, 1 failed | 3 skipped) — but that run
captured no full output and used a partial swap, so this receipt does
NOT prove it pre-existing. Downgraded to reported/unverified.

## Not re-proven by this receipt (explicitly downgraded)

- `test/cache-warmer.test.ts` (2 cases) and
  `test/session-context-edit.test.ts` "omits a target only from model
  projection": earlier EP rounds reported them red at `617512824e`
  via the same swap method, but this receipt does NOT re-prove them.
  Treat as reported/unverified until re-run with captured output.
