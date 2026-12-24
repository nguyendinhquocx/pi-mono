# Owner Bridge Protocol v2

Byte-level contract between the interactive Li TUI (the single writer of a
session) and one local host client. Authority:
`SPEC-2026-12-07-li-prompt-injection` rev6, section A. Implementation:
`src/modes/interactive/owner-bridge-server.ts`.

## Transport

- TCP on `127.0.0.1`, ephemeral port, one exclusive authenticated client.
- Framing: UTF-8 JSON, exactly one object per line, `\n` terminated.
  A trailing `\r` before `\n` is stripped on read. Frames may be fragmented
  or coalesced arbitrarily; the receiver reassembles by line.
- A line longer than 1 MiB (1048576 bytes) destroys the socket immediately,
  with no response. Every in-flight request on that connection becomes
  `unknown` for the client; the client must not retry it blindly.
- Unauthenticated sockets sit in a pending pool of 4 with a 5 s auth timeout;
  a 5th pending socket gets `client_limit`. A second correctly authenticated
  socket while a client is active also gets `client_limit`.

## Discovery (host -> bridge rendezvous)

The bridge publishes two files under `<agentDir>/owner-bridge/`:

- `<pathHash>.token` — 64 lowercase hex chars (32 random bytes) plus `\n`.
- `<pathHash>.json` — one JSON object plus `\n`, exact shape:

```
{"pid":12345,"port":49152,"tokenFingerprint":"<32 hex>","sessionId":"<uuid>","writerState":"idle","protocolVersion":2,"generation":1,"pidStartIdentity":"2026-12-10T08:00:00.000000Z","attachmentStoreDir":"C:\\Users\\x\\.pi\\agent\\owner-bridge-attachments"}
```

| Field | Type | Meaning |
|---|---|---|
| `pid` | number | TUI process id |
| `port` | number | loopback TCP port |
| `tokenFingerprint` | string | first 32 hex chars of `sha256(token)`; proves file ownership without exposing the token |
| `sessionId` | string | canonical session id |
| `writerState` | string | `idle` \| `running` \| `handoff-pending` at publish time (display hint only) |
| `protocolVersion` | number | `2` (breaking: v1 subscribers are refused) |
| `generation` | number | fence generation; starts at 1 on first publish, +1 synchronously at every session rotate and at close, before any await |
| `pidStartIdentity` | string | OS process-start identity of the TUI pid: Windows UTC `…Z` form, Linux `linux-v1:{bootId}:{startTicks}`, otherwise `UNKNOWN` |
| `attachmentStoreDir` | string | absolute directory the host copies prompt images into (see Images) |

`pathHash` is the lowercase hex SHA-256 of the canonical transcript identity
(realpath, normalized separators, Windows case-folded), exported as
`canonicalTranscriptIdentity` from the package entry.

Unpersisted sessions publish nothing; they are indistinguishable from "no
bridge" to the host.

### Publish rules and the A2 deviation (read this)

Publishing is fail-closed. The bridge directory must be a real directory
(not a symlink/reparse point), owner-only on POSIX (`chmod 0700` verified) or
ACL-restricted on Windows: inherited ACEs are stripped, the current account
SID (from `whoami /user`, never env vars) is granted full control, and the
resulting DACL is then enumerated by SID/DOMAIN\\user — any remaining ACE
for another principal (explicit grants survive `/inheritance:r`, including a
same-name account from another domain) fails the publish. Token,
advertisement and temp paths must not be symlinks. The token file is created
with `wx` (never truncated/overwritten). The advertisement is written to a
`wx` temp file in the same directory, its stat identity (dev+ino) recorded,
and its full content verified (token content, pid, fingerprint, generation,
protocol version) BEFORE the rename — rename is the last publish step, and
the final path is re-verified (including inode identity) after it. Any
failure removes only objects this bridge provably created (stat identity /
token content): a pre-existing or swapped-in temp is never truncated or
unlinked. There is no subscribe-only degraded mode: the record is fully
verified at its temp path before rename; a swap between the final identity
re-check and the rename could still publish a different inode than the one
verified (post-rename re-verification detects it only after the fact). The race window spans BOTH
sides of the rename — between the final identity re-check and the rename,
and between the rename and the host's probe (residual A2 fallback); a swap in
either window is compensated by the host probe below, not by the rename.

