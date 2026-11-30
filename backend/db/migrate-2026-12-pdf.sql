-- Illuminate PTO: keep the signed PDF for each request.  Safe to run more than once.
-- Run with:  node db/invoke-migration.js --file migrate-2026-12-pdf
-- pdf_key is the file's key in the private PDF bucket (env PDF_BUCKET).
ALTER TABLE pto_requests ADD COLUMN IF NOT EXISTS pdf_key TEXT;
