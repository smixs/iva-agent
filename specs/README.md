# TLA+ models

The repository keeps bounded models, one per section below: the directory lock (`FileLock`), the night writer
(`NightWriter`), the update lock, the update run, the update job of the menu, the update branch and the update
floor (`UpdateLock`, `UpdateRun`, `UpdateJob`, `UpdateBranch`, `UpdateFloor`), restart recovery (`RestartRecovery`),
the half-hourly proactive run (`Proactive`), plugin proposals and plugin modes (`PluginProposal`, `PluginMode`),
the nightly backup against an oversized vault file and the commit of the vault (`BrainOversize`, `VaultCommit`),
the draft stop of a turn, the tap on a model's button and the drain of the Bridge
queue in batches (`DraftStop`, `ButtonTap`, `QueueDrain`), the userbot login (`UserbotLogin`),
the launchd unit (`LaunchdUnit`), the helper run, its outcome and the goal check (`Helpers`, `GoalCheck`), the chat
record (`ChatRecord`), the status message of a long turn (`ProgressMessage`), the reminder row and its turn (`ReminderLifecycle`, `TurnLifecycle`), the session and turn lifecycle of iva-core with its event stream contract (`SessionTurn`), the reset intent of a
private chat (`ResetEpoch`), the run of a schedule (`JobRun`), the law that no error reaches the user (`NoErrorToUser`), and Antigravity ACP lifecycle,
auto-compaction and durable rotation across restarts (`AcpSessionLifecycle`, `AcpCompactionRotation`). Run them from a temporary directory because TLC writes state files beside the model. Every `*-check.sh` takes `tlc` from `PATH`, and `~/.local/bin/tlc` otherwise; `TLC=` names another path, `TLC_TIMEOUT` and `JAVA_TOOL_OPTIONS` set the time and the heap.

## OutboundText

`OutboundText.tla` checks that the trusted transform (or its rollback to the original) runs before the outbound Gate. It models one piece of a Telegram reply: rich → HTML → plain can progress only on a confirmed refusal. A lost receipt stops the send because Telegram may have created a copy. A refusal at plain exhausts the fallback for that piece. `NoDuplicate` bounds actual copies; `NoSilentLoss` requires an Agent wake on termination with either an unknown outcome or a final refusal; `PendingWakeLogged` requires a pending wake to reach that record under fairness of the wake step. The wake is a handoff to the agent, not a retry. The model does not count pieces across a reply: the channel wakes the agent once after Outbox reports failure, even if other pieces were confirmed.

Run `specs/outbound-text-check.sh` for the model and all mutants. Blind retry violates `NoDuplicate`; silent unknown and silent refusal each violate `NoSilentLoss`. The plugin mutants exercise `GateAfterPlugin` and `FailureRollback`. `agent/lib/outbox.test.ts` exercises the transport through loopback fetch; `scripts/telegram-rich-replies.test.ts` checks the wake through `message.completed`, including partial delivery.

## FileLock

`FileLock.tla` models the directory lock, owner token, heartbeat, stale takeover, crashes and bounded event-loop delay. The configurations vary process count, stale interval, deadline and synchronous holders:

- `FileLock.cfg`
- `FileLock-2p.cfg`
- `FileLock-deadline.cfg`
- `FileLock-hold.cfg`
- `FileLock-lag.cfg`
- `FileLock-slow.cfg`
- `FileLock-sync-slow.cfg`
- `FileLock-witness.cfg`

Example:

```sh
d=$(mktemp -d)
cp specs/FileLock.tla specs/FileLock.cfg "$d"/
(cd "$d" && tlc -workers 2 -deadlock -config FileLock.cfg FileLock.tla)
```

The model assumes that a live asynchronous holder's event loop runs often enough to refresh the lock before the stale threshold. A fully stopped process can still lose the lock after that threshold. Filesystem errors and unknown directory members are outside the model and covered by executable tests.

## NightWriter

`NightWriter.tla` models one writer under the memory lock: a model call whose answer is cached before any write, a whole-section replacement guarded by the file hash read for the call, an owner edit racing the night, commit-gated readiness, a crash at any step and restart, and an ordered queue of days. On a hash mismatch nothing is written, the answer is dropped, the Card gets `truth_pending` and the day still closes; the call repeats next night.

`Check`, `SavePost`, `Recheck` and `Replace` are separate steps. The night rereads the Card after saving its answer to the day cache. Cooperating Iva writers share the Card lock; a direct owner save can occur between filesystem operations. `HumanPublishStable` explicitly assumes a stable file from the final reread through the atomic rename. With that assumption disabled, `NightWriter-publish-window.cfg` demonstrates the remaining direct-edit window; `NightWriter-save-window.cfg` demonstrates publication without the reread. `night-writer-check.sh` checks those witnesses and the positive `NightWriter.cfg`. Card drafts, pending facts, daily summaries and periods have separate executable tests.

```sh
d=$(mktemp -d)
cp specs/NightWriter.tla specs/NightWriter.cfg "$d"/
(cd "$d" && tlc -workers 2 -config NightWriter.cfg NightWriter.tla)
```

Checked invariants:

1. `FileNeverPartial`: the visible file is always one complete old, new or owner version.
2. `ReadyOnlyAfterCommit`: a ready day has passed the commit state.
3. `HumanEditWins`: an observed owner edit is not overwritten by the night.
4. `NoSecondCall`: a restart reuses the cached answer; a second paid call happens only when the crash hit the call itself.
5. `QueueDrains`: with the stated fairness assumptions, the bounded queue reaches zero.

Mutants that must fail: the hash check removed (`HumanEditWins`), restart without the cache (`NoSecondCall`), readiness without a commit (`ReadyOnlyAfterCommit`). After a restart an uncommitted new file is committed first, before any call — the production contract of the night's opening sweep.

## UpdateLock

`UpdateLock.tla` separates abandoned-owner inspection, rename, owner comparison,
restoration, mkdir and publication. `UpdateLock.cfg` and `UpdateLock-ownerless.cfg`
check two new contenders with recorded and missing owners. The ownerless model
distinguishes an old empty directory from the fresh `mkdir → owner.json` publication
window; `UpdateLock-ownerless-unsafe.cfg` shows two holders when null contents are
accepted without checking freshness. `UpdateLock-by-path.cfg`, `UpdateLock-mixed.cfg`
and `UpdateLock-three.cfg` retain witnesses for path deletion, legacy contenders
and a third contender in the restore window. Run `sh specs/update-lock-check.sh`.
Actual milliseconds, process liveness and crashes during displacement are covered
by executable tests and the accepted residual windows in `docs/tech-debt.md` §18.

## UpdateRun

`UpdateRun.tla` models one update run as the steps of `scripts/update-finish.ts` and `scripts/lib/version-update.ts`: the journal written before the first stop, the stop of every writer, the quarantine of session state, migrations and the vault cleanup, the flip of `current`, the candidate's start with the units handed back from the snapshot, the answer on the installation's port, the settle of `active.json` and the final cleanup. The process can be killed between any two steps (`Kill`) and started again (`Retry`): with the journal on disk a retry continues at the phase written there and takes the unit snapshot and the quarantine paths from it, without it (the code before the repair) a retry snapshots the stopped units as "how it was". The lock is `UpdateLock.tla` and exact unit restoration is `LaunchdUnit.tla` (`RestoreExact` assumes the snapshot survived, which is what this model is about); neither is repeated here.

Checked invariants, by the numbering of the task that produced them:

1. `AnswersAtRest`: after any break and retry either the previous or the new version answers.
2. `UnitsReturn`: a unit that ran before the update runs after it — on success, on a rollback and on a break with a retry — or the owner was told why it stays off (a userbot whose environment cannot be rebuilt).
3. `SessionsAccounted`: session state is either back in place or moved to a path that is written down.
4. `PinnedAnswered`: `active.json` names only a version that answered.
5. `FinalOnlyWhenPinned`: the journal publishes `settled` only after `active.json` names the candidate. These are separate disk writes; UpdateJob can observe either boundary.

`update-run-check.sh` checks the green configuration and one witness per invariant:

- `UpdateRun-memory-units.cfg`: the snapshot of the units lives in the memory of the process (the code before the repair) — `UnitsReturn`; the same run loses the quarantine paths.
- `UpdateRun-retry-forgets.cfg`: the journal is written and the retry does not read it — `UnitsReturn`.
- `UpdateRun-unrecorded-trash.cfg`: the quarantine moves state and writes no path — `SessionsAccounted`.
- `UpdateRun-journal-first.cfg`: the journal publishes `settled` before `active.json` — `FinalOnlyWhenPinned` (R1). `scripts/update-pin.test.ts` exercises the same boundary through the real UpdateJob consumer.
- `UpdateRun-settle-first.cfg`: `active.json` is written before the candidate answered — `PinnedAnswered`.
- `UpdateRun-rollback.cfg`: the candidate does not come up and the userbot's environment cannot be rebuilt — no error: the units that ran come back, and the userbot stays off with a reason.

Outside the model: the lock itself and the takeover of an abandoned one (`UpdateLock.tla`); what "a unit runs" means on systemd and launchd and how `restore` sets exactly what was captured (`LaunchdUnit.tla`); building and probing the candidate, which happens before the move and touches no shared state; the removal of old versions and of the retired checkout after the answer. `scripts/update-run-kill.test.ts` runs the real updater in a hermetic installation, kills it with `SIGKILL` from inside the step it interrupts (the fake `systemctl`, a migration and the vault cleanup of the candidate), starts it again and checks the units, the quarantine and the version. The fix ships in the release that carries it and runs in the new half of the update, so it acts from the update that installs 0.5.12 on: `update-finish` of the version being installed is the process that writes the journal, and the retry after a break runs the same version's file again. A run started by the CLI of 0.5.0–0.5.11 leaves no journal for the versions before 0.5.12 and is covered by the executable test alone.

## UpdateJob

`UpdateJob.tla` models the update job of the menu: the tap writes the job, the updater flips `current`, starts the candidate, settles `active.json` and writes its outcome, and can be killed between any two of those. The Bridge — the process the restart brings up — watches the job and says the final: from the run's journal (`UpdateRun.tla`; the "settled" phase is written after the answer and after the settle), from the four sources for a run started by a version without a journal (the `current` symlink with `active.json` and the failure list, an update from 0.5.0 to 0.5.11), or, when the deadline runs out, with "did not finish".

Checked invariants:

1. `FinalOnlyWhenPinned`: "✅ old → new" appears only when the new version is pinned and answered.
2. `NoEndlessWatch`: every job gets a final within a bounded time and the watch never outlives it.
3. `ShownOnce`: the final is shown once.

`update-job-check.sh` checks the green configuration, `UpdateJob-no-journal.cfg` (a run started by a version without a journal: the four sources, no error), and two witnesses: `UpdateJob-symlink-only.cfg` draws the final from the `current` symlink alone — `FinalOnlyWhenPinned`; `UpdateJob-shown-twice.cfg` lets the job file outlive the final — `ShownOnce`.

Outside the model: the liveness of the Bridge itself (systemd restarts it), delivery to Telegram and its retries (`reporter.complete`), the exact wording of the screen, and the TTL in milliseconds, which is the model's `Deadline` in ticks. `scripts/poller/update-reconcile.test.ts` covers the journal verdict, the "did not finish" screen and the unproved move on the real Bridge code.

## UpdateBranch

`UpdateBranch.tla` models the Update branch of ADR-0018: the owner's choice written into the install repository and the mirror every update reads its branch from, a break between the two writes, a rollback that fails, and a read that reconciles. The record is the installation's own repository; the mirror is its cache, and reading reconciles the cache with the record.

Checked invariants:

1. `OneRecord`: the branch read for the update is the owner's choice.
2. `AgreeAfterRead`: after a read the install repository and the mirror agree — a divergence does not outlive the next read.
3. `NotBelow`: an update never moves the installation to an older release (ADR-0018).

`update-branch-check.sh` checks `UpdateBranch.cfg`, `UpdateBranch-partial.cfg` (a failed rollback that the next read repairs: no error), and witnesses: `UpdateBranch-one-sided.cfg` (a write to the installation only, no repair at read — `OneRecord` and `AgreeAfterRead`) and `UpdateBranch-back.cfg` (`NotBelow`). Outside the model: the network and the availability of the branch (`BranchUnavailableError`), tag selection, and that one `git config` write is atomic while two are not — that window is the model. `scripts/lib/update-channel.test.ts` covers the reconciliation on the real reader.

## UpdateFloor

`UpdateFloor.tla` models one installation and a tree that names the oldest release an update is taken from (`minUpdater` in `update-compat.json`). The updater already on disk is one of three classes: from 0.3.30 it reads the marker before its first write; 0.3.15 to 0.3.29 unpack the new tree and hand off to its new half without knowing the marker; 0.3.7 to 0.3.14 build a candidate of the new tree beside the checkout, where `npm ci` is the first code of the new tree to run. An update aims at the newest release, or at the step release while `repair.sh` has the Update branch pinned to it: the last release that takes an update from every release below the floor. Once the new tree serves, it meets one file that only releases below the floor wrote and one that a release at the floor or above wrote, and two forms the step release reads but turns over only lazily, when its Bridge starts or a chat first writes: "kept" the new code reads itself (the reminder table of schema 1), "turned" it refuses by name, so repair runs the step release's own conversion of it before the next update (the queue of strings, the shared `run-status.json`). The step is a tag on origin: its branch exists only for the update repair runs, so no other update aims at it.

`update-floor-check.sh` checks `UpdateFloor.cfg` and eleven mutants:

- `StaysOnItsRelease`: the new release is put in place only by an updater at the floor or above, so an installation below the floor reaches it through the step release alone. `UpdateFloor-no-finish-check.cfg` drops the check in the new half and a CLI that does not read the marker lands on the new tree; `UpdateFloor-no-install-check.cfg` drops the check in `npm ci` and an in-place updater does.
- `NothingWritten`: a CLI that reads the marker stops before it unpacks anything, and an in-place updater has removed its candidate by the time it reports. `UpdateFloor-late-check.cfg` moves the marker check after the unpack.
- `OnlyTheVersionDirectory`: 0.3.15 to 0.3.29 are refused after the unpack, so the unpacked version directory is the one thing written and what serves is what served. `UpdateFloor-finish-after-stop.cfg` moves the new half's check after services are stopped.
- `RefusedIsTold`: a refusal names the release and the way out (`UpdateFloor-mute.cfg`).
- `NoSilentLoss`: a file only releases below the floor wrote is refused by name or left as it was (`UpdateFloor-silent-drop.cfg`).
- `SupportedIsServed`: a file a release at the floor or above wrote is read and served as before; moving its record out of the working file is a violation (`UpdateFloor-quarantine.cfg`). No lazy form is refused: `UpdateFloor-lazy-unread.cfg` takes the reader of "kept" out of the new code, `UpdateFloor-lazy-unturned.cfg` takes the step's conversion of "turned" out of repair.
- `BranchKept`: `repair.sh` records the owner's Update branch before it pins the step release, and the branch is back once repair is over, killed in between or not (`UpdateFloor-no-saved-branch.cfg`).
- `Served`: at the floor and above the update ends on the new release.
- `Repaired`: repair, killed once between its two updates or not, ends on the new release with the owner's branch back. `UpdateFloor-no-step.cfg` runs the installed updater straight at the newest release and it is refused for good.

Outside the model: the updater of 0.3.0 to 0.3.6, which moves the checkout and replaces `node_modules` before any code of the new tree runs; a failed fetch or build, which is the updater's own rollback; a kill in the middle of one update; that the step's own tree has its dependencies before its CLI runs on a checkout (`repair.sh` stops before the first update when its `npm ci` fails); that the step exists on origin, which `repair.sh` takes from the tag `v<step>`. `scripts/repair-shell.test.ts` covers these with an origin that has the tag and no branch, a checkout with the dependencies of its own lock, and repair killed before each of its commands.

## RestartRecovery

`RestartRecovery.cfg` checks restart, quarantine, failures, notification and queue
drain; `RestartRecovery-candidate.cfg` retains the earlier blocking behavior.
`RestartRecovery-window.cfg` checks scan, lock acquisition, reread and publication
against Bridge closing a turn or starting a new one. Publication uses the stored
reread snapshot. The chat lock holds `ClosedStaysClosed`; the generation comparison
holds `NewTurnKept` for a new turn started before acquisition.
`RestartRecovery-window-unsafe.cfg` removes the lock and must violate
`ClosedStaysClosed`. Run `sh specs/restart-recovery-check.sh`.
The two-second recovery stale threshold has the same short synchronous-section
assumption as `FileLock`; a stalled live writer exceeding it can lose its lock.

## Proactive

`Proactive.tla` models the half-hourly proactive run (`scripts/proactive/tick.ts`): a no-wait lock that expires `staleMs` after it is taken, the state file `data/proactive.json` written whole from the run's memory, the Brief claim and turn, the Insight claim and turn (a run with an Insight ends after it, without Watch), the Watch claim before the turn, delivery and the `wakes` write after it, a crash or a failed write at any step and the runner's deadline. One `Tick` is 8 minutes: a 40-minute `staleMs` gives `Stale = 5`, a run that lives at most `timeoutMs + killGraceMs` (31 min 30 s, at most 4 boundaries) gives `MaxRun = 4`; the run itself cancels a turn at `IVA_JOB_STOP_AT`, and after a Brief that ran past its deadline Watch does not go. A comment in the model maps every action to its future file and function.

Checked invariants:

1. `NoDoubleTake`: a key reaches at most one turn between two growths of its unread count.
2. `OneBriefPerSlot`: one Brief per slot and day.
3. `WakesCapped`: ordinary wakes with a message per day stay within `watchCapPerDay` plus the number of runs lost between delivery and the `wakes` write.
4. `OneRun`: two runs never overlap.
5. `OneInsightPerDay`: at most one Insight turn per owner's day.

The run takes its `now` right after the lock (`NowAfterLock = TRUE`). Witnesses must fail, each on its own invariant first: `Proactive-noclaim.cfg` (claim after the turn, 1), `Proactive-nolock.cfg` (no lock: 4, then 1, then 2), `Proactive-nocap.cfg` (no cap filter, 3), `Proactive-shortstale.cfg` (`staleMs` shorter than a run, 4), `Proactive-nowfirst.cfg` (`now` taken before the lock: a run with an older day overwrites `briefDone` written for a newer day, 2, and without 2 the Insight day, 5), `Proactive-noinsightclaim.cfg` (Insight claim after the turn, 5), `Proactive-dropinsight.cfg` (a Brief or Watch write that drops the `insight` field, 5); without the lock and without 1–4 `Proactive-nolock.cfg` also fails on 5. Every earlier witness line drops `OneInsightPerDay` as well: without the lock or with `now` taken before it, a double Insight is as short as a double Brief and could come out first. The Ceiling of the day (`proactive.ceilingTokensPerDay`) is outside the model like `modelWakesPerDay`: it only drops candidates, and the model already takes any subset of them. The `?` mark and the draft fingerprint of the Insight are outside the model: they do not depend on the order of events and are written under the same lock; property tests cover them. An Insight has no pause (ADR-0022).

```sh
specs/proactive-check.sh
```

## PluginProposal

`PluginProposal.tla` models the life of a plugin proposal (ADR-0009) and was written after the code: it checks the code, not a design. Two identical `iva plugin propose` runs (sweep, claim by rename, utimes, send, removal on a failed send), two taps of the one button in the Bridge (take by rename, age check and the tap time on the taken copy, tree hash check, installer launch or return), the installer (first hash check, copy into its own staging, hash check of the staged copy, install, removal of the taken copy), a second writer changing the files of the proposal or the taken copy, and a crash at every step of every process. One `Tick` is a boundary; a day is `TTL = 2`. The comment in the model maps every action to its function.

The model assumes that a holder of the taken copy (a tap before launch, a live installer) finishes within a day of its tap, and that `renameSync`, the age check and the stamp in `takeProposal` run without an `await` between them, so the other tap of the same Bridge cannot interleave (`BridgeFree`). Without the second assumption TLC finds two taps holding one taken copy: tap A takes an old copy, the sweep removes it, a new proposal and tap B put a fresh copy under the same name, and A stamps it as its own.

Checked invariants:

1. `OneInstaller`: at most one live installer per proposal.
2. `OnlyButtonBytes`: the store receives only bytes whose tree hash is the button's.
3. `SweepSparesTaken`: the sweep never removes a taken copy while a tap or an installer holds it.

Witnesses must fail: `PluginProposal-norename.cfg` (the tap copies the proposal instead of taking it by rename, `OneInstaller`, checked without `SweepSparesTaken`, which breaks at the same depth), `PluginProposal-nostamp.cfg` (the taken copy keeps the propose time, as before the repair, `SweepSparesTaken`), `PluginProposal-nostaged.cfg` (the installer checks only the taken copy and installs its copy unchecked, as before the repair, `OnlyButtonBytes`).

```sh
specs/plugin-proposal-check.sh
```

## BrainOversize

`BrainOversize.tla` models the nightly backup of the vault against a file over 90 MB (decision of the owner, 10.11.2026). GitHub refuses a blob from 100 MB, and one such blob stops the whole push. Sizes are two values, `small` and `big`; the starting history already holds one big blob written before the guard. The owner, the agent or an attachment writes files at any moment; Brain commits what changed and then tells the owner. The comment in the model maps every action to its function.

The threshold sits in `commitPaths` (`agent/lib/vault-commit.ts`), which every commit of the vault goes through: the writers of the day, the sweep of the night before it starts, and Brain. A file can grow between the size check and the moment git reads it, so the model has two steps. `Check` is the `lstat` before `git add`: a path over `VAULT_BLOB_LIMIT_BYTES` does not go to `git add`, and its blob never enters the object store. `Store` decides: `commitFitting` measures each blob `git add` put in the index (`stagedBlobs`), takes one over the threshold back off the index, and `commitWith` commits exactly the remaining blobs from its own index, so the commit does not read the working tree again. Both sets come back as `oversize`; Brain names them in one Alert (`scripts/memory/brain.ts`, `alertOversize`).

Checked invariants:

1. `BigNeverCommitted`: no version over the threshold reaches the history.
2. `SkippedIsTold`: after the night, the last Alert names the skipped set, or its send failed and the next night repeats it. `OneAlertPerSet`: the same set is not told twice in a row (the week of the throttle in `packages/alert-state` is outside the model).
3. `OthersGo`: a commit takes every changed file under the threshold.
4. `HistoryKept`: what the backup already holds stays; a tracked file that grew keeps its last committed version.

Mutants must fail: `BrainOversize-no-threshold.cfg` (`BigNeverCommitted`), `BrainOversize-silent.cfg` (a skip without an Alert, `SkippedIsTold`), `BrainOversize-abort.cfg` (a skip stops the whole commit, `OthersGo`), `BrainOversize-every-night.cfg` (`OneAlertPerSet`), `BrainOversize-unstage.cfg` (a skip takes a tracked file out of the index, `HistoryKept`), `BrainOversize-check-before-add.cfg` (only the check before `git add` decides, so a file grown before git reads it is committed, `BigNeverCommitted`). The tests named `BrainOversize` in `scripts/memory/brain.test.ts` and `scripts/vault-commit.test.ts` run the real Brain and the real seam on a git repository with sparse 91 MB files; two of them grow the file through a wrapper around git, just before `git add` and just before the write of HEAD (`update-ref`).

Outside the model: a commit that git refuses (no Alert that night, the next one repeats), a blob over the limit already in the history before the guard (the push keeps failing, and the Alert about the backup says so), Git LFS, and the 100 MB limit of other hosts.

```sh
specs/brain-oversize-check.sh
```

## VaultCommit

`VaultCommit.tla` models one commit of the memory seam (`commitWith` in `agent/lib/vault-commit.ts`) against a second writer of the same vault: the nightly Brain in its own process, or the owner's own git. The model was written after the code and checks a defect the blind critic found on 10.11.2026 (B3-R).

`commitWith` builds a throwaway index from a snapshot of HEAD plus the blobs `git add` staged, and the commit is built from that tree. A plain `git commit` takes the HEAD of the moment as its parent, so a neighbour commit of another file that landed between the snapshot and the write came back to its old blob: the working file stayed new, but HEAD and the next push carried the old content. The seam now writes with `git write-tree` → `git commit-tree -p <snapshot>` → `git update-ref HEAD <new> <snapshot>`, and the comparison with the old value is what keeps the neighbour's commit. `Retry` rebuilds the snapshot from the new HEAD (up to `HEAD_MOVES`, three attempts in the code), `GiveUp` is the usual write error after that. `CompareHead = FALSE` is the old `git commit`.

Checked invariants:

1. `ForeignKept`: a foreign commit of a neighbouring file stays in HEAD; our commit never brings back a blob the other writer replaced.
2. `OursStored`: the blob of our own path that went into the commit stays in HEAD.

Mutants must fail: `VaultCommit-no-head-compare.cfg` writes HEAD from the snapshot without comparing it, the old `git commit`, and breaks `ForeignKept`. The tests named `VaultCommit ForeignKept` in `scripts/vault-commit.test.ts` run the real seam on a git repository with a real second writer inside a wrapper around git, between the snapshot and the write of HEAD; one of them moves HEAD on every attempt and checks that our commit refuses after three snapshots and loses nothing.

Outside the model: a crash between `commit-tree` and `update-ref` (an unreferenced commit object, the next write repeats the work), the size threshold of a blob (`BrainOversize.tla`), the reflog, and a hook in the vault (the seam runs `pre-commit`, `prepare-commit-msg`, `commit-msg` and `post-commit` itself, because `write-tree` and `commit-tree` do not run hooks).

```sh
specs/vault-commit-check.sh
```

## PluginMode

`PluginMode.tla` models the two switches of one plugin entry in `data/custom/plugins.json`, `enabled` and `trusted` (ADR-0009), and the units that follow them. It was written after the code and checks the code. The four pairs are four named modes, read in the code by `pluginMode` (`agent/lib/plugin-store.ts`): `full`, `no-processes`, `paused` (switched off, the trust is remembered) and `off`. The plugin of the model has processes: a `stdio` server in `mcp.json` or a service in `sh.iva/services/`.

Three actors write the entry: the owner (a terminal, or a tap that the Bridge carries out outside a model turn), a model turn (`bash` with `IVA_AGENT_TURN=1`) and `iva update`. One `iva plugin` command writes the file and reconciles the units under the update lock, which is one step of the model. `enable`, `trust` and `update` then build a version outside that lock, so any other command fits between their write and the undo of a build that failed. The undo of `update` (`undoInstalls`) puts back the folder and the code and version fields of the entry it replaced; both switches come from the entry read under the lock of the undo, and a plugin removed meanwhile stays removed, folder included. The comment in the model maps every action to its function.

Checked invariants:

1. `ProcessesNeedTrust`: the processes of a plugin run only while it is trusted.
2. `DisabledIsStopped`: no unit of a switched-off plugin runs.
3. `TrustIsOwners`: the trust in the entry was given by the owner.
4. `UpdateGrantsNothing`: an update of Iva enables nothing and trusts nothing.
5. `EnableIsOwners`: a plugin is on by the owner's action only; neither a turn nor the undo of another command's build switches it on.

Mutants must fail: `PluginMode-enabled-only.cfg` (the unit plan looks at `enabled` alone, `ProcessesNeedTrust`), `PluginMode-disable-keeps-units.cfg` (`disable` writes the state without reconciling the units, `DisabledIsStopped`), `PluginMode-turn-trusts.cfg` (`iva plugin trust` passes inside a model turn, `TrustIsOwners`), `PluginMode-update-reenables.cfg` (the update switches a plugin back on, `UpdateGrantsNothing`), `PluginMode-update-off.cfg` (`settlePlugins` in `scripts/lib/version-update.ts` switches the entry off and the run reconciles no units, `DisabledIsStopped`).