Remaining window, stated plainly: between the final identity re-check and
the rename — and again between the rename and the host's probe — a local
writer who already has write access to the bridge directory could swap the
file. The host-side probe is the compensating layer — verify
`pid`+`pidStartIdentity` liveness, authenticate with the token, and confirm
`owner.status` binding fields before trusting the session. Content swapped
after rename cannot pass auth (the token is never republished into the
advertisement) but can point the host at a dead or wrong port: a failed
probe is `unverified`, never a fallback write path.

Cleanup on rotate/close/exit removes a discovery file only when its content
proves ownership (`pid` equals this process AND `tokenFingerprint` matches
the token that wrote it, or the token file content equals that token). A
foreign owner's files are never deleted, and nothing is ever deleted by pid
alone. Verification and unlink run synchronously in one JS turn.

Deviation from spec A2 (owner-approved fallback, 2026-12-10): the specified
handle-based primitive — open with `FILE_FLAG_OPEN_REPARSE_POINT`, verify the
DACL via `GetSecurityInfo` on the live handle, publish through the held
handle — is not available from Node's standard library, and this repo carries
no native FFI dependency to reach advapi32. The implementation above is
path-scoped hardening instead. Residual risk, stated plainly: between the
`lstat` checks and the `writeFile`/`rename` syscalls, a local attacker who
can write the bridge directory in the window could swap a path component
(symlink/reparse) so the token or advertisement lands elsewhere; the
read-back verification detects content mismatch afterwards but cannot undo a
write to a swapped target. The pre-existing directory ACL restriction is what
keeps other users out; same-user malware is out of scope for this bridge.
Closing the residual requires a native dependency (e.g. koffi) calling
`CreateFile` + `GetSecurityInfo` on real handles — an owner decision, not yet
made. Do not represent the current state as A2-complete.

## Authentication

First frame from a socket must be:

```
{"type":"auth","token":"<64 hex>"}
```

Success (once, upon taking the single client slot):

```
{"type":"auth_result","success":true,"sessionId":"<uuid>","ownerEpoch":1}
```

Failure destroys the socket after:

```
{"type":"auth_result","success":false,"error":{"code":"auth_failed","message":"owner bridge authentication failed"}}
```

or `client_limit` when the slot/pending pool is taken. Token comparison is
constant-time. A session rotate ends the active client socket and rotates
the token: credentials never survive a session change.

## Requests and responses

All post-auth frames are requests; every response is:

```
{"type":"response","id":"<requestId>","method":"<type>","success":true,"data":{...}}
{"type":"response","id":"<requestId>","method":"<type>","success":false,"error":{"code":"<code>","message":"..."}}
```

`id` is echoed only when the request carried a string `id`.

### `owner.prompt`

Request (all fields required unless noted):

```
{"type":"owner.prompt","id":"<clientMessageId>","mode":"prompt","text":"hello","source":"remote-inject","binding":{"sessionId":"<uuid>","pathHash":"<64 hex>","leaseId":"<32 hex>","ownerEpoch":1,"generation":1},"images":[{"path":"<abs path in attachmentStoreDir>","sha256":"<64 hex>","mime":"image/png","size":12345}]}
```

- `id`: non-empty string; it is the dedupe request id.
- `mode`: `prompt` | `steer` | `followUp`.
- `text`: string; its UTF-8 length must fit the 1 MiB line limit.
- `source`: exactly `remote-inject`.
- `binding`: all five fields, `ownerEpoch`/`generation` non-negative integers.
  The binding is revalidated live (lease registry read, never a cache) before
  processing and again synchronously at the admission commit.
- `images`: optional, at most 4 refs (see Images).

Success `data`:

```
{"admissionState":"scheduled","pendingWork":{"agent_run":true}}
```

