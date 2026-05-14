import { Ticket, TicketStatus } from '../types';

/**
 * Single source of truth for "how many people are currently in the building"
 * for capacity-gate purposes. Used by both addTicket and updateTicketStatus
 * so the two paths agree.
 */
export function countInBuilding(
  tickets: Ticket[],
  branchId: string,
  excludeInServiceFromCapacity: boolean,
): number {
  const branchTickets = tickets.filter(t => t.branchId === branchId);
  const inBuilding = branchTickets.filter(t => t.status === TicketStatus.IN_BUILDING);
  const inService = excludeInServiceFromCapacity
    ? []
    : branchTickets.filter(
        t => t.status === TicketStatus.IN_SERVICE || t.status === TicketStatus.IN_TRANSACTION,
      );
  return inBuilding.length + inService.length;
}
