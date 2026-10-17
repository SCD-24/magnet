import { readFileSync } from 'node:fs';
import { Code } from '@connectrpc/connect';
import { AgentNotifications, StaleNotificationsBody } from '@magnet/api-contract';
import {
  AGENT_NOTIFICATIONS_FIXTURES,
  listAgentNotificationsFixtureFiles,
  loadAgentNotificationsFixture,
  type AgentNotificationsFixtureName,
} from '@magnet/api-contract/fixtures';
import { describe, expect, it } from 'vitest';
import {
  call,
  getAgentNotificationPrefs,
  installHarness,
  notificationsPath,
  putJson,
  reject,
  setAgentNotificationPrefs,
} from './agent-notifications-harness.js';

/** Contract test: every agent-notifications fixture against the live GET and PUT routes. */
installHarness();

type ResponseName = {
  [
    K in AgentNotificationsFixtureName
  ]: (typeof AGENT_NOTIFICATIONS_FIXTURES)[K]['status'] extends null ? never : K;
}[AgentNotificationsFixtureName];
type Driver = () => Promise<Response>;

const FIXTURE_URL = new URL(
  '../../../packages/api-contract/fixtures/agent-notifications/',
  import.meta.url,
);

/** Reads a fixture file as raw JSON, bypassing schema parsing (so stripped keys stay visible). */
function rawFixture(name: AgentNotificationsFixtureName): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_URL), 'utf8'));
}

/** The fixtures' agent id, as the routes see it in the path. */
const agentId = (): string => loadAgentNotificationsFixture('get.200.json').agent_id;

/** Registry-shaped prefs that serialize to the fixture's settings. */
function registryFrom(name: 'get.200.json' | 'get.200-defaults.json' | 'put.200.json'): object {
  const n = loadAgentNotificationsFixture(name);
  return {
    quietStartMin: n.quiet_start_min ?? undefined,
    quietEndMin: n.quiet_end_min ?? undefined,
    timezone: n.timezone,
    batchWindowSecs: n.batch_window_secs,
    version: n.version,
  };
}

const putReq = (): object => loadAgentNotificationsFixture('put.request.json');

/** Arms a registry failure on save; a stale-save read-back returns the 409 fixture's settings. */
function registryError(code: Code, message: string): void {
  setAgentNotificationPrefs.mockImplementationOnce(() => reject(code, message));
  const current = loadAgentNotificationsFixture('put.409.json').notifications;
  getAgentNotificationPrefs.mockResolvedValue({
    prefs: {
      quietStartMin: current.quiet_start_min ?? undefined,
      quietEndMin: current.quiet_end_min ?? undefined,
      timezone: current.timezone,
      batchWindowSecs: current.batch_window_secs,
      version: current.version,
    },
  });
}

/** One driver per response fixture: arms the stubs and performs the real HTTP call. */
const DRIVERS: Record<ResponseName, Driver> = {
  'get.200.json': () => {
    getAgentNotificationPrefs.mockResolvedValue({ prefs: registryFrom('get.200.json') });
    return call('GET', notificationsPath(agentId()));
  },
  'get.200-defaults.json': () => {
    getAgentNotificationPrefs.mockResolvedValue({});
    return call('GET', notificationsPath(agentId()));
  },
  'put.200.json': () => {
    setAgentNotificationPrefs.mockResolvedValue({ prefs: registryFrom('put.200.json') });
    return putJson(putReq(), agentId());
  },
  'put.400-half-quiet.json': () => putJson({ ...putReq(), quiet_end_min: null }, agentId()),
  'put.400-timezone.json': () => putJson({ ...putReq(), timezone: 'Mars/Base' }, agentId()),
  'put.404.json': () => {
    registryError(Code.NotFound, 'agent not found');
    return putJson(putReq(), agentId());
  },
  'put.409.json': () => {
    registryError(Code.Aborted, 'version_conflict');
    return putJson(putReq(), agentId());
  },
  'put.503.json': () => {
    registryError(Code.Unavailable, 'down');
    return putJson(putReq(), agentId());
  },
};

const RESPONSE_NAMES = Object.keys(DRIVERS) as ResponseName[];

describe('agent-notifications fixture coverage', () => {
  it('maps every fixture file on disk and nothing else', () => {
    expect(listAgentNotificationsFixtureFiles()).toEqual(
      Object.keys(AGENT_NOTIFICATIONS_FIXTURES).sort(),
    );
  });

  it('has a driver for every response fixture and none for requests', () => {
    const responses = Object.entries(AGENT_NOTIFICATIONS_FIXTURES)
      .filter(([, f]) => f.status !== null)
      .map(([name]) => name)
      .sort();
    expect([...RESPONSE_NAMES].sort()).toEqual(responses);
  });
});

describe('PUT /v1/agents/{id}/notifications request fixture', () => {
  it('parses unchanged and is accepted by the route', async () => {
    setAgentNotificationPrefs.mockResolvedValue({ prefs: registryFrom('put.200.json') });
    const parsed = loadAgentNotificationsFixture('put.request.json');
    expect(parsed).toStrictEqual(rawFixture('put.request.json'));
    expect((await putJson(parsed, agentId())).status).toBe(200);
    expect(setAgentNotificationPrefs).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: agentId(), expectedVersion: parsed.expected_version }),
    );
  });
});

describe('notifications routes response fixtures', () => {
  it.each(RESPONSE_NAMES)('%s: live response matches the fixture and its schema', async (name) => {
    const { schema, status } = AGENT_NOTIFICATIONS_FIXTURES[name];
    const res = await DRIVERS[name]();
    const live: unknown = await res.json();
    const raw = rawFixture(name);
    expect(res.status).toBe(status);
    expect(live).toStrictEqual(raw);
    expect(loadAgentNotificationsFixture(name)).toStrictEqual(raw);
    expect(schema.parse(live)).toStrictEqual(live);
    if (schema === AgentNotifications) {
      expect(AgentNotifications.strict().safeParse(live).success).toBe(true);
    }
    if (schema === StaleNotificationsBody) {
      const body = live as { notifications: unknown };
      expect(AgentNotifications.strict().safeParse(body.notifications).success).toBe(true);
    }
  });
});
