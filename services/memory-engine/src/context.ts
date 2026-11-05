import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { isUserUlid, SYSTEM_USER_ID, withUserContext } from '@magnet/db';
import { MemoryContext } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';

/** Default number of turns returned when max_turns is unset. */
export const DEFAULT_MAX_TURNS = 20;
/** Upper bound on max_turns. */
export const MAX_TURNS_CAP = 50;
/** Maximum memory items returned. */
export const MAX_MEMORY_ITEMS = 20;

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ulid = z.string().regex(ULID_PATTERN, 'must be a ULID');
const userIdSchema = z.string().superRefine((id, ctx) => {
  if (isUserUlid(id)) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: id === SYSTEM_USER_ID ? 'must be a user ULID' : 'must be a ULID',
  });
});
const requestSchema = z.object({ userId: userIdSchema, agentId: ulid, threadId: ulid });
/** The stored origin column; a malformed value reads as none: origin is display data only. */
const storedOrigin = z
  .array(z.object({ host: z.string(), firstSeen: z.string(), via: z.string() }))
  .catch([]);

interface TurnRow {
  role: string;
  content: string;
  created_at: Date;
  taint: string[];
  origin: unknown;
}

interface ItemRow {
  kind: string;
  content: string | null;
  scope: string;
}

interface Request {
  userId: string;
  agentId: string;
  threadId: string;
  maxTurns: number;
}

function parseRequest(req: Request): z.infer<typeof requestSchema> & { limit: number } {
  const parsed = requestSchema.safeParse(req);
  if (!parsed.success) {
    throw new ConnectError(
      parsed.error.issues.map((i) => `${String(i.path[0])}: ${i.message}`).join('; '),
      Code.InvalidArgument,
    );
  }
  const requested = req.maxTurns > 0 ? req.maxTurns : DEFAULT_MAX_TURNS;
  return { ...parsed.data, limit: Math.min(requested, MAX_TURNS_CAP) };
}

async function selectTurns(c: pg.PoolClient, threadId: string, limit: number): Promise<TurnRow[]> {
  const res = await c.query<TurnRow>(
    `SELECT role, content, created_at, taint, origin FROM history.interaction_turn
     WHERE thread_id = $1 ORDER BY created_at DESC, (role = 'user') ASC, id DESC LIMIT $2`,
    [threadId, limit],
  );
  return res.rows.reverse();
}

async function selectItems(c: pg.PoolClient, agentId: string): Promise<ItemRow[]> {
  const res = await c.query<ItemRow>(
    `SELECT kind, content, scope FROM memory.memory_item
     WHERE trust = 'trusted'
       AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $1))
     ORDER BY updated_at DESC LIMIT $2`,
    [agentId, MAX_MEMORY_ITEMS],
  );
  return res.rows;
}

/**
 * Build the MemoryContext RPC handlers (RLS-scoped per user).
 * @param pool - pg pool used for all queries.
 * @returns handler implementations for the MemoryContext service.
 */
export function createContextHandlers(pool: pg.Pool) {
  return {
    async buildContext(req: Request) {
      const { userId, agentId, threadId, limit } = parseRequest(req);
      const [turns, items] = await withUserContext(pool, userId, async (c) => {
        const t = await selectTurns(c, threadId, limit);
        return [t, await selectItems(c, agentId)] as const;
      });
      return {
        turns: turns.map((t) => ({
          role: t.role,
          text: t.content,
          createdAt: t.created_at.toISOString(),
          taint: t.taint,
          origin: storedOrigin.parse(t.origin),
        })),
        memoryItems: items.map((i) => ({ kind: i.kind, content: i.content ?? '', scope: i.scope })),
      };
    },
  };
}

/**
 * Register the MemoryContext service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 */
export function registerContext(router: ConnectRouter, pool: pg.Pool): void {
  router.service(MemoryContext, createContextHandlers(pool));
}
