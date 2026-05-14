import { TicketStatus, CommsChannel } from '../types';

export interface TourStep {
  target: string; // CSS selector or data attribute
  title: string;
  content: string;
  placement?: 'top' | 'bottom' | 'left' | 'right' | 'center';
  view?: 'customer' | 'receptionist' | 'teller' | 'manager'; // Required view for this step
  action?: (trackAction: (action: { type: string; data: any; undo: () => Promise<void> }) => void) => Promise<void> | void; // Action to perform before showing this step
  waitForAction?: boolean; // Whether to wait for action to complete
  undoAction?: () => Promise<void> | void; // Action to undo this step
  // If true, the action will be re-run when navigating BACKWARD to this step.
  // Use only for actions that are idempotent (e.g. setting current customer,
  // switching view). NOT for actions that create or mutate tickets.
  replayOnBackward?: boolean;
}

// Inputs that the step actions need to call back into the host component.
// Keep this in sync with the props ProductTour receives.
export interface TourStepDeps {
  branchId: string;
  tickets: any[];
  currentCustomerId?: string | null;
  onSetView?: (view: 'customer' | 'receptionist' | 'teller' | 'manager') => void;
  onAddTicket?: (name: string, phone: string, channel: any, branchId: string, memberId?: string, serviceCategory?: any) => void;
  onUpdateStatus?: (id: string, status: any, triggeredBy?: 'system' | 'reception' | 'teller' | 'customer', reason?: string) => void;
  onSetCurrentCustomer?: (id: string | null) => void;
  onClearAllTickets?: () => void;
  onRemoveTicket?: (id: string) => void;
  onReorderQueueNumbers?: (branchId: string) => Promise<void>;
}

