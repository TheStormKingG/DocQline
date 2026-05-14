import React, { useState, useEffect, useRef } from 'react';
import { Ticket, TicketStatus, CommsChannel, BranchConfig, ServiceCategory, Metrics, StatusTransition } from './types';
import CustomerJoin from './components/CustomerJoin';
import CustomerStatus from './components/CustomerStatus';
import ReceptionDashboard from './components/ReceptionDashboard';
import TellerUI from './components/TellerUI';
import ManagerDashboard from './components/ManagerDashboard';
import ProductTour from './components/ProductTour';
import { Layout } from './components/Layout';
import { TWILIO_FUNCTION_URL } from './config';
import { countInBuilding } from './utils/capacity';
import {
  loadTicketsFromSupabase,
  saveTicketToSupabase,
  updateTicketInSupabase,
  deleteTicketFromSupabase
} from './supabase';

// DocQline Medical Centre — Clinic Queue Configuration
const BRANCHES: BranchConfig[] = [
  {
    id: 'main-clinic',
    name: 'Main Clinic',
    address: '1 Health Avenue, DocQline Medical Centre',
    service: 'General Practice & Walk-in Care',
    avgTransactionTime: 15, // Consultations average 15 minutes
    gracePeriodMinutes: 10,
    isPaused: false,
    maxInBuilding: 10,
    excludeInServiceFromCapacity: false
  }
];

