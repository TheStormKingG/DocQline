# DocQline Stability, Tour, and Data-Integrity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate runtime crashes, destructive Supabase writes, the onboarding tour's "skipping by itself" / broken-back-button behavior, and a set of data-integrity and privacy issues — without rewriting the architecture.

**Architecture:** Two surface areas are touched. (1) `App.tsx` — fix capacity races, pause-queue crash, kill the delete-all-then-insert-all effect, redact PII, normalize capacity counting. (2) `components/ProductTour.tsx` — remove the cascading auto-skip, fix `tourCustomerId` reset, replay actions on backward nav, run the "starting fresh" cleanup silently. The Twilio serverless function (`twilio-function.js`) gets a CORS lockdown and error-leak fix. A small Vitest harness is added so the pure-logic fixes are TDD-able; the rest are verified manually with `npm run dev`.

**Tech Stack:** React 19 + TypeScript + Vite, Supabase (`@supabase/supabase-js`), Twilio Serverless. New dev dep: Vitest + `@testing-library/jest-dom`. No production deps added.

**Scope note:** This plan covers 16 findings across stability, tour UX, and data integrity. It is organized into four phases; each phase ends with a commit and a checkpoint where the user can stop, ship, or continue. If you prefer three independent plans (one per phase), tell the operator and split before executing — every phase produces working, deployable software on its own.

**End-of-phase verification:** After each phase, the operator should run `/ultrareview` (cloud multi-agent review) on the branch before merging.

---

## File Map

| Path | Action | Responsibility |
|---|---|---|
| `App.tsx` | Modify | Capacity counting, pause-queue, promote race, persistence effect, PII log |
| `components/ProductTour.tsx` | Modify | Auto-skip removal, in-flight guard, tour-customer reset, backward action replay, silent step 0 |
| `components/CustomerStatus.tsx` | Read-only (Phase 4 only) | WhatsApp opt-in source-of-truth (separate spec) |
| `supabase.ts` | Modify | Add missing field mappings to `updateTicketInSupabase`; mark `saveAllTicketsToSupabase` deprecated |
| `twilio-function.js` | Modify | CORS origin lockdown, error sanitization, E.164 validation, missing-env handling |
| `vitest.config.ts` | Create | Vitest configuration |
| `tests/setup.ts` | Create | Test environment setup |
| `tests/capacity.test.ts` | Create | Unit tests for capacity counting |
| `tests/twilio-function.test.ts` | Create | Unit tests for Twilio function validation/CORS |
| `tests/tour.test.ts` | Modify | Tests are currently dead (no runner); make them run under Vitest |
| `package.json` | Modify | Add `test` script, Vitest dev deps |

---

# Phase 0 — Test infrastructure

Adds Vitest so the pure-logic fixes in later phases are TDD-able. Existing `tests/tour.test.ts` will run under Vitest unchanged (Vitest supports Jest-style `describe`/`test`/`expect` globals).

### Task 0.1: Install Vitest and configure

**Files:**
- Modify: `package.json`
- Create: `vitest.config.ts`
- Create: `tests/setup.ts`

- [ ] **Step 1: Install Vitest, jsdom, and testing-library**

Run:
```bash
npm install --save-dev vitest@^2.1.0 jsdom@^25.0.0 @testing-library/jest-dom@^6.5.0 @testing-library/react@^16.0.0 @testing-library/dom@^10.4.0
```

Expected: packages added under `devDependencies` in `package.json`, `package-lock.json` updated, no peer-dep errors. React 19 is supported by `@testing-library/react` 16+.

- [ ] **Step 2: Add `test` script to package.json**

In `package.json`, replace the `scripts` block:
```json
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview",
    "test": "vitest run",
    "test:watch": "vitest"
  },
```

- [ ] **Step 3: Create `vitest.config.ts`**

```ts
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
  },
});
```

- [ ] **Step 4: Create `tests/setup.ts`**

```ts
import '@testing-library/jest-dom';
```

- [ ] **Step 5: Verify existing tour tests run**

Run:
```bash
npm test
```

Expected: all 9 tests in `tests/tour.test.ts` PASS. If any fail because of `jsdom` + Vitest globals, fix imports in that test file (Vitest globals are enabled, so no import changes should be needed).

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json vitest.config.ts tests/setup.ts
git commit -m "test: add Vitest harness with jsdom and testing-library"
```

---

# Phase 1 — P0 stability (PR 1)

Stops the two active outages (pause-queue crash, destructive Supabase write) and the most exposed security boundary (Twilio function).

### Task 1.1: Fix `pauseQueue` runtime ReferenceError

**Files:**
- Modify: `App.tsx:43` (state declaration)
- Modify: `App.tsx:508-515` (pauseQueue function)
- Modify: `App.tsx:47` (selectedBranch lookup) — must reflect pause state

**Root cause:** Line 513 calls `setSelectedBranchId` which doesn't exist; line 43 declared the state without a setter. Mutating `branch.isPaused` on the module-level `BRANCHES` const is also invisible to React.

- [ ] **Step 1: Add `pausedBranches` state**

In `App.tsx`, replace line 43:
```tsx
  const [selectedBranchId] = useState<string>('main-clinic');
```

With:
```tsx
  const [selectedBranchId] = useState<string>('main-clinic');
  const [pausedBranches, setPausedBranches] = useState<Set<string>>(new Set());
```

- [ ] **Step 2: Compute `selectedBranch` with overlayed pause state**

In `App.tsx`, replace line 47:
```tsx
  const selectedBranch = BRANCHES.find(b => b.id === selectedBranchId) || BRANCHES[0];
```

With:
```tsx
  const selectedBranchBase = BRANCHES.find(b => b.id === selectedBranchId) || BRANCHES[0];
  const selectedBranch = { ...selectedBranchBase, isPaused: pausedBranches.has(selectedBranchBase.id) };
```

- [ ] **Step 3: Rewrite `pauseQueue` to use the setter**

In `App.tsx`, replace lines 508-515:
```tsx
  const pauseQueue = () => {
    const branch = BRANCHES.find(b => b.id === selectedBranchId);
    if (branch) {
      // In a real app, this would update the branch config in the database
      branch.isPaused = !branch.isPaused;
      setSelectedBranchId(selectedBranchId); // Trigger re-render
    }
  };