Witnesses of the code before the repair must fail too. `PluginMode-undo-keeps-units.cfg`: the undo of an `enable` that did not build wrote "disabled" and left the units running (`DisabledIsStopped`). `PluginMode-stale-undo.cfg`: the undo wrote the entry it had read before the build, so a plugin switched off, untrusted or removed while the build ran came back (`EnableIsOwners`, and `TrustIsOwners` once the first is left out). `PluginMode-update-undo-whole.cfg`: the undo of a failed `iva plugin update` wrote back the whole entry it replaced, so a trust given while the build ran was taken away under running units (`ProcessesNeedTrust`), a revoked trust came back without a new tap (`TrustIsOwners`) and so did a switch-off or a removal (`EnableIsOwners`). Each has a test in `scripts/cli/plugin.test.ts` that carries the invariant in its name.

`UpdateOff` is the update that switches off a plugin whose code no longer builds, and `UpdateOffStops` is the repair it got in this work: `scripts/update-finish.ts:restartPluginUnits` reads the entries back after the update, stops the units of the entries that are no longer `full` and restarts the units of the entries that are, so the switch-off reaches the processes. The clean configuration has `UpdateOff = TRUE` and `UpdateOffStops = TRUE`; `PluginMode-update-off.cfg` keeps `UpdateOffStops = FALSE` and is the updater before the repair.

Outside the model: a crash between the write and the unit reconcile (the next `iva plugin` command reconciles again), a unit that systemd refuses to stop, a plugin of skills alone (a model turn installs it itself), `sync` (it writes and reconciles under one lock and builds nothing), the units after the undo of `update` (they follow switches the undo leaves as they are, and keep running the process `update` restarted onto the new code until the next command), a `plugins.json` edited by hand or by a model past the CLI (the honest caveat of ADR-0009), and the connection files inside a built version.

```sh
specs/plugin-mode-check.sh
```

## DraftStop

`DraftStop.tla` models a private chat's draft stream and native stop. The final
`message.completed` closes the stream before Outbox sends the answer; the core
turn can still be running. A request already in flight can settle during close,
and the final answer waits for it and for a 429 pause. A later callback cannot
schedule another frame after close. New text and the refresh timer request the
latest frame. First rejection disables drafts; three rejections since the last
successful frame do the same. Only success resets the rejection series; a 429
or network timeout preserves the count without increasing it.

Two turns may use the same session. Stop reads the draft id and pair once, then
cancel uses that snapshot even if another turn has started. Duplicate updates
can cancel a core turn only once. An additional
initial case supplies an inconsistent persisted record with a null turn and a positive
draft id to check the null-turn guard independently of the record writer.
Turn completion releases the chat record only when its session and turn still
match, and keeps a record acquired by another owner.

Reset and takeover can change the chat record in another process. Each typing
tick compares status, session, turn and draft id and closes a stale stream.
Restart clears local streams; a resumed core turn can lazily create a fresh
draft through a CAS on its pair. Restart also forgets the old process's 429 pause.
The final answer can receive another 429 after restart; Outbox retries it.
Draft ids are abstract fresh values, so random
collisions and clock durations require implementation tests.

The main BFS configuration checks two turns and one restart. Eight mutants must
violate their named state invariant: missing draft comparison (`StopOwnDraft`),
cancel with a null turn (`StopHasTurn`), a frame after final delivery
(`NoFrameAfterFinal`), a missing record check (`SelfCheckCloses`), resetting the
rejection count on a 429 or timeout (`FailurePolicy`), releasing another owner's
record at turn completion (`ForeignRecordPreserved`),
retaining a pre-restart pause (`RestartForgetsPause`), and starting an older
turn's frame after a newer final answer (`NoOlderInFlightAfterFinal`). The main
configuration also checks `StopOnce`, `FramesOnlyWhileOpen`, `FinalAfterClose`
and `TypeOK`. `NoOlderInFlightAfterFinal` checks the whole chat: after a turn's
final answer, requests from earlier turns must have settled. It also covers
earlier turns in another session, and retains that requirement after the chat
record changes. A cancelled turn's request surviving into the next turn's final
answer violates this invariant even when both per-turn final invariants hold.
Final delivery drains its own turn and every closed stream still known in the
same chat. A cancelled stream stays known until its request settles, while the
cancellation handler keeps its two-second wait limit. Other open turns retain
their streams. The earlier per-turn-only guard has a recorded counterexample
to `NoOlderInFlightAfterFinal`.
Frame closure forbids new requests; an earlier in-flight request
can still finish before the final answer. HTTP wire shapes, redaction, authorization
parsing, real timer deadlines and the live Telegram client have separate checks.

```sh
LOG_DIR="$PWD/.scratch/draft-stop-results" specs/draft-stop-check.sh
```

## ButtonTap

`ButtonTap.tla` models the Bridge's answer to a tap on a model's button (ADR-0015) and was written before the code (`scripts/poller/control.ts`): one button of one message, taps that arrive as updates with new `update_id`s, the in-process memory of taps (button key to the `update_id` that became a message), the edit that marks the button in flight, landing or failing, admission to the queue with the outcomes `owned` and `write-failed` (Telegram hands the same update out again), and restarts of the Bridge that empty the memory. A tap on an already marked button is allowed: that clients refuse a tap on a `disabled` button is not proven, so only the memory guards against a second message.

Checked invariants:

1. `NoSwallow`: the button is not marked, and no edit is in flight, without a tap that is in the queue or still to be handled.
2. `OnePerProcess`: while the Bridge lives, one button gives at most one message.

Witnesses must fail: `ButtonTap-keyonly.cfg` (a repeat is judged by the key alone, without the `update_id`: the same update handed out again after `write-failed` is dropped, `NoSwallow`), `ButtonTap-nomemory.cfg` (no memory: every tap becomes a message, `OnePerProcess`).

```sh
specs/button-tap-check.sh
```

## QueueDrain

`QueueDrain.tla` models the drain of the Bridge queue in batches (spec `.scratch/work/wave-1010/l5/spec-v2.md`, section 7) and was written before the code: it checks the design. One chat, two authors, messages that join a batch (`plain`) or go alone (`alone`: a command, a reply, a tap on a model's button, a message without `from`); the inbox of each author with routing and the removal from the inbox as separate steps; routing to the queue or a direct delivery, with route R1 (`QueueFirst`: while the chat's queue is not empty a message waits behind it under steer too) and, with `Replies`, an `alone` message that may skip the queue as a reply to the bot; the drain (a batch pinned until its removal, else `queueBatchLength`), a delivery whose id is the last item of the batch, removal of the batch with one write; eve's ledger of delivery ids that began a turn (`handled` for a known id) and the loss of an id from it; a delivery accepted after the Bridge's deadline; a busy chat (a turn or a compaction); `queueInFlight`; the owner switching between queue and steer; a Bridge restart. `Loop = "seq"` follows the code's main loop (inbox promotion, then a drain pass); `Loop = "any"` lets routing land between any steps of the drain, wider than the code. The inbox collector, limits in parts and characters (`MaxItems` items instead), `/new` with `clearChatQueue`, `closed-session`, negative ids without a ledger and time are outside the model. Ids are compared only for equality, so numbering them in arrival order loses nothing; the authors are symmetric, so the first message comes from `a`.

Checked invariants:

1. `NoLoss`: every message that arrived is in an inbox, in the queue or was in at least one turn.
2. `NoDupBeyondBreak`: a message is in two turns only when a restart cut its delivery (a batch in flight or pinned, a routing not yet removed from the inbox), its direct delivery ended for the Bridge without an answer while eve began the turn, or the ledger lost the id of a delivery that carried it.
3. `QueueOrder`: first appearances of messages that came to a turn from the queue follow their first enqueue order.
4. `WholeBatch`: a batch chosen without a pin is a prefix of the queue, allowed and maximal.
5. `AloneStaysAlone`: a turn from the queue with an `alone` message holds only that message.
6. `BatchAtHead` and `PinAtHead`: the batch in flight and the pin stand whole at the head of the queue, so `removeQueueItems` never meets a batch off the head and a partial pin never happens.

The design of spec v2 passes every invariant with routing between any steps of the drain, a late acceptance, replies that skip the queue, a restart and two switches of the policy, starting under queue (`QueueDrain.cfg`) and under steer (`-steer`), and with a lost ledger id (`-ledgerloss`). Without R1 the drain loses a message (finding F1, `-switch` and `-switch-norestart`, in the code's order): after the owner switches queue to steer while messages wait, a direct delivery overtakes the queue and puts its id into the ledger; a later batch that ends with this id gets `handled`, and the message before it in the batch is lost. A reply to the bot overtakes the queue under R1 too, but it always goes alone, so its id is never the last id of a batch of several items.

Witnesses must fail: `-staleack` (the removal writes the snapshot of the pass without the batch, `NoLoss`), `-nopin` (no pin: a batch accepted after the deadline is counted again with a new last id, `NoDupBeyondBreak`), `-anysender` (batches of any authors, `NoLoss`), `-mergealone` (`alone` joins a batch, `AloneStaysAlone`), `-switch` and `-switch-norestart` (no R1, `NoLoss`).

```sh
specs/queue-drain-check.sh
```

## SessionInbox

`SessionInbox.tla` models the session inbox of iva-core at commit `75548b70` (R280-B INBOX, T2338): what happens to an owner's message that `send()` accepts while a turn or `/compact` of the same session runs. It starts where `QueueDrain.tla` ends (the Bridge got 204 and dropped the message) and covers the promise chain `sessionQueues`, the synchronous prologue of a turn that writes the message to the history, `steer`/`queue`/no policy, `/stop`, `/new` (a new session for the chat), `/compact`, a planned restart that waits for an idle chat (`DeferredRestart.tla`) and a crash at any moment. Each action names its lines in `packages/iva-core/src`. `SessionInbox.cfg` (iva-core) holds `OneAtATime`, `FifoOrder`, `NoLoss`, `NoDoubleTurn` and `SteerCancelsActive`; `SessionInbox-eve.cfg` (eve's semantics: coalescing, default `steer`, a durable inbox) holds all eight invariants. Four configurations of the code break eve's promises (findings F1–F4 in `docs/state-machines/findings/inbox.md`): a crash loses a message waiting behind a turn (`-crash`, `NoLoss`), messages that arrive during a turn get a turn each (`-coalesce`, `Coalesced`), `steer` does not preempt a turn waiting in the chain (`-steer`, `SteerPreempts`), and a send without a policy does not preempt (`-nopolicy`, `SteerCancelsActive`). Witnesses must fail: `-nochain`, `-steerjump`, `-pushlate`, `-restart-busy`, `-requeue`, `-nosteer`. `specs/repro/session-inbox-repro.ts` replays F1–F4 and the holding promises on the real server. The skill is `specs/skills/iva-verify-inbox/SKILL.md`.

```sh
specs/session-inbox-check.sh
node specs/repro/session-inbox-repro.ts
```

## UserbotLogin

`UserbotLogin.tla` models the QR login of the userbot proxy (`services/telegram-userbot/onboarding.py`): one account, one process, one Telegram auth key. The proxy holds the phase in memory (`idle`, `starting`, `waiting`, `password_needed`, `authorized`, `expired`, `error`, `interrupted`) and one marker file on disk, `telegram-userbot.login`, beside the session file. Telegram holds its own side of the login for the auth key. The owner scans the QR, may be asked for the cloud password and may mistype it, the QR expires, Telegram names a flood wait, the session file disappears, the owner signs the session out from another device, and the unit restarts the proxy at any step. The phase that is told is `Login.phase()`: Telegram's answer first, the phase in memory otherwise. Every call of `qr_login_password` reaches Trace (`agent/hooks/trace.ts`) before the proxy answers it.

`userbot-login-check.sh` checks `UserbotLogin.cfg` (866 distinct states), eight mutants and one witness:

- `WrongPasswordKeepsAsking`: a refused password, wrong or too early, leaves the phase `password_needed`. `UserbotLogin-wrong-password-ends.cfg` is the code before the model: the refusal ends the login in `error`, and the owner starts from the QR.
- `NoSilentIdle`: a login cut by a restart reads `interrupted`, unless Telegram already let the account in or the session file is gone; it never reads as a login that was not begun. `UserbotLogin-no-marker.cfg` keeps the phase in memory only.
- `AuthorizedHasSession`: `authorized` is told only while the session file is on disk. `UserbotLogin-no-session-check.cfg` trusts Telegram's answer alone.
- `NoSecretLeaves`: the password, the login token and the bot token stay out of the journal, the disk, Trace and the tool replies — everything Iva and the proxy write. `UserbotLogin-raw-error.cfg` tells a failure in the words of the exception. `UserbotLogin-trace-args.cfg` writes the call to Trace with the password in its arguments; the code writes `<redacted>` in place of every argument the connection names secret (`SECRET_ARGUMENTS` in `agent/connections/telegram-userbot.ts`). The owner's own message with the password is outside the invariant: it is the owner's text, kept in the day's `daily/` file and in the session history of eve (`.eve/.workflow-data`), and that history keeps the call as the model made it beside that message.
- `WaitRespected`: no password goes to Telegram before the wait it named has passed. `UserbotLogin-no-wait.cfg` forgets the wait. The proxy knows the wait in memory only: the first password after a restart reaches Telegram, which names the wait again.
- `ReadEndsLogin`: a read that saw the account let in ended the login, so no marker stays on disk and no old `interrupted` comes back after a sign-out elsewhere. `UserbotLogin-read-keeps-marker.cfg` tells `authorized` and leaves the phase and the marker of a process that died between Telegram's yes and its own.
- `SuccessIsTheRead`: the right password is answered "connected" only when the read says `authorized`. `UserbotLogin-success-unread.cfg` answers in fixed words while the session file is gone.
- `UserbotLogin-retry-witness.cfg` must fail on `NoLoginAfterWrongPassword`: a login that got a wrong password still ends `authorized` without a second QR.

