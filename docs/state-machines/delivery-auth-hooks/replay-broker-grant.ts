// Replay of findings F5 and F6 (docs/state-machines/findings/delivery-auth-hooks.md) on the real
// ToolBroker (packages/iva-core/src/tool-broker.ts), the way server.ts:541-550 issues a grant and
// server.ts:958-983 serves an ACP tool call.
//   F5: a live turn older than 30 minutes: verifyGrant answers null, the HTTP route answers 401.
//   F6: an item added with the todo tool in one turn is gone in the next turn of the same session.
// Also the rules the code keeps (BrokerGrant NoToolAfterEnd, TokenDiesWithTurn): after revokeGrant
// (end of turn or cancel) the token no longer verifies and executeTool refuses a call already let in.
//
// Run from the repository root with node_modules installed: node docs/state-machines/delivery-auth-hooks/replay-broker-grant.ts
// Exit 3 when a kept rule breaks; otherwise 1 when both findings reproduce, 0 when neither does,
// 2 when only one does.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolBroker } from "../../../packages/iva-core/src/tool-broker.ts";

const spillDir = mkdtempSync(join(tmpdir(), "iva-replay-broker-"));
const broker = new ToolBroker({ spillDir });
const grantFor = (turnId: string) =>
  broker.issueGrant({
    sessionId: "s1",
    turnId,
    auth: null,
    channelKind: "channel:telegram",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });

type TodoList = { readonly items: readonly unknown[] };
const realNow = Date.now;
let found = 0;
let kept = true;
try {
  // NoToolAfterEnd, TokenDiesWithTurn: a call verified before the end runs after it.
  const ending = grantFor("turn_e");
  const letIn = broker.verifyGrant(ending.token);
  if (!letIn) throw new Error("a fresh grant does not verify");
  broker.revokeGrant(ending.token);
  const late = await broker.executeTool(letIn, "todo", { action: "list" });
  const tokenDead = broker.verifyGrant(ending.token) === null;
  console.log(
    `kept rules: token after revoke verifies = ${String(!tokenDead)}, late call refused = ${String(late.isError)}`,
  );
  if (!tokenDead || !late.isError) {
    console.log("BROKEN: a tool runs or a token works after its turn ended");
    kept = false;
  }

  // F5
  const live = grantFor("turn_0");
  const atStart = broker.verifyGrant(live.token) !== null;
  Date.now = () => realNow() + 31 * 60_000;
  const after31 = broker.verifyGrant(live.token) !== null;
  Date.now = realNow;
  console.log(
    `F5: turn_0 is still live; verifyGrant at start = ${String(atStart)}, after 31 min = ${String(after31)}`,
  );
  if (atStart && !after31) {
    console.log(
      "F5 reproduced: the ACP agent's tool calls of a live 31-minute turn get 401",
    );
    found++;
  }
  broker.revokeGrant(live.token);

  // F6
  const first = grantFor("turn_1");
  await broker.executeTool(first, "todo", {
    action: "add",
    text: "send the report",
  });
  const listed1 = (await broker.executeTool(first, "todo", { action: "list" }))
    .output as TodoList;
  broker.revokeGrant(first.token);
  const second = grantFor("turn_2");
  const listed2 = (await broker.executeTool(second, "todo", { action: "list" }))
    .output as TodoList;
  console.log(
    `F6: todo items in turn_1 = ${String(listed1.items.length)}, in turn_2 = ${String(listed2.items.length)}`,
  );
  if (listed1.items.length === 1 && listed2.items.length === 0) {
    console.log(
      "F6 reproduced: the session checklist does not survive the end of a turn",
    );
    found++;
  }
} finally {
  Date.now = realNow;
  rmSync(spillDir, { recursive: true, force: true });
}
process.exit(!kept ? 3 : found === 2 ? 1 : found === 0 ? 0 : 2);
