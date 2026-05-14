/**
 * ProductTour engine behavior tests
 *
 * Each test exercises a real behavior of the ProductTour component rendered via
 * @testing-library/react + Vitest fake timers. The nine previous tests only
 * exercised document.querySelector on freshly appended elements and did not
 * touch ProductTour at all — they have been replaced wholesale.
 *
 * Behaviors covered:
 *   1. isAdvancingRef guard — rapid double-click results in only one navigation
 *   2. Auto-skip removed — missing target does NOT cascade to next step
 *   3. tourCustomerId reset on Back through step 2, then Forward
 *   4. Backward action replay — replayOnBackward step re-runs action; plain step does not
 *   5. Silent step 0 — startTour calls onClearAllTickets; "Starting Fresh" is never rendered
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, fireEvent, within } from '@testing-library/react';
import React from 'react';
import ProductTour from '../components/ProductTour';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProps(overrides: Partial<React.ComponentProps<typeof ProductTour>> = {}) {
  return {
    currentView: 'customer' as const,
    currentCustomerId: null,
    onSetView: vi.fn(),
    onAddTicket: vi.fn(),
    onUpdateStatus: vi.fn(),
    onSetCurrentCustomer: vi.fn(),
    onRemoveTicket: vi.fn(),
    onClearAllTickets: vi.fn(),
    onReorderQueueNumbers: vi.fn().mockResolvedValue(undefined),
    tickets: [],
    branchId: 'main-clinic',
    ...overrides,
  };
}

/**
 * Start the tour by dispatching the custom event the component listens for,
 * then advance timers past the two internal awaits inside startTour:
 *   - 300 ms  (after onClearAllTickets)
 *   - 600 ms  (scroll settle before goToStep(0))
 * and past the first goToStep awaits:
 *   - step.action: 500 ms (view switch + wait in step 0 action)
 *   - 300 ms  waitForAction
 *   - 100 ms  after setCurrentStep
 *   - up to 8 × 150 ms = 1200 ms  DOM polling retries
 * We advance 4000 ms total so everything fully settles without being brittle
 * about exact internal timings.
 */
