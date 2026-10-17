import { describe, expect, it } from 'vitest';
import {
  COMPUTER_VIEW_TICKET_TTL_SECONDS,
  ComputerStatus,
  ComputerStreamClose,
  ComputerViewState,
  ComputerViewTicket,
} from './computer.js';

describe('computer contract', () => {
  it('accepts every view state and rejects others', () => {
    for (const s of ['asleep', 'waking', 'agent', 'user', 'offline']) {
      expect(ComputerViewState.safeParse(s).success).toBe(true);
    }
    expect(ComputerViewState.safeParse('running').success).toBe(false);
  });

  it('parses a status', () => {
    const ok = { state: 'waking', eta_seconds: 12, lock_version: 0 };
    expect(ComputerStatus.parse(ok)).toEqual(ok);
    expect(ComputerStatus.safeParse({ ...ok, eta_seconds: -1 }).success).toBe(false);
    expect(ComputerStatus.safeParse({ ...ok, lock_version: 1.5 }).success).toBe(false);
    expect(ComputerStatus.safeParse({ state: 'agent' }).success).toBe(false);
  });

  it('parses a ticket that expires in 60 seconds', () => {
    expect(COMPUTER_VIEW_TICKET_TTL_SECONDS).toBe(60);
    expect(ComputerViewTicket.parse({ ticket: 't', expires_in: 60 }).expires_in).toBe(60);
    expect(ComputerViewTicket.safeParse({ ticket: 't', expires_in: 30 }).success).toBe(false);
    expect(ComputerViewTicket.safeParse({ ticket: '', expires_in: 60 }).success).toBe(false);
  });

  it('uses distinct close codes in the private range', () => {
    const codes = Object.values(ComputerStreamClose);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of codes) expect(c).toBeGreaterThanOrEqual(4000);
  });
});
