-- AlterTable
ALTER TABLE "enrollments" ADD COLUMN     "expires_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "PaymentOrder" ADD COLUMN     "billingProductId" UUID,
ADD COLUMN     "cancelledAt" TIMESTAMPTZ(6),
ADD COLUMN     "titleSnapshot" VARCHAR(200),
ADD COLUMN     "validityDaysSnapshot" INTEGER;

-- CreateTable
CREATE TABLE "BillingProduct" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(30) NOT NULL,
    "productId" VARCHAR(200) NOT NULL,
    "courseId" UUID,
    "liveSessionId" UUID,
    "amountMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "BillingProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SeatReservation" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'RESERVED',

    CONSTRAINT "SeatReservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseReceipt" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "number" VARCHAR(60) NOT NULL,
    "issuedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "title" VARCHAR(200) NOT NULL,
    "customerLabel" VARCHAR(100) NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "paymentReference" VARCHAR(200) NOT NULL,
    "taxInformation" VARCHAR(500),

    CONSTRAINT "PurchaseReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BillingProduct_provider_productId_key" ON "BillingProduct"("provider", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "SeatReservation_orderId_key" ON "SeatReservation"("orderId");

-- CreateIndex
CREATE INDEX "SeatReservation_sessionId_status_expiresAt_idx" ON "SeatReservation"("sessionId", "status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseReceipt_orderId_key" ON "PurchaseReceipt"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseReceipt_number_key" ON "PurchaseReceipt"("number");

-- AddForeignKey
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_billingProductId_fkey" FOREIGN KEY ("billingProductId") REFERENCES "BillingProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingProduct" ADD CONSTRAINT "BillingProduct_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingProduct" ADD CONSTRAINT "BillingProduct_liveSessionId_fkey" FOREIGN KEY ("liveSessionId") REFERENCES "live_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeatReservation" ADD CONSTRAINT "SeatReservation_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SeatReservation" ADD CONSTRAINT "SeatReservation_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "live_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseReceipt" ADD CONSTRAINT "PurchaseReceipt_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BillingProduct" ADD CONSTRAINT billing_product_target CHECK (("courseId" IS NOT NULL)::int + ("liveSessionId" IS NOT NULL)::int = 1), ADD CONSTRAINT billing_product_price CHECK ("amountMinor" > 0 AND currency ~ '^[A-Z]{3}$'), ADD CONSTRAINT billing_product_provider CHECK (provider IN ('apple', 'google-play'));
ALTER TABLE "SeatReservation" ADD CONSTRAINT reservation_status CHECK (status IN ('RESERVED', 'CONFIRMED', 'CANCELLED', 'EXPIRED'));
GRANT SELECT, INSERT, UPDATE ON "BillingProduct", "SeatReservation", "PurchaseReceipt" TO coach_api;

-- All seat writers (including older code paths) use the same session lock.
CREATE FUNCTION enforce_live_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE occupied integer; held integer; limit_count integer; target uuid;
BEGIN
  IF TG_TABLE_NAME = 'live_sessions' THEN target := NEW.id; ELSE target := NEW.session_id; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('live_session_register_' || target::text));
  SELECT capacity INTO limit_count FROM live_sessions WHERE id = target;
  IF TG_TABLE_NAME = 'live_sessions' THEN limit_count := NEW.capacity; END IF;
  SELECT count(*) INTO occupied FROM live_session_registrations WHERE session_id = target AND status = 'REGISTERED';
  SELECT count(*) INTO held FROM "SeatReservation" WHERE "sessionId" = target AND status = 'RESERVED' AND "expiresAt" > clock_timestamp();
  IF TG_TABLE_NAME = 'live_session_registrations' AND NEW.status = 'REGISTERED' THEN
    IF TG_OP = 'INSERT' OR OLD.status <> 'REGISTERED' THEN
      -- The purchase transaction changes its hold to CONFIRMED before inserting a registration.
      occupied := occupied + 1;
    END IF;
  END IF;
  IF occupied + held > limit_count THEN RAISE EXCEPTION 'Live class capacity exceeded' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commerce_registration_capacity BEFORE INSERT OR UPDATE ON live_session_registrations FOR EACH ROW EXECUTE FUNCTION enforce_live_capacity();
CREATE TRIGGER commerce_session_capacity BEFORE UPDATE OF capacity ON live_sessions FOR EACH ROW EXECUTE FUNCTION enforce_live_capacity();

ALTER TABLE enrollments ADD COLUMN purchase_order_id UUID REFERENCES "PaymentOrder"(id);

ALTER TABLE "BillingProduct" ADD COLUMN "purchaseKind" VARCHAR(20) NOT NULL DEFAULT 'NON_CONSUMABLE', ADD CONSTRAINT billing_product_kind CHECK ("purchaseKind" IN ('NON_CONSUMABLE', 'CONSUMABLE'));
