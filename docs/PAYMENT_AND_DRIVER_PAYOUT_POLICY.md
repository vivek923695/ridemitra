# RideMitra Payment & Driver Payout Policy

**Status:** Operational policy draft aligned to the current application workflow  
**Currency:** INR  
**Last reviewed:** 19 December 2026

## 1. Payment security and collection

1. Only the passenger who owns an accepted booking may initiate its payment.
2. The server calculates the payable amount from the saved booking total. The browser must never be trusted to supply the final amount.
3. Payments are created through the RideMitra server-side `create-order` function and processed through Razorpay.
4. A booking must not be treated as paid based only on a browser success screen. RideMitra verifies the Razorpay signature and fetches the payment from Razorpay; signed webhooks also update transaction status.
5. A captured payment is final for the purpose of preventing a second payment attempt for the same booking. An authorized or open order is treated as pending; the passenger should not retry with a new payment.
6. Payment credentials and Supabase service-role credentials must remain in Edge Function secrets. Never put them in frontend code, logs, GitHub, or customer support messages.
7. Payment transaction rows are read-only to the authenticated owner. Inserts, status changes, refunds, and reconciliation are server-side operations only.

## 2. Driver payout eligibility

A payout is created only when all of the following are true:
- The booking has a captured Razorpay payment.
- The passenger has confirmed trip completion.
- The ride has a valid driver owner.
- There is no existing payout for that booking.

The current payout calculation is:

`Driver net payout = captured payment amount - booking GST amount - platform commission`

The server clamps a negative result to zero. The fare, GST, commission, and payment amounts must be reconciled before transfer. Any change to the commission or tax calculation requires a separately reviewed pricing/tax configuration.

## 3. Dispute hold and payout timing

1. A 24-hour dispute window starts from the passenger's trip-completion confirmation timestamp.
2. During that window the payout remains on hold (`24_hours_hold`).
3. If no dispute is recorded and the eligibility refresh runs, the payout becomes `payable`.
4. If a dispute is raised, the payout moves to `disputed_on_hold` and must not be transferred until an authorized admin resolves it.
5. Once payable, an admin may move it to `processing` and make the bank/UPI transfer manually.
6. The target processing time is 1–3 working days after the payout becomes payable and required bank details/verification are complete. This is a service target, not a guaranteed bank settlement time.
7. Admin must enter the bank/UPI transaction reference before marking a payout `paid`. The reference and paid timestamp form the settlement audit trail.

## 4. Payout state transitions

- `24_hours_hold` → `payable` after the dispute deadline and eligibility refresh.
- `24_hours_hold` or `payable` → `disputed_on_hold` when a dispute is recorded.
- `disputed_on_hold` → `payable` after admin resolution if the deadline has passed; otherwise it returns to `24_hours_hold`.
- `payable` → `processing` by an authorized admin.
- `processing` → `paid` only after a transfer reference is supplied.

Paid payouts must not be silently edited or re-opened. Corrections require a separately recorded adjustment/refund process and admin audit trail.

## 5. Access control and data protection

- `driver_payouts` is not directly accessible to browser roles (`anon` or `authenticated`). Drivers read their own payout summary through the authenticated `driver-earnings` Edge Function; admins use `admin-driver-payouts`.
- `payment_transactions` is selectable only by its owning signed-in user. Browser clients cannot insert, update, or delete payment records.
- Admin actions must validate the caller's current session and membership in `admin_users` on the server.
- Driver payout bank details should be stored separately in a restricted data store; never expose full account numbers, IFSC, UPI identifiers, or KYC documents in payout list APIs.
- Never expose Supabase service-role keys or Razorpay key secrets to the browser.
- Keep an audit record for admin payout status changes, disputes, manual transfers, refunds, and corrections.

## 6. Exceptions, refunds and support

- Failed or abandoned payments must be reconciled against Razorpay before a customer is asked to pay again.
- Refunds must be initiated only after verifying the original captured payment and applicable cancellation/refund terms. A refund confirmation from the browser is not sufficient.
- A payout under dispute must remain on hold until reviewed. Record the reason and resolution note.
- For a payment mismatch, duplicate debit, missing transfer, or incorrect payout, freeze the affected transaction/payout and escalate to an authorized admin for gateway/bank reconciliation.

## 7. Operational controls still required before public launch

The current implementation has manual admin transfers and a 24-hour hold. Before production launch, complete:
- Razorpay live-mode credential and webhook-secret validation.
- End-to-end tests for success, failure, delayed webhook, duplicate webhook, refund, and payment/payout reconciliation.
- A durable webhook event/idempotency log and admin audit log for every payout state transition.
- Race-safe payout updates (conditional status update/transactional RPC) so concurrent admin actions cannot double-process a payout.
- A documented refund/cancellation matrix and a finance-approved GST/commission treatment.
- Driver bank-account verification and secure payout-detail handling before any transfer.
- Admin MFA and least-privilege access.

**Important:** This document describes the current RideMitra workflow and recommended operating controls. It is not legal, tax, or banking advice. Have the final customer-facing terms and tax treatment reviewed by qualified Indian legal and finance professionals before launch.
