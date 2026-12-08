import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { gatewayStep } from '../api/commerce.js';
import type { Cart } from '../api/types.js';
import { type Call, line, mockApi, order, renderApp } from '../test/utils.js';
import { browser } from './CheckoutPage.js';

const TOKEN = 'cart-token-abcdefghijkl';
const CHALLENGE = '0190d5c4-6b1a-7c3e-9f00-000000000001';

const cart: Cart = {
  cartToken: TOKEN,
  status: 'open',
  expiresAt: '2026-12-07T00:00:00Z',
  memberPriced: false,
  lines: [
    {
      skuId: 'sku-M',
      skuCode: 'ENZ-M-TEE-014-BLK-M',
      styleColourId: 'sc-blk',
      qty: 1,
      unitPrice: '1499.00',
      mrp: '1799.00',
      taxRatePct: '5',
      lineTotal: '1499.00',
      available: 4,
      inStock: true,
    },
  ],
  itemsTotal: '1499.00',
  shippingCharge: '0.00',
  total: '1499.00',
  currency: 'INR',
};

const pending = order([line({ status: 'pending_payment' })], {
  status: 'pending_payment',
  paymentStatus: 'pending',
});

function routes(checkoutParams: Record<string, unknown>, methods = ['upi', 'card', 'netbanking', 'wallet']) {
  return {
    [`GET /cart/${TOKEN}`]: cart,
    'GET /payment-methods': { gateway: 'fake', methods, cashOnDelivery: false },
    'POST /auth/otp/request': { challengeId: CHALLENGE, expiresAt: '2026-12-04T10:10:00Z' },
    'POST /checkout': {
      order: pending,
      payment: {
        gateway: 'fake',
        gatewayOrderRef: 'fake_order_1',
        amount: '1499.00',
        method: 'upi',
        checkoutParams,
      },
      customer: { created: true, guest: true },
      customerToken: 'new-customer-token',
      expiresIn: 43200,
    },
    'POST /me/orders/ENZ-00000001/payment/verify': (c: Call) => {
      expect(c.headers.Authorization).toBe('Bearer new-customer-token');
      return order([line({ status: 'confirmed' })]);
    },
  };
}

async function fillCheckout() {
  await userEvent.type(await screen.findByLabelText('Mobile number'), '9876543210');
  await userEvent.click(screen.getByRole('button', { name: 'Send code' }));
  await userEvent.type(await screen.findByLabelText('Verification code'), '123456');
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await userEvent.type(screen.getByLabelText('First name'), 'Asha');
  await userEvent.click(screen.getByLabelText('Send me new drops and offers on WhatsApp'));
  await userEvent.type(screen.getByLabelText('Full name'), 'Asha Rao');
  await userEvent.type(screen.getByLabelText('Address line 1'), '12 MG Road');
  await userEvent.type(screen.getByLabelText('City'), 'Bengaluru');
  await userEvent.type(screen.getByLabelText('Pin code'), '560001');
  await userEvent.selectOptions(screen.getByLabelText('State'), '29');
  await userEvent.click(await screen.findByLabelText('UPI'));
  await userEvent.click(screen.getByLabelText(/I agree to the terms/));
}

