# Local sandbox payment API
Payments default to disabled. Production mode rejects all provider execution. Local mock mode can create a simulated booking order but cannot verify a capture. Automated settlement tests inject a provider in the test process only.

All paths below use /api/v1. Orders use existing Bearer sessions:
- POST /payments/orders accepts bookingId (UUID) and idempotencyKey (8–128 alphanumeric, underscore or hyphen). Use the same key on retry. Price comes from the unpaid reservation snapshot. INR only.
- GET /payments/orders returns the latest 50 orders belonging to the current user.
- GET /payments/orders/:id returns the owner's order.
- POST /payments/orders/:id/verify accepts paymentId and signature. The server reconstructs the checkout signature with its stored provider order ID and fetches the payment before applying a capture.
- POST /payments/webhooks/razorpay uses the raw body, x-razorpay-signature and x-razorpay-event-id. Supported events are payment.captured and payment.failed. Failed attempts do not confirm reservations.

For an authorized operator with existing test credentials: use a separate disposable local database, an unpaid fictional reservation, NODE_ENV=development, loopback binding, PAYMENT_PROVIDER=razorpay-test and PAYMENTS_ENABLED=true. Inject RAZORPAY_KEY_ID (test prefix), RAZORPAY_KEY_SECRET and a separate RAZORPAY_WEBHOOK_SECRET through backend secret storage. Never send secrets in chat or place them in mobile code. Using an authorized test-mode checkout harness, complete an order with provider test instruments and submit its returned payment ID and signature to verify. Confirm the reservation and transaction in the local database. Restore PAYMENTS_ENABLED=false afterward. No public webhook delivery is configured. Do not tunnel the backend to test callbacks.

An ambiguous provider-order creation leaves a durable internal receipt for manual reconciliation. A verified late capture is recorded for reconciliation without confirming the slot. Digital checkout is unavailable. Refund records are reserved for a future authorized workflow, with no runtime refund write grant or refund API. No live gateway call was tested.