export function buildTourSteps(deps: TourStepDeps): TourStep[] {
  const {
    branchId,
    tickets,
    currentCustomerId,
    onSetView,
    onAddTicket,
    onUpdateStatus,
    onSetCurrentCustomer,
    onClearAllTickets,
    onRemoveTicket,
    onReorderQueueNumbers,
  } = deps;

  const steps: TourStep[] = [];

  // Step 1: Patient Check-in
  steps.push({
    target: '[data-tour="customer-join"]',
    title: 'Patient Check-In',
    content: 'Patients enter their name, phone number, and visit reason to join the queue and receive a token.',
    placement: 'bottom',
    view: 'customer',
    replayOnBackward: true,
    action: async (trackAction) => {
      // Ensure we're in customer view and no customer is selected
      if (onSetView) onSetView('customer');
      if (onSetCurrentCustomer) onSetCurrentCustomer(null);
      // Wait longer for form to render
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  });

  // Step 2: Create demo patient token
  steps.push({
    target: '[data-tour="customer-status"]',
    title: 'Creating Your Token',
    content: 'A visit token is being created. You will instantly see your queue number and estimated wait time.',
    placement: 'bottom',
    view: 'customer',
    action: async (trackAction) => {
      if (onAddTicket) {
        onAddTicket('Demo Patient', '+17581234567', CommsChannel.SMS, branchId);
        // Track for undo
        if (trackAction) {
          trackAction({
            type: 'create_ticket',
            data: { name: 'Demo Patient', phone: '+17581234567' },
            undo: async () => {
              // Undo will be handled by the wrapper in goToStep
            }
          });
        }
        // Wait for ticket to be created - useEffect will handle setting current customer
        await new Promise(resolve => setTimeout(resolve, 600));
      }
    },
    waitForAction: true
  });

  // Step 3: Patient status - position and ETA
  steps.push({
    target: '[data-tour="customer-eta"]',
    title: 'Your Queue Position',
    content: 'Patients can see how many people are ahead and their estimated wait time in real time.',
    placement: 'bottom',
    view: 'customer',
    replayOnBackward: true,
    action: async (trackAction) => {
      if (onSetView) onSetView('customer');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  });

  // Step 4: Reception View
  steps.push({
    target: '[data-tour="reception-dashboard"]',
    title: 'Reception Dashboard',
    content: 'Reception staff see who is in the waiting room, who is pre-arrival, and who is currently in consultation.',
    placement: 'bottom',
    view: 'receptionist',
    replayOnBackward: true,
    action: async (trackAction) => {
      if (onSetView) onSetView('receptionist');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  });

  // Step 5: Create more patients to fill waiting room
  steps.push({
    target: '[data-tour="capacity-gate"]',
    title: 'Waiting Room Capacity',
    content: 'The waiting room holds up to 10 patients. We are adding more patients to demonstrate the queue flow.',
    placement: 'bottom',
    view: 'receptionist',
    action: async (trackAction) => {
      // Create 10 more customers (to have customer #11 for promotion demo)
      // We need to create them one at a time and wait for state to update
      if (onAddTicket) {
        // Create customers sequentially with delays to ensure unique timestamps and state updates
        for (let i = 1; i <= 10; i++) {
          // Add a delay before each creation to ensure unique joinedAt timestamps
          await new Promise(resolve => setTimeout(resolve, 200));

          // Get current tickets count before creating (use latest from props)
          const beforeCount = tickets.filter(t => t.branchId === branchId).length;

          // Create the ticket
          onAddTicket(`Patient ${i}`, `+1758123456${i}`, CommsChannel.SMS, branchId);

          // Wait for state to update - poll until ticket count increases
          // We'll check by waiting and then reordering, which will fix any numbering issues
          await new Promise(resolve => setTimeout(resolve, 300));
        }

        // Wait for all tickets to be created and state to fully update
        await new Promise(resolve => setTimeout(resolve, 1500));

        // Reorder queue numbers to ensure sequential numbering based on join time
        // This is critical - it will fix any duplicate numbers
        if (onReorderQueueNumbers) {
          await onReorderQueueNumbers(branchId);
          // Wait for reordering to complete and state to update
          await new Promise(resolve => setTimeout(resolve, 1000));
        }

        // Track for undo
        if (trackAction) {
          trackAction({
            type: 'create_multiple_tickets',
            data: { count: 10 },
            undo: async () => {
              // Undo will be handled by the wrapper in goToStep
            }
          });
        }
      }
    },
    waitForAction: true
  });

  // Step 6: Move patients into waiting room
  steps.push({
    target: '[data-tour="capacity-gate"]',
    title: 'Patients Check In',
    content: 'The first 10 patients are checked into the waiting room. The grid fills up as patients arrive.',
    placement: 'bottom',
    view: 'receptionist',
    action: async (trackAction) => {
      // Move first 10 customers to IN_BUILDING
      if (onUpdateStatus && tickets.length > 0) {
        const branchTickets = tickets.filter(t => t.branchId === branchId)
          .sort((a, b) => a.queueNumber - b.queueNumber)
          .slice(0, 10);

        const statusChanges: Array<{ id: string; oldStatus: any }> = [];
        for (const ticket of branchTickets) {
          if (ticket.status === TicketStatus.REMOTE_WAITING || ticket.status === TicketStatus.WAITING) {
            statusChanges.push({ id: ticket.id, oldStatus: ticket.status });
            onUpdateStatus(ticket.id, TicketStatus.IN_BUILDING, 'system', 'Tour: Patient checks into waiting room');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
        // Track for undo
        if (trackAction) {
          trackAction({
            type: 'update_statuses',
            data: { changes: statusChanges },
            undo: async () => {
              // Undo will be handled by the wrapper in goToStep
            }
          });
        }
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    },
    waitForAction: true
  });

  // Step 7: Patient receives call-to-check-in notification
  steps.push({
    target: '[data-tour="customer-notification"]',
    title: 'Patient Notified!',
    content: 'You have been called to check in at reception! You have 10 minutes to confirm your arrival before being moved back in the queue.',
    placement: 'bottom',
    view: 'customer',
    replayOnBackward: true,
    action: async (trackAction) => {
      // Find customer #11 and promote them
      if (onUpdateStatus && onSetCurrentCustomer && tickets.length > 0) {
        const branchTickets = tickets.filter(t => t.branchId === branchId)
          .sort((a, b) => a.queueNumber - b.queueNumber);
        const customer11 = branchTickets.find(t => t.queueNumber === 11);
        if (customer11) {
          const oldStatus = customer11.status;
          const oldCurrentCustomer = currentCustomerId || null;
          // Switch to customer view first
          if (onSetView) onSetView('customer');
          await new Promise(resolve => setTimeout(resolve, 400));
          // Set this customer as the current one to see their view
          onSetCurrentCustomer(customer11.id);
          await new Promise(resolve => setTimeout(resolve, 600));
          // Promote to ELIGIBLE_FOR_ENTRY (this will trigger the notification and countdown)
          onUpdateStatus(customer11.id, TicketStatus.ELIGIBLE_FOR_ENTRY, 'system', 'Tour: Called to check in');
          // Track for undo
          if (trackAction) {
            trackAction({
              type: 'promote_customer',
              data: { customerId: customer11.id, oldStatus, oldCurrentCustomer },
              undo: async () => {
                // Undo will be handled by the wrapper in goToStep
              }
            });
          }
          // Wait longer for status update, countdown to appear, and DOM to update
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
    },
    waitForAction: true
  });

  // Step 8: Consultation View (Doctor/Staff)
  steps.push({
    target: '[data-tour="teller-current"]',
    title: 'Consultation View',
    content: 'Doctors and staff see the current patient, their visit reason, and a live consultation timer.',
    placement: 'bottom',
    view: 'teller',
    action: async (trackAction) => {
      if (onSetView) onSetView('teller');
      await new Promise(resolve => setTimeout(resolve, 300));
      // Move first customer to IN_SERVICE
      if (onUpdateStatus && tickets.length > 0) {
        const branchTickets = tickets.filter(t => t.branchId === branchId)
          .sort((a, b) => a.queueNumber - b.queueNumber);
        const firstCustomer = branchTickets.find(t => t.status === TicketStatus.IN_BUILDING);
        if (firstCustomer) {
          const oldStatus = firstCustomer.status;
          onUpdateStatus(firstCustomer.id, TicketStatus.IN_SERVICE, 'teller', 'Tour: Doctor starts consultation');
          // Track for undo
          if (trackAction) {
            trackAction({
              type: 'start_service',
              data: { customerId: firstCustomer.id, oldStatus },
              undo: async () => {
                // Undo will be handled by the wrapper in goToStep
              }
            });
          }
          await new Promise(resolve => setTimeout(resolve, 400));
        }
      }
    },
    waitForAction: true
  });

  // Step 9: Complete Consultation
  steps.push({
    target: '[data-tour="teller-complete"]',
    title: 'Complete Consultation',
    content: 'When the consultation is done, click this button. It marks the patient as complete and calls the next patient automatically.',
    placement: 'top',
    view: 'teller'
  });

  // Step 10: Clinic Analytics
  steps.push({
    target: '[data-tour="manager-dashboard"]',
    title: 'Clinic Analytics',
    content: 'Managers and admins can monitor queue performance, patient volume, and peak periods for the clinic.',
    placement: 'bottom',
    view: 'manager',
    replayOnBackward: true,
    action: async (trackAction) => {
      if (onSetView) onSetView('manager');
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  });

  // Step 11: Peak activity graph
  steps.push({
    target: '[data-tour="manager-graph"]',
    title: 'Peak Activity Graph',
    content: 'Visualise when the clinic is busiest — by hour, day of week, or month. Use the dropdown to switch views.',
    placement: 'bottom',
    view: 'manager',
    action: async (trackAction) => {
      // Ensure we're on analytics tab
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  });

  // Step 12: Average metrics
  steps.push({
    target: '[data-tour="manager-averages"]',
    title: 'Average Metrics',
    content: 'Track average patient wait time, patients seen per day, and daily no-show rate at a glance.',
    placement: 'top',
    view: 'manager'
  });

  // Step 13: Data View tab
  steps.push({
    target: '[data-tour="manager-data-tab"]',
    title: 'Daily Data View',
    content: 'Switch to the Data tab to drill down into any specific day — total patients, wait times, and no-shows.',
    placement: 'bottom',
    view: 'manager',
    replayOnBackward: true,
    action: async (trackAction) => {
      // Click the Data tab button to switch views
      const dataTabButton = document.querySelector('[data-tour="manager-data-tab"]') as HTMLButtonElement;
      if (dataTabButton) {
        dataTabButton.click();
        await new Promise(resolve => setTimeout(resolve, 400));
      }
    }
  });

  // Step 14: Date picker
  steps.push({
    target: '[data-tour="manager-date-picker"]',
    title: 'Select a Date',
    content: 'Click to open the calendar and pick any date to review that day\'s patient activity and clinic metrics.',
    placement: 'bottom',
    view: 'manager'
  });

  // Step 15: Tour complete — back to Patient Check-In
  steps.push({
    target: '[data-tour="customer-join"]',
    title: 'Tour Complete',
    content: 'That\'s the full clinic queue workflow! You can now check in as a patient, or explore any view using the navigation above.',
    placement: 'bottom',
    view: 'customer',
    replayOnBackward: true,
    action: async (trackAction) => {
      if (onSetView) onSetView('customer');
      if (onSetCurrentCustomer) onSetCurrentCustomer(null);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  });

  return steps;
}
