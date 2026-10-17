const EXPIRES_IN_MINUTES = 45;
const MS_PER_MINUTE = 60_000;

/** Id returned for every message posted to POST /v1/messages. */
export const MESSAGE_EVENT_ID = '01J0000000000000000000EVNT';

let seeded = false;

/**
 * Turns the opt-in fixture thread on or off (POST /__mock/seed { thread }).
 * @param on - whether GET /v1/approvals lists the fixture approval.
 */
export function setThreadSeeded(on: boolean): void {
  seeded = on;
}

/** Clears the fixture thread, restoring the empty approvals list. */
export function resetThread(): void {
  seeded = false;
}

/**
 * Approvals served by GET /v1/approvals: none by default, one pending fixture approval once the
 * fixture thread is seeded. The expiry is relative to the request so the card always reads the
 * same relative time.
 * @param agentId - id of the agent the approval belongs to.
 * @returns the approvals.
 */
export function getApprovals(agentId: string): unknown[] {
  if (!seeded) return [];
  return [
    {
      id: '01J0000000000000000000APPR',
      taskId: '01J0000000000000000000TASK',
      agentId,
      threadId: '01J0000000000000000000THRD',
      action: {
        toolRef: 'email.send',
        destination: 'ops@example.com',
        arguments: { subject: 'Weekly status', body: 'All systems nominal.' },
      },
      riskClass: 'write_irreversible',
      actionHash: 'sha256:fixture-action-hash',
      status: 'pending',
      expiresAt: new Date(Date.now() + EXPIRES_IN_MINUTES * MS_PER_MINUTE).toISOString(),
      decidedAt: null,
    },
  ];
}