`admissionState` is exactly one of:

| Value | Meaning |
|---|---|
| `scheduled` | idle at commit: preflight passed, run start committed. Highest wire state — there is no `started`. |
| `steered` | running at commit, mode `steer`: queued into the active run. |
| `followUp-queued` | running at commit, mode `followUp`: queued after the run. |
| `handled` | an extension input hook consumed the turn; terminal, nothing entered the transcript as a user message. |
| `pending` | dedupe only: an identical request is in flight; no admission happened for this frame. |

Mode mapping is decided by the bridge at commit from the real run state:
idle admits every mode as `scheduled`; running maps `prompt` to the `busy`
error, `steer` to `steered`, `followUp` to `followUp-queued`.

Slash policy is bridge-authoritative on the final post-hook, pre-expansion
text: any text starting with `/` (registered extension command, `/skill:`,
prompt template, unknown slash, or hook-transformed into one) is refused
`slash_not_supported` before any mutation. The host may prefilter as an
optimization but must never decide.

### `owner.abort`

```
{"type":"owner.abort","id":"<clientMessageId>","source":"remote-inject","binding":{...}}
```

The fence is rechecked and the abort signaled in one synchronous segment;
only then is this sent:

```
{"type":"response","id":"<clientMessageId>","method":"owner.abort","success":true,"data":{"accepted":true}}
```

`accepted` means the signal was sent to the captured session generation. It
never claims the run stopped. Waiting for idle happens after the ack and can
never modify it. A stale binding is refused before the signal, so an old
abort can never affect a successor session.

### Typed extension questionnaire UI

`ask_user_question.v1` is an additive capability on the existing authenticated connection. The host first completes `owner.subscribe` with protocol v2, then negotiates:

```
{"type":"owner.ui.subscribe","id":"ui-sub-1","capability":"ask_user_question.v1"}
```

The response includes `supported`, `schemaVersion:1`, `ownerEpoch`, `eventSeq`, `snapshotId`, `receiptCount`, and at most one `pendingRequest`. Snapshot creation and event cursor capture are atomic. The request carries the existing TUI `requestId`, a nested `binding` (`ownerEpoch`, `pathHash`, `sessionId`, `leaseId`, `generation`), `kind`, `schemaVersion`, and typed `payload`. The TUI publishes no questionnaire event until this capability is negotiated. Unsupported capability, duplicate question text, invalid/oversized payload, unavailable owner, or exhausted receipt reservations stays local-only.

Events use the existing stream envelope, not a second connection:

```
{"type":"owner_event","owner_epoch":1,"seq":12,"event":{"type":"extension_ui_request","requestId":"<uuid>","binding":{"ownerEpoch":1,"pathHash":"<hash>","sessionId":"<uuid>","leaseId":"<lease>","generation":1},"kind":"ask_user_question","schemaVersion":1,"payload":{"questions":[]}}}
```

The terminal event is `extension_ui_dismiss` and carries the same `requestId`/`binding`, an `outcome` (`accepted`, `cancelled`, `answered_elsewhere`, `expired`, `generation_stale`, `session_invalidated`, or `owner_closed`) and an optional metadata-only terminal `receipt`. A remote accepted/cancelled receipt includes `winningSubmissionId` and the canonical result fingerprint; local winners do not claim a remote submission.

Response/cancel and activity use the same nested binding. `requestId` is the original custom UI ID; `submissionId` remains unchanged for a retry of the same complete payload.

```
{"type":"owner.ui.respond","id":"response-1","requestId":"<uuid>","submissionId":"<uuid>","binding":{"ownerEpoch":1,"pathHash":"<hash>","sessionId":"<uuid>","leaseId":"<lease>","generation":1},"result":{"answers":[{"questionIndex":0,"kind":"option","value":"Blue"}]}}
{"type":"owner.ui.activity","id":"activity-1","requestId":"<uuid>","binding":{"ownerEpoch":1,"pathHash":"<hash>","sessionId":"<uuid>","leaseId":"<lease>","generation":1}}
```

