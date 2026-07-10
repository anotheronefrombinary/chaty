/**
 * POST /api/admin/playground/chat — the §14.2 admin test playground.
 *
 * Thin per CLAUDE.md: requireTenant() (admin session) → zod parse → the
 * DB-injected orchestrator (executePlaygroundChat) → NextResponse.json.
 *
 * §14.2 guarantees, all realized by the orchestrator + this backend:
 *   - NO credit reservation and NO zero-balance gate — there is no credit code
 *     on this path, so a trial tenant at balance 0 gets a real answer.
 *   - Both messages persist with is_playground = true (excluded from client
 *     analytics + the §5.6 spend reconciliation). The conversation carries
 *     channel = 'playground' so it never mixes with real widget traffic.
 *   - A per-tenant daily cap (~100) counted from today's is_playground assistant
 *     rows — free inference is bounded (429 when spent).
 *   - runAgent(mode:'playground') rides the INTERNAL LiteLLM key (§5.4), never
 *     the tenant virtual key; no notifier is injected, so a test handoff never
 *     alerts the owner.
 *
 * Every unit of DB work runs inside withTenant (iron rule 2); each insert/read
 * carries a belt-and-suspenders tenant_id predicate (iron rule 4).
 */
import { runAgent } from "@chaty/agent";
import { conversations, incrementRateCounter, messages, withTenant } from "@chaty/db";
import { isCoreError } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, guardResponse, requireTenant } from "@/lib/guard";
import { DAY_MS } from "@/lib/chat/constants";
import type { Tenant } from "@chaty/core/tenants";
import {
  executePlaygroundChat,
  PlaygroundCapError,
  PlaygroundGlobalCapError,
  PLAYGROUND_GLOBAL_DAILY_CAP,
  playgroundChatBodySchema,
  type PlaygroundBackend,
  type PlaygroundTenant,
} from "../_lib";

/** Shared bucket for the platform-wide daily playground cap (all tenants). */
const GLOBAL_PLAYGROUND_BUCKET = "playground:global:daily";
const DAY_SEC = Math.round(DAY_MS / 1000);

/** Start of the current UTC day — the daily-cap window boundary. */
function startOfUtcDay(): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/** The @chaty/db + runAgent implementation of the injected PlaygroundBackend. */
function makeDbBackend(tenantId: string): PlaygroundBackend {
  return {
    async countTodaysReplies(): Promise<number> {
      const since = startOfUtcDay();
      const rows = await withTenant(tenantId, (tx) =>
        tx.query.messages.findMany({
          columns: { id: true },
          where: (m, { and, eq, gte }) =>
            and(
              eq(m.tenantId, tenantId),
              eq(m.isPlayground, true),
              eq(m.role, "assistant"),
              gte(m.createdAt, since),
            ),
        }),
      );
      return rows.length;
    },

    async bumpGlobalDaily(): Promise<number> {
      // Platform-global counter — NOT tenant-scoped, so it runs on the app pool
      // with no tenant GUC (rate_counters is a non-tenant table). Atomic upsert
      // in the durable §14.1 store; the returned post-increment count is the
      // platform-wide total for today's UTC-aligned window.
      const r = await incrementRateCounter(
        GLOBAL_PLAYGROUND_BUCKET,
        DAY_SEC,
        PLAYGROUND_GLOBAL_DAILY_CAP,
      );
      return r.count;
    },

    async startTurn({ conversationId, text, isPlayground }): Promise<string> {
      return withTenant(tenantId, async (tx) => {
        let id: string | undefined;
        if (conversationId) {
          // Only reuse a conversation that is this tenant's AND a playground
          // one — RLS already scopes to the tenant; the channel check keeps a
          // real widget conversation from being threaded into the playground.
          const existing = await tx.query.conversations.findFirst({
            columns: { id: true },
            where: (c, { and, eq }) =>
              and(
                eq(c.id, conversationId),
                eq(c.tenantId, tenantId),
                eq(c.channel, "playground"),
              ),
          });
          id = existing?.id;
        }
        if (!id) {
          const [created] = await tx
            .insert(conversations)
            .values({ tenantId, channel: "playground", status: "ai" })
            .returning({ id: conversations.id });
          id = created?.id;
          if (!id) throw new Error("playground: conversation insert returned no id");
        }
        await tx.insert(messages).values({
          tenantId,
          conversationId: id,
          role: "user",
          content: text,
          isPlayground,
        });
        return id;
      });
    },

    run: (input) => runAgent(input),

    async finishTurn({ conversationId, run, isPlayground }): Promise<void> {
      await withTenant(tenantId, async (tx) => {
        await tx.insert(messages).values({
          tenantId,
          conversationId,
          role: "assistant",
          content: run.buffered.text,
          // §7.3: store the tool trace on the assistant message so every
          // playground answer is auditable after the fact.
          toolCalls: {
            toolCalls: run.debug.toolCalls,
            toolResults: run.debug.toolResults,
          },
          isPlayground,
          inputTokens: run.usage.inputTokens ?? null,
          outputTokens: run.usage.outputTokens ?? null,
          // No per-reply dollar cost yet (internal key, no pricing table).
          costUsd: null,
        });
      });
    },
  };
}

function toPlaygroundTenant(tenant: Tenant): PlaygroundTenant {
  return {
    id: tenant.id,
    name: tenant.name,
    litellmKey: tenant.litellmKey,
    settings: (tenant.settings ?? null) as Record<string, unknown> | null,
  };
}

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const { tenant } = await requireTenant();

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }
    const body = playgroundChatBodySchema.parse(raw);

    const result = await executePlaygroundChat(
      toPlaygroundTenant(tenant),
      body,
      makeDbBackend(tenant.id),
    );
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof PlaygroundCapError) {
      return NextResponse.json(
        { error: "daily_cap", message: error.message, cap: error.cap, used: error.used },
        { status: 429 },
      );
    }
    if (error instanceof PlaygroundGlobalCapError) {
      return NextResponse.json(
        { error: "global_daily_cap", message: error.message, cap: error.cap, used: error.used },
        { status: 429 },
      );
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          error: "invalid_input",
          message: "Validation failed.",
          issues: error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }
    if (error instanceof GuardError) return guardResponse(error);
    if (isCoreError(error)) {
      const status =
        error.code === "validation"
          ? 400
          : error.code === "conflict"
            ? 409
            : error.code === "not_found"
              ? 404
              : 422;
      return NextResponse.json({ error: error.code, message: error.message }, { status });
    }
    return guardResponse(error);
  }
}
