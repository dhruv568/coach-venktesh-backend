ALTER TABLE "PaymentOrder" ADD COLUMN "expiresAt" TIMESTAMPTZ(6);

-- Grant runtime DML on PaymentRefund so Razorpay refund webhooks and class cancellations execute under coach_api.
GRANT SELECT, INSERT, UPDATE ON "PaymentRefund" TO coach_api;
