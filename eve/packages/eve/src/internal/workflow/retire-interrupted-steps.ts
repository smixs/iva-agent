import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { EntityConflictError } from "#compiled/@workflow/errors/index.js";
import type { World } from "#compiled/@workflow/world/index.js";

const ACTIVE_RUN_STATUSES = ["pending", "running"] as const;

/**
 * Marks every step recorded as `running` in a local world's store as retrying.
 *
 * eve owns `.eve/.workflow-data` as one process at a time. When a new process
 * opens that store, a `running` step cannot still have a live owner: the owner
 * was in the process that went away. Leaving the record untouched is not a
 * neutral choice. Since Workflow's inline-step ownership lease is minutes long
 * (860s by default), replay parks the run on a backstop for the rest of the
 * lease even though the owner is already known to be dead locally; a user turn
 * interrupted in that window then blocks the session behind it.
 *
 * `step_retrying` is the durable ownership-lapse marker the Workflow runtime
 * already understands: the step entity returns to `pending`, the next replay
 * dispatches it immediately, and the error stays on the step as diagnostics.
 * This must run before active-run reenqueueing so the first replay observes
 * the lapsed ownership.
 *
 * The same boot sweep also drops step write locks the dead process left
 * without their write. The local world claims `.locks/steps/<run>-<step>.created`
 * (and `.terminal`) before it writes the step entity and the event, so a kill
 * between the two leaves a lock with nothing behind it. Replay then writes the
 * same deterministic step again, hits the lock as "already created" (or "in
 * terminal state"), and the run stays `running` forever: a turn killed ~150 ms
 * after `turn.completed` never reports back, and the session behind it stops
 * taking new messages. A `.created` lock without a step entity, or a
 * `.terminal` lock on a step that is still pending or running, has no live
 * owner here, so removing it lets replay write the step for real.
 */
export async function retireInterruptedLocalWorkflowSteps(
  world: World,
  dataDir: string,
): Promise<void> {
  for (const status of ACTIVE_RUN_STATUSES) {
    let runCursor: string | undefined;
    do {
      const runs = await world.runs.list({
        pagination: { cursor: runCursor },
        resolveData: "none",
        status,
      });
      for (const run of runs.data) {
        await retireInterruptedRunSteps(world, dataDir, run.runId);
      }
      runCursor = runs.hasMore ? (runs.cursor ?? undefined) : undefined;
    } while (runCursor !== undefined);
  }
}

async function retireInterruptedRunSteps(
  world: World,
  dataDir: string,
  runId: string,
): Promise<void> {
  const steps: { stepId: string; stepName: string; status: string }[] = [];
  let stepCursor: string | undefined;
  do {
    const page = await world.steps.list({
      pagination: { cursor: stepCursor },
      resolveData: "none",
      runId,
    });
    steps.push(...page.data);
    stepCursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (stepCursor !== undefined);

  await dropOrphanStepLocks(
    dataDir,
    runId,
    new Map(steps.map((step) => [step.stepId, step.status])),
  );

  for (const step of steps) {
    if (step.status !== "running") continue;
    try {
      await world.events.create(runId, {
        correlationId: step.stepId,
        eventData: {
          error: "interrupted by process restart",
          stepName: step.stepName,
        },
        eventType: "step_retrying",
      });
    } catch (error) {
      // A terminal writer can win the race while a server is restarting.
      // That outcome is strictly better than the retry marker, so only a
      // conflict is benign; storage failures still fail boot loudly.
      if (!EntityConflictError.is(error)) throw error;
    }
  }
}

async function dropOrphanStepLocks(
  dataDir: string,
  runId: string,
  stepStatuses: ReadonlyMap<string, string>,
): Promise<void> {
  const lockDir = join(dataDir, ".locks", "steps");
  let names: string[];
  try {
    names = await readdir(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const prefix = `${runId}-`;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length);
    let orphan: boolean;
    if (rest.endsWith(".created")) {
      orphan = !stepStatuses.has(rest.slice(0, -".created".length));
    } else if (rest.endsWith(".terminal")) {
      const status = stepStatuses.get(rest.slice(0, -".terminal".length));
      orphan = status === "pending" || status === "running";
    } else {
      continue;
    }
    if (!orphan) continue;
    try {
      await unlink(join(lockDir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
