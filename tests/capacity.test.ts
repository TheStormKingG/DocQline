import { describe, test, expect } from 'vitest';
import { countInBuilding } from '../utils/capacity';
import { TicketStatus } from '../types';
import type { Ticket } from '../types';

const t = (status: TicketStatus, branchId = 'main-clinic'): Ticket => ({
  id: Math.random().toString(36).slice(2),
  queueNumber: 1,
  name: 'x', phone: '+1', channel: 'SMS' as any,
  status, branchId,
  joinedAt: Date.now(),
});

describe('countInBuilding', () => {
  test('counts IN_BUILDING + IN_SERVICE + IN_TRANSACTION when excludeInServiceFromCapacity=false', () => {
    const tickets = [
      t(TicketStatus.IN_BUILDING),
      t(TicketStatus.IN_BUILDING),
      t(TicketStatus.IN_SERVICE),
      t(TicketStatus.REMOTE_WAITING),
      t(TicketStatus.IN_TRANSACTION),
    ];
    expect(countInBuilding(tickets, 'main-clinic', false)).toBe(4);
  });

  test('excludes IN_SERVICE/IN_TRANSACTION when excludeInServiceFromCapacity=true', () => {
    const tickets = [
      t(TicketStatus.IN_BUILDING),
      t(TicketStatus.IN_SERVICE),
      t(TicketStatus.IN_TRANSACTION),
    ];
    expect(countInBuilding(tickets, 'main-clinic', true)).toBe(1);
  });

  test('respects branch scoping', () => {
    const tickets = [
      t(TicketStatus.IN_BUILDING, 'main-clinic'),
      t(TicketStatus.IN_BUILDING, 'other-clinic'),
    ];
    expect(countInBuilding(tickets, 'main-clinic', false)).toBe(1);
  });

  test('does not count ARRIVED (per legacy getInBuildingCount semantics)', () => {
    const tickets = [
      t(TicketStatus.ARRIVED),
      t(TicketStatus.IN_BUILDING),
    ];
    expect(countInBuilding(tickets, 'main-clinic', false)).toBe(1);
  });
});
