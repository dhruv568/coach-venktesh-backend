CREATE TABLE "system_metadata" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "key" VARCHAR(100) NOT NULL,
    "value" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "system_metadata_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "system_metadata_key_key" ON "system_metadata"("key");
