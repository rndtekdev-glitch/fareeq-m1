import { describe, expect, it } from 'vitest';
import { isClosed, nextState } from '../src/cod/stateMachine.js';
import { readCodOrder, sallaIdempotencyKey } from '../src/salla/payload.js';
import { orderCreatedBody } from './helpers.js';

describe('COD state machine', () => {
  it('follows the M1 happy paths', () => {
    expect(nextState('new', 'template_sent')).toBe('awaiting');
    expect(nextState('awaiting', 'shopper_confirm')).toBe('confirmed');
    expect(nextState('awaiting', 'shopper_cancel')).toBe('cancel_requested');
  });
  it('ignores events that are not allowed (e.g. double taps)', () => {
    expect(nextState('confirmed', 'shopper_cancel')).toBeNull();
    expect(nextState('confirmed', 'shopper_confirm')).toBeNull();
    expect(nextState('new', 'shopper_confirm')).toBeNull();
  });
  it('knows closed states', () => {
    expect(isClosed('confirmed')).toBe(true);
    expect(isClosed('awaiting')).toBe(false);
  });
});

describe('Salla order payload reader (VERIFY paths)', () => {
  it('reads the expected shape', () => {
    const o = readCodOrder(orderCreatedBody().data)!;
    expect(o).toMatchObject({ orderId: '987654', orderRef: 'R-1001', isCod: true, totalAmount: 175.47, currency: 'SAR', phoneRaw: '500000001', phoneCountryCode: '+966' });
  });
  it('detects non-COD and missing id', () => {
    expect(readCodOrder(orderCreatedBody({ payment_method: 'credit_card' }).data)!.isCod).toBe(false);
    expect(readCodOrder({})).toBeNull();
  });
  it('builds stable idempotency keys', () => {
    const b = orderCreatedBody();
    expect(sallaIdempotencyKey(b, 'h')).toBe(sallaIdempotencyKey(JSON.parse(JSON.stringify(b)), 'h'));
    expect(sallaIdempotencyKey({ event: 'x' }, 'abc')).toBe('salla:raw:abc');
  });
});
