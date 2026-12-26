-- Migration: Add idempotent claim tracking columns and unique index to pagos
ALTER TABLE pagos ADD COLUMN claim_id TEXT;
ALTER TABLE pagos ADD COLUMN match_method TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pagos_claim_id ON pagos(claim_id)
WHERE claim_id IS NOT NULL;
