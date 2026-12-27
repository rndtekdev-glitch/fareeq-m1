/**
 * Pure COD confirmation flow states (zero I/O).
 * M1 transitions `new -> awaiting -> confirmed | cancel_requested | skipped`.
 * Silent orders move to `reminded`, then `unconfirmed` (staff call list). See src/cod/sweep.ts.
 */
export type CodState =
  | 'new'
  | 'awaiting'
  | 'confirmed'
  | 'cancel_requested'
  | 'skipped'
  | 'reminded'
  | 'unconfirmed';

/** Events that trigger deterministic transitions in {@link nextState}. */
export type CodEvent =
  | 'template_sent'
  | 'send_failed_skip'
  | 'shopper_confirm'
  | 'shopper_cancel'
  | 'reminder_sent'
  | 'timeout';

const TRANSITION_TABLE: Record<CodState, Partial<Record<CodEvent, CodState>>> = {
  new: { template_sent: 'awaiting', send_failed_skip: 'skipped', timeout: 'unconfirmed' },
  awaiting: {
    shopper_confirm: 'confirmed',
    shopper_cancel: 'cancel_requested',
    reminder_sent: 'reminded',
    timeout: 'unconfirmed',
  },
  reminded: {
    shopper_confirm: 'confirmed',
    shopper_cancel: 'cancel_requested',
    timeout: 'unconfirmed',
  },
  confirmed: {},
  cancel_requested: {},
  skipped: {},
  unconfirmed: {
    shopper_confirm: 'confirmed',
    shopper_cancel: 'cancel_requested',
  },
};

/**
 * Computes the next valid COD flow state for a given state and event.
 *
 * @param state - Current persisted state of the COD flow.
 * @param event - Inbound event attempting to advance the flow.
 * @returns The target {@link CodState}, or `null` if the transition is not permitted (safe no-op).
 */
export function nextState(state: CodState, event: CodEvent): CodState | null {
  return TRANSITION_TABLE[state]?.[event] ?? null;
}

/**
 * Indicates whether a COD flow has reached a terminal state.
 *
 * @param state - State to inspect.
 * @returns `true` for `confirmed`, `cancel_requested`, or `skipped`.
 */
export function isClosed(state: CodState): boolean {
  return state === 'confirmed' || state === 'cancel_requested' || state === 'skipped';
}