A normal result has exactly one answer row per question. Single-select rows are `{questionIndex,kind:"option",value}` or `{questionIndex,kind:"custom",text}`; multi-select rows are `{questionIndex,kind:"multi",selectedLabels,customText?}`. `notes` is an optional map keyed by original question text and `overallNote` is optional text. Cancellation is exactly `{cancelled:true,answers:[]}`. Unknown fields, missing/duplicate indexes, mismatched answer kinds, unknown labels, blank required answers, nulls, floats and invalid notes are rejected. Normalization removes blank notes and orders selected labels by the original options before fingerprinting.

Canonical fingerprints are SHA-256 over UTF-8 canonical JSON: object keys sort by Unicode code point, arrays retain order, no whitespace, only quotes/backslashes are escaped and controls use lowercase `\u00xx`. Null and non-integer number values are invalid. Fingerprints are computed after validation and normalization; question/options/answer/note strings are each at most 64 KiB UTF-8. Payload/result bodies are at most 384 KiB and complete UI frames at most 512 KiB. The bridge's existing 1 MiB line guard remains unchanged.

`owner.ui.receipts` pages an immutable `snapshotId` captured by `owner.ui.subscribe`, with `cursor` and `limit` (1-32). A page is at most 64 KiB and contains metadata only: request/submission IDs, binding, fingerprint, outcome and expiry, never answer or note bodies. Snapshot IDs expire after 60 seconds; receipt records expire after 10 minutes. The store is capped at 512 entries. Registering a remote request reserves one terminal slot and requires one additional free slot for a submission; each submission reserves its own slot before validation/commit. Unexpired entries are never evicted; when capacity is insufficient, the questionnaire stays local-only or the answer is rejected `rate_limited`.

Every response/cancel frame is limited to 10 per rolling 10 seconds per connection; activity is limited to one pulse per request every 5 seconds and carries no draft text. Before response/cancel callback and before activity timer reset, the bridge re-reads the live owner status and checks the same session object, session ID, path hash, lease ID, owner epoch and generation, plus that the processing socket is still the active connection. Pending-record equality alone is not authority.

`owner.ui.respond` and `owner.ui.activity` return the existing `response` envelope with `data.status`: `accepted`, `already_answered`, `expired`, `generation_stale`, `not_owner`, `invalid_result`, `submission_conflict`, `rate_limited`, `unauthorized`, or `unsupported`. Successful `owner.ui.subscribe` and `owner.ui.receipts` responses return their snapshot/page shapes above; failed calls carry a status. When the connection rate window allows processing, the same request/submission ID and normalized fingerprint replays its cached acknowledgement; a different normalized payload under the same submission ID returns `submission_conflict`. A rate-limited replay can retry the same pair after `retryAfterMs`. The TUI writes the submission and terminal receipts before `accepted` acknowledgement; the dismiss event may arrive first. A callback returning false means another local resolver won and never reports remote success. A disconnect after send is unknown to the host, not a bridge rejection.

`owner.ui.subscribe`, `owner.ui.receipts`, `owner.ui.respond` and `owner.ui.activity` are strict-field requests. `owner.ui.respond`/`activity` require the existing nested long binding; owner-bridge `leaseId` is only for the authenticated host connection and must not be forwarded to client RPCs. Existing `owner.prompt` and `owner.abort` contracts are unchanged.

### Retained v1 methods

`owner.subscribe` (requires `protocolVersion: 2`, else `protocol_mismatch`;
success data is the owner status plus `resync_required:true`),
`owner.status`, `owner.handoff.begin`, `owner.handoff.cancel`,
`owner.handoff.claim` keep their v1 shapes. Subscriber event frames
(`owner_event`, `owner_epoch_changed`) are unchanged.

## Error codes

`busy`, `slash_not_supported`, `generation_stale`, `not_owner`,
`handoff_pending`, `locked`, `compaction_rejected`, `protocol_mismatch`,
`invalid_request`, `owner_unavailable`, `rate_limited`.

- `generation_stale`: generation, session, lease id, owner epoch or path hash
  changed before commit (definitive; re-read discovery and use a fresh
  binding — never retry the same binding).
