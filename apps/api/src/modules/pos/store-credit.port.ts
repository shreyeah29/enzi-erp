import { Injectable } from '@nestjs/common';
import { AppError } from '../../platform/errors/app-error.js';

export interface StoreCreditSource {
  type: string;
  id: string;
}

/**
 * Store credit as a POS tender (spec §6.7, §10.6). RTN owns the store-credit account (`rtn.store_credit_entry`) and
 * will provide the real implementation by binding its service to `STORE_CREDIT_PORT`. All calls run inside the POS
 * completion transaction, so a debit rolls back with the sale.
 */
export interface StoreCreditPort {
  /** Whether store credit can be used at all (false until RTN is installed). */
  readonly available: boolean;
  /** The customer's spendable balance (INR, 2 dp). */
  balance(customerId: string): Promise<string>;
  /** Debit the balance for a sale; idempotent per source. Returns the store-credit entry id. */
  redeem(customerId: string, amount: string, source: StoreCreditSource): Promise<{ entryId: string }>;
  /** Put a debit back (void of the sale within the session). */
  reverse(entryId: string, source: StoreCreditSource): Promise<void>;
}

export const STORE_CREDIT_PORT = Symbol('STORE_CREDIT_PORT');

/** Placeholder until RTN exists: no balance, and any attempt to use store credit is refused. */
@Injectable()
export class NoStoreCredit implements StoreCreditPort {
  readonly available = false;

  balance(): Promise<string> {
    return Promise.resolve('0.00');
  }

  redeem(): Promise<{ entryId: string }> {
    return Promise.reject(
      AppError.rule(
        'POS_STORE_CREDIT_UNAVAILABLE',
        'Store credit cannot be used yet (returns module not installed)',
      ),
    );
  }

  reverse(): Promise<void> {
    return Promise.reject(
      AppError.rule(
        'POS_STORE_CREDIT_UNAVAILABLE',
        'Store credit cannot be used yet (returns module not installed)',
      ),
    );
  }
}
