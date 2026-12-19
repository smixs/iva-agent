import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import type { SessionCompactionState } from "./tool-loop.ts";
import type {
  AuthPrincipal,
  CancelTurnResult,
  CompactSessionResult,
  InputOption,
  InputResponse,
  MessageStreamEvent,
  ResetSessionResult,
  SessionAuthContext,
} from "./types.ts";

export interface PendingTurn {
  readonly id: string;
  readonly message: string | ModelMessage;
  readonly context?: readonly string[];
  readonly auth?: SessionAuthContext | AuthPrincipal | null;
  readonly state?: Record<string, unknown>;
  readonly enqueuedAt: string;
}

/**
 * Durable HITL request parked at its tool call. `response` appears first: the answer
 * is data, so it is persisted before the continuation turn is allowed to start.
 */
export interface PendingInputRequest {
  readonly requestId: string;
  readonly batchId: string;
  readonly turnId: string;
  readonly stepIndex: number;
  readonly callId: string;
  readonly toolName: "ask_question";
  readonly prompt: string;
  readonly options?: readonly InputOption[];
  readonly input: Record<string, unknown>;
  readonly createdAt: string;
  response?: InputResponse;
  resolvedAt?: string;
}

export interface StoredSessionRecord {
  readonly id: string;
  readonly channelKind: string;
  readonly createdAt: string;
  updatedAt: string;
  status: "idle" | "running" | "waiting" | "reset";
  turnSeq: number;
  auth: SessionAuthContext | null;
  channelState: Record<string, unknown>;
  messages: ModelMessage[];
  events: MessageStreamEvent[];
  eventOffset?: number;
  compaction: SessionCompactionState;
  pendingTurns?: PendingTurn[];
  pendingInputs?: PendingInputRequest[];
}

interface ActiveTurnRuntime {
  readonly turnId: string;
  readonly abortController: AbortController;
  readonly revokeBrokerToken?: () => void;
}

const MAX_STORED_EVENTS = 400;

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmp, filePath);
}

export class SessionManager {
  private readonly dir: string;
  private readonly continuationsFile: string;
  private readonly cache = new Map<string, StoredSessionRecord>();
  private readonly activeTurns = new Map<string, ActiveTurnRuntime>();
  private readonly activeCompactions = new Map<string, AbortController>();
  private readonly subscribers = new Map<string, Set<(ev: MessageStreamEvent) => void>>();
  private continuations: Record<string, string> = {};

  constructor(sessionsDir: string) {
    this.dir = sessionsDir;
    this.continuationsFile = join(sessionsDir, "continuations.json");
    mkdirSync(this.dir, { recursive: true });
    this.loadContinuations();
  }

  private loadContinuations(): void {
    try {
      if (existsSync(this.continuationsFile)) {
        this.continuations = JSON.parse(readFileSync(this.continuationsFile, "utf8")) as Record<string, string>;
      }
    } catch {
      this.continuations = {};
    }
  }

  private saveContinuations(): void {
    writeJsonAtomic(this.continuationsFile, this.continuations);
  }