| Model action                                                                         | Code                                                                  |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `StartLogin`                                                                         | `Login.start`: the marker is written before the login task exists     |
| `QrSent`, `ProxySeesLogin`, `ProxySeesPasswordAsked`, `QrExpires`                    | `Login._run`                                                          |
| `LoginFails`, `PasswordCheckFails`                                                   | `Login._fail`: fixed words and the class of the exception             |
| `PasswordHeldBack`, `WrongPassword`, `TelegramNamesWait`, `RightPassword`            | `Login.password`                                                      |
| `Restart`                                                                            | `Login.__init__`: the marker decides between `interrupted` and `idle` |
| `ReadSeesLogin`                                                                      | `Login._read`: the read that sees the account let in ends the login   |
| `Traced`                                                                             | `agent/hooks/trace.ts`: `<redacted>` in place of a secret argument    |
| `Reported`                                                                           | `Login.phase`, sent by `/healthz` as `login`                          |
| `OwnerScans`, `TooManyChecks`, `WaitPasses`, `SessionFileLost`, `SignedOutElsewhere` | Telegram, the clock, the disk and the owner                           |

`services/telegram-userbot/test_onboarding.py` replays the counterexamples against the code with Telegram replaced and walks random sequences of the model's actions, checking the invariants after every step; each test names its invariant. `agent/lib/trace-hook.test.ts` feeds the call to the real Trace hook and holds the secret arguments to the parameters of `qr_login_password` in `onboarding.py`. `scripts/lib/userbot-health.test.ts` holds the list of phases in TypeScript to the list `onboarding.py` sends.

Outside the model: the session history of eve and the owner's message (above), a QR scanned after the restart that cut its login, a marker file that cannot be written (the login is refused before it begins), the flood wait of up to sixty seconds that Telethon sleeps through by itself, a second account.

## LaunchdUnit

`LaunchdUnit.tla` models the units of Iva under launchd on macOS (spec `.scratch/macos-install/spec.md` v3, sections 3.1, 3.3 and 7) and was written before the code: it checks the design of the seam that maps `systemctl --user` verbs to `launchctl`. Two labels: a KeepAlive service (`Restart=always`, for example the userbot) and a oneshot with a calendar, where `iva-brain.timer` and `iva-brain.service` share one label `app.iva.iva-brain`. A label is `unloaded`, `idle`, `running`, `throttled` or `stopping` (`state = SIGTERMed`: `bootout` and `kill` are asynchronous, `bootout` returns 0 while the process still exits, and `bootstrap` in this window gives 5 while `print` still shows the job, so the label vanishes afterwards), has the `enabled` flag and a `stale` flag for a plist rewritten after the last `bootstrap` (launchd reads the plist only there). launchd itself crashes and respawns the KeepAlive process (`throttleExpire` and `processExit` are weakly fair), fires the calendar, bootstraps every plist at login and boots everything out at logout. Writers: `stop`, `start`, `restart`, `enable --now`, `disable --now`, `is-active`, cancel and start of the night from the menu, `restart` of a plugin timer, and the update path `captureOptionalWriterState` + `stopWriterUnits`, a body that may change `enabled`, and `restoreOptionalWriterState` one unit name per step. Writers and launchd events other than `throttleExpire` do not interleave with the update; plists are always present; process exit codes, `SuccessfulExit`, the launcher's process group and the 10 s wait are abstracted.

Choices that spec v3 leaves open or sets otherwise are constants; `LaunchdUnit.cfg` takes the choice under which everything holds: `stop` of a `.timer` is `bootout`, `kill` of an unloaded label (113) is success, `is-active` of a throttled KeepAlive unit answers `activating`, `restart` of a loaded unit is `bootout` + `bootstrap`, and `stop` and `restart` wait for the exit (113 from `print`, no pid for a oneshot) before they return (spec v3.3). Logout is atomic: without the `gui/<uid>` domain no writer runs.

Checked invariants: `NoSelfStart` (after `stop` a KeepAlive unit does not come up by itself until `start`/`restart`/`bootstrap`), `ActiveOnlyRunning` (`active` only at `running`), `RestoreExact` (restore ends with the captured `enabled`/`active` or an error), `CalendarKept` (cancelling the night keeps the calendar loaded), `QuiesceStops`, `KeepAliveSurvivesUpdate`, `RestartLoadsPlist`, `TimerVerbNoRun`, `RestartWorks` (after `restart` an enabled label works), `WritersStopped` (between stop and restore no writer runs or exits), and the property `CrashRecovers` (after a crash the KeepAlive unit returns to `running` or is unloaded).

Witnesses must fail: `-stop-kill` (`NoSelfStart`), `-active-loaded` (`ActiveOnlyRunning`), `-oneshot-bootout` (`CalendarKept`), `-kill-unloaded` and `-stop-timer-kill` (`QuiesceStops`), `-throttled-inactive` (`KeepAliveSurvivesUpdate`), `-restart-kickstart` (`RestartLoadsPlist`), `-timer-restart-kickstart` (`TimerVerbNoRun`), `-restart-nowait` (`RestartWorks`), `-stop-nowait` (`QuiesceStops`), `-nokeepalive` (`CrashRecovers`).

```sh
specs/launchd-unit-check.sh
```

## Helpers

`HelperRun.tla` описывает узел конца по v7.3 §2 и §7: один писатель исхода —
минутный тик, durable-события ядра — среда. `cancel` доставляет команду и
сохраняет возможность продолжения ядра. `resetQueued` обозначает cancel/reset по известному id после
исхода; успех reset для finalize не требуется.

Граф состоит из claim, HTTP create, T3, событий ядра, смены owner/карантина,
close и последовательного прохода тика. Окончательный отказ HTTP даёт failed;
сеть/срок после отправки оставляет lost-id. Отказ T3 отправляет отмену и уборку
по известному локально id, затем делает failed по CAS. Конечный снимок либо
ошибка/срок/мусор/404 — отдельные ответы среды. Тик сначала использует первое
терминальное событие; затем смену owner с подтверждённой доставкой отмены либо
неизвестным id; затем безусловную границу часов. Только продолжающаяся строка
до этой границы получает новый stop по объёму/сроку. При записанном stop отмена
отправляется и при ошибке чтения снимка. Первый конец фиксирует исход, а текст
и usage сворачиваются из всего снимка, включая события после первого конца.

`Claim` разрешён в начальную минуту; время относительно firedAt нормализовано:
deadline=2, grace=1. `TickStart` фиксирует строки прохода, `TickRow` исполняет
одну строку, `TickDone` публикует завершённую минуту. Clock допускает следующий
проход после текущего. `BoundedEnd` требует исход у каждого claim после первого
завершённого прохода на deadline+grace; это Ф16 «граница + минута + один проход»,
а не безусловное eventual завершение ядра. Отдельное `NoSilentEnd` проверяется
под справедливостью Clock и действий тика помощников, независимо от хода напоминания.
`reminderBusy = TRUE` остаётся во всех состояниях: задача напоминаний может
ожидать бесконечно, а тик помощников в `agent/schedules/reminders.ts` стартует
отдельным шагом, вне ожидания напоминаний, и продолжает исполняться. `shared-schedule` возвращает ожидание напоминания
и нарушает `NoSilentEnd` даже со справедливостью доступных действий. Справедливость End, успешного снимка,
доставки cancel, reset или появления событий не предполагается.

`TickRow` атомарно абстрагирует конечную последовательность HTTP-вызовов:
каждый возвращает ответ или достигает HELPER_CHECK_MS.
Перекрытие трёх тиков, гонку тика с перезапуском и замок/CAS проверяют тесты
`agent/lib/helper-tick.test.ts`; модель представляет последовательные проходы.
Реальные 15 секунд и порядок отдельных awaits относятся к проверкам реализации.
Предел трёх одновременно идущих помощников относится к строкам таблицы:
`RunningBounded` считает `run`. `HelperRun-capacity3` перебирает claim четырёх
кандидатов, `capacity3-reach` достигает трёх, `no-running-cap` допускает четвёртого
и нарушает предел. Остальные конфигурации проверяют жизненный цикл.
`HelperOutcome-slots` моделирует заполненную таблицу из двух сохранённых строк
и резерв для goal; число одновременно идущих ходов в её переходах отсутствует.
В `GoalCheck` claim использует тот же предел 3; `MaxOpen=3` ограничивает сумму
ожидающих и идущих строк и сохраняет место для помощника владельца. Durable work после interrupted/границы/lost-id — принятое следствие;
`NoDetachedWork` даёт ожидаемый красный свидетель на обычной модели.

Свойства `HelperRun` читают состояние и независимую историю входов CAS:
`OutcomeOnce` — число commits; `StopOnce` — первый stop в журнале просьб;
`OutcomeJustified` — событие, отказ старта/T3, доставленная отмена при смене
owner или часы; `OutcomeMatches` — таблица исходов v7.3; `RestartDelivered` —
доставка перед interrupted при известном id; `PartialKept` и `WorkMeasured` —
текст и формула по данным снимка; `RowConsistent` — исход/claim.
`StopOnlyWhileRunning` читает наблюдатель назначения нового stop на финализирующем
тике; `StopCancelSent` читает наблюдатель пропущенной отмены при известном id
и записанном stop. Оба наблюдателя вычисляются из фактического перехода.
`SnapshotFolded` сравнивает свёрнутые поля с полным журналом текста и usage,
который продолжает обновляться после первого конца. Имена мутантов
в свойствах отсутствуют. Мутанты меняют только переходы/запись результатов.
Bounds: один helper, в capacity — два; 0..4 минуты, две завершённые реплики,
две usage-записи, input 0..2/output 0..1, нормированный предел работы 3.
Порядок исходов, last string/null/дельты и реальные токены дополнительно держит
property-based проверка foldHelperSnapshot в продукте.

`HelperOutcome.tla` сохраняет прежний отдельный контракт чтения/пересказа:
несколько исходов, память полной пары session/turn у потребителя,
durable deliveredAt после непустого подтверждённого ответа, retention/visibility,
owner access и восстановление Bridge. NoTwoReads/NoRepeatedRead и потеря
offline-события — ожидаемые красные свидетели принятых последствий. Bounds:
две строки, две сессии, clock 0..2, KEEP=1, два чтения строки. Переписывание
свойств чтения по находкам FN4–FN5 ночи остаётся отдельной работой этой модели.

```sh
JAVA_TOOL_OPTIONS=-Xmx3g sh specs/helper-check.sh
```

Load <20 перед каждым cfg, workers 1..4, heap по умолчанию 3 GiB; BFS
seed 20261013/fingerprint 1. Simulation отделена от полного перебора.
Trap удаляет metadir/states; LOG_DIR сохраняет журналы и results.tsv.
Срок на конфигурацию — `TLC_TIMEOUT`, по умолчанию 1800 с: на стенде WSL2 (8 потоков, 7,8 ГБ, TLC 1.7.4, Java 21) самая долгая, `HelperRun-v72-run`, идёт 699 с, весь скрипт — 859 с (замер 10.11.2026).
Ожидаемый invariant отказ требует exit12 и точное имя; temporal отказ — exit13
и единственное свойство конфигурации. Инфраструктурная ошибка не убивает мутант.
Всего 54 конфигурации: 27 HelperRun (11 зелёных и 16 красных — мутанты, temporal проверка «нет
потолка» и свидетель durable-хвоста) и 27 HelperOutcome (3 зелёных и 24 красных, включая семь
проверок освобождения мест). Прогон идёт там, где запущен скрипт.

| Конфигурация                                                                   | Ожидаемый результат       |
| ------------------------------------------------------------------------------ | ------------------------- |
| [HelperRun-v72-run.cfg](HelperRun-v72-run.cfg)                                 | PASS                      |
| [HelperRun-v72-silent.cfg](HelperRun-v72-silent.cfg)                           | PASS                      |
| [HelperRun-v72-restart.cfg](HelperRun-v72-restart.cfg)                         | PASS                      |
| [HelperRun-v72-quarantine.cfg](HelperRun-v72-quarantine.cfg)                   | PASS                      |
| [HelperRun-v72-cancel-failure.cfg](HelperRun-v72-cancel-failure.cfg)           | PASS                      |
| [HelperRun-v72-snapshot-failure.cfg](HelperRun-v72-snapshot-failure.cfg)       | PASS                      |
| [HelperRun-v72-lost-id.cfg](HelperRun-v72-lost-id.cfg)                         | PASS                      |
| [HelperRun-v72-record-failure.cfg](HelperRun-v72-record-failure.cfg)           | PASS                      |
| [HelperRun-v72-reminder-busy.cfg](HelperRun-v72-reminder-busy.cfg)             | PASS                      |
| [HelperRun-v72-capacity.cfg](HelperRun-v72-capacity.cfg)                       | PASS                      |
| [HelperRun-v72-cancel-finish.cfg](HelperRun-v72-cancel-finish.cfg)             | RED: OutcomeJustified     |
| [HelperRun-v72-no-ceiling.cfg](HelperRun-v72-no-ceiling.cfg)                   | RED: BoundedEnd           |
| [HelperRun-v72-restart-undelivered.cfg](HelperRun-v72-restart-undelivered.cfg) | RED: RestartDelivered     |
| [HelperRun-v72-finalize-twice.cfg](HelperRun-v72-finalize-twice.cfg)           | RED: OutcomeOnce          |
| [HelperRun-v72-stop-overwrite.cfg](HelperRun-v72-stop-overwrite.cfg)           | RED: StopOnce             |
| [HelperRun-v72-wrong-event.cfg](HelperRun-v72-wrong-event.cfg)                 | RED: OutcomeMatches       |
| [HelperRun-v72-drop-text.cfg](HelperRun-v72-drop-text.cfg)                     | RED: PartialKept          |
| [HelperRun-v72-work-output.cfg](HelperRun-v72-work-output.cfg)                 | RED: WorkMeasured         |
| [HelperRun-v72-no-ceiling-live.cfg](HelperRun-v72-no-ceiling-live.cfg)         | RED: NoSilentEnd          |
| [HelperRun-v72-shared-schedule.cfg](HelperRun-v72-shared-schedule.cfg)         | RED: NoSilentEnd          |
| [HelperRun-v72-detached-work.cfg](HelperRun-v72-detached-work.cfg)             | RED: NoDetachedWork       |
| [HelperRun-v73-stop-before-end.cfg](HelperRun-v73-stop-before-end.cfg)         | RED: StopOnlyWhileRunning |
| [HelperRun-v73-stop-needs-snapshot.cfg](HelperRun-v73-stop-needs-snapshot.cfg) | RED: StopCancelSent       |
| [HelperRun-v73-end-cutoff.cfg](HelperRun-v73-end-cutoff.cfg)                   | RED: SnapshotFolded       |

