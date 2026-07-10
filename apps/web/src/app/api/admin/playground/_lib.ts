/**
 * Playground core — the §14.2 admin test loop, factored out of the route so it
 * is unit-testable with zero DB and zero model (the run loop is injected).
 *
 * The three §14.2 differences from the widget path (§4) live HERE, structurally:
 *   1. NO credit involvement at all — there is simply no credit collaborator in
 *      this module. It never reserves, checks, or decrements. A brand-new trial
 *      tenant at balance 0 therefore gets a real answer (the zero-balance gate is
 *      bypassed because it does not exist on this path).
 *   2. Every persisted message is flagged is_playground (excluded from client
 *      analytics + the §5.6 spend reconciliation). The orchestrator marks each
 *      turn `isPlayground: true`; the DB backend writes that onto messages.
 *   3. A per-tenant DAILY CAP (~100) so free inference on the internal LiteLLM
 *      key (§5.4 — runAgent routes mode:'playground' to internalModel) is bounded.
 *
 * The response carries runAgent's debug payload (rewritten query, retrieved
 * chunks + scores, tool calls, tokens) — the playground's trust surface (§14.2).
 *
 * Type-only imports from @chaty/agent keep this module free of the DB-backed
 * runAgent value, so the unit tests import it without touching Postgres.
 */
import { z } from "zod";
import type {
  AgentHistoryMessage,
  AgentRun,
  AgentRunDebug,
  AgentUsage,
  RunAgentInput,
} from "@chaty/agent";

/** SPEC §14.2 "daily cap ~100/tenant" — bounds free internal-key inference. */
export const PLAYGROUND_DAILY_CAP = 100;

/**
 * PLATFORM-WIDE daily playground cap (audit "global playground budget cap").
 * The per-tenant cap alone is defeated by mass signups — many tenants × 100
 * each = unbounded free inference on the internal LiteLLM key (§5.4). This is a
 * single global rate_counters bucket across ALL tenants, sized well above
 * legitimate aggregate testing so it only ever trips on abuse. Backed by the
 * durable §14.1 counter store, so it holds across processes and restarts.
 */
export const PLAYGROUND_GLOBAL_DAILY_CAP = 5000;

// ---------------------------------------------------------------------------
// Request/response contract (the playground page codes against this).
// ---------------------------------------------------------------------------

const historyMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(8000),
});

/**
 * POST body. `history` is the running transcript the client holds (runAgent
 * takes history explicitly, §4). `conversationId` threads a multi-turn session
 * onto one playground conversation; a fresh/unknown id starts a new one.
 */
export const playgroundChatBodySchema = z.strictObject({
  message: z.string().trim().min(1, "Type a message.").max(4000),
  conversationId: z.uuid().optional(),
  history: z.array(historyMessageSchema).max(40).optional(),
});

export type PlaygroundChatBody = z.infer<typeof playgroundChatBodySchema>;

/** Minimal tenant view runAgent needs — decoupled from the @chaty/db row shape. */
export interface PlaygroundTenant {
  id: string;
  name: string;
  litellmKey: string | null;
  settings: Record<string, unknown> | null;
}

export interface PlaygroundChatResult {
  /** Echoed so the client threads the next turn onto the same conversation. */
  conversationId: string;
  reply: { text: string; handoff: boolean; smalltalk: boolean };
  /** Structured tool results (search_products rows → product cards, §4). */
  toolResults: Array<{ toolName: string; output: unknown }>;
  /** runAgent's §14.2 evidence payload for the "why this answer" panel. */
  debug: AgentRunDebug;
  usage: AgentUsage;
  /**
   * Per-reply cost. null under the mock provider / until a pricing table lands:
   * runAgent reports tokens, not dollars, and this path never rides a metered
   * tenant key (it uses the internal key, §5.4), so there is no per-reply spend
   * figure to surface yet. The panel shows tokens and marks cost unavailable.
   */
  costUsd: string | null;
  /** Cap telemetry for the UI ("N of 100 test replies today"). */
  dailyUsed: number;
  dailyCap: number;
}

/**
 * The DB/model collaborators, injected so the orchestration is testable without
 * Postgres or a provider key. The route supplies the real implementations
 * (withTenant + runAgent); tests supply fakes.
 */
