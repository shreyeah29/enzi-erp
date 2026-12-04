import { err, ok, type Result } from './result.js';

/**
 * Declarative document lifecycle (spec §5.x state diagrams). Status changes only go through `transition`,
 * never by writing `status` directly (spec §5.1 "Document tables").
 */
export type Transitions<S extends string, A extends string> = Record<A, { from: readonly S[]; to: S }>;

export class StateMachine<S extends string, A extends string> {
  constructor(
    readonly name: string,
    private readonly transitions: Transitions<S, A>,
  ) {}

  can(current: S, action: A): boolean {
    return this.transitions[action].from.includes(current);
  }

  transition(current: S, action: A): Result<S> {
    const t = this.transitions[action];
    if (!t.from.includes(current)) {
      return err(
        'INVALID_STATE_TRANSITION',
        `${this.name}: action "${action}" is not allowed from status "${current}"`,
        { current, action, allowedFrom: [...t.from] },
      );
    }
    return ok(t.to);
  }

  /** Actions allowed from a status; the UI shows only these (spec §12.1 principle 4). */
  allowedActions(current: S): A[] {
    return (Object.keys(this.transitions) as A[]).filter((a) => this.can(current, a));
  }
}