```

With:
```tsx
  const pauseQueue = () => {
    setPausedBranches(prev => {
      const next = new Set(prev);
      if (next.has(selectedBranchId)) next.delete(selectedBranchId);
      else next.add(selectedBranchId);
      return next;
    });
  };
```

- [ ] **Step 4: Verify no other code references mutated `branch.isPaused`**

Run:
```bash
grep -rn 'isPaused' --include='*.ts' --include='*.tsx' .
```

Expected: references are to `branch.isPaused` *read sites only* (e.g. `CustomerJoin` filter at App.tsx:628, `Layout` if applicable). All read sites now get the correct value via the overlayed `selectedBranch`. The `CustomerJoin` filter `BRANCHES.filter(b => !b.isPaused)` in line 628 is read off the module-level array — verify whether the user needs pause to affect *new customer joins*. If yes, replace that line:

```tsx
            <CustomerJoin branches={BRANCHES.filter(b => !pausedBranches.has(b.id))} onJoin={addTicket} />
```

(Apply only if grep confirms `BRANCHES.filter(b => !b.isPaused)` exists at App.tsx:628.)

- [ ] **Step 5: Manual verification**

Run:
```bash
npm run dev
```

In the browser: switch to teller view → click the pause button → confirm no console error, button visually toggles, customer view shows the branch as paused for new joins.

- [ ] **Step 6: Commit**

```bash
git add App.tsx
git commit -m "fix: pause queue no longer references missing setSelectedBranchId

setSelectedBranchId did not exist (state declared without setter) so
pressing Pause threw a ReferenceError. Move pause state into a
React-managed Set so toggles trigger re-renders."
```

---

### Task 1.2: Remove destructive `saveAllTicketsToSupabase` effect

**Files:**
- Modify: `App.tsx:256-270` (the bulk-save effect)
- Modify: `supabase.ts:222-255` (mark function deprecated; do not call from app)

**Root cause:** `saveAllTicketsToSupabase` does `DELETE WHERE id <> '00000000-...'` then re-inserts every ticket. This runs every time `tickets` changes (i.e. on every status update), so a multi-station deployment will lose tickets created by other stations, and Supabase quota will burn. Per-ticket save/update/delete calls already cover persistence.

- [ ] **Step 1: Split the effect — keep localStorage mirror, drop Supabase bulk write**

In `App.tsx`, replace lines 256-270:
```tsx
  // Save tickets to Supabase when they change
  useEffect(() => {
    if (tickets.length > 0) {
      saveAllTicketsToSupabase(tickets);
    }
    
    // Always save customer ID to localStorage for quick access
    if (currentCustomerId) {
      localStorage.setItem('queue_customer_id', currentCustomerId);
    } else {
      localStorage.removeItem('queue_customer_id');
    }
    
    localStorage.setItem('queue_user_role', userRole || '');
  }, [tickets, currentCustomerId, userRole, selectedBranchId]);
```

With:
```tsx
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
```

- [ ] **Step 2: Remove the now-unused import**

In `App.tsx`, edit the import block at lines 11-17. Remove `saveAllTicketsToSupabase` from the import list:
```tsx
import { 
  loadTicketsFromSupabase, 
  saveTicketToSupabase, 
  updateTicketInSupabase, 
  deleteTicketFromSupabase
} from './supabase';
```

- [ ] **Step 3: Deprecate the bulk function in `supabase.ts`**

In `supabase.ts`, replace the JSDoc on line 222-224:
```ts
/**
 * Save all tickets to Supabase (for bulk operations)
 */
