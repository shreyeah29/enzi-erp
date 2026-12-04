import { describe, expect, it } from 'vitest';
import { StateMachine } from './state-machine.js';

// PO lifecycle excerpt from spec §5.7.1
type PoStatus = 'draft' | 'pending_approval' | 'approved' | 'cancelled';
type PoAction = 'submit' | 'approve' | 'reject' | 'cancel';
const po = new StateMachine<PoStatus, PoAction>('purchase_order', {
  submit: { from: ['draft'], to: 'pending_approval' },
  approve: { from: ['pending_approval'], to: 'approved' },
  reject: { from: ['pending_approval'], to: 'draft' },
  cancel: { from: ['draft', 'approved'], to: 'cancelled' },
});

describe('StateMachine', () => {
  it('allows declared transitions', () => {
    expect(po.transition('draft', 'submit')).toEqual({ ok: true, value: 'pending_approval' });
  });

  it('rejects undeclared transitions with a stable code', () => {
    const r = po.transition('draft', 'approve');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('lists allowed actions for the UI', () => {
    expect(po.allowedActions('draft').sort()).toEqual(['cancel', 'submit']);
    expect(po.allowedActions('cancelled')).toEqual([]);
  });
});