`HelperOutcome.SlotSpec` описывает полный список, новый запуск и проверку Goal. Две старые
строки представляют заполненный список, `admitted` представляет нового
помощника. Перебираются ждущие строки, неотданные исходы, сданные строки с разным
временем доставки, закрытые строки и принадлежность Goal. `ProtectedKept` сохраняет неотданные
исходы и строки Goal, `OldestEvicted` проверяет выбор самой старой записи по доставке или окончанию,
`AdmissionAvailable` проверяет доступность запуска при подходящей записи,
`GoalAdmissionAvailable` проверяет доступность проверки Goal с резервом места владельцу;
`ClosedAdmissionAvailable` проверяет вытеснение закрытых строк. `SlotCapacity` проверяет вместимость с резервом. Закрытие сданной строки без Goal сразу
удаляет её. Работа и завершение хода в `HelperRun` сохраняют прежние переходы.

| Конфигурация HelperOutcome                    | Ожидаемый результат                       |
| --------------------------------------------- | ----------------------------------------- |
| `-slots`                                      | PASS                                      |
| `-evict-unread`, `-evict-goal`, `-close-goal` | RED: ProtectedKept                        |
| `-evict-newest`                               | RED: OldestEvicted                        |
| `-admission`                                  | RED: NoAdmission, свидетель запуска       |
| `-delivered-close`                            | RED: NoDeliveredClose, свидетель закрытия |
| `-goal-no-eviction`                           | RED: GoalAdmissionAvailable               |
| `-goal-evict-unread`                          | RED: ProtectedKept                        |
| `-evict-closed-blocked`                       | RED: ClosedAdmissionAvailable             |

HelperOutcome: `-safety`, `-bridge-recovery` — PASS; остальные прежние конфиги
проверяют отрицательные свидетели, перечисленные в `helper-check.sh`.

## GoalCheck

`GoalCheck.tla` проверяет goal v3.5.1, §3 и §7. Goal и строки проверок меняются
одной записью `helpers.json` под замком. `Finalize` одновременно заканчивает строку
и применяет первое подходящее правило 0–4. Владелец может поменять постановку,
назначить срок, продолжить или удалить goal между любыми двумя записями.

Предпосылка среды после сокращения по ADR-0026: служебный ход Watch, Brief,
Insight, Reminder, Signal или Alert действует по скиллу `goal`. На границе
инструмента такой ход имеет полномочия хода владельца. В модели его допустимые
действия представлены `WatchNudge`/`Owner*` с прежними охранами: Watch приближает
проверку только у `active` с `check=0`, Brief читает, остальные служебные ходы
сохраняют goal. Чтение и сохранение состояния представлены пустым шагом.
Изменения `Owner*` требуют указания или тапа владельца. `OnlyOwnerActs`
проверяет переходы при этой предпосылке соблюдения скилла.

Принятое последствие: код не различает сторону, служебный ход держит скилл.

С3 принят как предпосылка штатного запуска: тик создаёт сессию проверки после
`claimHelper`, поэтому `Verdict` требует наблюдение `claimed`. Прямой вызов
инструмента с доверенным bearer до захвата относится к принятой границе среды.
Охрана `Claim` с `ownerPending=0` сохраняется как требование к коду, С4.

```sh
sh specs/goal-check.sh
```

Скрипт последовательно выполняет полный BFS девяти штатных конфигураций,
17 мутантов и одного свидетеля достижимости. Предел всего набора составляет
595 секунд, каждого запуска 150 секунд; `WORKERS` принимает 1–4, умолчание 4.
Каждый JVM получает отдельный `java.io.tmpdir`. Рабочее дерево TLC и `states`
живут в `.scratch/goal-tla` и удаляются при выходе. `LOG_DIR=/absolute/path`
сохраняет журналы и `results.tsv`. `TLC`, `TIMEOUT`, `TLC_TIMEOUT` и
`JAVA_TOOL_OPTIONS` задают инструменты и ресурсы; умолчание памяти JVM 2 ГБ.
`GOAL_CONFIGS="GoalCheck GoalCheck-owner"` выбирает отдельные сценарии при разработке;
полная приёмка выполняется с пустой переменной `GOAL_CONFIGS`.

Состояние содержит два id goal, статусы `absent`, `active`, `proposed`, `paused`,
`removed`, связь `check` и четыре вердикта. Фаза `running` соответствует строке
помощника со статусом `pending` и заполненным `run`. `limit` объединяет срок и
потолок помощника, которые заканчиваются исходом `bad`. Исход `interrupted`
моделирует след перезапуска. `Verdict` вызывается любой когда-либо захваченной
строкой, включая закончившуюся; CAS проверяет текущий `check` и отсутствие исхода.

`audit` удерживает результат предиката атомарного перехода по состояниям до и
после записи. `bornEdit` наблюдает смену постановки, `claimed` сохраняет факт
захвата, `staleAtEnd` наблюдает отвязку перед концом, `verdictBy` записывает автора
вердикта, `actual` независимо считает проверки за день. Эти наблюдатели проверяют
кодовые условия. Формулы свойств используют состояние и наблюдения переходов.
`readable` наблюдает принятие записи читателем; мутант `link-stop` меняет проверку
читателя и отклоняет допустимую привязанную строку с остановкой.

| Штатный конфиг              | Сценарий и конечные границы                                             |
| --------------------------- | ----------------------------------------------------------------------- |
| `GoalCheck`                 | Все вердикты и исходы, один goal, одна строка, одна правка              |
| `owner`                     | Одна проверка и две правки владельца, отвязка и срок при живой проверке |
| `failures`, `failures-live` | Два сбоя, порог паузы 2; второй конфиг проверяет живость                |
| `limits`                    | Истечение срока жизни; запуск проверки отключён для выделения паузы     |
| `live`                      | `CheckReleased` и `DueServed`                                           |
| `capacity`                  | Два goal, четыре id строк, стабильные часы, очередь и таблица владельца |
| `day`                       | Дневной предел 2, три проверки; безопасность, живость проверяет `live`  |
| `zombie`                    | Две проверки, поздний вердикт захваченной строки после её конца         |

`MaxOpen=3`, `MaxRows=5`, `FailuresToPause=2`, `DayMax=2`. Конфиги ограничивают
число выделений строки на goal и правок, диапазон вердиктов и исходов.
Id строки используется один раз на трассу; убранная строка сохраняет наблюдения.
`DueServed` проверяет ограниченный запрос до обслуживания, переноса срока,
смены постановки, паузы или исчерпания конечных id. День циклический, 0 или 1.
В `capacity` часы и тихий час закреплены, правок владельца 0, вердикт `quiet`,
обычный исход `ok`. Два начальных состояния задают одну сохранённую строку
владельца либо две его ждущие строки. В `owner` одна проверка при двух правках;
`zombie` проверяет последовательные проверки. В `day` три проверки держат дневной
предел независимо от конечного числа выделений. Живость смены дня отдельно
проверяется `live` на одной проверке, как у свидетелей `nonormalize` и `spec-weak-fair`.
`OwnerRowAdd` доступен один раз на трассу, `OwnerRowDrop` освобождает место;
так задаётся конечное вмешательство владельца в очередь.

Безопасность проверяют `TypeOK`, `StoreLinks`, `OneLiveCheck`, `ClaimOnlyActive`,
`DetachedChangesNothing`, `OwnerNextKept`, `ContentTold`, `SilentBranches`,
`FailureCount`, `OneUntoldPerGoal`, `UntoldKept`, `RemovedMeansSilent`,
`OnlyOwnerActs`, `OwnerPlace`, `RowsBounded`, `DayCountBounded`, `VerdictOwnCheck`.
`RowsBounded` считает незакрытые строки goal, общие строки и всю очередь.
`OwnerPlace` проверяет резерв сразу после `Due`, включая строки владельца.

Живость `CheckReleased` относится к каждой строке от постановки в очередь до
конца. Её предпосылка `WF Finalize` наследует `HelperRun.NoSilentEnd` и
`BoundedEnd`. `DueServed` использует `SF Due`, `SF NormalizeDay`, `SF Claim`,
повторяющиеся нетихие часы и смену дня, конечное добавление строк владельца и
справедливое освобождение его очереди. `WF Tell` наследует `HelperOutcome.Visible`
и `DeliveredAfterReply`. Суточное хранение исходов применяется к обычным
помощникам; тихие и рассказанные строки goal убираются сразу.

| Отрицательный конфиг             | Ожидаемое свойство                                                             |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `nodetach`                       | `DetachedChangesNothing`                                                       |
| `noclosed`                       | `RemovedMeansSilent`                                                           |
| `owner-time`, `fail-default`     | `OwnerNextKept`                                                                |
| `doublecheck`, `claim-detached`  | `OneLiveCheck`                                                                 |
| `pending-close`                  | `CheckReleased`                                                                |
| `require-done`                   | `ContentTold`                                                                  |
| `quiet-empty`, `content-failure` | `FailureCount`                                                                 |
| `due-untold`                     | `OneUntoldPerGoal`                                                             |
| `verdict-cas-goal`               | `VerdictOwnCheck`                                                              |
| `no-reserve`                     | `OwnerPlace`                                                                   |
| `link-stop`                      | `StoreLinks`                                                                   |
| `sweep-untold`                   | `UntoldKept`                                                                   |
| `nonormalize`, `spec-weak-fair`  | `DueServed`                                                                    |
| `capacity-reach`                 | `RowsBoundedReach`, свидетель полной таблицы после добавления строки владельца |

Каждый отрицательный конфиг проверяет одно свойство. Скрипт требует точный
первый отказ и exit 12 для инварианта либо 13 для живости. `capacity-reach`
проверяет достижимость на штатных переходах с `Mutant=none`. `claim-detached`
воскрешает уже закрытую отвязанную строку при захвате. `nodetach` оставляет
привязку и вердикт при смене постановки. Зомби `verdict-cas-goal` пишет вердикт
чужой проверки того же goal. У остальных мутантов меняется условие названного
перехода; свойства остаются теми же.