describe('checkout (W8, AC-39 UI)', () => {
  it('offers prepaid methods only: there is no cash-on-delivery option, even if the API listed one', async () => {
    localStorage.setItem('enzi.cartToken', TOKEN);
    const api = mockApi(routes({}, ['upi', 'card', 'cod', 'netbanking', 'wallet']));
    renderApp('/checkout', api.fetch);

    const group = await screen.findByRole('radiogroup', { name: 'Payment method' });
    const options = await screen.findAllByRole('radio');
    expect(group).toBeTruthy();
    expect(options.map((o) => (o as HTMLInputElement).value)).toEqual([
      'upi',
      'card',
      'netbanking',
      'wallet',
    ]);
    expect(screen.queryByText(/cash on delivery|\bcod\b/i)).toBeNull();
  });

  it('guest phone + OTP, address and payment place the order, then confirm it through the verify call', async () => {
    localStorage.setItem('enzi.cartToken', TOKEN);
    const api = mockApi(routes({ gateway: 'fake', orderRef: 'fake_order_1', amount: '1499.00' }));
    renderApp('/checkout', api.fetch);

    await fillCheckout();
    expect(api.calls.find((c) => c.path === '/auth/otp/request')?.body).toEqual({
      phone: '9876543210',
      purpose: 'guest_checkout',
    });
    await userEvent.click(screen.getByRole('button', { name: 'Place order and pay' }));

    expect(await screen.findByText('Your order is confirmed')).toBeTruthy();
    const checkout = api.calls.find((c) => c.path === '/checkout')!;
    expect(checkout.headers.Authorization).toBeUndefined();
    expect(checkout.body).toEqual({
      cartToken: TOKEN,
      shipTo: {
        name: 'Asha Rao',
        line1: '12 MG Road',
        city: 'Bengaluru',
        stateCode: '29',
        postalCode: '560001',
      },
      paymentMethod: 'upi',
      guest: {
        phone: '9876543210',
        challengeId: CHALLENGE,
        code: '123456',
        firstName: 'Asha',
        consents: [
          { channel: 'whatsapp', purpose: 'marketing', granted: true },
          { channel: 'email', purpose: 'marketing', granted: false },
        ],
      },
    });
    // The customer token from checkout signs the customer in; the cart is finished.
    expect(localStorage.getItem('enzi.cartToken')).toBeNull();
    // The token stays in memory (the payment verify call carries it); nothing is written to web storage.
    expect(localStorage.getItem('enzi.customerToken')).toBeNull();
    expect(api.calls.some((c) => c.path === '/me/orders/ENZ-00000001/payment/verify')).toBe(true);
  });

  it("sends the customer to the gateway's hosted checkout when the gateway returns a redirect", async () => {
    localStorage.setItem('enzi.cartToken', TOKEN);
    const assign = vi.spyOn(browser, 'assign').mockImplementation(() => undefined);
    const api = mockApi(routes({ redirectUrl: 'https://pay.example.test/checkout/fake_order_1' }));
    renderApp('/checkout', api.fetch);

    await fillCheckout();
    await userEvent.click(screen.getByRole('button', { name: 'Place order and pay' }));

    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://pay.example.test/checkout/fake_order_1'),
    );
    expect(api.calls.some((c) => c.path.endsWith('/payment/verify'))).toBe(false);
  });

  it('asks for a new code when the API rejects the OTP at checkout', async () => {
    localStorage.setItem('enzi.cartToken', TOKEN);
    const api = mockApi({
      ...routes({}),
      'POST /checkout': new Response(
        JSON.stringify({
          type: 'about:blank',
          title: 'The verification code is wrong, expired or already used',
          status: 422,
          code: 'CRM_OTP_INVALID',
        }),
        { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    });
    renderApp('/checkout', api.fetch);
    await fillCheckout();
    await userEvent.click(screen.getByRole('button', { name: 'Place order and pay' }));
    expect(await screen.findByText(/verification code is wrong/)).toBeTruthy();
    expect(screen.getByLabelText('Mobile number')).toBeTruthy();
  });
});

describe('gatewayStep', () => {
  it('redirects for a hosted-checkout URL, confirms a captured payment, otherwise waits for verify', () => {
    expect(gatewayStep({ redirectUrl: 'https://pay.example.test/x' })).toEqual({
      kind: 'redirect',
      url: 'https://pay.example.test/x',
    });
    expect(gatewayStep({ redirectUrl: 'javascript:alert(1)' })).toEqual({ kind: 'pending' });
    expect(gatewayStep({ status: 'captured' })).toEqual({ kind: 'confirmed' });
    expect(gatewayStep({ gateway: 'fake', orderRef: 'r' }, 'pending')).toEqual({ kind: 'pending' });
  });
});