export interface PlaygroundBackend {
  /** Today's is_playground assistant replies for this tenant (cap counter). */
  countTodaysReplies(): Promise<number>;
  /**
   * Atomically bump and return the PLATFORM-WIDE daily playground counter (all
   * tenants, one shared rate_counters bucket). Returns the post-increment count
   * so the orchestrator can compare it to PLAYGROUND_GLOBAL_DAILY_CAP. DB-only,
   * no credit involvement — keeps the §14.2 credit-bypass invariant intact.
   */
  bumpGlobalDaily(): Promise<number>;
  /**
   * Ensure a playground conversation (create if missing/unknown), persist the
   * user message with the given is_playground flag, and return the id used.
   */
  startTurn(turn: {
    conversationId: string | undefined;
    text: string;
    isPlayground: boolean;
  }): Promise<string>;
  /** Run the §4/§16 agent loop (mode:'playground'). */
  run(input: RunAgentInput): Promise<AgentRun>;
  /** Persist the assistant reply (tokens, tool trace) with the is_playground flag. */
  finishTurn(turn: {
    conversationId: string;
    run: AgentRun;
    isPlayground: boolean;
  }): Promise<void>;
}

/** Thrown when a tenant has spent its daily playground budget → 429 at the route. */
export class PlaygroundCapError extends Error {
  constructor(
    readonly used: number,
    readonly cap: number,
  ) {
    super(
      `Daily playground limit reached (${used}/${cap}). Testing resets tomorrow — this keeps free test inference bounded.`,
    );
    this.name = "PlaygroundCapError";
  }
}

/** Thrown when the PLATFORM-WIDE daily playground budget is spent → 429 at the route. */
export class PlaygroundGlobalCapError extends Error {
  constructor(
    readonly used: number,
    readonly cap: number,
  ) {
    super(
      `The shared playground budget is spent for today (${used}/${cap}). Please try again tomorrow.`,
    );
    this.name = "PlaygroundGlobalCapError";
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * Run one playground turn. Enforces the daily cap, persists both messages as
 * is_playground, runs the agent core on the internal key (mode:'playground'),
 * and returns the vetted reply + debug payload. No credit logic anywhere — the
 * §14.2 gate/deduction bypass is the ABSENCE of that logic on this path.
 */
export async function executePlaygroundChat(
  tenant: PlaygroundTenant,
  body: PlaygroundChatBody,
  backend: PlaygroundBackend,
): Promise<PlaygroundChatResult> {
  const used = await backend.countTodaysReplies();
  if (used >= PLAYGROUND_DAILY_CAP) {
    throw new PlaygroundCapError(used, PLAYGROUND_DAILY_CAP);
  }

  // Platform-wide cap AFTER the per-tenant check, so a tenant already at its own
  // cap never consumes a global slot. Bump-then-compare: the increment is the
  // gate (atomic in the durable store), and it counts this attempt.
  const globalUsed = await backend.bumpGlobalDaily();
  if (globalUsed > PLAYGROUND_GLOBAL_DAILY_CAP) {
    throw new PlaygroundGlobalCapError(globalUsed, PLAYGROUND_GLOBAL_DAILY_CAP);
  }

  const conversationId = await backend.startTurn({
    conversationId: body.conversationId,
    text: body.message,
    isPlayground: true,
  });

  const history: AgentHistoryMessage[] = (body.history ?? []).map((m) => ({
    role: m.role,
    content: m.content,
  }));

  const run = await backend.run({
    tenant: {
      id: tenant.id,
      name: tenant.name,
      litellmKey: tenant.litellmKey,
      settings: tenant.settings,
    },
    conversation: { id: conversationId },
    history,
    message: body.message,
    mode: "playground",
  });

  await backend.finishTurn({ conversationId, run, isPlayground: true });

  return {
    conversationId,
    reply: {
      text: run.buffered.text,
      handoff: run.handoff,
      smalltalk: run.smalltalk,
    },
    toolResults: run.buffered.toolResults,
    debug: run.debug,
    usage: run.usage,
    costUsd: null,
    dailyUsed: used + 1,
    dailyCap: PLAYGROUND_DAILY_CAP,
  };
}
