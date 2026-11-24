// COD flow states for R1. Pure logic: no I/O. M1 uses new -> awaiting -> confirmed | cancel_requested.
// M2 adds reminded, unconfirmed (staff call list), address_review and approval outcomes.
export type CodState =
  | 'new' | 'awaiting' | 'confirmed' | 'cancel_requested' | 'skipped'
  | 'reminded' | 'unconfirmed';

export type CodEvent = 'template_sent' | 'send_failed_skip' | 'shopper_confirm' | 'shopper_cancel' | 'reminder_sent' | 'timeout';

const table: Record<CodState, Partial<Record<CodEvent, CodState>>> = {
  new: { template_sent: 'awaiting', send_failed_skip: 'skipped' },
  awaiting: { shopper_confirm: 'confirmed', shopper_cancel: 'cancel_requested', reminder_sent: 'reminded' },
  reminded: { shopper_confirm: 'confirmed', shopper_cancel: 'cancel_requested', timeout: 'unconfirmed' },
  confirmed: {},
  cancel_requested: {},
  skipped: {},
  unconfirmed: { shopper_confirm: 'confirmed', shopper_cancel: 'cancel_requested' },
};

/** Returns the next state, or null if the event is not allowed in this state (ignored safely). */
export function nextState(state: CodState, event: CodEvent): CodState | null {
  return table[state]?.[event] ?? null;
}

export const isClosed = (s: CodState) => s === 'confirmed' || s === 'cancel_requested' || s === 'skipped';