| Действие модели                                                     | Место в коде по §3                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Start`, `OwnerEdit`, `OwnerResume`, `OwnerNextCheck`, `OwnerClose` | `agent/lib/goal-store.ts`, G1/G6/G6r/G6t/G8 через `goal-tool.ts`                                 |
| `NormalizeDay`, `PauseByExpiry`, `Due`                              | `goal-store.ts:dueGoals` из `helper-tick.ts:runHelperTick`                                       |
| `WatchNudge`                                                        | `goal-tool.ts`, сторона Watch, G6w                                                               |
| `OwnerHelperClose`                                                  | `helper-store.ts:closeHelper` → `closeRow`                                                       |
| `Claim`, `Stop`, `Finalize`                                         | `helper-tick.ts`, `helper-store.ts:claimHelper/stopHelper/finishRow`, `goal-rules.ts:settleGoal` |
| `Verdict`                                                           | `goal-store.ts:verdictGoal`, CAS по `iva_helper`                                                 |
| `Tell`                                                              | `helper-outcome.ts:readHelperOutcome/finishHelperOutcomes`                                       |
| `SweepRow`                                                          | `helper-store.ts:sweepHelpers`, ветка строк goal                                                 |
| `DayPasses`, `QuietOn`, `QuietOff`, `Arrive`, `Expire`              | Часы, пояс владельца и `isQuietHour`                                                             |
| `OwnerRowAdd`, `OwnerRowDrop`                                       | Среда общей очереди и таблицы помощников                                                         |

Модель проверяет атомарные записи и порядок событий. Реальные миллисекунды,
матрица `goalActor`, транспорт Telegram, права файлов, текст заданий и соответствие
фактическому коду G1 проверяются при реализации и общей приёмке.

## ChatRecord

`ChatRecord.tla` models the chat record, the file `data/run-status.d/<chat>.json`, as
one state machine. Two processes write it under one lock with compare-and-set: the
agent (Channel, draft, hooks) and the Bridge; a Reminder turn writes from its own
process. A restart of the agent forgets every process memory and keeps the file;
recovery before the start may mark the record or fail. The Bridge can crash and
come back.

A chat is in one of seven states. Busy: `accepted` (a message is accepted, the
turn has not started), `turn`. `stale` is a busy record without a
write for the stale interval, or marked by recovery; the Bridge no longer waits
for it and the reaper frees it. Free: `free`, and three marked free states read by
precedence — `retiring` (the session leaves after its turn), `retry-offered`
(the reaper offered a retry), `awaiting-owner` (a question to the owner is open).
`chatState` in `agent/lib/run-status.ts` is the same function in the code, and
`rowRules` there holds the row invariants: which turn fields each state owns.

Checked invariants:

1. `OneState`: every reachable record satisfies exactly one of seven
   independent state predicates.
2. `TurnFieldsOnlyWhenBusy`: `ingress`, `session` and `turn` are
   filled only while the record is busy; a turn id needs a session.
3. `ReleasedByOwnerOrReaper`: a busy record becomes free through its owner (the
   turn by session and turn, the session by itself, an accepted message by its
   ingress id), through the reaper after the deadline, or through a reset.
4. `FreeAfterRestart`: after any restart the chat becomes free in finite time.
   Fairness: every started step ends, time passes, the Bridge comes back.
5. `ProgressIdKept`: the id of the status message (`progressMessageId`) is a mark,
   not a turn field. Every terminal patch, takeover, reset and reap keeps it; only its
   own writer sets or clears it (`pm`, with the ghost `pmSet`).
6. `NoRetryOfClosedTurn` (R284): a restart notice never offers «Повторить» on the
   question of a turn that has already closed with its reply in the chat. The turn
   question (`turnQuestion`, `q`) is a mark: a Reminder claim keeps the question of the
   owner turn before it. A restart is a systemd stop: the Reminder child gets the same
   SIGTERM and releases its claim (`scripts/reminders/fire.ts` `releaseOnStop`), so the
   reaper never closes a Reminder turn as the owner's.
7. `RetryAfterRestart`: a restart in the middle of an owner turn ends in the offer of its
   question, unless the chat moves on first (a new message, a new turn, a Reminder, `/new`).

Mutants that must fail: a turn's terminal write that compares the session
without the turn (`ReleasedByOwnerOrReaper`); the reaper that frees a live
record (`ReleasedByOwnerOrReaper`); the reaper switched off (`FreeAfterRestart`);
the id of the status message cleared with the turn fields (`ProgressIdKept`); the
Reminder child that dies on SIGTERM without releasing its claim, the code before R284
(`NoRetryOfClosedTurn`); the reaper that closes an interrupted turn silently
(`RetryAfterRestart`).

Run `sh specs/chat-record-check.sh`. `scripts/chat-record.test.ts` replays
each counterexample on the real writers and names the invariant in the test
title; `scripts/restart-false-retry.test.ts` replays R284 (`NoRetryOfClosedTurn`,
`RetryAfterRestart`) with the real Reminder child stopped by SIGTERM.

Outside the model: the queued sign (`queued*`), the Stop mark and latency stamps,
which do not decide the state; a hard stop without SIGTERM and a living Reminder turn
silent for 30 minutes on one long tool (both still hand the Reminder's record to the
reaper); the reply sent before the terminal write (`ChannelDelivery.tla`
`ReplyBeforeIdle`); the Bridge queue
and its in-flight phases (`QueueDrain.tla`); the two awaits inside one session
retirement and the choice of the reset target; the file lock (`FileLock.tla`);
wall-clock values. The model assumes that eve handles the events of one session
in order, so a session-level release never overlaps a turn of that session.
`RestartRecovery`, `DraftStop`, `DeferredRestart` and
`TurnLifecycle` keep their own scenarios over the same record.

## ProgressMessage

`ProgressMessage.tla` models the status message of a long turn: the first progress line is posted once,
edited in place and deleted at the end of the turn. `TelegramProgress.tla` keeps the claim alone
(`progressClaimed`); this model adds the id of the message, a mark of the chat record
(`progressMessageId`, `ChatRecord.tla` `pm`), and the one deleter that fires on the state `stale`.
`progressMessageOf` in `agent/lib/run-status.ts` turns the two fields into a word: `none`, `claimed`
(posting, failed, id lost or message gone: never resend), `shown`, `stale` (an id without a claim).

Two turns in one chat. A request to Telegram has two steps: Telegram accepts it, then the caller learns the
answer, so a crash between them leaves one untracked message. Answers are ok, gone, wait (429) and error; a lost
reply is an error with the effect applied. An edit refused as gone may come from a message that still exists, so
the id stays and the frame stops editing; only the answer to a delete clears the id. Other processes clear the turn fields at any moment (Bridge reset or
reaper, takeover). A restart forgets process memory, keeps the record, and the turn resumes or not.

Checked invariants:

1. `Once`: at most one post attempt per turn; a failed post, a lost id or a gone message is never followed by a resend.
2. `NoPostOverId`: a post is attempted only when the record holds neither a claim nor an id.
3. `StaleIsFinal` (property): an id seen without a claim never becomes live again.
4. `NoDeleteLive`: deleteMessage is requested only for a stale id, or by the frame that posted it.
5. Clear by value after a definitive answer: part of `NoOrphanWithoutCrash`, which also checks that every
   existing status message is the recorded id or is held by a request that deletes or records it. A frame
   whose record write lost and whose own delete got no definitive answer records the id as a stale mark when the
   record holds neither a claim nor an id.
6. `NoStatusAfterFinal`: no post or edit starts after the stream is closed; the final send waits for the
   in-flight status call or its bound.
7. `EventuallyGone` (property, `ProgressMessage-live.cfg`: Telegram answers, no crash): after a terminal event the
   recorded id is deleted. `RetiredByNextTurn` (property, `ProgressMessage-live-fault.cfg`: one fault, no crash,
   `SpecNext`: a turn that can start does start): an id left by a failed end-of-turn delete is retired by the next
   `turn.started`.
8. `ClearOnlyByAnswer`: the id leaves the record only after a definitive Telegram answer (ok or gone) to a delete of
   that exact id: never on 429, 5xx or a timeout, never by a turn-field clear, never for another message.

Mutants that must fail: the id as a turn field (`NoOrphanWithoutCrash`), delete by the pair instead of by
`stale` (`NoDeleteLive`), clear with null instead of by value (`NoOrphanWithoutCrash`), claim without
`id = undefined` (`NoPostOverId`), no delete after a failed CAS (`NoOrphanWithoutCrash`), an edit after close
(`NoStatusAfterFinal`), a resend after gone (`Once`), the id cleared after a failed delete (`ClearOnlyByAnswer`),
no stale mark after a failed frame delete (`NoOrphanWithoutCrash`), the id cleared by an edit refused as gone
(`NoOrphanWithoutCrash`).

Run `sh specs/progress-message-check.sh`. `agent/lib/progress-message.test.ts`,
`agent/lib/progress-message-sequence.test.ts` and `scripts/telegram-status-progress.test.ts` replay the
invariants on the real writers and on the wire.

Outside the model: the text and the throttle (a skipped call is no step), the draft and typing, the
final answer, and the case where Telegram accepts a delete of a message it still keeps (too old to delete).
A delete Telegram refuses with a 4xx while the message still exists (for example a bot message too old to
delete) counts as gone: the id is cleared and the message stays; only a stale mark that old would show it.
Two residuals remain without a crash, and `NoOrphanWithoutCrash` excuses only them: a lost post reply (Telegram
accepted the post and the id never came back: nobody can know it), and a frame delete that got no definitive
answer while the record already holds another claim or id (there is no place for the id, and no retry is made,
because a sleep would hold the handler). The first is the named residual of the design; the second needs a
steer racing a failing Telegram. Both are rare and neither is repaired by the record.

## ReminderLifecycle

`ReminderLifecycle.tla` models one row of `data/reminders.json` through its firings: a Reminder (`Kind = "at"`) or a Routine (`Kind = "cron"`). The processes that share the row: the second tick inside the agent (`agent/lib/reminder-tick.ts`, in order: `fireDue`, `sweepFired`, `closeAbandoned`, then the pending silent retries), the fire child (`scripts/reminders/fire.ts`), the silent retry children (the same script called with `abandoned`, two slots per firing, so that a child which outlived the agent can meet a new one) and the tick's in-memory continuations, which die with the agent. The agent may crash and restart at any step; a child may die at any step and may also outlive the agent. The liveness window of a firing (`reminderPhase` says `running` until it passes) is one `Expire` step that may happen while the child is still alive. `firing` stands for `firedAt`, the identity every `recordDelivery` compares before it writes. Sending is two steps: Telegram accepts the message, then the sender gets the answer; a lost answer or a transient refusal makes the transport (`scripts/lib/telegram-send.ts`) wait and send the same message again.

The decisions the model carries:

1. A firing left with neither a fact nor a reason is closed by the tick with `REMINDER_ABANDONED`, and NEVER sends a system Alert to the owner (`NoSystemAlert`). Instead, it runs one silent retry using the normal reminder turn (or skips quietly for a Routine whose next scheduled run is closer than half its interval). The accepted trade-off is a possible duplicate personal reminder if the previous child delivered text and died before recording the fact.
2. A firing whose child this agent still runs (`TickMemory`) is not closed by the window: a turn without the chat watch sends no pulse. After a restart the agent knows no children, and the window applies.
3. A retry is pending while the row is closed with `REMINDER_ABANDONED` and has no outcome (`needsAbandonedRetry`). Every tick pass hands a pending retry to a child, unless a child this agent runs already has it. A crash erases no pending retry, and neither does the table: while the row needs its retry, `fireDue` does not take it again and `sweepFired` does not remove it (`RetryBeforeDrop`). A Routine fires its next due after the retry settles (delivered, quietly skipped, exhausted to `40-open-failures`, or resolved by a late fact).
4. The retry child reads the row before every attempt of the transport, the repeats after a backoff included (`beforeAttempt`): a late fact that landed while the transport waited stops the retry (`NoFalseRetry`).
5. Delivery at the transport is at least once: a lost reminder is worse than a doubled one. Within one fire child, one capture is one delivery attempt (`OneAttemptPerCapture`); an abandoned firing gets at most one retry delivery (`RetryOnce`), repeated only when the retry child lost track of a send it had made (lost answer, death after Telegram accepted, or an agent crash under a running retry child).

Checked properties:

1. `DeliveredOrReason`: a firing that is over went out, was silently retried, or carries its reason.
2. `BoundedOutcome`: no tick walks past an open firing whose window has passed and whose child this agent does not run. `EveryFiringConcludes` (liveness, weak fairness on the tick, the restart, the clock and the children): every taken row gets its outcome, across crashes and restarts too.
3. `FactOfThisFiring`: the fact in the row is the fact of the firing the row shows; a late result of an older firing is dropped.
4. `OncePerDue`: one due, one firing.
5. `OneAttemptPerCapture`: the initial fire child sends at most once, and again only after a lost answer.
6. `NoSystemAlert`: no system Alert is ever sent to the owner for an abandoned firing.
7. `RetryOnce`: one abandoned firing, at most one retry delivery; a repeat only when a retry child lost track of a send it had made (lost answer, death after Telegram accepted, or an agent crash under a running retry child).
8. `NoFalseRetry`: no attempt of a retry child, first or repeated, goes out for a firing whose fact the row already holds or whose fire child this agent still runs.
9. `RetryBeforeDrop`: an abandoned firing does not leave the row before its retry settles: neither the next firing of a Routine nor the sweep takes away a firing that still needs its retry.
10. `AbandonedRetried` (liveness): every abandoned firing settles after any crash (retried, skipped, exhausted to durable failure, or resolved by a late fact).

| Config                            | Mutation                                                | Fails                  |
| --------------------------------- | ------------------------------------------------------- | ---------------------- |
| `ReminderLifecycle-nopickup`      | the tick does not close abandoned firings               | `BoundedOutcome`       |
| `ReminderLifecycle-nopickup-live` | the same, checked as liveness                           | `EveryFiringConcludes` |
| `ReminderLifecycle-sysalert`      | the retry child sends a system Alert to the owner       | `NoSystemAlert`        |
| `ReminderLifecycle-stale`         | a result is written without comparing `firedAt`         | `FactOfThisFiring`     |
| `ReminderLifecycle-recapture`     | taking the row leaves it on the same due                | `OncePerDue`           |
| `ReminderLifecycle-sweepopen`     | the sweep removes a row that has no outcome             | `DeliveredOrReason`    |
| `ReminderLifecycle-closelive`     | the window closes a firing whose child this agent runs  | `NoFalseRetry`         |
| `ReminderLifecycle-blindcheck`    | the retry child does not read the row before sending    | `NoFalseRetry`         |
| `ReminderLifecycle-nofact`        | the delivery fact is never recorded after retry         | `RetryOnce`            |
| `ReminderLifecycle-forget`        | the retry goes out only in the pass that closed the row | `AbandonedRetried`     |
| `ReminderLifecycle-sweepfirst`    | the sweep removes a row that still needs its retry      | `RetryBeforeDrop`      |
| `ReminderLifecycle-takefirst`     | a Routine is taken again while it still needs its retry | `RetryBeforeDrop`      |
| `ReminderLifecycle-retryblind`    | a repeat of the transport goes without the check        | `NoFalseRetry`         |

`ReminderLifecycle.cfg` checks a Reminder with two crashes and `ReminderLifecycle-routine.cfg` a Routine with two dues and one crash; both allow one transport or retry fault (`MaxFaults`). The conformance tests in `scripts/reminders/lifecycle.test.ts` carry the property names and replay the counterexamples on the real store, tick, child and transport.

Outside the model: `move` and `run_now` (`ScheduleTool`), the turn itself (`TurnLifecycle`, `ReminderSilence`), the per-tick claim limit, a damaged table, a Telegram answer that lies about delivery, the 3-attempt counter file (`reminder-abandoned-retries.json`), and the milliseconds between the retry child's check and the attempt it lets through.

```sh
specs/reminder-lifecycle-check.sh
```

## TurnLifecycle

`TurnLifecycle.tla` models the outcome of one Reminder turn and its two guards (`scripts/lib/reminder-turn.ts`: `settleTurn`, `readTurnStream`, `stopParkedTurn`, `resetSession`) together with the identity check of the owner's stop (`agent/lib/telegram-stop.ts`, `scripts/poller/control.ts`). Time is three abstract stages: inactivity, bounded cancel, bounded reset. `ReminderSilence` refines the guard of `Expire`.

Checked invariants:

1. `OwnerFirst`: a turn the owner stopped ends as cancelled, whatever else happened.
2. `LimitFirst`: without a stop, the session limit decides the outcome.
3. `FailurePreserved`: a failed turn ends as failed, not as text.
4. `CancelBeforeStart`: the silence watchdog requests the cancel also when the turn has not started.
5. `ResetReached`: the watchdog returns only after the reset.
6. `OldTurnStopped`: a stop aimed at a turn that has been replaced does not wait for the new one.

| Config                   | Mutation                                            | Fails               |
| ------------------------ | --------------------------------------------------- | ------------------- |
| `TurnLifecycle-failure`  | a failed turn is settled as text                    | `FailurePreserved`  |
| `TurnLifecycle-silence`  | the watchdog cancels only a turn that has started   | `CancelBeforeStart` |
| `TurnLifecycle-identity` | the stop observes the turn without comparing its id | `OldTurnStopped`    |

The tests named `TurnLifecycle …` in `scripts/lib/reminder-turn.test.ts` and `agent/lib/telegram-stop.test.ts` hold the invariants on the real turn. Outside the model: durable server execution, helper completion and the effects of tools.

```sh
specs/turn-lifecycle-check.sh
```

## SessionTurn

`SessionTurn.tla` models the session and turn lifecycle of iva-core and the event stream that Iva's consumers read: `send`, the per-session chain `sessionQueues`, `beginTurn`/`endTurn`, the step loop, cancel, reset, a background compaction, a process restart and `GET /stream` (`packages/iva-core/src/{sessions,server,tool-loop,client}.ts`). Every action names its code lines in the module header. The constant `Fix` switches on the behaviour of eve that iva-core dropped, `Mutant` breaks one line of the current code. The project-local skill `specs/skills/iva-verify-session-turn/SKILL.md` holds the coverage record and the sync commit.

Invariants that hold on iva-core, each with the mutant that breaks it: `OneTurnAtATime` (`-mut-no-queue`), `BoundaryEndsEveryTurn` (`-mut-cancel-no-boundary`, the code of 03895940), `StreamEndsAtOwnBoundary` (`-mut-close-on-turn-event`), `NoHangAfterBoundary` (`-mut-no-replay-close`), `RunningHasActiveTurn` (`-mut-no-cold-idle`), `StaleCancelSparesCurrent` (`-mut-no-turn-id-check`), `AbortedEndsCancelled` (`-mut-no-abort-check`), `RecoverableFailureWaits` (`-mut-recoverable-fails`, the code before T2387: every failed turn ended `session.failed`), and since T2913 (the soft ceiling only warns; the separate runaway-insurance step runs without tools and names its reason) `NoDanglingToolCalls` (`-mut-runaway-dangling`) and `RunawayNamed` (`-mut-runaway-no-reason`); `TurnStepCeiling.tla` adds `CeilingDoesNotCut` and the coyote warning invariants. `SessionTurn-eve.cfg` turns every `Fix` on and holds all invariants. The eleven `SessionTurn-find-*` configurations fail on the current code; each is a finding with its counterexample, score and live repro in `docs/state-machines/findings/session-turn.md` and `docs/state-machines/findings/session-turn.repro.test.ts`. `SessionTurn-statechart.cfg` and `session-turn-view.ts` feed the `/statechart` skill.

```sh
sh specs/session-turn-check.sh
```

## ResetEpoch

`ResetEpoch.tla` models the reset epoch of `/new` in one private chat and was written after the code: it checks the code (`scripts/poller/{queue,inbox,routing}.ts`, `agent/lib/telegram-reset-route.ts`, based on `dd50c6ad` with the T325/T326/T341 fixes). A durable inbox record is stamped with the live epoch (`admitFenceFields`); a record without a stamp predates the first epoch and proves "after" only by a strictly later `enqueuedAt`. `/new` (`performScopedReset`) persists a durable intent with epoch `max(now, last durable + 1)`, calls the remote reset, completes (bail out if the live epoch moved, clear the queue at the live fence, `resetEpoch = max(previous, fence)`) and removes only its own intent (`expectedRequestedAt`). The background `reconcileScopedResetIntents` rechecks the intent before and after the remote call, then completes and clears the same way. `promoteReadyInbox` retires records older than the live epoch; while an intent is pending, routed messages only queue and the drain skips the chat. Message order across resets is tracked by request sequence numbers: a message's `aseq` counts the intents persisted before its admission, and the conversation carries the seq of the intent whose remote started it. A remote call is three events, not one: the issue, the end of the client's wait, and the server-side landing — a client timeout or abort does not prove the request never reached the server, and a call that did arrive lands later (`SrvLand`). The wire call carries the chat key and the intent epoch (`chatKey`, `resetEpoch`), and the route executes calls of one key in arrival order while keeping a ledger of landed epochs (`resetLandedEpochs`): a call whose epoch already landed is answered `superseded` without touching the live session, so a stale remote that outlives the client's wait cannot wipe the fresh conversation. Remote issues also share one per-chat client slot (`remoteResetSlot`, T341): the second issue waits for the first call to resolve, and a remote whose epoch already landed is never issued (`issueRemoteReset` dedup, durable via `status.resetEpoch`). `RemoteSlot = FALSE` and `WireFence = FALSE` replay the pre-fix wire where both flows could each have a remote in flight for the same intent and any landing reset whatever session was live then. `LossOnlyByNewer` records which seq wiped a delivered message, so the late-remote loss is caught; `RemoteInOrder` catches a stale remote landing after a newer one. An externally lost intent (`MayAbandon`: wiped intent directory, rolled-back binary) is off in the main configuration.

Checked invariants:

1. `NoStaleInConv`: a conversation started by the remote of request `s` holds only messages admitted no earlier than `s` — what arrived before the last successful `/new` never enters the new conversation.
2. `LossOnlyByNewer`: a message may be retired or wiped only by a boundary requested after its admission (`dropped` and `gone` are both attributed) — what arrived after the last successful `/new` is not lost. `DropOnlyByNewer` checks boundary retirements of stamped records only (`dropped` with `mMark # 0`, `gone` excluded): a stamped record may be retired only by a boundary requested after its admission (`mDrop > mASeq`). The unstamped branch is outside the fence pair because `FenceRule` never reaches it — `===` and `>=` coincide there, an unstamped record's only proof of "after" being a strictly later `enqueuedAt` — and its losses belong to the abandon window below. `DropAllByNewer` states the same chronological guarantee with no record excluded, so the witness `ResetEpoch-abandon-loss` can attribute the window's second casualty: besides the pre-`/new` message that survives into the new conversation, a lost intent's own `/new` flow still clears the queue and retires an unstamped message admitted after the `/new` request in the same tick (`mDrop = mASeq`, a real loss). Remote wipes under `RemoteSlot = FALSE` are the fixed defect below, so mutant pairs are judged by the target invariant the defect cannot reach.
3. `RemoteInOrder`: the last remote to land is the newest one ever issued — a superseded intent's remote may not restart the conversation on top of a newer epoch.
4. `ConfirmOnce`: each `/new` gets at most one "conversation reset" confirmation — `finishReset` runs once per completed `/new` flow and the reconcile sweep stays silent (`confirmed[seq] <= 1`).
5. `EscalationOnce`: at most one "run iva reset" escalation per process lifetime (`escalations <= 1`) — the in-memory `escalated` flag gates the send and a restart resets it.
6. `Finished` (temporal): under fairness, bounded failures and bounded restarts every persisted intent reaches its end — pending is empty, both flows idle, and a remote of its epoch or newer has landed. `UnfairSpec` pairs it: without fairness, legal stuttering leaves a live intent forever.

