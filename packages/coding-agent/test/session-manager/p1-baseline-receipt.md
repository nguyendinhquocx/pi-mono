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
backup dir, never shared fixed paths): (1) Identify the run by the
`BACKUP_DIR=... RUN_ID=...` line the wrapper prints at creation —
that printed path is authoritative; epoch/mtime heuristics are
never selection criteria. If that line is unavailable, enumerate
dirs with `BACKUP-COMPLETE` but no `RECOVERED` marker: exactly one
-> that is the run (its epoch suffix is then only its identifier);
zero -> nothing unresolved, report; more than one -> STOP, list
the candidates, do not choose. The chosen dir must contain its
own `BACKUP-COMPLETE` marker (written only after backup + pre-swap
status snapshot completed); never substitute another run's backup.
Let RUN_ID be the epoch suffix of that dir's name. Also remove a
stale wrapper lock if present: `/tmp/p1-e2r3/wrapper.lock` holding
a dead pid (check the `owner` file's pid with `kill -0`) may be
deleted manually ONLY after confirming no wrapper process lives;
the wrapper itself never removes a foreign lock. (2) Process this
run's temps by MANIFEST ownership: `temps.txt` holds `(path,
sha256)` pairs recorded after each temp's content was written and
verified, before its `mv` (the manifest line is removed right
after a successful `mv`, freeing the pathname). For each pair:
if the temp path no longer exists, skip it (normal after `mv`);
if it exists and its current sha256 matches the recorded hash,
delete it (hash equality proves CONTENT identity with the temp
this run recorded, NOT provenance: a foreign recreation with
identical bytes is indistinguishable by hash, and deleting it
still loses that pathname/file even though its bytes equal this
run's artifact — an accepted limitation of the hash gate, stated
plainly here; provenance against a concurrent foreign writer
racing between the hash check and the delete is likewise NOT
proven and remains a documented residual race); if the hash
differs, STOP and report that path — never
delete it. A temp NOT in the manifest is never touched (a crash
between exclusive create and manifest append leaves such an
unrecorded leftover — accepted rac, recovery leaves it alone).
(3) For each path in that dir's `files.txt`, restore via same-
filesystem temp (`$f.restore-tmp.$RUN_ID`): if the temp path
already exists, STOP and report; otherwise create it exclusively
(`set -C` noclobber empty create — successful creation is the
ownership point), write the backup content, `cmp` temp vs backup,
record `(path, sha256(temp))` in `temps.txt`, `mv` over the
target, then remove its manifest line. Record manual-recovery
temps in the same manifest the same way. (4) Capture scoped
`git status` into that same backup dir and `cmp` it against its
`status-before.txt`; on match write `RECOVERED` there — only then
may the backup dir be deleted. A new wrapper run refuses to start
while any backup dir has `BACKUP-COMPLETE` without `RECOVERED`.
Scope of the no-fresh-snapshot guarantee: it holds only among
wrapper instances honoring the same `/tmp/p1-e2r3/wrapper.lock`
mutex; manual swaps performed outside the wrapper are not covered.
(The recorded historical runs used the equivalent explicit
swap/run/restore commands above plus post-hoc status verification;
this wrapper is the hardened reproduction form.)

```
# Exclusive whole-wrapper mutex (atomic mkdir). Held from before the
# unresolved-backup pre-check until after RECOVERED is written; the
# EXIT trap releases it on every normal exit path. A second wrapper
# cannot interleave its pre-check/backup/snapshot/swap with this one.
set -o pipefail
LOCKDIR=/tmp/p1-e2r3/wrapper.lock
if ! mkdir "$LOCKDIR" 2>/dev/null; then echo "wrapper lock held by: $(cat "$LOCKDIR/owner" 2>/dev/null) — refusing to start; stale-lock manual removal per receipt recovery section" >&2; exit 1; fi
printf 'pid=%s epoch=%s created=%s\n' "$$" "$(date +%s)" "$(date -Is)" > "$LOCKDIR/owner" || { echo "owner record write failed; releasing own lock" >&2; rm -rf "$LOCKDIR"; exit 1; }
for d in /tmp/p1-e2r3/backup-*; do [ -d "$d" ] || continue; if [ -e "$d/BACKUP-COMPLETE" ] && [ ! -e "$d/RECOVERED" ]; then echo "unresolved backup from an interrupted run: $d — run manual recovery first" >&2; rm -rf "$LOCKDIR"; exit 1; fi; done
mkdir -p /tmp/p1-e2r3 || { rm -rf "$LOCKDIR"; exit 1; }
BACKUP_DIR=/tmp/p1-e2r3/backup-$(date +%s)
test ! -e "$BACKUP_DIR" || { echo "backup dir exists, refusing to overwrite: $BACKUP_DIR" >&2; rm -rf "$LOCKDIR"; exit 1; }
mkdir -p "$BACKUP_DIR" || { rm -rf "$LOCKDIR"; exit 1; }
RUN_ID=$(basename "$BACKUP_DIR" | sed 's/^backup-//')
echo "BACKUP_DIR=$BACKUP_DIR RUN_ID=$RUN_ID"
TEMPS_MANIFEST="$BACKUP_DIR/temps.txt"
: > "$TEMPS_MANIFEST" || { rm -rf "$LOCKDIR"; exit 1; }
cp /tmp/p1-e2r3/files-6175.txt "$BACKUP_DIR/files.txt" || { rm -rf "$LOCKDIR"; exit 1; }
while IFS= read -r f; do mkdir -p "$BACKUP_DIR/$(dirname "$f")" && cp "$f" "$BACKUP_DIR/$f" && cmp "$f" "$BACKUP_DIR/$f" || { rm -rf "$LOCKDIR"; exit 1; }; done < "$BACKUP_DIR/files.txt" || { rm -rf "$LOCKDIR"; exit 1; }
STATUS_BEFORE_FILE="$BACKUP_DIR/status-before.txt"
STATUS_AFTER_FILE="$BACKUP_DIR/status-after.txt"
git status --porcelain -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts > "$STATUS_BEFORE_FILE" || { rm -rf "$LOCKDIR"; exit 1; }
: > "$BACKUP_DIR/BACKUP-COMPLETE" || { rm -rf "$LOCKDIR"; exit 1; }
restore_all() {
  local rc=$?
  trap - EXIT
  local failed=0
  local list_file="$BACKUP_DIR/files.txt"
  [ -r "$list_file" ] || failed=1
  [ -r "$TEMPS_MANIFEST" ] || failed=1
  if [ "$failed" -eq 0 ]; then
    while IFS= read -r f; do
      local tmp="$f.restore-tmp.$RUN_ID"
      if [ -e "$tmp" ]; then echo "restore temp already exists, refusing to overwrite: $tmp" >&2; failed=1; break; fi
      # Exclusive create FIRST (ownership point); manifest (path,hash)
      # recorded only after content is written+verified, before mv; the
      # manifest line is removed right after mv frees the pathname.
      ( set -C; : > "$tmp" ) || { failed=1; break; }
      cat "$BACKUP_DIR/$f" > "$tmp" && cmp "$tmp" "$BACKUP_DIR/$f" || { failed=1; break; }
      local tmphash
      tmphash=$(sha256sum "$tmp" | cut -d' ' -f1) || { failed=1; break; }
      printf '%s\t%s\n' "$tmp" "$tmphash" >> "$TEMPS_MANIFEST" || { h=$(sha256sum "$tmp" | cut -d' ' -f1) && [ "$h" = "$tmphash" ] && rm -f "$tmp"; failed=1; break; }
      if mv "$tmp" "$f"; then
        awk -v t="$tmp" '$1 != t' "$TEMPS_MANIFEST" > "$TEMPS_MANIFEST.tmp" && mv "$TEMPS_MANIFEST.tmp" "$TEMPS_MANIFEST" || failed=1
      else
        failed=1; break
      fi
    done < "$list_file" || failed=1
  fi
  if [ "$failed" -eq 0 ]; then
    # Drop only manifest-recorded temps whose CURRENT sha256 still matches
    # the hash recorded at creation (content-identical to this run's temp;
    # a recreated pathname with different content is reported, never
    # deleted; the hash->rm window itself remains a documented race).
    while IFS="$(printf '\t')" read -r t expected_hash; do
      [ -e "$t" ] || continue
      local actual_hash
      actual_hash=$(sha256sum "$t" | cut -d' ' -f1) || { failed=1; break; }
      if [ "$actual_hash" = "$expected_hash" ]; then rm -f "$t" || failed=1; else echo "temp hash mismatch, refusing to delete: $t" >&2; failed=1; break; fi
    done < "$TEMPS_MANIFEST" || failed=1
  fi
  git status --porcelain -- packages/coding-agent/src packages/coding-agent/test/suite/agent-session-runtime.test.ts > "$STATUS_AFTER_FILE" || failed=1
  cmp -s "$STATUS_BEFORE_FILE" "$STATUS_AFTER_FILE" || { echo "scoped status differs before/after restore" >&2; failed=1; }
  if [ "$failed" -ne 0 ]; then echo "RESTORE FAILED — backups intact at $BACKUP_DIR" >&2; rm -rf "$LOCKDIR"; exit 99; fi
  : > "$BACKUP_DIR/RECOVERED" || { echo "RESTORE OK but RECOVERED marker write failed — backups intact at $BACKUP_DIR" >&2; rm -rf "$LOCKDIR"; exit 99; }
  rm -rf "$LOCKDIR" || { echo "lock release failed: $LOCKDIR" >&2; exit 99; }
  exit $rc
}
trap restore_all EXIT
while IFS= read -r f; do
  tmp="$f.tmp-swap.$RUN_ID"
  [ ! -e "$tmp" ] || { echo "swap temp already exists, refusing to overwrite: $tmp" >&2; exit 1; }
  # Exclusive create FIRST (ownership point); manifest (path,hash) only
  # after content is written+verified, before mv; line removed after mv.
  ( set -C; : > "$tmp" ) || exit 1
  git show 617512824e384d36d437b28cf9ae6060b1df556a:"$f" > "$tmp" || exit 1
  git show 617512824e384d36d437b28cf9ae6060b1df556a:"$f" | cmp - "$tmp" || exit 1
  tmphash=$(sha256sum "$tmp" | cut -d' ' -f1) || exit 1
  printf '%s\t%s\n' "$tmp" "$tmphash" >> "$TEMPS_MANIFEST" || { h=$(sha256sum "$tmp" | cut -d' ' -f1) && [ "$h" = "$tmphash" ] && rm -f "$tmp"; exit 1; }
  mv "$tmp" "$f" || exit 1
  awk -v t="$tmp" '$1 != t' "$TEMPS_MANIFEST" > "$TEMPS_MANIFEST.tmp" || exit 1
  mv "$TEMPS_MANIFEST.tmp" "$TEMPS_MANIFEST" || exit 1
done < "$BACKUP_DIR/files.txt"
npm exec --workspace packages/coding-agent -- vitest run test/suite/agent-session-runtime.test.ts -t "settles the active response"; TEST_RC=$?
# EXIT trap restores all files here and re-exits with $TEST_RC (the test's
# own status), so a failing test still fails the wrapper after restore.
# (49dc run: same wrapper with files-49dc.txt, rev 49dc3f6c2e, and its
# list copied into that run's BACKUP_DIR/files.txt the same way.)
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