export async function saveAllTicketsToSupabase(tickets: Ticket[]): Promise<void> {
```

With:
```ts
/**
 * @deprecated DO NOT CALL from app code. This performs delete-all-then-insert-all,
 * which is destructive in multi-station deployments. Use saveTicketToSupabase /
 * updateTicketInSupabase / deleteTicketFromSupabase per-row instead. Kept only
 * for one-off admin scripts; will be removed in a future release.
 */
export async function saveAllTicketsToSupabase(tickets: Ticket[]): Promise<void> {
```

- [ ] **Step 4: Manual verification**

Run:
```bash
npm run dev
```

In two browser tabs (simulating two stations):
1. Tab A: customer view → join queue as "Tester A".
2. Tab B: customer view → join queue as "Tester B".
3. Tab A: complete the consultation flow or change a ticket status.
4. Open Supabase dashboard → `tickets` table → confirm both tickets still exist (previously, Tab A's status change would have deleted Tab B's row).

- [ ] **Step 5: Commit**

```bash
git add App.tsx supabase.ts
git commit -m "fix: stop deleting all Supabase tickets on every state change

The bulk save effect ran on every setTickets, executing DELETE-all then
INSERT-all. In multi-station deployments this wiped tickets created by
other clients between renders. Per-row writes already cover persistence;
keep only the localStorage mirror for offline/refresh."
```

---

### Task 1.3: Twilio function — restrict CORS, sanitize errors, validate input

**Files:**
- Modify: `twilio-function.js`
- Create: `tests/twilio-function.test.ts`

**Root cause:** `Access-Control-Allow-Origin: '*'` lets any origin POST to the function (credit drain / patient spam vector). Raw `err.message` leaks Twilio internals (phone formatting, account hints). No E.164 validation on `to`. `context.getTwilioClient()` throws if env is missing — uncaught.

- [ ] **Step 1: Write a failing test for E.164 validation**

Create `tests/twilio-function.test.ts`:
```ts
import { describe, test, expect } from 'vitest';
import { isValidE164, sanitizeOrigin } from '../twilio-function.helpers';

describe('Twilio function helpers', () => {
  test('isValidE164 accepts valid numbers', () => {
    expect(isValidE164('+17581234567')).toBe(true);
    expect(isValidE164('+14155238886')).toBe(true);
  });

  test('isValidE164 rejects malformed numbers', () => {
    expect(isValidE164('7581234567')).toBe(false);
    expect(isValidE164('+1 758 123 4567')).toBe(false);
    expect(isValidE164('')).toBe(false);
    expect(isValidE164('+0123')).toBe(false);
    expect(isValidE164('+123456789012345678')).toBe(false); // too long
  });

  test('sanitizeOrigin allows configured origins', () => {
    const allowed = ['https://docqline.example', 'http://localhost:5173'];
    expect(sanitizeOrigin('https://docqline.example', allowed)).toBe('https://docqline.example');
    expect(sanitizeOrigin('http://localhost:5173', allowed)).toBe('http://localhost:5173');
  });

  test('sanitizeOrigin rejects unknown origins', () => {
    const allowed = ['https://docqline.example'];
    expect(sanitizeOrigin('https://evil.example', allowed)).toBe(null);
    expect(sanitizeOrigin(undefined, allowed)).toBe(null);
  });
});
```

- [ ] **Step 2: Run the test to confirm it fails**

Run:
```bash
npm test
```

Expected: FAIL with "Cannot find module '../twilio-function.helpers'".

- [ ] **Step 3: Create the helpers module**

Create `twilio-function.helpers.js`:
```js
// Helpers used by the Twilio serverless function. Split into a separate file
// so they can be unit-tested under Vitest (the Twilio runtime doesn't expose
// any module system the test harness can import directly).

const E164_RE = /^\+[1-9]\d{6,14}$/;

function isValidE164(value) {
  if (typeof value !== 'string') return false;
  return E164_RE.test(value);
}

function sanitizeOrigin(origin, allowed) {
  if (!origin) return null;
  return allowed.includes(origin) ? origin : null;
}

module.exports = { isValidE164, sanitizeOrigin };
```

Also add a `.d.ts` shim so the test imports type-check. Create `twilio-function.helpers.d.ts`:
```ts
export function isValidE164(value: unknown): boolean;
export function sanitizeOrigin(origin: string | undefined, allowed: string[]): string | null;
```

- [ ] **Step 4: Run the test — it should pass**

Run:
```bash
npm test
```

Expected: all 4 new tests PASS.

- [ ] **Step 5: Rewrite `twilio-function.js` to use the helpers and tighten responses**

Replace the entire contents of `twilio-function.js`:
```js
/**
 * DocQline — Twilio Serverless Function
 * Deploy via Twilio Console → Functions → Services. Set env vars:
 *   TWILIO_PHONE_NUMBER        — SMS sender (E.164)
 *   ALLOWED_ORIGINS            — comma-separated list of allowed Origin headers
 *   WHATSAPP_FROM              — optional: WhatsApp sender (defaults to sandbox)
 */

const { isValidE164, sanitizeOrigin } = require(Runtime.getFunctions()['twilio-function.helpers'].path);

exports.handler = function (context, event, callback) {
  const response = new Twilio.Response();

  const allowedOrigins = (context.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const requestOrigin = event.request && event.request.headers && event.request.headers.origin;
  const allowOrigin = sanitizeOrigin(requestOrigin, allowedOrigins);

  response.setHeaders({
    ...(allowOrigin ? { 'Access-Control-Allow-Origin': allowOrigin, 'Vary': 'Origin' } : {}),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  });

  if (event.request && event.request.method === 'OPTIONS') {
    response.setStatusCode(allowOrigin ? 200 : 403);
    response.setBody('{}');
    return callback(null, response);
  }

  if (!allowOrigin) {
    response.setStatusCode(403);
    response.setBody(JSON.stringify({ error: 'Origin not allowed' }));
    return callback(null, response);
  }

  const to      = event.to;
  const message = event.message;
  const channel = (event.channel || 'WHATSAPP').toUpperCase();

  if (!to || !message) {
    response.setStatusCode(400);
    response.setBody(JSON.stringify({ error: 'Missing required fields: to, message' }));
    return callback(null, response);
  }

  if (!isValidE164(to)) {
    response.setStatusCode(400);
    response.setBody(JSON.stringify({ error: 'Invalid phone number format (expected E.164)' }));
    return callback(null, response);
  }

  if (channel === 'SMS' && !context.TWILIO_PHONE_NUMBER) {
    console.error('TWILIO_PHONE_NUMBER not configured');
    response.setStatusCode(503);
    response.setBody(JSON.stringify({ error: 'SMS sender not configured' }));
    return callback(null, response);
  }

  let client;
  try {
    client = context.getTwilioClient();
  } catch (err) {
    console.error('Twilio client init failed:', err && err.message);
    response.setStatusCode(503);
    response.setBody(JSON.stringify({ error: 'Notification service unavailable' }));
    return callback(null, response);
  }

  const whatsappFrom = context.WHATSAPP_FROM || 'whatsapp:+14155238886';
  const toFormatted   = channel === 'WHATSAPP' ? `whatsapp:${to}` : to;
  const fromFormatted = channel === 'WHATSAPP' ? whatsappFrom : context.TWILIO_PHONE_NUMBER;

  client.messages
    .create({ body: message, from: fromFormatted, to: toFormatted })
    .then((msg) => {
      response.setStatusCode(200);
      response.setBody(JSON.stringify({ success: true, sid: msg.sid }));
      callback(null, response);
    })
    .catch((err) => {
      console.error('Twilio send error:', err && err.message); // server-side log only
      response.setStatusCode(502);
      response.setBody(JSON.stringify({ error: 'Notification failed' })); // no leak to client
      callback(null, response);
    });
};
```

- [ ] **Step 6: Update deployment notes**

In `DEPLOYMENT.md` (or `SETUP.md` if `DEPLOYMENT.md` does not exist), add a section near the Twilio instructions:
```markdown
## Twilio function environment variables

Set these in **Twilio Console → Functions → Service → Environment Variables**:
- `TWILIO_PHONE_NUMBER` — E.164 SMS sender, e.g. `+15555550123`
- `ALLOWED_ORIGINS` — comma-separated list of origins permitted to call the function. E.g. `https://your-app.github.io,http://localhost:5173`
- `WHATSAPP_FROM` (optional) — defaults to Twilio sandbox `whatsapp:+14155238886`

If `ALLOWED_ORIGINS` is empty, the function will reject all browser callers with 403.
```

- [ ] **Step 7: Commit**

```bash
git add twilio-function.js twilio-function.helpers.js twilio-function.helpers.d.ts tests/twilio-function.test.ts DEPLOYMENT.md
git commit -m "security: lock down Twilio function CORS, sanitize errors

- Replace permissive CORS '*' with allow-list from ALLOWED_ORIGINS env
- Validate E.164 phone format before calling Twilio
- Stop echoing raw Twilio error messages to clients
- Fail with 503 if Twilio client init fails or SMS sender missing
- Extract validators into testable helper module"
```

- [ ] **Step 8: Deploy and smoke-test (operator action)**

Operator deploys the updated function via Twilio Console. Then, in the browser, run a real opt-in flow on a test phone. Expected: notification still arrives. Try a `curl` from an unlisted origin — expected: 403.

---

### Phase 1 Checkpoint

Run `/ultrareview` on the current branch. Stop here, ship, or proceed to Phase 2. Phase 1 alone resolves the most urgent production-impact items.

---

# Phase 2 — Tour fixes (PR 2)

Resolves the three symptoms reported: "glitchy", "skipping by itself", "back button not working properly". Plus removes the visible "Starting Fresh" tooltip.

### Task 2.1: Remove auto-skip cascade, add in-flight guard

**Files:**
- Modify: `components/ProductTour.tsx:493-639` (the `goToStep` function and surrounding refs)

**Root cause:** When `document.querySelector(step.target)` returns null after retries, the tour schedules `goToStep(stepIndex + 1)` 300ms later. If the next step also fails (view transitions in flight, sub-component not mounted), the cascade continues. Concurrent `setTimeout`-driven calls overlap with click-driven calls; no in-flight guard.

- [ ] **Step 1: Add an `isAdvancingRef` instance ref**

In `components/ProductTour.tsx`, find the existing refs (lines 99-102):
```tsx
  const overlayRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  // Track actions performed in each step for undo
  const stepActionsRef = useRef<Map<number, { type: string; data: any; undo: () => Promise<void> }[]>>(new Map());
```

Add immediately below `stepActionsRef`:
```tsx
  // True while a goToStep is in flight. Ignore additional clicks / scheduled
  // advances until the current navigation settles. Prevents a cascade where
  // each missing target triggers an auto-skip that races with user clicks.
  const isAdvancingRef = useRef<boolean>(false);
```

- [ ] **Step 2: Gate `goToStep` on `isAdvancingRef`, replace auto-skip with a non-cascading tooltip**

In `components/ProductTour.tsx`, find `goToStep` (starts line 493). Replace the function body from the signature through line 639. Show the FULL replacement:

```tsx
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

      // Execute action (Task 2.3 will allow this on backward nav too)
      if (step.action && !isBackward) {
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
```

- [ ] **Step 3: Manual verification**

Run:
```bash
npm run dev
```

In the browser:
1. Reset localStorage (DevTools → Application → Clear site data) so the welcome modal shows.
2. Start the tour.
3. Click Next rapidly — observe the tour does NOT race ahead. Each click either advances one step or is ignored (look for `[Tour] goToStep ignored` in console).
4. Force a missing target by manually deleting `[data-tour="customer-status"]` in the elements panel before reaching step 2 (or just observe normal flow). Expected: tooltip appears centered, NO cascade.

- [ ] **Step 4: Commit**

```bash
git add components/ProductTour.tsx
git commit -m "fix(tour): remove auto-skip cascade, add in-flight navigation guard

When a target element wasn't found the tour would schedule the next step
300ms later, often cascading through several steps and looking like the
tour was 'skipping by itself'. Show a centered tooltip instead and let
the user drive. Also guard goToStep against overlapping calls."
```

---

### Task 2.2: Reset `tourCustomerId` when Demo Patient is removed

**Files:**
- Modify: `components/ProductTour.tsx:540-587` (the `trackAction` wrappedUndo for `create_ticket`)

**Root cause:** Step 2 sets `tourCustomerId` via the useEffect at line 114. Going Back past step 2 deletes the Demo Patient ticket and clears `currentCustomer`, but does NOT clear `tourCustomerId`. Forward again creates a new Demo Patient but the useEffect's `!tourCustomerId` guard prevents `setCurrentCustomer` from running, so `CustomerStatus` never mounts → step 2 has no target → cascade (already fixed by 2.1, but the root cause remains).

- [ ] **Step 1: Clear `tourCustomerId` in the `create_ticket` undo branch**

In `components/ProductTour.tsx`, inside the new `goToStep` (or wherever the `wrappedUndo` for `create_ticket` lives after Task 2.1), find the `create_ticket` branch and replace it. Original block:
```tsx
              if (action.type === 'create_ticket' && onRemoveTicket) {
                const ticket = currentTickets.find(t =>
                  t.name === action.data.name && t.phone === action.data.phone
                );
                if (ticket) onRemoveTicket(ticket.id);
                if (onSetCurrentCustomer) onSetCurrentCustomer(null);
              }
```

Replace with:
```tsx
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
              }
```

- [ ] **Step 2: Also reset in `finishTour` (idempotent insurance)**

In `components/ProductTour.tsx`, find `finishTour` (line 718). Verify line 722 already does `setTourCustomerId(null)`. If yes, no edit needed. If no, add it after `setCurrentStep(0)`.

- [ ] **Step 3: Manual verification**

Run:
```bash
npm run dev
```

1. Start the tour, click Next through steps 0 → 1 → 2 (Demo Patient created, CustomerStatus visible).
2. Click Back → Back (return to step 0).
3. Click Next → Next → Next (return to step 2).
4. Expected: CustomerStatus visible again with a new Demo Patient. NO centered "target not found" tooltip.

- [ ] **Step 4: Commit**

```bash
git add components/ProductTour.tsx
git commit -m "fix(tour): reset tourCustomerId when Demo Patient undone

Going back past step 2 removed the Demo Patient ticket but left
tourCustomerId set, so the on-create useEffect refused to re-attach
the new ticket on forward navigation. Now both states clear together."
```

---

### Task 2.3: Replay destination step's action on backward navigation (idempotent)

**Files:**
- Modify: `components/ProductTour.tsx` — the action-replay logic inside `goToStep`

**Root cause:** Going backward switches the view but never re-runs the destination step's action. For steps whose action sets `currentCustomer` (step 7) or view (steps 4/8/10), the destination state is only correct if the previous forward action's effects survived intact. They usually do, but it's fragile and causes the "back button feels broken" perception.

The cleanest fix is to mark side-effecting steps as replayable and re-run their action on backward arrival, treating actions as idempotent.

- [ ] **Step 1: Add `replayOnBackward` flag to TourStep type**

In `components/ProductTour.tsx`, at the `TourStep` interface (lines 5-14):
```tsx
interface TourStep {
  target: string;
  title: string;
  content: string;
  placement?: 'top' | 'bottom' | 'left' | 'right' | 'center';
  view?: 'customer' | 'receptionist' | 'teller' | 'manager';
  action?: (trackAction: (action: { type: string; data: any; undo: () => Promise<void> }) => void) => Promise<void> | void;
  waitForAction?: boolean;
  undoAction?: () => Promise<void> | void;
}
```

Replace with:
```tsx
interface TourStep {
  target: string;
  title: string;
  content: string;
  placement?: 'top' | 'bottom' | 'left' | 'right' | 'center';
  view?: 'customer' | 'receptionist' | 'teller' | 'manager';
  action?: (trackAction: (action: { type: string; data: any; undo: () => Promise<void> }) => void) => Promise<void> | void;
  waitForAction?: boolean;
  undoAction?: () => Promise<void> | void;
  // If true, the action will be re-run when navigating BACKWARD to this step.
  // Use only for actions that are idempotent (e.g. setting current customer,
  // switching view). NOT for actions that create or mutate tickets.
  replayOnBackward?: boolean;
}
```

- [ ] **Step 2: Mark idempotent steps as replayable**

Inside the `filteredSteps` `useMemo` in `components/ProductTour.tsx`, set `replayOnBackward: true` on the following step objects:
- Step 1 (Patient Check-In, line ~152): `replayOnBackward: true`
- Step 3 (Your Queue Position, line ~195): `replayOnBackward: true`
- Step 4 (Reception Dashboard, line ~208): `replayOnBackward: true`
- Step 7 (Patient Notified, line ~312): `replayOnBackward: true` — its action re-sets currentCustomer to customer #11 which is fine because customer #11 already exists by the time you can navigate back to it
- Step 8 (Consultation View, line ~354): `replayOnBackward: true` — the IN_BUILDING → IN_SERVICE transition is idempotent (already in IN_SERVICE → no-op via the `firstCustomer` filter at line 367)
- Step 10 (Clinic Analytics, line ~398): `replayOnBackward: true`
- Step 13 (Daily Data View, line ~433): `replayOnBackward: true` — `dataTabButton.click()` is idempotent if already on the data tab
- Step 15 (Tour Complete, line ~458): `replayOnBackward: true`

Do NOT mark steps 0, 2, 5, 6 as replayable — those create/mutate tickets and have proper undo. Example concrete edit, step 7:

Find:
```tsx
      view: 'customer',
      action: async (trackAction) => {
        // Find customer #11 and promote them
        if (onUpdateStatus && onSetCurrentCustomer && tickets.length > 0) {
```

Replace with:
```tsx
      view: 'customer',
      replayOnBackward: true,
      action: async (trackAction) => {
        // Find customer #11 and promote them
        if (onUpdateStatus && onSetCurrentCustomer && tickets.length > 0) {
```

(Repeat the same `replayOnBackward: true` insertion for each step listed above. Each insertion is two lines added immediately before that step's `action:` line.)

- [ ] **Step 3: Change the action-execution gate in `goToStep`**

In `components/ProductTour.tsx`, inside the updated `goToStep` from Task 2.1, find:
```tsx
      // Execute action (Task 2.3 will allow this on backward nav too)
      if (step.action && !isBackward) {
```

Replace with:
```tsx
      // Execute action. Forward nav always runs it. Backward nav re-runs only
      // for steps explicitly marked replayOnBackward (idempotent actions).
      if (step.action && (!isBackward || step.replayOnBackward)) {
```

- [ ] **Step 4: Manual verification**

Run:
```bash
npm run dev
```

1. Start tour, advance to step 8 (Consultation View — teller).
2. Click Back. Expected: returns to step 7 (Patient Notified — customer view), CustomerStatus visible for customer #11, notification countdown visible.
3. Click Back again. Expected: returns to step 6, receptionist view, capacity gate highlighted.
4. Click Forward through to step 10 (Clinic Analytics — manager view).
5. Click Back twice. Expected: returns to step 8 with teller view, IN_SERVICE customer shown.

- [ ] **Step 5: Commit**

```bash
git add components/ProductTour.tsx
git commit -m "fix(tour): replay idempotent actions on backward navigation

Going back from a teller/manager step previously left view/state in a
half-correct state (only the view switch re-ran, not the action). Tag
side-effect-free steps as replayOnBackward so 'Back' actually
re-establishes the destination's UI state."
```

---

### Task 2.4: Make step 0 ("Starting Fresh") silent

**Files:**
- Modify: `components/ProductTour.tsx:131-149` (TOUR_STEPS step 0 inside `filteredSteps`)
- Modify: `components/ProductTour.tsx:475-491` (`startTour`)

**Root cause:** The first tooltip a user sees says "We are clearing the queue so the tour begins with a clean slate." This is an apology, not a feature. The cleanup should happen silently inside `startTour`, and the user's "Step 1 of N" should be Patient Check-In.

- [ ] **Step 1: Remove step 0 from `filteredSteps`**

In `components/ProductTour.tsx` inside the `useMemo`, find the step that starts at line 132:
```tsx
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
```

Delete this entire `steps.push({ ... });` block (the comment line and the call).

- [ ] **Step 2: Move the cleanup into `startTour`**

In `components/ProductTour.tsx`, find `startTour` (line 475-491):
```tsx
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
```

Replace with:
```tsx
  const startTour = async () => {
    console.log('[Tour] Starting tour — clearing queue silently');
    setShowWelcomeModal(false);
    setIsRunning(true);
    setCurrentStep(0);
    stepActionsRef.current.clear();
    setTourCustomerId(null);

    // Silent cleanup — previously a visible "Starting Fresh" tooltip
    if (onClearAllTickets) {
      onClearAllTickets();
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (onSetView) onSetView('customer');
    if (onSetCurrentCustomer) onSetCurrentCustomer(null);

    window.scrollTo({ top: 0, behavior: 'smooth' });
    await new Promise(resolve => setTimeout(resolve, 600));
    await goToStep(0, false);
  };
```

- [ ] **Step 3: Update the step numbering in any tests**

In `tests/tour.test.ts`, no step indices are hardcoded — verify by reading:
```bash
grep -n 'step\s*0\|step\s*1' tests/tour.test.ts
```
Expected: no matches. If matches exist, adjust them to the new numbering.

- [ ] **Step 4: Manual verification**

Run:
```bash
npm run dev
```

1. Clear site data, reload, click Start Tour in welcome modal.
2. Expected: first visible tooltip is "Patient Check-In", labeled "Step 1 of 15" (was 16). NO "Starting Fresh" tooltip.

- [ ] **Step 5: Commit**

```bash
git add components/ProductTour.tsx
git commit -m "fix(tour): clear queue silently in startTour, drop apology step"
```

---

### Phase 2 Checkpoint

Run `/ultrareview` on the branch. Manual smoke: full tour Forward, full tour with backward zigzagging at every other step, refresh during tour. Ship or proceed to Phase 3.

---

# Phase 3 — Data integrity & privacy (PR 3)

### Task 3.1: Fix `promoteNextRemoteCustomer` race

**Files:**
- Modify: `App.tsx:200-241`
- Modify: `App.tsx:428-431` and `App.tsx:464` (the two `setTimeout(promoteNextRemoteCustomer, 100)` call sites)

**Root cause:** `promoteNextRemoteCustomer` reads `tickets` (line 202) and `getInBuildingCount` reads `tickets` (line 64) from React closure. When two `IN_BUILDING` patients complete back-to-back, the second `setTimeout` callback runs with the same stale snapshot the first one saw → either same patient promoted twice or capacity check stays "full" while a slot is actually free. The fix is the pattern `addTicket` already uses: read from `ticketsRef`, and loop while capacity allows.

- [ ] **Step 1: Write a failing test for the capacity helper**

Create `tests/capacity.test.ts`:
```ts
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
```

- [ ] **Step 2: Run the test — it should fail**

Run:
```bash
npm test
```

Expected: FAIL with "Cannot find module '../utils/capacity'".

- [ ] **Step 3: Create the capacity helper**

Create `utils/capacity.ts`:
```ts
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
```

- [ ] **Step 4: Run the test — should pass**

Run:
```bash
npm test
```

Expected: 4 new tests PASS.

- [ ] **Step 5: Route `getInBuildingCount` through the helper**

In `App.tsx`, replace lines 62-72:
```tsx
  // Helper: Count current in-building capacity
  const getInBuildingCount = (branchId: string): number => {
    const branchTickets = tickets.filter(t => t.branchId === branchId);
    const inBuilding = branchTickets.filter(t => 
      t.status === TicketStatus.IN_BUILDING
    );
    const inService = selectedBranch.excludeInServiceFromCapacity 
      ? [] 
      : branchTickets.filter(t => t.status === TicketStatus.IN_SERVICE || t.status === TicketStatus.IN_TRANSACTION);
    return inBuilding.length + inService.length;
  };
```

With:
```tsx
  // Helper: Count current in-building capacity (delegates to utils/capacity for
  // consistency with the addTicket capacity check).
  const getInBuildingCount = (branchId: string, fromTickets: Ticket[] = tickets): number => {
    return countInBuilding(fromTickets, branchId, !!selectedBranch.excludeInServiceFromCapacity);
  };
```

And add the import at the top of `App.tsx` (after the existing imports):
```tsx
import { countInBuilding } from './utils/capacity';
```

- [ ] **Step 6: Rewrite `promoteNextRemoteCustomer` to use the ref and loop**

In `App.tsx`, replace lines 200-241:
```tsx
  // Helper: Promote next remote customer to eligible for entry
  const promoteNextRemoteCustomer = async (branchId: string) => {
    const branchTickets = tickets.filter(t => t.branchId === branchId);
    const remoteWaiting = branchTickets
      .filter(t => t.status === TicketStatus.REMOTE_WAITING || t.status === TicketStatus.WAITING)
      .sort((a, b) => a.queueNumber - b.queueNumber);
    
    if (remoteWaiting.length > 0) {
      const nextCustomer = remoteWaiting[0];
      const currentCount = getInBuildingCount(branchId);
      const maxCapacity = selectedBranch.maxInBuilding; // Should be 10
      
      // Only promote if there's space (when someone moves from position #10 to #9, or leaves)
      // The customer being promoted will become position #10 in the building
      if (currentCount < maxCapacity) {
        // Update status to ELIGIBLE_FOR_ENTRY
        const updates: Partial<Ticket> = {
          status: TicketStatus.ELIGIBLE_FOR_ENTRY,
          eligibleForEntryAt: Date.now(),
          statusHistory: addStatusTransition(
            nextCustomer,
            nextCustomer.status,
            TicketStatus.ELIGIBLE_FOR_ENTRY,
            'system',
            'Promoted to position #10 - eligible for entry'
          )
        };
        
        await updateTicketInSupabase(nextCustomer.id, updates);
        
        setTickets(prev => prev.map(t => 
          t.id === nextCustomer.id ? { ...t, ...updates } : t
        ));
        
        // ── Trigger 2: Patient promoted — please enter the clinic ──
        await sendNotification(
          nextCustomer,
          `🏥 ${nextCustomer.name}, it's almost your turn!\n\nPlease come to DocQline Medical reception to check in. Your number is *#${nextCustomer.queueNumber}*.\n\nYou have *${selectedBranch.gracePeriodMinutes} minutes* to arrive or your spot will be given to the next patient.`,
        );
      }
    }
  };
```

With:
```tsx
  // Helper: Promote as many remote customers as capacity allows. Reads from
  // ticketsRef.current (not closure) so back-to-back capacity-freeing events
  // don't double-promote the same patient or miss a slot.
  const promoteNextRemoteCustomer = async (branchId: string) => {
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

      // Update working copy + ref so the next loop iteration sees the change
      working = working.map(t => (t.id === nextCustomer.id ? { ...t, ...updates } : t));
      ticketsRef.current = working;
      promoted = true;

      // Schedule the React state update — we don't await it because it's async
      // and would not change `working` anyway.
      setTickets(prev => prev.map(t => (t.id === nextCustomer.id ? { ...t, ...updates } : t)));

      await sendNotification(
        nextCustomer,
        `🏥 ${nextCustomer.name}, it's almost your turn!\n\nPlease come to DocQline Medical reception to check in. Your number is *#${nextCustomer.queueNumber}*.\n\nYou have *${selectedBranch.gracePeriodMinutes} minutes* to arrive or your spot will be given to the next patient.`,
      );
    }

    if (!promoted) {
      console.log(`[promote] No promotion: capacity ${countInBuilding(working, branchId, !!selectedBranch.excludeInServiceFromCapacity)}/${maxCapacity}`);
    }
  };
```

- [ ] **Step 7: Manual verification — race scenario**

Run:
```bash
npm run dev
```

1. Reception view: create 12 patients in quick succession.
2. Verify 10 are IN_BUILDING and 2 are REMOTE_WAITING.
3. Teller view: complete two consultations in rapid succession (within 1 second).
4. Expected: BOTH remote-waiting patients are promoted to ELIGIBLE_FOR_ENTRY (one for each slot that opened). Previously, only one would be promoted.

- [ ] **Step 8: Commit**

```bash
git add App.tsx utils/capacity.ts tests/capacity.test.ts
git commit -m "fix: promote remote customers in a loop using ticketsRef

When two IN_BUILDING patients completed back-to-back, the second
setTimeout-scheduled promotion read stale closure state and either
re-promoted the same patient or skipped promotion entirely. Use
ticketsRef (the addTicket pattern) and loop while capacity allows."
```

---

### Task 3.2: Route `addTicket` capacity check through the shared helper

**Files:**
- Modify: `App.tsx:306-317` (capacity check in `addTicket`)

**Root cause:** `addTicket` counts `IN_BUILDING + ARRIVED + IN_SERVICE + IN_TRANSACTION` whereas `getInBuildingCount` excludes `ARRIVED`. The walk-in path and reception path can disagree.

- [ ] **Step 1: Replace the inline capacity check**

In `App.tsx`, replace lines 306-317:
```tsx
    // If there is capacity in the waiting room right now, the patient walks straight in.
    // Use ticketsRef to avoid stale closures during rapid batch additions (e.g. tour).
    const branch = BRANCHES.find(b => b.id === branchId) || BRANCHES[0];
    const currentInBuilding = ticketsRef.current.filter(
      t => t.branchId === branchId &&
        (t.status === TicketStatus.IN_BUILDING ||
         t.status === TicketStatus.ARRIVED ||
         t.status === TicketStatus.IN_SERVICE ||
         t.status === TicketStatus.IN_TRANSACTION),
    ).length;
    const hasCapacity = currentInBuilding < branch.maxInBuilding;
    const initialStatus = hasCapacity ? TicketStatus.IN_BUILDING : TicketStatus.REMOTE_WAITING;
```

With:
```tsx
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
```

- [ ] **Step 2: Manual verification**

Run:
```bash
npm run dev
```

1. Reception view → manually mark 9 patients as IN_BUILDING and 1 as ARRIVED (10 total visually present).
2. Customer view → join queue. Expected: new patient enters with status REMOTE_WAITING (was previously placed straight in because `ARRIVED` was counted only by `addTicket`).

- [ ] **Step 3: Commit**

```bash
git add App.tsx
git commit -m "fix: route addTicket capacity check through shared helper

addTicket counted ARRIVED toward capacity, getInBuildingCount did not.
The two paths could disagree by 1 — letting an 11th walk-in through or
turning away a legitimate one. Both now use countInBuilding()."
```

---

### Task 3.3: Persist missing ticket fields to Supabase

**Files:**
- Modify: `supabase.ts:149-191` (`updateTicketInSupabase`)
- Modify: `supabase.ts` ticketFromDbFormat / ticketToDbFormat (if needed) — verify they round-trip the new fields

**Root cause:** `updateTicketInSupabase` doesn't map `eligibleForEntryAt`, `enteredBuildingAt`, `leftBuildingAt`, or `statusHistory`. `App.tsx` sets these but they never persist. Audit trail and grace-period timer reset on page reload.

- [ ] **Step 1: Inspect the existing mapping helpers**

Run:
```bash
grep -n 'ticketFromDbFormat\|ticketToDbFormat\|status_history\|eligible_for_entry_at\|entered_building_at\|left_building_at' supabase.ts
```

Note which keys already exist in `ticketToDbFormat` and `ticketFromDbFormat`. The fields below MUST be present in both helpers (column names use snake_case to match Supabase convention):
- `eligible_for_entry_at`
- `entered_building_at`
- `left_building_at`
- `status_history` (stored as JSONB)

If the round-trip helpers don't already include these, add them; if they do, only the `updateTicketInSupabase` mapper needs the additions.

- [ ] **Step 2: Add the missing mappings to `updateTicketInSupabase`**

In `supabase.ts`, find the `dbUpdates` block (lines 150-170). After the line:
```ts
    if (updates.isNoShow !== undefined) dbUpdates.is_no_show = updates.isNoShow;
```

Add:
```ts
    if (updates.eligibleForEntryAt !== undefined) dbUpdates.eligible_for_entry_at = updates.eligibleForEntryAt;
    if (updates.enteredBuildingAt !== undefined) dbUpdates.entered_building_at = updates.enteredBuildingAt;
    if (updates.leftBuildingAt !== undefined) dbUpdates.left_building_at = updates.leftBuildingAt;
    if (updates.statusHistory !== undefined) dbUpdates.status_history = updates.statusHistory;
```

- [ ] **Step 3: Verify schema columns exist**

Open `supabase-schema.sql` and confirm columns `eligible_for_entry_at` (timestamptz / bigint), `entered_building_at`, `left_building_at`, `status_history` (jsonb) exist on the `tickets` table. If any are missing, add migration SQL:

```sql
-- migration: add missing audit columns to tickets
ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS eligible_for_entry_at bigint,
  ADD COLUMN IF NOT EXISTS entered_building_at  bigint,
  ADD COLUMN IF NOT EXISTS left_building_at     bigint,
  ADD COLUMN IF NOT EXISTS status_history       jsonb;
```

The operator runs this against Supabase (via MCP `mcp__...__apply_migration` or the SQL editor). DO NOT run automatically — confirm with operator first.

- [ ] **Step 4: Ensure round-trip reads include the new fields**

In `supabase.ts`, find `ticketFromDbFormat`. Confirm it reads `eligible_for_entry_at`, `entered_building_at`, `left_building_at`, `status_history`. If not, add them:

```ts
    eligibleForEntryAt: row.eligible_for_entry_at ?? undefined,
    enteredBuildingAt: row.entered_building_at ?? undefined,
    leftBuildingAt: row.left_building_at ?? undefined,
    statusHistory: row.status_history ?? [],
```

(Same treatment for `ticketToDbFormat` on the insert path.)

- [ ] **Step 5: Manual verification**

Run:
```bash
npm run dev
```

1. Join queue as a patient. When promoted to ELIGIBLE_FOR_ENTRY, note the countdown timer.
2. Reload the page. Expected: timer continues from where it left off (previously reset to full grace period).
3. Open Supabase dashboard → `tickets` row → confirm `status_history` JSON contains entries and timestamps are populated.

- [ ] **Step 6: Commit**

```bash
git add supabase.ts supabase-schema.sql
git commit -m "fix: persist eligibleForEntryAt, enteredBuildingAt, leftBuildingAt, statusHistory

These fields were written to React state but silently dropped by the
Supabase update mapper, so the audit trail and grace-period timer reset
on every reload."
```

---

### Task 3.4: Gate PII console logging behind DEV

**Files:**
- Modify: `App.tsx:74-78` (sendNotification log line)

**Root cause:** `console.log` prints `${ticket.name} (${ticket.phone})` in production. On a shared reception terminal this is a HIPAA-adjacent leak.

- [ ] **Step 1: Replace the log**

In `App.tsx`, replace lines 74-78:
```tsx
  // Helper: Send notification via Twilio WhatsApp / SMS
  const sendNotification = async (ticket: Ticket, message: string) => {
    console.log(`📱 Notification → ${ticket.name} (${ticket.phone}) via ${ticket.channel}: ${message}`);

    if (!ticket.phone) return;
```

With:
```tsx
  // Helper: Send notification via Twilio WhatsApp / SMS
  const sendNotification = async (ticket: Ticket, message: string) => {
    if (import.meta.env.DEV) {
      console.log(`📱 Notification → ${ticket.name} (${ticket.phone}) via ${ticket.channel}: ${message}`);
    } else {
      console.log(`📱 Notification dispatched (ticket=${ticket.id.slice(0, 4)}…, channel=${ticket.channel})`);
    }

    if (!ticket.phone) return;
```

- [ ] **Step 2: Verify the production build does not log PII**

Run:
```bash
npm run build && npm run preview
```

Open the preview URL → join queue → confirm console shows the redacted form, not the name/phone.

- [ ] **Step 3: Commit**

```bash
git add App.tsx
git commit -m "privacy: redact patient name/phone from production console logs"
```

---

### Task 3.5: Twilio function — already handled in Task 1.3

Task 1.3 already covers graceful env-missing handling and missing `TWILIO_PHONE_NUMBER` for SMS. Nothing to do here. Verify by reading the file:

Run:
```bash
grep -n 'TWILIO_PHONE_NUMBER\|Notification service unavailable\|SMS sender not configured' twilio-function.js
```

Expected: both clauses present. If missing, return to Task 1.3 Step 5.

---

### Phase 3 Checkpoint

Run `/ultrareview` on the branch. Verify the Phase 3 manual scenarios on a real Supabase instance. Merge.

---

# Phase 4 — Backlog (separate tickets)

These are items the sanity sweep surfaced that need more design conversation than fits in this plan. Each is a one-line task brief with file pointers — turn them into their own plans when ready.

- [ ] **Item 4.1: Server-side WhatsApp opt-in source of truth**

  Files: `components/CustomerStatus.tsx:31-32, 173-186`; new column on `tickets` (or a new `patients` table); new Twilio inbound webhook endpoint.
  Today: opt-in is a localStorage flag keyed by ticket id, flipped both by clicking the link AND by clicking "Skip" — so the app considers users opted-in who never actually joined the sandbox. Needs: a Twilio inbound webhook that updates a Supabase row on receipt of `join meat-goes`, and the banner reads from that. Out of scope for this PR; brainstorm before planning.

- [ ] **Item 4.2: Batch `reorderQueueNumbers` updates**

  Files: `App.tsx:102-122`.
  Today: N sequential `await updateTicketInSupabase(...)` calls. Slow and partially-failure-prone. Fix: one `supabase.from('tickets').upsert([...])` call.

- [ ] **Item 4.3: Grace-period countdown drift on reload vs 30s server sweep**

  Files: `components/CustomerStatus.tsx` (countdown), `App.tsx:272-279` (the 30s expiry sweep).
  Today: a returning user can see "00:00 expired" but the sweep won't run for up to 30s. Reduce drift by running the sweep on visibility change too, or align the timer to the sweep boundary.

---

## Self-Review

**1. Spec coverage:** Every numbered item from the punch list is mapped to a task:
- #1 pauseQueue → Task 1.1
- #2 saveAllTicketsToSupabase → Task 1.2
- #3 Twilio CORS/errors → Task 1.3
- #4 tour auto-skip → Task 2.1
- #5 tourCustomerId → Task 2.2
- #6 backward action skip → Task 2.3
- #7 promote race → Task 3.1
- #8 addTicket capacity → Task 3.2
- #9 supabase update missing fields → Task 3.3
- #10 PII log → Task 3.4
- #11 WhatsApp opt-in → Phase 4 Item 4.1
- #12 Twilio missing env → covered in Task 1.3
- #13 silent step 0 → Task 2.4
- #14 useMemo regen — accepted as low-impact; not addressed (action closures are captured before re-memoize, so regen is wasted work but not a bug)
- #15 batch reorder → Phase 4 Item 4.2
- #16 grace-period drift → Phase 4 Item 4.3

**2. Placeholder scan:** No "TBD", "implement later", or "similar to Task N". Every code-changing step shows the actual code.

**3. Type consistency:**
- `countInBuilding(tickets, branchId, excludeInServiceFromCapacity)` — same signature used in `tests/capacity.test.ts`, `utils/capacity.ts`, `App.tsx` (Task 3.1, 3.2) and `promoteNextRemoteCustomer`.
- `isAdvancingRef` declared in Task 2.1 Step 1, consumed in Task 2.1 Step 2.
- `replayOnBackward` added to `TourStep` in Task 2.3 Step 1, consumed in Task 2.3 Step 3.
- `pausedBranches` declared in Task 1.1 Step 1, used in Step 2 (lookup) and Step 3 (toggle).
- `setTourCustomerId` already exists in ProductTour state (line 98); Task 2.2 and 2.4 just call it.

**4. Risks worth flagging to the operator before execution:**
- Task 3.3 may require a real Supabase migration. The plan flags this explicitly and requires operator confirmation.
- Task 1.3 changes the Twilio function — operator must redeploy and set `ALLOWED_ORIGINS` before the app can send notifications.
- Task 1.2 removes Supabase persistence on bulk state changes. If any other code path was implicitly relying on it (e.g. fresh-tab loads), verify `loadTicketsFromSupabase` is still the load path on mount. (Confirmed at App.tsx:243-254.)