- `not_owner`: the session was never owned by this bridge process or
  ownership was already transferred away (definitive).
- `aborted_before_start`: documented extension code. An abort signaled during
  preflight blocks the commit; the turn never starts and never enters the
  transcript. Hosts must treat it as terminal.
- Session-internal `reentrant_not_supported` is mapped to `invalid_request`
  on the wire (message preserved).

## Dedupe state machine

Key: `{sessionId}:${requestId}`. Fingerprint: hex SHA-256 of JSON
`{method, mode, text, binding, images}`.

- miss → in-flight (pinned until settle, no TTL) → `admitted(result)` kept
  for 10 minutes, or `failed(code)` kept for 60 s.
- duplicate in-flight, same fingerprint → success `admissionState:"pending"`.
- duplicate admitted/failed, same fingerprint → the cached ack/error.
- same id, different fingerprint → `invalid_request`.
- cache cap 512 entries; expired entries prune first. A cache still full of
  unexpired (or in-flight) entries refuses new work with `rate_limited`
  (fail-closed) — unexpired entries are never evicted to make room, so the
  10-minute unknown window and 60 s failed TTL always hold.

Binding validation and the fence run before dedupe lookup: a duplicate
carrying a stale binding is refused `generation_stale`, not served the cache.

## Rate limit

At most 10 `owner.prompt` + `owner.abort` frames per connection per rolling
10 s window; excess frames get `rate_limited` and are not processed.

## Nested admission from hooks (session-internal limit)

A prompt/submit issued from inside an input hook on the same session waits a
bounded 6 s for the outer preflight to settle:

- An actually-awaited nested call can never settle (the outer hook is waiting
  on it), so it expires at the bound into `reentrant_not_supported` (wire:
  `invalid_request`) instead of deadlocking.
- A fire-and-forget spawn whose outer hook settles within the bound proceeds
  as a fresh request once the outer preflight completes.
- Accepted limitation: a fire-and-forget spawn from inside a hook that runs
  longer than 6 s is also rejected at the bound, even though it did not block
  the hook. JavaScript offers no way to distinguish awaited from spawned
  nesting at call time; the bounded rejection is the documented trade-off
  (bounded loud failure beats silent deadlock or silent double-start).

## Images (rev6)

Raw bytes never cross the bridge. The host copies every image into
`attachmentStoreDir` (advertised) and sends refs only. Before admission the
bridge verifies, per ref: path is not a symlink; canonical (realpath) path is
strictly inside the store; declared `mime` starts with `image/`; declared
`size` equals the bytes read through an open fd (fstat identity checked
before/after) and is at most 10485760 bytes (10 MiB); `sha256` of the bytes
equals the declared digest. On POSIX the fd is opened with `O_NOFOLLOW`;
on Windows there is no stdlib no-follow open, so the canonical-prefix +
fstat-identity checks are the available barrier (same residual class as the
publish path). Verified bytes become
`{type:"image", data:<base64>, mimeType:<declared mime>}` in the turn.
Any mismatch is a definitive `invalid_request` before commit: no admission,
no transcript entry, no `unknown` state. At most 4 images per turn.

## Lifecycle

- Bridge on/off: default-on for interactive sessions; opt out with
  `LI_NO_OWNER_BRIDGE=1`. A handoff-claim runtime always bridges.
- Session switch/rotate: generation +1 synchronously, token rotated, old
  client socket ended, old discovery removed only if still owned, new
  discovery published. In-flight requests on the ended socket surface to the
  host as `unknown`.
- Close: generation +1, clients destroyed, owned discovery removed, port
  released.

## Consumer obligations (host)

- Treat `scheduled` as the strongest claim available; never display `started`.
- `unknown` is terminal: keep the draft, warn, never auto-retry.
- Re-read discovery after `generation_stale`; never reuse a binding across a
  rotate, a reconnect, or a process restart.
- The bridge is exclusive to one host client by design; other consumers wait
  for `client_limit` backoff.