async function startTourAndSettle() {
  await act(async () => {
    window.dispatchEvent(new CustomEvent('start-tour'));
    await vi.advanceTimersByTimeAsync(4000);
  });
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();

  // Suppress noise from requestAnimationFrame — jsdom doesn't implement it;
  // goToStep calls it once after finding the target. We shim it via setTimeout
  // so fake-timer advancement covers it too.
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
    setTimeout(() => cb(0), 0) as unknown as number,
  );
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));

  // Suppress window.scrollTo (not implemented in jsdom).
  vi.stubGlobal('scrollTo', vi.fn());

  // Set tour preference so the welcome modal does NOT show on mount.
  localStorage.setItem('tour_preference', 'later');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ProductTour engine behaviors', () => {
  // -------------------------------------------------------------------------
  // Behavior 5: Silent step 0
  // -------------------------------------------------------------------------
  test('startTour calls onClearAllTickets and never renders "Starting Fresh"', async () => {
    const props = makeProps();
    render(React.createElement(ProductTour, props));

    await startTourAndSettle();

    // onClearAllTickets must have been invoked
    expect(props.onClearAllTickets).toHaveBeenCalledTimes(1);

    // The text "Starting Fresh" should never appear in the DOM
    expect(screen.queryByText(/starting fresh/i)).toBeNull();

    // The tour IS running — the tooltip is present (shows the first real step)
    expect(screen.queryByText(/step \d+ of \d+/i)).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // Behavior 2: Auto-skip removed
  // -------------------------------------------------------------------------
  test('tour stays on current step when target element is missing', async () => {
    // No DOM elements with data-tour attributes exist in jsdom, so every
    // target lookup fails. After exhausting retries the old code would advance;
    // the new code shows a centered tooltip and stops.
    const props = makeProps();
    render(React.createElement(ProductTour, props));

    await startTourAndSettle();

    // We should be on step 1 (index 0) — the counter text is present.
    const stepEl = screen.getByText(/step 1 of/i);
    expect(stepEl).toBeTruthy();

    // Advance far beyond any previous auto-skip window (old code used 300 ms
    // per retry; we advance 5 s to be certain nothing cascades).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    // Still on step 1 — did NOT auto-advance.
    expect(screen.getByText(/step 1 of/i)).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // Behavior 1: isAdvancingRef guard
  // -------------------------------------------------------------------------
  test('rapid double Next only advances one step', async () => {
    const props = makeProps();
    render(React.createElement(ProductTour, props));

    await startTourAndSettle();

    // Locate the Next button and fire two rapid clicks without advancing timers
    // between them — the second click should be swallowed by isAdvancingRef.
    const nextBtn = screen.getByRole('button', { name: /next/i });

    // Click twice in the same synchronous frame.
    await act(async () => {
      fireEvent.click(nextBtn);
      fireEvent.click(nextBtn);
      // Now let the first navigation fully settle.
      await vi.advanceTimersByTimeAsync(4000);
    });

    // onSetView is called during step actions. The guard means at most one
    // navigation completed — check we land on step 2, not step 3.
    expect(screen.getByText(/step 2 of/i)).toBeTruthy();
  });

  // -------------------------------------------------------------------------
  // Behavior 4: Backward action replay
  // -------------------------------------------------------------------------
  test('navigating Back to a replayOnBackward step re-fires onSetView; plain step does not', async () => {
    // Step 0: replayOnBackward: true  — action calls onSetView('customer')
    // Step 1: no replayOnBackward     — action calls onAddTicket (should NOT re-run on back)
    const props = makeProps();
    render(React.createElement(ProductTour, props));

    await startTourAndSettle();

    // --- Move forward to step 1 (index 1) ---
    const nextBtn = screen.getByRole('button', { name: /next/i });
    await act(async () => {
      fireEvent.click(nextBtn);
      await vi.advanceTimersByTimeAsync(4000);
    });

    // Should be on step 2 now.
    expect(screen.getByText(/step 2 of/i)).toBeTruthy();

    // Record call counts before navigating back.
    const setViewCountBeforeBack = (props.onSetView as ReturnType<typeof vi.fn>).mock.calls.length;
    const addTicketCountBeforeBack = (props.onAddTicket as ReturnType<typeof vi.fn>).mock.calls.length;

    // --- Navigate Back to step 0 ---
    const backBtn = screen.getByRole('button', { name: /back/i });
    await act(async () => {
      fireEvent.click(backBtn);
      await vi.advanceTimersByTimeAsync(4000);
    });

    expect(screen.getByText(/step 1 of/i)).toBeTruthy();

    const setViewCountAfterBack = (props.onSetView as ReturnType<typeof vi.fn>).mock.calls.length;
    const addTicketCountAfterBack = (props.onAddTicket as ReturnType<typeof vi.fn>).mock.calls.length;

    // onSetView SHOULD have been called again (replayOnBackward step 0 action)
    expect(setViewCountAfterBack).toBeGreaterThan(setViewCountBeforeBack);

    // onAddTicket should NOT have been called again (step 1 has no replayOnBackward)
    expect(addTicketCountAfterBack).toBe(addTicketCountBeforeBack);
  });

  // -------------------------------------------------------------------------
  // Behavior 3: tourCustomerId reset on Back through step 2, then Forward
  // -------------------------------------------------------------------------
  test('onSetCurrentCustomer is called again after Back→Forward through step 2', async () => {
    // Simulate: when the Demo Patient ticket appears in tickets, the useEffect
    // inside ProductTour calls onSetCurrentCustomer with its id. After
    // navigating backward past the creation step the undo handler calls
    // setTourCustomerId(null), which allows the effect to re-fire.
    //
    // We model this by re-rendering with an updated tickets prop that includes
    // the Demo Patient after the step 2 action runs (onAddTicket is called).

    const demoTicket = {
      id: 'demo-ticket-1',
      name: 'Demo Patient',
      phone: '+17581234567',
      channel: 'SMS',
      status: 'WAITING',
      branchId: 'main-clinic',
      queueNumber: 1,
      joinedAt: Date.now(),
    };

    const props = makeProps();
    const { rerender } = render(React.createElement(ProductTour, props));

    // Start tour — lands on step 0.
    await startTourAndSettle();

    // Advance to step 1 (Creating Your Token — adds Demo Patient ticket).
    const nextBtn = () => screen.getByRole('button', { name: /next/i });
    await act(async () => {
      fireEvent.click(nextBtn());
      await vi.advanceTimersByTimeAsync(4000);
    });

    // Simulate the ticket arriving in state (as App would do after onAddTicket).
    // The useEffect fires and calls onSetCurrentCustomer('demo-ticket-1').
    await act(async () => {
      rerender(
        React.createElement(ProductTour, {
          ...props,
          tickets: [demoTicket],
          currentCustomerId: 'demo-ticket-1',
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
    });

    const setCustomerCallsBefore = (props.onSetCurrentCustomer as ReturnType<typeof vi.fn>).mock.calls.length;
    // At minimum onSetCurrentCustomer was called once by the useEffect.
    expect(setCustomerCallsBefore).toBeGreaterThanOrEqual(1);

    // --- Navigate Back to step 0 (undo removes Demo Patient, resets tourCustomerId) ---
    const backBtn = () => screen.getByRole('button', { name: /back/i });
    await act(async () => {
      fireEvent.click(backBtn());
      await vi.advanceTimersByTimeAsync(4000);
    });

    expect(screen.getByText(/step 1 of/i)).toBeTruthy();

    // Remove the ticket (simulating the undo removing it from state).
    await act(async () => {
      rerender(
        React.createElement(ProductTour, {
          ...props,
          tickets: [],
          currentCustomerId: null,
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
    });

    // --- Navigate Forward again to step 1 ---
    await act(async () => {
      fireEvent.click(nextBtn());
      await vi.advanceTimersByTimeAsync(4000);
    });

    // Re-introduce the Demo Patient ticket (as if onAddTicket ran again).
    const demoTicket2 = { ...demoTicket, id: 'demo-ticket-2' };
    await act(async () => {
      rerender(
        React.createElement(ProductTour, {
          ...props,
          tickets: [demoTicket2],
          currentCustomerId: 'demo-ticket-2',
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
    });

    const setCustomerCallsAfter = (props.onSetCurrentCustomer as ReturnType<typeof vi.fn>).mock.calls.length;
    // onSetCurrentCustomer must have been called again for the new ticket
    // (because tourCustomerId was reset to null by the undo, allowing re-fire).
    expect(setCustomerCallsAfter).toBeGreaterThan(setCustomerCallsBefore);
  });
});
