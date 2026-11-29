import { readFileSync } from 'node:fs';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { SUBSCRIBERS } from './runtime.js';
import type { SubscriberDeps } from './subscriber.js';

/*
 * Drift check between the runtime subscribers and the runtime_subscriber_read policy
 * (db/migrations/0262_work_item_transitions.sql, its newest definition). That policy admits,
 * across tenants, only an allow-list of event types; a subscriber whose type is missing from it silently reads nothing.
 * Static: no database. Each subscriber drains once against a pool that records its queries and
 * returns no rows, and the event batch query it issues is its selectSql.
 */

const MIGRATION = new URL('../../../db/migrations/0262_work_item_transitions.sql', import.meta.url);
/**
 * Types the policy admits before the subscriber that reads them exists. work_item.transitioned is
 * admitted by 0262 (ADR 0003 WP2) and read by the WP4 subscriber; that change deletes this entry,
 * and with it the exception, so the check below is as strict as before.
 */
const ADMITTED_BEFORE_SUBSCRIBER: ReadonlySet<string> = new Set(['work_item.transitioned']);
const POLICY_RE = /CREATE POLICY runtime_subscriber_read\b[\s\S]*?\btype IN \(([\s\S]*?)\)/;
const LITERAL_RE = /'([^']+)'/g;
const TYPE_EQ_RE = /\btype\s*=\s*'([^']+)'/g;
const TYPE_IN_RE = /\btype\s+IN\s*\(([^)]*)\)/gi;
/** The shape every subscriber batch query has (selectEventsSql and the held-wake query). */
const BATCH_QUERY_RE = /FROM event_log\.event[\s\S]*ORDER BY id LIMIT/;

/** Every single-quoted literal in a SQL fragment. */
function literals(fragment: string): string[] {
  return [...fragment.matchAll(LITERAL_RE)].map((m) => m[1] ?? '');
}

/** The event types runtime_subscriber_read admits, parsed from the migration text. */
function policyTypes(): Set<string> {
  const match = POLICY_RE.exec(readFileSync(MIGRATION, 'utf8'));
  if (match?.[1] === undefined) throw new Error('runtime_subscriber_read type IN (...) not found');
  return new Set(literals(match[1]));
}

/** The event types one subscriber query selects: `type = '...'` and `type IN (...)` terms. */
function selectedTypes(sql: string): string[] {
  const eq = [...sql.matchAll(TYPE_EQ_RE)].map((m) => m[1] ?? '');
  const inList = [...sql.matchAll(TYPE_IN_RE)].flatMap((m) => literals(m[1] ?? ''));
  return [...eq, ...inList];
}

/** Subscriber deps whose pool records every query text and returns no rows. */
function recordingDeps(texts: string[], errors: unknown[]): SubscriberDeps {
  const query = (text: string) => {
    texts.push(text);
    return Promise.resolve({ rows: [], rowCount: 0 });
  };
  const noop = (): void => {};
  const logger = { info: noop, warn: noop, error: (o: unknown) => errors.push(o) };
  return {
    pool: { query } as unknown as pg.Pool,
    listenClientFactory: () => Promise.reject(new Error('not listening')),
    logger: logger as unknown as Logger,
  } as unknown as SubscriberDeps;
}

interface Drained {
  /** Factory name, batch queries its drain issued, and the types those queries select. */
  subscribers: { name: string; batches: number; types: string[] }[];
  errors: unknown[];
}

/** Drain each runtime subscriber once and read the types its batch query selects. */
async function drainAll(): Promise<Drained> {
  const errors: unknown[] = [];
  const subscribers: Drained['subscribers'] = [];
  for (const create of SUBSCRIBERS) {
    const texts: string[] = [];
    await create(recordingDeps(texts, errors)).drain();
    const batches = texts.filter((t) => BATCH_QUERY_RE.test(t));
    subscribers.push({
      name: create.name,
      batches: batches.length,
      types: batches.flatMap(selectedTypes),
    });
  }
  return { subscribers, errors };
}

describe('runtime subscriber read types match runtime_subscriber_read', () => {
  const policy = policyTypes();
  const drained = drainAll();

  it('drains every subscriber with one batch query naming at least one type', async () => {
    const { subscribers, errors } = await drained;
    expect(errors, 'drain errors').toEqual([]);
    const shapes = subscribers.map((s) => `${s.name}: ${s.batches} query, ${s.types.length > 0}`);
    expect(shapes).toEqual(subscribers.map((s) => `${s.name}: 1 query, true`));
  });

  it('admits every type a subscriber selects', async () => {
    const { subscribers } = await drained;
    const missing = subscribers.flatMap((s) =>
      s.types.filter((t) => !policy.has(t)).map((t) => `${s.name}: ${t}`),
    );
    expect(missing, 'selected types missing from runtime_subscriber_read').toEqual([]);
  });

  it('admits no type that no subscriber selects', async () => {
    const selected = new Set((await drained).subscribers.flatMap((s) => s.types));
    const unused = [...policy].filter(
      (t) => !selected.has(t) && !ADMITTED_BEFORE_SUBSCRIBER.has(t),
    );
    expect(unused, 'runtime_subscriber_read types no subscriber selects').toEqual([]);
  });
});
