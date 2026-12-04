# ENZI Commerce storefront (`@enzi/storefront`)

The customer-facing online store (spec §4.12, §6.8 W8, §12.2 "ENZI Commerce", §12.3 UI-28 to UI-30). It uses only
the Commerce API at `/api/v1/commerce/*`.

```sh
pnpm dev:storefront     # http://localhost:5176, proxies /api to API_ORIGIN (default http://localhost:3000)
pnpm build:storefront
pnpm --filter @enzi/storefront test
```

## Deviation from OD-05: Vite SPA, not Next.js

OD-05's default is "ENZI Commerce API + ENZI-built **Next.js** storefront; no marketplaces". This app is built with
the stack the repo already uses (React, Vite and TanStack Router) and plain CSS, without Next.js. Disk space on the
build machine was too tight for Next.js and its native toolchain.

- **Impact.** The store renders on the client, so it has no server-side rendering. Product and category pages are not
  pre-rendered for search engines or link previews.
- **Follow-up.** Add SEO-ready server rendering, either by moving to Next.js as OD-05 says or with TanStack Start or
  Vite SSR. The pages, the API layer (`src/api`) and the CSS can move as they are, because only the routing shell
  changes.

## Screens and routes

| Route                      | Screen                                                                                          | API                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `/`                        | Home: hero, categories, latest arrivals                                                         | `GET /catalogue/styles`                                                               |
| `/shop/$category`          | Category listing (`all`, `men`, `women` or a PIM category code)                                 | `GET /catalogue/styles`                                                               |
| `/p/$code`                 | UI-28 Product: colour and size, member price, Comfort Tech, **sold out at 0** (AC-34)           | `GET /catalogue/styles/{code}`                                                        |
| `/cart`                    | Bag                                                                                             | `POST /cart`, `GET /cart/{token}`, `POST /cart/{token}/lines`                         |
| `/checkout`                | UI-29 Checkout: guest phone + OTP, address, prepaid payment, terms                              | `POST /auth/otp/request` (`guest_checkout`), `GET /payment-methods`, `POST /checkout` |
| `/order/$orderNo`          | Order confirmation; confirms the payment with the verify call                                   | `POST /me/orders/{no}/payment/verify`                                                 |
| `/account`                 | Sign in (phone + OTP), orders, membership and points, communication preferences                 | `/auth/otp/*`, `GET /me`, `GET /me/orders`, `/membership/otp`, `/membership/enrol`    |
| `/account/orders/$orderNo` | UI-30 My order: line status, **cancel or change size until packed** (AC-36), shipments, refunds | `GET /me/orders/{no}`, `POST …/lines/{id}/cancel`, `POST …/lines/{id}/change-size`    |

## Behaviour notes

- **Prepaid only (AC-39).** The checkout shows only UPI, card, net banking and wallet. It filters out any other method
  the API might list, so a cash-on-delivery option can never appear.
- **Payment gateway (OD-22 open).** `checkout` returns the gateway's `checkoutParams`.
  - If they carry a hosted-checkout URL (`redirectUrl`, `checkoutUrl` or `paymentUrl`), the customer is sent there.
  - Otherwise the customer goes to the order page. That page asks the API to verify the payment, and a "Check payment
    status" button lets the customer ask again.
  - The local fake gateway returns no URL. Its payments are completed by tests or the webhook, so in development an
    order stays at "Waiting for payment confirmation" until a `payment.captured` webhook arrives.
- **Customer session.** The customer token from `/auth/otp/verify` or `/checkout` is kept in `localStorage` until it
  expires. A token the API rejects (`OMS_SESSION_INVALID`) signs the customer out.
- **Cart.** The cart token is kept in `localStorage`. A cart that has expired or been checked out is forgotten.
- **Size change.** The sizes offered are the other sizes of the same style colour at the same price, which is the
  API's rule. The style code comes from the SKU code (`<style>-<colour>-<size>`).
- **Consents per channel.** The account page has a toggle for each channel (WhatsApp, email, SMS) and purpose (order
  updates, offers).
  - [ASM] §8.2 lists `/me/consents`, but the API does not serve it yet. Changes are saved through
    `POST /auth/otp/verify` with `consents`, after a code sent to the customer's phone. CRM records consents for an
    existing customer on that call.
  - Switch to `/me/consents` once it exists.
- **Not yet built.** Online returns and exchanges, store credit and `/me/points` are not built yet. The RTN commerce
  routes were being built in parallel, and `/me/points` is not served. The points summary comes from `GET /me`.
- **Images.** The Commerce API does not serve product images yet, so the store shows a tile in the colourway's tone
  instead.