const App: React.FC = () => {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  // Ref that always mirrors the latest tickets state — used in addTicket to avoid
  // stale-closure bugs when the function is called rapidly (e.g. from the tour).
  const ticketsRef = useRef<Ticket[]>([]);
  useEffect(() => { ticketsRef.current = tickets; }, [tickets]);
  // Guard against concurrent promote-loops. If another caller is already
  // promoting, set the pending flag and let the in-flight caller pick up
  // the next round before returning. Prevents two doctors completing
  // simultaneously from double-promoting the same patient.
  const isPromotingRef = useRef<boolean>(false);
  const promotePendingRef = useRef<boolean>(false);

  const [currentCustomerId, setCurrentCustomerId] = useState<string | null>(null);
  const [view, setView] = useState<'customer' | 'receptionist' | 'teller' | 'manager'>('customer');
  const [selectedBranchId] = useState<string>('main-clinic');
  const [pausedBranches, setPausedBranches] = useState<Set<string>>(new Set());
  const [userRole, setUserRole] = useState<'customer' | 'receptionist' | 'teller' | 'manager' | undefined>(undefined);
  const [tellerId, setTellerId] = useState<string>('Doctor-1');

  const selectedBranchBase = BRANCHES.find(b => b.id === selectedBranchId) || BRANCHES[0];
  const selectedBranch = { ...selectedBranchBase, isPaused: pausedBranches.has(selectedBranchBase.id) };

  // Helper: Add audit log entry to ticket
  const addStatusTransition = (ticket: Ticket, fromStatus: TicketStatus, toStatus: TicketStatus, triggeredBy: 'system' | 'reception' | 'teller' | 'customer', reason?: string): StatusTransition[] => {
    const transition: StatusTransition = {
      ticketId: ticket.id,
      fromStatus,
      toStatus,
      timestamp: Date.now(),
      triggeredBy,
      reason
    };
    return [...(ticket.statusHistory || []), transition];
  };

  // Helper: Count current in-building capacity (delegates to utils/capacity for
  // consistency with the addTicket capacity check).
  const getInBuildingCount = (branchId: string, fromTickets: Ticket[] = tickets): number => {
    return countInBuilding(fromTickets, branchId, !!selectedBranch.excludeInServiceFromCapacity);
  };

  // Helper: Send notification via Twilio WhatsApp / SMS
  const sendNotification = async (ticket: Ticket, message: string) => {
    if (import.meta.env.DEV) {
      console.log(`📱 Notification → ${ticket.name} (${ticket.phone}) via ${ticket.channel}: ${message}`);
    } else {
      console.log(`📱 Notification dispatched (ticket=${ticket.id.slice(0, 4)}…, channel=${ticket.channel})`);
    }

    if (!ticket.phone) return;

    try {
      const res = await fetch(TWILIO_FUNCTION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to:      ticket.phone,
          message,
          channel: ticket.channel, // 'SMS' or 'WHATSAPP'
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        console.error('📱 Notification failed:', err);
      } else {
        console.log('📱 Notification sent ✓');
      }
    } catch (err) {
      console.error('📱 Notification error:', err);
    }
  };

  // Helper: Reorder queue numbers for a branch (used when bumping customers)
  const reorderQueueNumbers = async (branchId: string) => {
    const branchTickets = tickets
      .filter(t => t.branchId === branchId)
      .sort((a, b) => a.joinedAt - b.joinedAt); // Sort by join time, not queue number
    
    // Update queue numbers sequentially based on join order
    const updates = branchTickets.map((ticket, index) => ({
      id: ticket.id,
      queueNumber: index + 1
    }));
    
    // Save all updates
    for (const update of updates) {
      await updateTicketInSupabase(update.id, { queueNumber: update.queueNumber });
    }
    
    setTickets(prev => prev.map(t => {
      const update = updates.find(u => u.id === t.id);
      return update ? { ...t, queueNumber: update.queueNumber } : t;
    }));
  };

  // Helper: Bump customer down 4 spaces if they don't confirm entry within grace period
  const checkGracePeriodExpiry = async (branchId: string) => {
    const branch = BRANCHES.find(b => b.id === branchId) || BRANCHES[0];
    const branchTickets = tickets.filter(t => t.branchId === branchId);
    const eligibleCustomers = branchTickets.filter(t => 
      t.status === TicketStatus.ELIGIBLE_FOR_ENTRY && t.eligibleForEntryAt
    );
    
    const gracePeriodMs = branch.gracePeriodMinutes * 60 * 1000;
    const now = Date.now();
    
    for (const customer of eligibleCustomers) {
      if (customer.eligibleForEntryAt && (now - customer.eligibleForEntryAt) > gracePeriodMs) {
        // Grace period expired - bump down 4 spaces
        const currentQueueNum = customer.queueNumber;
        const newQueueNum = currentQueueNum + 4;
        
        // Find the ticket that should be at newQueueNum and swap
        const targetTicket = branchTickets.find(t => t.queueNumber === newQueueNum);
        
        if (targetTicket) {
          // Swap queue numbers
          await updateTicketInSupabase(customer.id, { queueNumber: newQueueNum });
          await updateTicketInSupabase(targetTicket.id, { queueNumber: currentQueueNum });
          
          // Move customer back to REMOTE_WAITING
          await updateTicketInSupabase(customer.id, {
            status: TicketStatus.REMOTE_WAITING,
            eligibleForEntryAt: undefined,
            statusHistory: addStatusTransition(
              customer,
              TicketStatus.ELIGIBLE_FOR_ENTRY,
              TicketStatus.REMOTE_WAITING,
              'system',
              'Grace period expired - bumped down 4 spaces'
            )
          });
          
          setTickets(prev => prev.map(t => {
            if (t.id === customer.id) {
              return { ...t, queueNumber: newQueueNum, status: TicketStatus.REMOTE_WAITING, eligibleForEntryAt: undefined };
            }
            if (t.id === targetTicket.id) {
              return { ...t, queueNumber: currentQueueNum };
            }
            return t;
          }));
        } else {
          // No ticket at target position, just move to end
          const maxQueueNum = Math.max(...branchTickets.map(t => t.queueNumber));
          await updateTicketInSupabase(customer.id, {
            queueNumber: maxQueueNum + 1,
            status: TicketStatus.REMOTE_WAITING,
            eligibleForEntryAt: undefined,
            statusHistory: addStatusTransition(
              customer,
              TicketStatus.ELIGIBLE_FOR_ENTRY,
              TicketStatus.REMOTE_WAITING,
              'system',
              'Grace period expired - moved to end of queue'
            )
          });
          
          setTickets(prev => prev.map(t => 
            t.id === customer.id 
              ? { ...t, queueNumber: maxQueueNum + 1, status: TicketStatus.REMOTE_WAITING, eligibleForEntryAt: undefined }
              : t
          ));
        }
        
        // Reorder all queue numbers to be sequential
        await reorderQueueNumbers(branchId);
      }
    }
  };

  // Helper: Promote as many remote customers as capacity allows. Reads from
  // ticketsRef.current (not closure) so back-to-back capacity-freeing events
  // don't double-promote the same patient or miss a slot.
  const promoteNextRemoteCustomer = async (branchId: string) => {
    if (isPromotingRef.current) {
      // Another loop is in flight; ask it to re-check after it finishes.
      promotePendingRef.current = true;
      return;
    }
    isPromotingRef.current = true;
    try {
      do {
        promotePendingRef.current = false;
        const maxCapacity = selectedBranch.maxInBuilding;

        // Local working copy that mirrors the ref so we can apply pending promotions
        // before the next iteration sees the same stale snapshot.
        let working = ticketsRef.current.slice();
        let promoted = false;

        while (true) {
          const currentCount = countInBuilding(working, branchId, !!selectedBranch.excludeInServiceFromCapacity);
          if (currentCount >= maxCapacity) break;

          const remoteWaiting = working
            .filter(t => t.branchId === branchId)
            .filter(t => t.status === TicketStatus.REMOTE_WAITING || t.status === TicketStatus.WAITING)
            .sort((a, b) => a.queueNumber - b.queueNumber);
          if (remoteWaiting.length === 0) break;

          const nextCustomer = remoteWaiting[0];
          const updates: Partial<Ticket> = {
            status: TicketStatus.ELIGIBLE_FOR_ENTRY,
            eligibleForEntryAt: Date.now(),
            statusHistory: addStatusTransition(
              nextCustomer,
              nextCustomer.status,
              TicketStatus.ELIGIBLE_FOR_ENTRY,
              'system',
              'Promoted to position #10 - eligible for entry',
            ),
          };

          await updateTicketInSupabase(nextCustomer.id, updates);

          working = working.map(t => (t.id === nextCustomer.id ? { ...t, ...updates } : t));
          ticketsRef.current = working;
          promoted = true;

          setTickets(prev => prev.map(t => (t.id === nextCustomer.id ? { ...t, ...updates } : t)));

          await sendNotification(
            nextCustomer,
            `🏥 ${nextCustomer.name}, it's almost your turn!\n\nPlease come to DocQline Medical reception to check in. Your number is *#${nextCustomer.queueNumber}*.\n\nYou have *${selectedBranch.gracePeriodMinutes} minutes* to arrive or your spot will be given to the next patient.`,
          );
        }

        if (!promoted) {
          console.log(`[promote] No promotion: capacity ${countInBuilding(working, branchId, !!selectedBranch.excludeInServiceFromCapacity)}/${maxCapacity}`);
        }
      } while (promotePendingRef.current);
    } finally {
      isPromotingRef.current = false;
    }
  };

  // Load tickets from Supabase (with localStorage fallback)
  useEffect(() => {
    const loadTickets = async () => {
      const loadedTickets = await loadTicketsFromSupabase();
      setTickets(loadedTickets);
    };
    loadTickets();
    
    // Load current customer ID from localStorage
    const customer = localStorage.getItem('queue_customer_id');
    if (customer) setCurrentCustomerId(customer);
  }, []);

  // Mirror non-ticket UI state to localStorage. Tickets themselves are persisted
  // per-mutation via saveTicketToSupabase / updateTicketInSupabase / deleteTicketFromSupabase.
  // The previous bulk delete-then-insert was destructive in multi-station deployments.
  useEffect(() => {
    if (currentCustomerId) {
      localStorage.setItem('queue_customer_id', currentCustomerId);
    } else {
      localStorage.removeItem('queue_customer_id');
    }
    localStorage.setItem('queue_user_role', userRole || '');
  }, [currentCustomerId, userRole]);

  // Local-only mirror of tickets for offline / refresh recovery (NOT a Supabase write).
  useEffect(() => {
    localStorage.setItem('doqline_tickets', JSON.stringify(tickets));
  }, [tickets]);

  // Check grace period expiry every 30 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      checkGracePeriodExpiry(selectedBranchId);
    }, 30000); // Check every 30 seconds
    
    return () => clearInterval(interval);
  }, [tickets, selectedBranchId]);

  const addTicket = async (
    name: string, 
    phone: string, 
    channel: CommsChannel, 
    branchId: string,
    memberId?: string,
    serviceCategory?: ServiceCategory
  ) => {
    // Use the ref (not the closure-captured state) so rapid successive calls
    // each see the tickets added by earlier calls within the same batch.
    // Scope to TODAY only — mock/historical analytics data must not inflate the live queue number.
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();

    const todayBranchTickets = ticketsRef.current.filter(
      t => t.branchId === branchId && t.joinedAt >= todayStartMs,
    );
    const nextNum = todayBranchTickets.length > 0
      ? Math.max(...todayBranchTickets.map(t => t.queueNumber)) + 1
      : 1;
    
    // Add small random delay to ensure unique timestamps when creating multiple tickets quickly
    const joinedAt = Date.now() + Math.random() * 10; // Add 0-10ms random offset

    // Capacity check uses the SAME helper as updateTicketStatus / getInBuildingCount
    // to ensure both paths agree on whether a slot is available.
    const branch = BRANCHES.find(b => b.id === branchId) || BRANCHES[0];
    const currentInBuilding = countInBuilding(
      ticketsRef.current,
      branchId,
      !!branch.excludeInServiceFromCapacity,
    );
    const hasCapacity = currentInBuilding < branch.maxInBuilding;
    const initialStatus = hasCapacity ? TicketStatus.IN_BUILDING : TicketStatus.REMOTE_WAITING;

    const newTicket: Ticket = {
      id: Math.random().toString(36).substr(2, 9),
      queueNumber: nextNum,
      name,
      phone,
      memberId,
      channel,
      status: initialStatus,
      branchId,
      serviceCategory,
      joinedAt: Math.floor(joinedAt), // Ensure integer timestamp
      statusHistory: [{
        ticketId: '',
        fromStatus: initialStatus,
        toStatus: initialStatus,
        timestamp: Date.now(),
        triggeredBy: 'customer',
        reason: hasCapacity ? 'Joined queue — checked into waiting room' : 'Joined queue — pre-arrival'
      }]
    };
    // Fix the ticketId in statusHistory
    newTicket.statusHistory![0].ticketId = newTicket.id;
    
    // Save to Supabase (with localStorage fallback)
    await saveTicketToSupabase(newTicket);

    // Update the ref immediately so the next rapid addTicket call sees this ticket
    ticketsRef.current = [...ticketsRef.current, newTicket];
    setTickets(prev => [...prev, newTicket]);
    setCurrentCustomerId(newTicket.id);

    // ── Trigger 1: Notify patient they have joined the queue ──
    await sendNotification(
      newTicket,
      `Hi ${name}! ✅ You've joined the queue at DocQline Medical.\n\nYour number: *#${nextNum}*\n\nWe'll message you when it's almost your turn. Stay nearby!`,
    );
  };

  const updateTicketStatus = async (id: string, status: TicketStatus, triggeredBy: 'system' | 'reception' | 'teller' | 'customer' = 'reception', reason?: string) => {
    const ticket = tickets.find(t => t.id === id);
    if (!ticket) return;
    
    const fromStatus = ticket.status;
    let updates: Partial<Ticket> = { 
      status,
      statusHistory: addStatusTransition(ticket, fromStatus, status, triggeredBy, reason)
    };
    
    // Handle status-specific timestamps
    if (status === TicketStatus.CALLED || status === TicketStatus.ELIGIBLE_FOR_ENTRY) {
      updates.calledAt = Date.now();
      updates.eligibleForEntryAt = Date.now();
    }
    if (status === TicketStatus.IN_BUILDING) {
      updates.enteredBuildingAt = Date.now();
    }
    if (status === TicketStatus.REMOTE_WAITING && fromStatus === TicketStatus.IN_BUILDING) {
      updates.leftBuildingAt = Date.now();
    }
    if (status === TicketStatus.IN_TRANSACTION || status === TicketStatus.IN_SERVICE) {
      updates.transactionStartedAt = Date.now();
      updates.tellerId = tellerId;
      // ── Trigger 3: Notify patient the doctor is ready for them ──
      await sendNotification(
        ticket,
        `🩺 ${ticket.name}, the doctor is ready for you now!\n\nPlease come through to the consultation room. Your number is *#${ticket.queueNumber}*.`,
      );
    }
    if (status === TicketStatus.SERVED || status === TicketStatus.COMPLETED) {
      updates.transactionEndedAt = Date.now();
      // Calculate wait time
      if (ticket.enteredBuildingAt) {
        const waitTime = Math.round((Date.now() - ticket.enteredBuildingAt) / 60000);
        updates.waitTimeMinutes = waitTime;
      }
    }
    if (status === TicketStatus.NOT_HERE) updates.bumpedAt = Date.now();
    
    // Capacity Gate Logic: Check if marking as IN_BUILDING
    if (status === TicketStatus.IN_BUILDING) {
      const currentCount = getInBuildingCount(ticket.branchId);
      const maxCapacity = selectedBranch.maxInBuilding;
      
      if (currentCount >= maxCapacity) {
        // Cannot enter - at capacity
        console.warn(`⚠️ Capacity limit reached (${currentCount}/${maxCapacity}). Cannot mark ${ticket.name} as IN_BUILDING.`);
        return; // Don't update status
      }
    }
    
    // Update in Supabase (with localStorage fallback)
    await updateTicketInSupabase(id, updates);
    
    // Update local state
    setTickets(prev => {
      const updated = prev.map(t => {
        if (t.id !== id) return t;
        return { ...t, ...updates };
      });
      
      // Check if capacity opened up (someone left building or moved to service)
      const wasInBuilding = fromStatus === TicketStatus.IN_BUILDING;
      const isLeavingBuilding = status === TicketStatus.REMOTE_WAITING || 
                                status === TicketStatus.IN_SERVICE || 
                                status === TicketStatus.IN_TRANSACTION ||
                                status === TicketStatus.SERVED ||
                                status === TicketStatus.COMPLETED ||
                                status === TicketStatus.REMOVED;
      
      if (wasInBuilding && isLeavingBuilding) {
        // Capacity opened - promote next customer
        setTimeout(() => promoteNextRemoteCustomer(ticket.branchId), 100);
      }
      
      return updated;
    });
  };

  const updateTicket = async (id: string, updates: Partial<Ticket>) => {
    const ticket = tickets.find(t => t.id === id);
    if (!ticket) return;
    
    // If status is being updated, add to audit log
    if (updates.status && updates.status !== ticket.status) {
      updates.statusHistory = addStatusTransition(
        ticket,
        ticket.status,
        updates.status,
        'reception',
        updates.auditNotes ? `Manual update: ${updates.auditNotes}` : 'Manual status update'
      );
    }
    
    // Update in Supabase (with localStorage fallback)
    await updateTicketInSupabase(id, updates);
    
    setTickets(prev => {
      const updated = prev.map(t => {
      if (t.id !== id) return t;
      return { ...t, ...updates };
      });
      
      // Check if capacity opened (if status changed from IN_BUILDING)
      if (updates.status && ticket.status === TicketStatus.IN_BUILDING && 
          updates.status !== TicketStatus.IN_BUILDING) {
        setTimeout(() => promoteNextRemoteCustomer(ticket.branchId), 100);
      }
      
      return updated;
    });
  };

  const handleConfirmInBuilding = async (id: string) => {
    const ticket = tickets.find(t => t.id === id);
    if (!ticket || ticket.status !== TicketStatus.ELIGIBLE_FOR_ENTRY) return;
    
    // Check capacity before confirming
    const currentCount = getInBuildingCount(ticket.branchId);
    if (currentCount >= selectedBranch.maxInBuilding) {
      alert(`⚠️ Waiting room is at full capacity (${currentCount}/${selectedBranch.maxInBuilding}). Please wait.`);
      return;
    }
    
    // Update to IN_BUILDING
    await updateTicketStatus(id, TicketStatus.IN_BUILDING, 'customer', 'Customer confirmed entry via app');
  };

  const handleAddMockData = async (mockTickets: Ticket[]) => {
    // Save mock tickets to Supabase (with localStorage fallback)
    for (const ticket of mockTickets) {
      await saveTicketToSupabase(ticket);
    }
    
    // Update local state
    setTickets(prev => {
      // Combine existing tickets with mock tickets, avoiding duplicates
      const existingIds = new Set(prev.map(t => t.id));
      const newTickets = mockTickets.filter(t => !existingIds.has(t.id));
      return [...prev, ...newTickets];
    });
  };

  const submitFeedback = async (id: string, stars: number) => {
    // Update in Supabase (with localStorage fallback)
    await updateTicketInSupabase(id, { feedbackStars: stars });

    setTickets(prev => prev.map(t => t.id === id ? { ...t, feedbackStars: stars } : t));
  };

  const pauseQueue = () => {
    setPausedBranches(prev => {
      const next = new Set(prev);
      if (next.has(selectedBranchId)) next.delete(selectedBranchId);
      else next.add(selectedBranchId);
      return next;
    });
  };

  const flagNoShow = async (id: string) => {
    await updateTicket(id, { isNoShow: true });
    await updateTicketStatus(id, TicketStatus.NOT_HERE);
  };

  const calculateMetrics = (branchId?: string): Metrics => {
    const relevantTickets = branchId 
      ? tickets.filter(t => t.branchId === branchId && t.status === TicketStatus.SERVED)
      : tickets.filter(t => t.status === TicketStatus.SERVED);
    
    const totalServed = relevantTickets.length;
    const waitTimes = relevantTickets
      .filter(t => t.waitTimeMinutes !== undefined)
      .map(t => t.waitTimeMinutes!);
    const avgWaitTime = waitTimes.length > 0
      ? Math.round(waitTimes.reduce((a, b) => a + b, 0) / waitTimes.length)
      : 0;
    
    const transactionTimes = relevantTickets
      .filter(t => t.transactionStartedAt && t.transactionEndedAt)
      .map(t => Math.round((t.transactionEndedAt! - t.transactionStartedAt!) / 60000));
    const avgTransactionTime = transactionTimes.length > 0
      ? Math.round(transactionTimes.reduce((a, b) => a + b, 0) / transactionTimes.length)
      : 0;
    
    const noShowCount = tickets.filter(t => 
      (branchId ? t.branchId === branchId : true) && t.isNoShow
    ).length;
    
    // Peak hours analysis
    const hourCounts: { [hour: number]: number } = {};
    relevantTickets.forEach(t => {
      const hour = new Date(t.joinedAt).getHours();
      hourCounts[hour] = (hourCounts[hour] || 0) + 1;
    });
    const peakHours = Object.entries(hourCounts)
      .map(([hour, count]) => ({ hour: parseInt(hour), count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
    
    // Service category breakdown
    const categoryCounts: { [category: string]: number } = {};
    relevantTickets.forEach(t => {
      if (t.serviceCategory) {
        categoryCounts[t.serviceCategory] = (categoryCounts[t.serviceCategory] || 0) + 1;
      }
    });
    const serviceCategoryBreakdown = Object.entries(categoryCounts)
      .map(([category, count]) => ({ 
        category: category as ServiceCategory, 
        count 
      }))
      .sort((a, b) => b.count - a.count);
    
    return {
      totalServed,
      averageWaitTime: avgWaitTime,
      averageTransactionTime: avgTransactionTime,
      noShowCount,
      peakHours,
      serviceCategoryBreakdown
    };
  };

  const removeTicket = async (id: string) => {
    await deleteTicketFromSupabase(id);
    setTickets(prev => prev.filter(t => t.id !== id));
    // Clear current customer if it was the removed ticket
    if (currentCustomerId === id) {
      setCurrentCustomerId(null);
    }
  };

  const clearAllTickets = async () => {
    // Remove all tickets from Supabase/localStorage
    const allTicketIds = tickets.map(t => t.id);
    for (const id of allTicketIds) {
      await deleteTicketFromSupabase(id);
    }
    setTickets([]);
    setCurrentCustomerId(null);
  };

  const resetAll = () => {
    setTickets([]);
    setCurrentCustomerId(null);
    localStorage.clear();
  };

  const currentTicket = tickets.find(t => t.id === currentCustomerId);
  const currentBranchTickets = tickets.filter(t => t.branchId === selectedBranchId);
  const metrics = calculateMetrics(selectedBranchId);

  return (
    <>
      <ProductTour 
        currentView={view}
        currentCustomerId={currentCustomerId}
        onSetView={setView}
        onAddTicket={addTicket}
        onUpdateStatus={updateTicketStatus}
        onSetCurrentCustomer={setCurrentCustomerId}
        onRemoveTicket={removeTicket}
        onClearAllTickets={clearAllTickets}
        onReorderQueueNumbers={reorderQueueNumbers}
        tickets={tickets}
        branchId={selectedBranchId}
      />
      <Layout view={view} setView={setView} resetAll={resetAll} userRole={userRole} branchName={selectedBranch.name}>
        {view === 'customer' && (
        !currentTicket ? (
            <CustomerJoin branches={BRANCHES.filter(b => !pausedBranches.has(b.id))} onJoin={addTicket} />
        ) : (
            <CustomerStatus 
            ticket={currentTicket} 
              allTickets={currentBranchTickets} 
              branch={selectedBranch} 
              onCancel={() => setCurrentCustomerId(null)}
            onSubmitFeedback={submitFeedback}
              onConfirmInBuilding={handleConfirmInBuilding}
          />
        )
      )}

      {view === 'receptionist' && (
        <ReceptionDashboard 
          tickets={tickets} 
          updateStatus={updateTicketStatus} 
            updateTicket={updateTicket}
            branch={selectedBranch}
            inBuildingCount={getInBuildingCount(selectedBranchId)}
            maxInBuilding={selectedBranch.maxInBuilding}
          />
        )}

        {view === 'teller' && (
          <div className="space-y-6">
            <div className="flex items-center gap-4 mb-4">
              <input
                type="text"
                value={tellerId}
                onChange={(e) => setTellerId(e.target.value)}
                placeholder="Staff / Doctor ID"
                className="px-4 py-2 border border-slate-200 rounded-lg"
              />
            </div>
            <TellerUI 
          tickets={tickets} 
          updateStatus={updateTicketStatus}
              branch={selectedBranch}
              tellerId={tellerId}
              onPauseQueue={pauseQueue}
              onFlagNoShow={flagNoShow}
        />
          </div>
        )}

        {view === 'manager' && (
          <ManagerDashboard tickets={tickets} branch={selectedBranch} onAddMockData={handleAddMockData} />
      )}
    </Layout>
    </>
  );
};

export default App;