  private sessionFile(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/gu, "_");
    return join(this.dir, `${safe}.json`);
  }

  get(sessionId: string): StoredSessionRecord | null {
    const cached = this.cache.get(sessionId);
    if (cached) return cached;
    const file = this.sessionFile(sessionId);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as StoredSessionRecord;
      if (parsed.status === "reset") return null;
      // Cold load after process restart: clear volatile in-process run/compaction state
      // so a crash mid-turn or mid-background-compaction never wedges future turns.
      if (parsed.status === "running") {
        parsed.status = "idle";
      }
      if (!parsed.compaction || typeof parsed.compaction !== "object") {
        parsed.compaction = { compactionEpoch: 0 };
      } else {
        parsed.compaction.backgroundInFlight = false;
      }
      if (!Array.isArray(parsed.pendingTurns) || parsed.pendingTurns.length === 0) {
        delete parsed.pendingTurns;
      }
      if (!Array.isArray(parsed.pendingInputs) || parsed.pendingInputs.length === 0) {
        delete parsed.pendingInputs;
      }
      this.cache.set(sessionId, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  create(input: {
    readonly channelKind: string;
    readonly auth?: SessionAuthContext | null;
    readonly channelState?: Record<string, unknown>;
    readonly continuationToken?: string;
  }): StoredSessionRecord {
    const id = `iva_${randomUUID().replace(/-/gu, "")}`;
    const now = new Date().toISOString();
    const record: StoredSessionRecord = {
      id,
      channelKind: input.channelKind,
      createdAt: now,
      updatedAt: now,
      status: "idle",
      turnSeq: 0,
      auth: input.auth ?? null,
      channelState: { ...(input.channelState ?? {}) },
      messages: [],
      events: [],
      compaction: { compactionEpoch: 0 },
    };
    this.save(record);
    this.cache.set(id, record);
    if (input.continuationToken) {
      const prev = this.continuations[input.continuationToken];
      this.continuations[input.continuationToken] = id;
      try {
        this.saveContinuations();
      } catch (error) {
        if (prev === undefined) delete this.continuations[input.continuationToken];
        else this.continuations[input.continuationToken] = prev;
        this.cache.delete(id);
        throw error;
      }
    }
    return record;
  }

  resolveByToken(token: string): StoredSessionRecord | null {
    const id = this.continuations[token];
    if (!id) return null;
    const record = this.get(id);
    if (!record) {
      delete this.continuations[token];
      this.saveContinuations();
      return null;
    }
    return record;
  }

  rekeyContinuation(sessionId: string, newToken: string): void {
    this.continuations[newToken] = sessionId;
    this.saveContinuations();
  }

  save(record: StoredSessionRecord): void {
    // После reset сессии нет (обещание eve): поздняя запись хода файл не воскрешает (I-78).
    if (record.status === "reset") return;
    record.updatedAt = new Date().toISOString();
    if (record.events.length > MAX_STORED_EVENTS) {
      const dropped = record.events.length - MAX_STORED_EVENTS;
      record.eventOffset = (record.eventOffset ?? 0) + dropped;
      record.events = record.events.slice(-MAX_STORED_EVENTS);
    }
    const durableCompaction: SessionCompactionState = { ...record.compaction };
    delete durableCompaction.backgroundInFlight;
    writeJsonAtomic(this.sessionFile(record.id), {
      ...record,
      compaction: durableCompaction,
    });
  }

  emitEvent(sessionId: string, event: MessageStreamEvent): void {
    const rec = this.get(sessionId);
    if (rec) {
      if (
        event.type !== "message.appended" &&
        event.type !== "reasoning.appended"
      ) {
        rec.events.push(event);
      }
    }
    const listeners = this.subscribers.get(sessionId);
    if (listeners) {
      for (const fn of listeners) {
        try {
          fn(event);
        } catch {
          // isolate subscriber failures
        }
      }
    }
  }

  subscribe(sessionId: string, fn: (ev: MessageStreamEvent) => void): () => void {
    let set = this.subscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.subscribers.set(sessionId, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.subscribers.delete(sessionId);
    };
  }

  beginTurn(
    sessionId: string,
    abortController: AbortController,
    revokeBrokerToken?: () => void,
  ): string {
    const rec = this.get(sessionId);
    if (!rec) throw new Error(`Session ${sessionId} not found`);
    const prevTurnSeq = rec.turnSeq;
    const prevStatus = rec.status;
    const turnId = `turn_${rec.turnSeq++}`;
    rec.status = "running";
    this.activeTurns.set(sessionId, { turnId, abortController, revokeBrokerToken });
    try {
      try {
        this.save(rec);
      } catch (error) {
        // The queued request is already durable. Give an interrupted start write one
        // more attempt before rolling back, without allocating a new turn ID.
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          (error.code !== "EIO" &&
            error.code !== "EINTR" &&
            error.code !== "EAGAIN" &&
            error.code !== "EBUSY")
        ) {
          throw error;
        }
        this.save(rec);
      }
    } catch (error) {
      this.activeTurns.delete(sessionId);
      rec.turnSeq = prevTurnSeq;
      rec.status = prevStatus;
      throw error;
    }
    return turnId;
  }

  endTurn(sessionId: string, turnId: string): void {
    const active = this.activeTurns.get(sessionId);
    if (active?.turnId === turnId) {
      this.activeTurns.delete(sessionId);
    }
    const rec = this.get(sessionId);
    if (rec && rec.status === "running") {
      rec.status = "idle";
      this.save(rec);
    }
  }

  beginCompaction(sessionId: string, abortController: AbortController): void {
    this.activeCompactions.set(sessionId, abortController);
  }

  endCompaction(sessionId: string, abortController: AbortController): void {
    if (this.activeCompactions.get(sessionId) === abortController) {
      this.activeCompactions.delete(sessionId);
    }
  }

  cancelTurn(sessionId: string, expectedTurnId?: string): CancelTurnResult {
    const rec = this.get(sessionId);
    if (!rec) return { status: "no_active_session" };
    const active = this.activeTurns.get(sessionId);
    if (!active) {
      const activeCompaction = expectedTurnId ? undefined : this.activeCompactions.get(sessionId);
      if (activeCompaction) {
        activeCompaction.abort(new Error("Compaction cancelled by user"));
        return { status: "cancelling" };
      }
      return { status: "no_active_turn" };
    }
    if (expectedTurnId && active.turnId !== expectedTurnId) {
      return { status: "already_settled", turnId: active.turnId };
    }
    active.revokeBrokerToken?.();
    active.abortController.abort(new Error("Turn cancelled by user"));
    return { status: "cancelling", turnId: active.turnId };
  }

  requestCompaction(sessionId: string): CompactSessionResult {
    const rec = this.get(sessionId);
    if (!rec) return { status: "no_active_session" };
    const prev = rec.compaction.manualRequested;
    rec.compaction.manualRequested = true;
    try {
      this.save(rec);
    } catch (error) {
      rec.compaction.manualRequested = prev;
      throw error;
    }
    return { status: "accepted" };
  }

  enqueuePendingTurn(
    record: StoredSessionRecord,
    input: Omit<PendingTurn, "id" | "enqueuedAt">,
  ): PendingTurn | null {
    if (record.status === "reset") return null;
    const entry: PendingTurn = {
      id: `pt_${randomUUID().replace(/-/gu, "")}`,
      message: input.message,
      ...(input.context !== undefined ? { context: [...input.context] } : {}),
      ...(input.auth !== undefined ? { auth: input.auth } : {}),
      ...(input.state !== undefined ? { state: { ...input.state } } : {}),
      enqueuedAt: new Date().toISOString(),
    };
    const prevPending = record.pendingTurns;
    record.pendingTurns = [...(record.pendingTurns ?? []), entry];
    try {
      this.save(record);
    } catch (error) {
      if (prevPending === undefined) delete record.pendingTurns;
      else record.pendingTurns = prevPending;
      throw error;
    }
    return entry;
  }

  removePendingTurn(record: StoredSessionRecord, pendingId: string): boolean {
    if (!record.pendingTurns?.length) return false;
    const next = record.pendingTurns.filter((item) => item.id !== pendingId);
    if (next.length === record.pendingTurns.length) return false;
    if (next.length === 0) delete record.pendingTurns;
    else record.pendingTurns = next;
    return true;
  }

  private listSessionsWith(key: "pendingTurns" | "pendingInputs"): StoredSessionRecord[] {
    const out: StoredSessionRecord[] = [];
    for (const file of readdirSync(this.dir).sort()) {
      if (!file.endsWith(".json") || file === "continuations.json") continue;
      let raw: string;
      try {
        raw = readFileSync(join(this.dir, file), "utf8");
      } catch {
        continue;
      }
      if (!raw.includes(`"${key}"`)) continue;
      try {
        const parsed = JSON.parse(raw) as {
          id?: unknown;
          status?: unknown;
          pendingTurns?: unknown;
          pendingInputs?: unknown;
        };
        const list = key === "pendingTurns" ? parsed.pendingTurns : parsed.pendingInputs;
        if (
          typeof parsed.id !== "string" ||
          parsed.status === "reset" ||
          !Array.isArray(list) ||
          list.length === 0
        ) {
          continue;
        }
        const rec = this.get(parsed.id);
        if (rec && ((rec[key] as unknown[] | undefined)?.length ?? 0) > 0) out.push(rec);
      } catch {
        // skip unreadable session files
      }
    }
    return out;
  }

  listPendingSessions(): StoredSessionRecord[] {
    return this.listSessionsWith("pendingTurns");
  }

  listPendingInputSessions(): StoredSessionRecord[] {
    return this.listSessionsWith("pendingInputs");
  }

  reset(sessionId: string): ResetSessionResult {
    const rec = this.get(sessionId);
    if (!rec) return { status: "no_active_session" };
    this.cancelTurn(sessionId);
    rec.status = "reset";
    delete rec.pendingTurns;
    this.cache.delete(sessionId);
    try {
      unlinkSync(this.sessionFile(sessionId));
    } catch {
      // already gone
    }
    for (const [token, mappedId] of Object.entries(this.continuations)) {
      if (mappedId === sessionId) delete this.continuations[token];
    }
    this.saveContinuations();
    return { status: "reset" };
  }
}