The lifecycle state (durable intent memory vs the volatile `resetIntentMemory`) is part of the model: a shared failure counter with retry backoff (`recordResetFailure` + `deferResetRetry`), a one-time escalation flag, the volatile landed-epoch journal `remoteResetLandedEpochs` (`vLanded`, falls back to the durable status epoch after a restart) and the boot sweep that reloads the intent mirror before the first `getUpdates`. `MaxFails`/`MaxRestarts` cap the environment's nondeterminism; `0` disables failure and restart branches in cfgs whose checks do not need them, and `ResetEpoch-escalate.cfg` is a reachability witness (`NoEscalation` must fail) so `EscalationOnce` is never checked over an empty place.

Every mutant ships with a paired control whose cfg differs by exactly one constant; the control must pass and the mutant must violate its target invariant (D65). `ResetEpoch-fence-geq.cfg` / `ResetEpoch-fence-eq.cfg` (liveness `>=` vs `===`, `MayAbandon` on in both: `===` retires a stamp newer than the live epoch with an older boundary seq — `DropOnlyByNewer`, `gone` excluded), `ResetEpoch-guards.cfg` / `ResetEpoch-no-guards.cfg` (reconcile with vs without the intent check: a stale completion steals the newer intent and rolls the epoch back — `NoStaleInConv`), `ResetEpoch-clock-monotone.cfg` / `ResetEpoch-clock.cfg` (epoch `max(now, floor)` vs bare `Date.now`: a second `/new` in the same millisecond cannot tell before from after — `NoStaleInConv`; `EpochMax = FALSE` stays in both as part of the same mutation). Witness `ResetEpoch-abandon.cfg` records an accepted window: the durable epoch registry does not see a wiped intent's stamp, so a later `/new` may reuse a fence no higher than it and a pre-`/new` message survives into the new conversation (`NoStaleInConv`). Witness `ResetEpoch-abandon-loss.cfg` records the same window's loss: the lost intent's own clear retires an unstamped message admitted after the `/new` request in the same tick (`DropAllByNewer`). Mutants `ResetEpoch-late-remote.cfg` and `ResetEpoch-late-remote-order.cfg` replay the pre-T341 wire (`RemoteSlot = FALSE`, `WireFence = FALSE`), each paired with the `WireFence = TRUE` control on the same model constants (`ResetEpoch-late-remote-fence.cfg` / `ResetEpoch-late-remote-order-fence.cfg`): the reconcile sweep issues a remote while the intent is pending, the `/new` flow completes and a new message is delivered, then the second remote lands and wipes it (`LossOnlyByNewer`), or an older intent's remote lands after the newer `/new`'s one and rolls `convSeq` back (`RemoteInOrder`). Under the epoch ledger both orderings are refused server-side: the stale call's epoch has already landed. The third pair isolates the layer the client slot cannot cover: mutant `ResetEpoch-remote-timeout.cfg` keeps the slot but drops the ledger (`RemoteSlot = TRUE`, `WireFence = FALSE`) against control `ResetEpoch-remote-timeout-fence.cfg` — a client's remote times out with the call still live in the wire, the sweep's second call for the same intent lands and completes the epoch, a message is delivered, and the abandoned server call lands last and wipes it (`LossOnlyByNewer`).

```sh
specs/reset-epoch-check.sh
```

## JobRun

`JobRun.tla` models a Job — a scheduled run through `runScheduledJob` — and was written after the code: the reservation of a schedule name in `data/rollup-status.json` (`admitUnderLock`, `completeUnderLock`, `clearReservation` in `agent/lib/schedule-runner.ts`, read by `jobState` in `agent/lib/job-state.ts`), its fact in `data/jobs.json` (`recordJobFact`), the agent wake and the Job watchdog (`scripts/lib/job-watchdog.ts`). One name, Iva processes as slots that die and come back as a new incarnation, admission under the status lock as one step, the child, the fact under the schedule's fact policy (or a failed write that rejects the run's promise), completion and the `finally` cleanup that release only their own reservation, the reservation deadline (`timeoutMs`, `Deadline = FALSE` for none) and the watchdog's daily message. `PidReuse` gives a new incarnation the old pid, so `process.kill(pid, 0)` sees an old reservation alive; `SelfCheck` is the v5 fix that treats this process's pid with another `ownerStartedAt` as dead. The guard on the last success, seeding by the migration, the status lock's steal, flock around the child and the fact's text are outside the model. The fact policy is a constant: under `factOnSuccess: "after-failure"` (the half-hourly `proactive` tick, `agent/schedules/proactive.ts`) a successful run whose name has no failed fact on top writes no row at all — the run is left in the status (`lastFinishedAt`, `lastSuccessAt`), and `job-facts.ts` `recordFact` returns false; a failure is always written, and a success closes a failure.

Checked invariants:

1. `OneLive`: at most one live child per schedule name.
2. `DeadFreed`: a reservation of a dead owner never blocks an admission.
3. `FactKept`: a run that wrote its outcome to the status left a fact — unless the fact policy skipped it (a success with no failed fact on top, which the status records as a success), — or its promise was rejected with "fact not recorded".
4. `NoForeignClear`: completion and cleanup never remove another run's reservation.
5. `WatchOnce`: one watchdog message per day.

