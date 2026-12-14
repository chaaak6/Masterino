ALTER TABLE "tasks"
  ADD COLUMN IF NOT EXISTS "run_start_lease_id" text,
  ADD COLUMN IF NOT EXISTS "run_start_lease_expires_at" timestamptz;
