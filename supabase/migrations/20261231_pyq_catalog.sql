-- Non-destructive migration for Tier 1 PYQ Catalog
-- Project: tzfqejwymvqzevuwzxrk
-- Safety: Does NOT drop, truncate, or alter any existing tables or cached PDFs.
-- Writes are performed strictly server-side using SUPABASE_SERVICE_ROLE_KEY.

CREATE TABLE IF NOT EXISTS public.pyq_catalog (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exam text NOT NULL CHECK (exam IN ('cbse_12', 'jee_main')),
  subject text NOT NULL,
  year integer NOT NULL,
  shift_or_set text NOT NULL DEFAULT '',
  source_url text,
  storage_path text,
  status text NOT NULL DEFAULT 'seeded' CHECK (status IN ('seeded', 'verified', 'manual_needed', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pyq_catalog_unique_entry UNIQUE (exam, subject, year, shift_or_set)
);

CREATE INDEX IF NOT EXISTS idx_pyq_catalog_lookup
  ON public.pyq_catalog (exam, subject, year);

CREATE INDEX IF NOT EXISTS idx_pyq_catalog_status
  ON public.pyq_catalog (status);

ALTER TABLE public.pyq_catalog ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'pyq_catalog'
      AND policyname = 'pyq_catalog_public_read'
  ) THEN
    CREATE POLICY "pyq_catalog_public_read"
      ON public.pyq_catalog
      FOR SELECT
      TO anon, authenticated
      USING (true);
  END IF;
END $$;
