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
 */
export async function retireInterruptedLocalWorkflowSteps(world: World): Promise<void> {
  for (const status of ACTIVE_RUN_STATUSES) {
    let runCursor: string | undefined;
    do {
      const runs = await world.runs.list({
        pagination: { cursor: runCursor },
        resolveData: "none",
        status,
      });
      for (const run of runs.data) {
        await retireInterruptedRunSteps(world, run.runId);
      }
      runCursor = runs.hasMore ? (runs.cursor ?? undefined) : undefined;
    } while (runCursor !== undefined);
  }
}

async function retireInterruptedRunSteps(world: World, runId: string): Promise<void> {
  let stepCursor: string | undefined;
  do {
    const steps = await world.steps.list({
      pagination: { cursor: stepCursor },
      resolveData: "none",
      runId,
    });
    for (const step of steps.data) {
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
    stepCursor = steps.hasMore ? (steps.cursor ?? undefined) : undefined;
  } while (stepCursor !== undefined);
}