`JobRun.cfg` (two processes, deadline, `after-failure`), `-nodeadline`, `-selfreuse` (one process that gets its pid back) and `-always` (the `always` fact policy) pass. Mutants must fail: `-foreign-clear` (`NoForeignClear`), `-over-live` (admission over a live reservation, `OneLive`), `-no-fact` (`FactKept`), `-sparse-nostatus` (a policy-skipped success reaches the status only as "finished", never as a success, `FactKept`), `-ignore-death` (`DeadFreed`), `-selfreuse-nocheck` (the code before v5, `DeadFreed`). Accepted windows stay as witnesses: `-pidreuse` (another process took the dead owner's pid: the reservation holds until its deadline, `DeadFreed`), `-grace` (the child lives up to `killGraceMs` past the deadline while a second run starts, `OneLive`; flock on `.memory.lock` serializes the night) and `-orphan` (the child outlives Iva; `KillMode=control-group` of `iva.service` rules it out on Linux, `OneLive`). Conformance tests: `agent/lib/job-state.test.ts` (`JobRun …`, with a differential property against the admission condition before v5).

```sh
specs/job-run-check.sh
```

## AcpCompactionRotation and TurnLimitCompaction

Session limit, history compaction and ACP rotation in iva-core. Skill (coverage, sync commit,
how to read and update): `specs/skills/iva-verify-limit-compaction/SKILL.md`. Findings:
`docs/state-machines/findings/limit-compaction.md`. Code verified at `75548b70`; each model action
cites `file:line` at that commit in the header of `AcpCompactionRotation.tla`.

`AcpCompactionRotation.tla` models one session across `packages/iva-core/src/{tool-loop,compaction,sessions,server}.ts`,
`agent/lib/antigravity-acp.ts` and `agent/provider.ts`: multi-step turns up to `MaxSteps`, applying a ready
background summary at turn start, pre-step compaction, background compaction after a turn, `/compact` through
`compactSessionNow` (queued with turns, not with background compaction), ACP `session/new`/`session/resume`
rotation, crash and cold restart. Keys `EvePrefixCheck`, `CompactNowWaitsBg` and `EveLastStepNoTools` switch on
what eve promised; `AcpCompactionRotation-eve.cfg` turns them all on and every invariant holds. The code keeps
`EveLastStepNoTools` since T2385; T2913 keeps that final-step shape only for runaway insurance, so `AcpCompactionRotation.cfg` sets it and checks `LimitTurnEndsWithText`.

| Config | Expected |
| --- | --- |
| `AcpCompactionRotation` | no error, no deadlock (code as is; invariants it keeps, liveness) |
| `AcpCompactionRotation-eve` | no error (all nine invariants) |
| `AcpCompactionRotation-finding-stale-checkpoint` | no error (former finding D3, fixed in T2384) |
| `AcpCompactionRotation-finding-compact-overlap` | `SingleCompactionPerSession` (finding on current code) |
| `-no-atomic-store` / `-no-bg-guard` / `-early-erase-summary` / `-intervening-wipes-summary` | `NoContextLoss` / `SingleCompactionPerSession` / `PendingSummaryDurableUntilDelivered` ×2 |
| `-persist-bg-flag` / `-no-epoch-sync` / `-no-threshold-rotation` / `-stale-lock` | `NoZombieBgInFlight` / `RotationAfterCompactionOrThreshold` ×2 / `PostRestartTurnCompletes` |
| `-prestep-keeps-pending` | `CoreKeepsNewestCheckpoint` (T2384 fix rolled back) |
| `-limit-tools-last-step` | `LimitTurnEndsWithText` (broken insurance: the final runaway step still has tools) |
| `TurnLimitCompaction`, `TurnLimitCompaction-iva-core` | no error (eve session limit; iva-core without one) |
| `TurnLimitCompaction-hide-usage`, `-iva-core-hide-usage` / `-lose-grant` / `-iva-core-session-cap` | `HiddenUsageIsRecorded` / `GrantSurvivesCancel` / `NeverParkedOnSessionLimit` |
| `CompactionTranscript` | no error (T2383: the summarizer sees every older message, oldest compressed first, and the prior checkpoint whole) |
| `CompactionTranscript-cut-at-budget` / `-prior-in-transcript` | `EveryOlderMessageSummarized` / `PriorCheckpointWhole` (code before T2383) |
| `CompactionFailure` | no error, no deadlock (T2386: summarizer failure or Stop keeps history intact; auto-compaction waits for history growth) |
| `CompactionFailure-allow-fallback` / `-apply-on-cancel` / `-retry-without-growth` | `SummarizerFailureKeepsHistory` / `CancelDuringCompactionKeepsHistory` / `NoRetryWithoutGrowth` (T2386 fix rolled back) |

`limit-compaction-replay.ts` replays the findings on the real `runToolLoop` and `compactMessages`, with only the
`ai` package stubbed (`limit-compaction-ai-stub.ts`), and checks the two summary properties of `CompactionTranscript.tla`
(`PriorCheckpointWhole`, `EveryOlderMessageSummarized`; both hold since T2383); `docs/state-machines/findings/repro/compaction-fallback.ts`
checks the two D6 properties of `CompactionFailure.tla` (`SummarizerFailureKeepsHistory`, `CancelDuringCompactionKeepsHistory`;
both hold since T2386). Conformance tests for the ACP side live in
`agent/lib/antigravity-acp.test.ts` (`AcpCompactionRotation …`), and for D6 in `scripts/core-compaction-failure.test.ts`.

```sh
specs/limit-compaction-check.sh
```

It replaces the former `specs/acp-compaction-rotation-check.sh`. `IdleCompaction.cfg` is an orphan: its model
was removed with `agent/lib/idle-compaction.ts` in `e88681ff` (ADR 0028).

## ChannelDelivery, HookOrder, BrokerGrant

Delivery of turn events from iva-core to Iva's Telegram channel handlers and hooks, and the Tool
Broker grant of a turn (R280-B, skill `specs/skills/iva-verify-delivery-auth-hooks/SKILL.md`,
findings `docs/state-machines/findings/delivery-auth-hooks.md`).

`ChannelDelivery.tla` models two turns of one chat: iva-core emits `turn.started`, the final
`message.completed`, the end of the turn and `session.waiting`, and calls each channel handler
without waiting (`Mode = "core"`, `server.ts:497-503`) or, as eve did, one at a time with await
(`Mode = "eve"`). The handlers are those of `agent/channels/telegram.ts`, split at their awaits:
the chat record claim (`publishTelegramTurnStarted`), the draft streams, `finishTelegramStatus`
with and without `turnId`, the Outbox reply and the helper outcome bookkeeping. `HookOrder.tla`
models `dispatchHooks` with its per-call await and FIFO microtasks over the hooks of
`agent/hooks/`. `BrokerGrant.tla` models issue, ACP verification with the 30-minute expiry,
revoke on cancel and at the end of the turn, the abort check of `executeTool`, and the todo list
of the grant.

`ChannelDelivery.cfg`, `ChannelDelivery-eve.cfg`, `HookOrder-eve.cfg`, `BrokerGrant.cfg` and
`BrokerGrant-short.cfg` pass. Findings on the current code fail by design:
`ChannelDelivery-helper-mark.cfg` (`HelperMarkedAfterReply`), `-live-claim.cfg`
(`LiveTurnClaimed`), `-live-draft.cfg` (`DraftOfLiveTurn`), `-left-running.cfg`
(`NothingLeftRunning`), `-reply-before-idle.cfg` (`ReplyBeforeIdle`), `HookOrder.cfg`
(`PerHookOrder`), `BrokerGrant-live-ttl.cfg` (`LiveCallServed`), `BrokerGrant-todo.cfg`
(`TodoKept`). Mutants that must fail: the end handler's CAS without `turnId`
(`EndClearsOwnTurnOnly`), a helper outcome marked without a reply (`MarkOnlyAfterReply`), no
`revokeGrant` in `finally` (`TokenDiesWithTurn`), `executeTool` without the abort check
(`NoToolAfterEnd`). Scripts that replay the findings on the real code live in
`docs/state-machines/delivery-auth-hooks/replay-*.ts`.

```sh
sh specs/delivery-auth-hooks-check.sh
```

## ScheduleHost

`ScheduleHost.tla` models who calls `run()` of Iva's schedules (`agent/schedules/*.ts`): eve's Nitro task (an occurrence that finds a live task of the same name merges into it, and the task lives until every `waitUntil` settles) against iva-core's croner loop (`packages/iva-core/src/server.ts:1176-1193`: `run()` on every occurrence, `waitUntil` dropped). `Host` picks the engine, `Lane` the schedule: `job` is the half-hourly proactive run through `runScheduledJob` (reservation, `proactive.lock`, the fact and its after-failure policy), `tick` is the per-second reminder tick (claim, close as abandoned, silent retry, text in the chat). Bounds: three half-hour boundaries and three runs; one one-shot reminder, three ticks. What the model leaves out and the action-to-code table: `specs/skills/iva-verify-schedules/SKILL.md`. Findings S1 and S2 with real-code replays: `docs/state-machines/findings/schedules.md`.

| Config | Engine, lane, mutation | Expected |
| --- | --- | --- |
| `ScheduleHost` | iva-core, job | none (`OneWorker`) |
| `ScheduleHost-tick` | iva-core, tick | none (`ClaimOnce`) |
| `ScheduleHost-eve` | eve, job | none (all job invariants) |
| `ScheduleHost-eve-tick` | eve, tick | none (all tick invariants) |
| `ScheduleHost-core-inflight` | iva-core, job: the dropped eve promise | `OneRunInFlight` |
| `ScheduleHost-core-tick-inflight` | iva-core, tick: the dropped eve promise | `OneTickInFlight` |
| `ScheduleHost-core-falseclose` | iva-core, job: finding S2 | `FailureClosedByWork` |
| `ScheduleHost-core-twochildren` | iva-core, tick: finding S1 | `OneChildPerFiring` |
| `ScheduleHost-core-twotexts` | iva-core, tick: finding S1 | `OneTextPerFiring` |
| `ScheduleHost-nolock` | the run ignores a busy `proactive.lock` | `OneWorker` |
| `ScheduleHost-splitclaim` | `fireDue` reads and writes the row in two steps | `ClaimOnce` |
| `ScheduleHost-eve-nocoalesce` | Nitro without the same-name guard | `OneRunInFlight` |
| `ScheduleHost-eve-nowait` | eve without awaiting `waitUntil` | `FailureClosedByWork` |
| `ScheduleHost-eve-tick-nowait` | the same, tick lane | `OneTickInFlight` |
| `ScheduleHost-eve-tick-nocoalesce` | Nitro without the same-name guard, tick lane | `OneChildPerFiring` |
| `ScheduleHost-eve-tick-nowait-text` | eve without awaiting `waitUntil`, tick lane | `OneTextPerFiring` |

```sh
specs/schedule-host-check.sh
```

## NoErrorToUser

`NoErrorToUser.tla` models the owner's law of 19.12.2026 (W1896/W1897, ADR-0040): no user ever gets an error from the system; errors come back and wake the agent, and the agent sorts it out. Every delivery to the user carries the origin "model answer", "request for action" (W1900) or "screen without a failure text"; an error with a live turn goes back into that turn as a tool result, an error without one becomes an agent wake row (`agent/lib/agent-wake.ts`) that the Bridge admits as a new turn in the owner's chat (`scripts/poller/main.ts`, task `agent-wakes`). A row the Bridge cannot admit stays and is retried with backoff; one key wakes the agent at most `Budget` times per window, and every drop is in Trace. Bounds: four errors, budget 2, two admission attempts. Action-to-code: `ToolError` — tool results inside a turn (eve/iva-core); `Answer` — the model's reply; `TurnFails` — `agent/lib/telegram-failure-notice.ts` and `scripts/poller/queue.ts` (`reapStaleRuns`, a turn cut by a restart); `BackgroundFails` — `scripts/reminders/fire.ts` and `scripts/proactive/tick.ts`; `SystemError` — `scripts/memory/{night,brain}.ts`, `scripts/reminders/command.ts`, `scripts/update-finish.ts`, `scripts/lib/telegram-status.ts`, the Bridge's `getUpdates` conflict; `AdmitWake`/`AdmitFails`/`Exhaust`/`Suppress` — `drainAgentWakes` (`Exhaust` is the 24-hour age of a row in the code, a bounded attempt count in the model); `AgentFlip` — the agent process going down and up; `ProactiveTurn` — a scheduled Brief or Watch turn in `scripts/proactive/tick.ts`, which hands the open failures (`open`: reminder rows with an error, failed jobs and timers) to the agent with one wake row (`handUnfixed`, `handToAgent`, counted in `handed`) and delivers only an overview without them (W1899); `Repair` — the wake turn fixing an open failure; `AgentDownAsk` — Iva cannot work by herself (the model login expired, the model limit ran out, the Bridge cannot deliver to eve): the error waits for the agent as a wake row and the user gets only a request for action or a promise without the error text («нужно снова войти в Claude», «вернусь, когда восстановится лимит», W1900; `agent/lib/model-auth.ts`, `agent/lib/telegram-failure-notice.ts`, `scripts/poller/deliver.ts`, `scripts/poller/routing.ts`, `scripts/lib/job-watchdog.ts`); `ScreenFails` — a screen the owner pressed (menu, wizard, `/stop`, `/compact`, `/new`, `/update`) fails: the cause goes to the agent (`wakeOnScreenFailure`) and the screen shows its outcome without the failure text (W1897). Since 0.5.24 only the wake turn (`live = "wake"`, `isAgentWakeTurn`) sees the open failures; an event wake marks its failure as handed (`fresh`, `markHanded`), `ProactiveTurn` hands only failures without a fresh mark, and `MarkExpires` is the 20-hour repeat (`UNFIXED_REPEAT_MS`); `NoDoubleWake` says the Brief never wakes the agent again for a freshly handed failure. The guard test `scripts/no-error-to-user.test.ts` enumerates the outbound primitives and fails on a new system path or a retired error text, and reads the meaning of every user text: a failure word in a text for the user is red.

| Config | Mutation | Expected |
| --- | --- | --- |
| `NoErrorToUser` | none | none (`TypeOK`, `NoErrorToUser`, `NoSilentLoss`, `WakesBounded`, `NoDoubleWake`) |
| `NoErrorToUser-fire-fallback` | `fire.ts` sends «Напоминание …: итог не получен» to the owner (0.5.20) | `NoErrorToUser` |
| `NoErrorToUser-turn-failed-text` | `turn.failed` sends the humanized provider error to the chat (0.5.20) | `NoErrorToUser` |
| `NoErrorToUser-no-budget` | no per-key wake budget | `WakesBounded` |
| `NoErrorToUser-drop-on-down` | a wake the Bridge cannot admit is dropped silently | `NoSilentLoss` |
| `NoErrorToUser-brief-fix-button` | Brief/Watch get the open failures and write them to the user with a «Починить» button (0.5.21, the Brief of 19.12.2026, W1899) | `NoErrorToUser` |
| `NoErrorToUser-down-error-text` | Iva cannot work by herself and the user gets the error text instead of a request for action (0.5.22: «Вход Ивы в Claude истёк…», «Мост Iva не может доставить в eve: HTTP …», W1900) | `NoErrorToUser` |
| `NoErrorToUser-screen-error-text` | a failed screen action shows the failure text («Не удалось сохранить .env: …», 0.5.22, W1897) | `NoErrorToUser` |
| `NoErrorToUser-block-in-every-turn` | the «Незакрытые провалы» block comes in every turn, and a chat or scheduled answer names the failure (0.5.23, W1897) | `NoErrorToUser` |
| `NoErrorToUser-no-handed-mark` | no «handed to the agent» mark: the Brief wakes the agent again for a failure an event wake already handed (0.5.23, W1897) | `NoDoubleWake` |

```sh
specs/no-error-to-user-check.sh
```
