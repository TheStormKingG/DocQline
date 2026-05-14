import React, { useState, useEffect, useRef } from 'react';
import { X, ChevronLeft, ChevronRight, HelpCircle } from 'lucide-react';
import { TicketStatus, CommsChannel } from '../types';

interface TourStep {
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

const TOUR_STEPS: TourStep[] = [
  {
    target: '[data-tour="customer-join"]',
    title: 'Join the Queue',
    content: 'Enter your name and phone number. You will get a ticket number when you join.',
    placement: 'bottom',
    view: 'customer'
  },
  {
    target: '[data-tour="customer-eta"]',
    title: 'Your Position',
    content: 'See how many people are ahead of you. See how long you will wait.',
    placement: 'bottom',
    view: 'customer'
  },
  {
    target: '[data-tour="customer-notification"]',
    title: 'Notifications',
    content: 'When you move to #10, you get a message. You have 10 minutes to enter or you go back in line.',
    placement: 'bottom',
    view: 'customer'
  },
  {
    target: '[data-tour="reception-dashboard"]',
    title: 'Reception View',
    content: 'Watch the queue move. See who is inside the building and who is waiting outside.',
    placement: 'bottom',
    view: 'receptionist'
  },
  {
    target: '[data-tour="capacity-gate"]',
    title: 'Building Capacity',
    content: 'Only 10 people can be inside. When space opens, customer #11 gets a message to enter.',
    placement: 'bottom',
    view: 'receptionist'
  },
  {
    target: '[data-tour="teller-current"]',
    title: 'Current Customer',
    content: 'See the customer you are helping now. See their name and ticket number.',
    placement: 'bottom',
    view: 'teller'
  },
  {
    target: '[data-tour="teller-complete"]',
    title: 'Complete Service',
    content: 'Click this button when done. It will finish this customer and call the next one.',
    placement: 'top',
    view: 'teller'
  }
];

interface ProductTourProps {
  currentView: 'customer' | 'receptionist' | 'teller' | 'manager';
  currentCustomerId?: string | null;
  onSetView?: (view: 'customer' | 'receptionist' | 'teller' | 'manager') => void;
  onAddTicket?: (name: string, phone: string, channel: any, branchId: string, memberId?: string, serviceCategory?: any) => void;
  onUpdateStatus?: (id: string, status: any, triggeredBy?: 'system' | 'reception' | 'teller' | 'customer', reason?: string) => void;
  onSetCurrentCustomer?: (id: string | null) => void;
  onRemoveTicket?: (id: string) => void;
  onClearAllTickets?: () => void;
  onReorderQueueNumbers?: (branchId: string) => Promise<void>;
  tickets?: any[];
  branchId?: string;
}

const ProductTour: React.FC<ProductTourProps> = ({ 
  currentView,
  currentCustomerId,
  onSetView, 
  onAddTicket, 
  onUpdateStatus, 
  onSetCurrentCustomer,
  onRemoveTicket,
  onClearAllTickets,
  onReorderQueueNumbers,
  tickets = [],
  branchId = 'main-clinic'
}) => {
  const [isRunning, setIsRunning] = useState(false);
  const [currentStep, setCurrentStep] = useState(0);
  const [showWelcomeModal, setShowWelcomeModal] = useState(false);
  const [tourCustomerId, setTourCustomerId] = useState<string | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  // Track actions performed in each step for undo
  const stepActionsRef = useRef<Map<number, { type: string; data: any; undo: () => Promise<void> }[]>>(new Map());
  // True while a goToStep is in flight. Ignore additional clicks / scheduled
  // advances until the current navigation settles. Prevents a cascade where
  // each missing target triggers an auto-skip that races with user clicks.
  const isAdvancingRef = useRef<boolean>(false);

  // Check if tour should be shown on first load
  useEffect(() => {
    const tourPreference = localStorage.getItem('tour_preference');
    if (tourPreference === null) {
      // First time - show welcome modal
      setShowWelcomeModal(true);
    }
  }, []);

  // Track when tour customer ticket is created
  useEffect(() => {
    if (isRunning && !tourCustomerId && tickets.length > 0 && onSetCurrentCustomer) {
      const tourTicket = tickets.find(t => t.name === 'Demo Patient' && t.phone === '+17581234567');
      if (tourTicket) {
        setTourCustomerId(tourTicket.id);
        onSetCurrentCustomer(tourTicket.id);
      }
    }
  }, [tickets, isRunning, tourCustomerId, onSetCurrentCustomer]);

  // Don't filter steps - tour will switch views as needed
  // Create dynamic steps that execute actions
  // Use useMemo to recreate steps when tickets change
  const filteredSteps = React.useMemo(() => {
    const steps: TourStep[] = [];
    let stepIndex = 0;

    // Step 0: Clear Queue (always start fresh)
    steps.push({
      target: '[data-tour="customer-join"]',
      title: 'Starting Fresh',
      content: 'We are clearing the queue so the tour begins with a clean slate.',
      placement: 'bottom',
      view: 'customer',
      action: async (trackAction) => {
        // Clear all tickets
        if (onClearAllTickets) {
          onClearAllTickets();
          await new Promise(resolve => setTimeout(resolve, 300));
        }
        // Ensure we're in customer view
        if (onSetView) onSetView('customer');
        if (onSetCurrentCustomer) onSetCurrentCustomer(null);
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    });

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
      replayOnBackward: true,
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
  }, [tickets, branchId, onAddTicket, onUpdateStatus, onSetView, onSetCurrentCustomer, onRemoveTicket, onClearAllTickets, onReorderQueueNumbers, currentCustomerId]);

  const startTour = async () => {
    console.log('[Tour] Starting tour');
    setShowWelcomeModal(false);
    setIsRunning(true);
    setCurrentStep(0);
    // Clear any previous step actions
    stepActionsRef.current.clear();
    // Reset to customer view and clear any current customer
    if (onSetView) onSetView('customer');
    if (onSetCurrentCustomer) onSetCurrentCustomer(null);
    // Scroll to top to ensure elements are visible
    window.scrollTo({ top: 0, behavior: 'smooth' });
    // Reduced wait time
    await new Promise(resolve => setTimeout(resolve, 600));
    // Start first step
    await goToStep(0, false);
  };

  const goToStep = async (stepIndex: number, isBackward: boolean = false) => {
    if (isAdvancingRef.current) {
      console.log('[Tour] goToStep ignored — navigation already in flight');
      return;
    }
    isAdvancingRef.current = true;
    try {
      if (stepIndex < 0 || stepIndex >= filteredSteps.length) {
        finishTour();
        return;
      }

      const step = filteredSteps[stepIndex];

      console.log(`[Tour] Step ${stepIndex + 1}/${filteredSteps.length}: ${step.title}`, {
        target: step.target,
        view: step.view,
        currentView,
        isBackward
      });

      // If going backward, undo actions from the step we're leaving first
      if (isBackward && stepIndex < currentStep) {
        const actionsToUndo = stepActionsRef.current.get(currentStep);
        if (actionsToUndo) {
          console.log(`[Tour] Undoing ${actionsToUndo.length} actions from step ${currentStep + 1}`);
          for (const action of actionsToUndo.reverse()) {
            try {
              await action.undo();
            } catch (error) {
              console.error('[Tour] Undo action failed:', error);
            }
          }
          stepActionsRef.current.delete(currentStep);
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }

      // Switch view if needed
      if (step.view && step.view !== currentView && onSetView) {
        onSetView(step.view);
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      // Execute action. Forward nav always runs it. Backward nav re-runs only
      // for steps explicitly marked replayOnBackward (idempotent actions).
      if (step.action && (!isBackward || step.replayOnBackward)) {
        try {
          const stepActions: Array<{ type: string; data: any; undo: () => Promise<void> }> = [];
          const getLatestTickets = () => tickets;
          const trackAction = (action: { type: string; data: any; undo: () => Promise<void> }) => {
            const wrappedUndo = async () => {
              const currentTickets = getLatestTickets();
              if (action.type === 'create_ticket' && onRemoveTicket) {
                const ticket = currentTickets.find(t =>
                  t.name === action.data.name && t.phone === action.data.phone
                );
                if (ticket) onRemoveTicket(ticket.id);
                if (onSetCurrentCustomer) onSetCurrentCustomer(null);
                // Reset the in-component tour-customer tracker so the
                // "set current customer when Demo Patient appears" useEffect
                // can re-fire if the user navigates forward again.
                setTourCustomerId(null);
              } else if (action.type === 'create_multiple_tickets' && onRemoveTicket) {
                const customerTickets = currentTickets.filter(t =>
                  t.name.startsWith('Patient ') && /^Patient \d+$/.test(t.name)
                );
                for (const ticket of customerTickets) {
                  onRemoveTicket(ticket.id);
                  await new Promise(resolve => setTimeout(resolve, 30));
                }
              } else if (action.type === 'update_statuses' && onUpdateStatus) {
                for (const change of action.data.changes) {
                  onUpdateStatus(change.id, change.oldStatus, 'system', 'Tour: Revert status');
                  await new Promise(resolve => setTimeout(resolve, 30));
                }
              } else if (action.type === 'promote_customer') {
                if (onUpdateStatus) {
                  onUpdateStatus(action.data.customerId, action.data.oldStatus, 'system', 'Tour: Revert promotion');
                }
                if (onSetCurrentCustomer) {
                  if (action.data.oldCurrentCustomer !== undefined && action.data.oldCurrentCustomer !== null) {
                    onSetCurrentCustomer(action.data.oldCurrentCustomer);
                  } else {
                    onSetCurrentCustomer(null);
                  }
                }
              } else if (action.type === 'start_service' && onUpdateStatus) {
                onUpdateStatus(action.data.customerId, action.data.oldStatus, 'teller', 'Tour: Revert service start');
              } else {
                await action.undo();
              }
            };
            stepActions.push({ ...action, undo: wrappedUndo });
          };
          await step.action(trackAction);
          if (stepActions.length > 0) {
            stepActionsRef.current.set(stepIndex, stepActions);
          }
          if (step.waitForAction) {
            await new Promise(resolve => setTimeout(resolve, 300));
          }
        } catch (error) {
          console.error('[Tour] Action failed:', error);
        }
      }

      setCurrentStep(stepIndex);
      await new Promise(resolve => setTimeout(resolve, 100));

      // Find target element with retries
      let targetElement = document.querySelector(step.target);
      let attempts = 0;
      const maxAttempts = stepIndex === 0 ? 8 : 4;
      while (!targetElement && attempts < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 150));
        targetElement = document.querySelector(step.target);
        attempts++;
      }

      if (!targetElement) {
        // CHANGED: do NOT cascade to next step. Show the tooltip centered without
        // a spotlight and let the user decide to Next / Back / Skip.
        console.warn(`[Tour] Step ${stepIndex + 1}: Target not found, showing centered tooltip`, step.target);
        if (overlayRef.current) overlayRef.current.style.clipPath = '';
        if (tooltipRef.current) {
          const tw = tooltipRef.current.offsetWidth;
          const th = tooltipRef.current.offsetHeight;
          tooltipRef.current.style.top = `${Math.max(20, (window.innerHeight - th) / 2)}px`;
          tooltipRef.current.style.left = `${Math.max(20, (window.innerWidth - tw) / 2)}px`;
        }
        return;
      }

      requestAnimationFrame(() => {
        targetElement!.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      setTimeout(() => {
        positionTooltip(targetElement!, step.placement || 'bottom');
      }, 100);
    } finally {
      isAdvancingRef.current = false;
    }
  };

  const positionTooltip = (targetElement: Element, placement: string) => {
    if (!tooltipRef.current || !overlayRef.current) return;

    const targetRect = targetElement.getBoundingClientRect();
    const tooltip = tooltipRef.current;
    const overlay = overlayRef.current;

    // Create spotlight overlay
    overlay.style.clipPath = `polygon(
      0% 0%,
      0% 100%,
      ${targetRect.left}px 100%,
      ${targetRect.left}px ${targetRect.top}px,
      ${targetRect.right}px ${targetRect.top}px,
      ${targetRect.right}px ${targetRect.bottom}px,
      ${targetRect.left}px ${targetRect.bottom}px,
      ${targetRect.left}px 100%,
      100% 100%,
      100% 0%
    )`;

    // Position tooltip
    let top = 0;
    let left = 0;

    switch (placement) {
      case 'top':
        top = targetRect.top - tooltip.offsetHeight - 20;
        left = targetRect.left + (targetRect.width / 2) - (tooltip.offsetWidth / 2);
        break;
      case 'bottom':
        top = targetRect.bottom + 20;
        left = targetRect.left + (targetRect.width / 2) - (tooltip.offsetWidth / 2);
        break;
      case 'left':
        top = targetRect.top + (targetRect.height / 2) - (tooltip.offsetHeight / 2);
        left = targetRect.left - tooltip.offsetWidth - 20;
        break;
      case 'right':
        top = targetRect.top + (targetRect.height / 2) - (tooltip.offsetHeight / 2);
        left = targetRect.right + 20;
        break;
      default:
        top = targetRect.bottom + 20;
        left = targetRect.left + (targetRect.width / 2) - (tooltip.offsetWidth / 2);
    }

    // Keep tooltip in viewport
    const tooltipRect = tooltip.getBoundingClientRect();
    if (left < 20) left = 20;
    if (left + tooltipRect.width > window.innerWidth - 20) {
      left = window.innerWidth - tooltipRect.width - 20;
    }
    if (top < 20) top = 20;
    if (top + tooltipRect.height > window.innerHeight - 20) {
      top = window.innerHeight - tooltipRect.height - 20;
    }

    tooltip.style.top = `${top}px`;
    tooltip.style.left = `${left}px`;
  };

  const nextStep = async () => {
    console.log('[Tour] Next step clicked');
    await goToStep(currentStep + 1, false);
  };

  const prevStep = async () => {
    console.log('[Tour] Previous step clicked - undoing actions');
    await goToStep(currentStep - 1, true);
  };

  const skipTour = () => {
    console.log('[Tour] Tour skipped');
    finishTour();
  };

  const finishTour = () => {
    console.log('[Tour] Tour finished - cleaning up');
    setIsRunning(false);
    setCurrentStep(0);
    setTourCustomerId(null);
    
    // Clean up tour-created tickets
    if (onRemoveTicket && tickets.length > 0) {
      const tourTickets = tickets.filter(t =>
        t.name === 'Demo Patient' ||
        (t.name.startsWith('Patient ') && /^Patient \d+$/.test(t.name))
      );
      tourTickets.forEach(ticket => {
        onRemoveTicket(ticket.id);
      });
    }
    
    // Reset to clean state - customer view with no current customer
    if (onSetView) onSetView('customer');
    if (onSetCurrentCustomer) onSetCurrentCustomer(null);
    
    if (overlayRef.current) {
      overlayRef.current.style.clipPath = '';
    }
  };

  const handleWelcomeChoice = (choice: 'start' | 'not-now' | 'dont-show' | 'replay') => {
    console.log('[Tour] Welcome modal choice:', choice);
    setShowWelcomeModal(false);
    
    if (choice === 'start') {
      startTour();
    } else if (choice === 'dont-show') {
      localStorage.setItem('tour_preference', 'never');
    } else if (choice === 'not-now') {
      localStorage.setItem('tour_preference', 'later');
    } else if (choice === 'replay') {
      localStorage.setItem('tour_preference', 'replay');
      startTour();
    }
  };

  const handleHelpClick = () => {
    const preference = localStorage.getItem('tour_preference');
    if (preference === 'never') {
      // Ask if they want to see it anyway
      if (window.confirm('You previously chose not to see the tour. Would you like to see it now?')) {
        startTour();
      }
    } else {
      startTour();
    }
  };

  // Listen for custom event from footer link
  useEffect(() => {
    const handleStartTour = () => {
      console.log('[Tour] Help/Tour link clicked');
      const preference = localStorage.getItem('tour_preference');
      if (preference === 'never') {
        if (window.confirm('You previously chose not to see the tour. Would you like to see it now?')) {
          startTour();
        }
      } else {
        startTour();
      }
    };
    window.addEventListener('start-tour', handleStartTour);
    return () => window.removeEventListener('start-tour', handleStartTour);
  }, [currentView]); // Include currentView to ensure tour steps are filtered correctly

  const currentStepData = filteredSteps[currentStep];

  return (
    <>
      {/* Help Button */}
      {!showWelcomeModal && !isRunning && (
        <button
          onClick={handleHelpClick}
          className="fixed bottom-5 right-5 flex items-center gap-2 px-4 py-2.5 rounded-full z-40 transition-all hover:scale-[1.03] active:scale-[0.97]"
          style={{
            background: 'rgba(28,28,30,0.88)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
            boxShadow: '0 4px 20px rgba(0,0,0,0.25)',
          }}
          title="Help / Tour"
          data-tour="help-button"
        >
          <HelpCircle size={16} className="text-white" />
          <span className="hidden sm:inline text-[13px] font-medium text-white">Help</span>
        </button>
      )}

      {/* Welcome Modal */}
      {showWelcomeModal && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
        >
          <div
            className="w-full max-w-sm rounded-2xl p-7"
            style={{
              background: 'rgba(255,255,255,0.97)',
              backdropFilter: 'blur(20px)',
              WebkitBackdropFilter: 'blur(20px)',
              boxShadow: '0 24px 60px rgba(0,0,0,0.18)',
            }}
          >
            <div className="text-center mb-6">
              <div
                className="inline-flex items-center justify-center h-14 w-14 rounded-2xl mb-4"
                style={{ background: 'linear-gradient(145deg, #0071E3, #34AADC)' }}
              >
                <HelpCircle size={28} className="text-white" />
              </div>
              <h2 className="text-[20px] font-semibold text-[#1D1D1F] tracking-tight mb-1.5">
                Welcome to DocQline
              </h2>
              <p className="text-[14px] text-[#6E6E73]">
                Would you like a quick tour of the clinic queue system?
              </p>
            </div>
            <div className="space-y-2.5">
              <button
                onClick={() => handleWelcomeChoice('start')}
                className="w-full py-3 rounded-xl text-[15px] font-semibold text-white bg-[#0071E3] hover:bg-[#0077ED] shadow-[0_2px_10px_rgba(0,113,227,0.32)] transition-all active:scale-[0.98]"
              >
                Start Tour
              </button>
              <button
                onClick={() => handleWelcomeChoice('not-now')}
                className="w-full py-3 rounded-xl text-[14px] font-medium text-[#3C3C43] bg-[#F5F5F7] hover:bg-[#EBEBF0] transition-all"
              >
                Not Now
              </button>
              <button
                onClick={() => handleWelcomeChoice('dont-show')}
                className="w-full py-2.5 rounded-xl text-[13px] font-medium text-[#AEAEB2] hover:text-[#8E8E93] transition-all"
              >
                Don't show again
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tour Overlay and Tooltip */}
      {isRunning && currentStepData && (
        <>
          {/* Spotlight Overlay */}
          <div
            ref={overlayRef}
            className="fixed inset-0 z-[90] pointer-events-none"
            style={{
              background: 'rgba(0,0,0,0.55)',
              backdropFilter: 'blur(1px)',
              WebkitBackdropFilter: 'blur(1px)',
              transition: 'clip-path 0.3s cubic-bezier(0.4,0,0.2,1)',
            }}
          />

          {/* Glass Tooltip */}
          <div
            ref={tooltipRef}
            className="fixed z-[100] max-w-[320px] w-[320px] pointer-events-auto"
            style={{
              background: 'rgba(255,255,255,0.96)',
              backdropFilter: 'blur(20px)',
              WebkitBackdropFilter: 'blur(20px)',
              borderRadius: '18px',
              boxShadow: '0 16px 48px rgba(0,0,0,0.20), 0 0 0 0.5px rgba(0,0,0,0.06)',
              padding: '20px',
              transition: 'all 0.25s cubic-bezier(0.4,0,0.2,1)',
            }}
          >
            {/* Top row: dot progress + close */}
            <div className="flex items-center justify-between mb-4">
              {/* Dot progress indicators */}
              <div className="flex items-center gap-1.5">
                {filteredSteps.map((_, i) => (
                  <div
                    key={i}
                    className="rounded-full transition-all duration-300"
                    style={{
                      width: i === currentStep ? '16px' : '6px',
                      height: '6px',
                      background: i === currentStep ? '#0071E3' : i < currentStep ? '#BFDBFE' : '#E5E5EA',
                    }}
                  />
                ))}
              </div>
              <button
                onClick={skipTour}
                className="p-1 rounded-full text-[#AEAEB2] hover:text-[#6E6E73] hover:bg-[#F5F5F7] transition-all"
              >
                <X size={16} />
              </button>
            </div>

            {/* Step counter */}
            <p className="text-[11px] font-semibold text-[#0071E3] mb-1.5 uppercase tracking-wider">
              Step {currentStep + 1} of {filteredSteps.length}
            </p>

            {/* Content */}
            <h3 className="text-[16px] font-semibold text-[#1D1D1F] tracking-tight mb-1.5">
              {currentStepData.title}
            </h3>
            <p className="text-[13px] text-[#6E6E73] leading-relaxed mb-5">
              {currentStepData.content}
            </p>

            {/* Navigation */}
            <div className="flex items-center justify-between gap-2">
              <button
                onClick={prevStep}
                disabled={currentStep === 0}
                className="flex items-center gap-1 px-3 py-2 rounded-xl text-[13px] font-medium text-[#6E6E73] bg-[#F5F5F7] hover:bg-[#EBEBF0] disabled:opacity-40 disabled:cursor-not-allowed transition-all"
              >
                <ChevronLeft size={14} /> Back
              </button>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={skipTour}
                  className="px-3 py-2 text-[13px] font-medium text-[#AEAEB2] hover:text-[#6E6E73] transition-all"
                >
                  Skip
                </button>
                {currentStep === filteredSteps.length - 1 ? (
                  <button
                    onClick={finishTour}
                    className="px-5 py-2 rounded-xl text-[13px] font-semibold text-white bg-[#34C759] hover:bg-[#28BD4E] shadow-[0_2px_8px_rgba(52,199,89,0.30)] transition-all active:scale-[0.97]"
                  >
                    Finish
                  </button>
                ) : (
                  <button
                    onClick={nextStep}
                    className="flex items-center gap-1 px-5 py-2 rounded-xl text-[13px] font-semibold text-white bg-[#0071E3] hover:bg-[#0077ED] shadow-[0_2px_8px_rgba(0,113,227,0.28)] transition-all active:scale-[0.97]"
                  >
                    Next <ChevronRight size={14} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </>
      )}
      </>
    );
  }

export default ProductTour;
