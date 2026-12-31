-- Non-destructive migration for PYQ Analyzer caching
-- Project: tzfqejwymvqzevuwzxrk
-- Safety: Does NOT drop, truncate, or alter any existing tables or cached PDFs.
-- Writes are performed server-side via SUPABASE_SERVICE_ROLE_KEY in api/analyse-pyq.js.

-- 1. Official Syllabus / Chapter Order Cache
-- Keyed by normalized board + class_level + subject (1 silent AI call when missing, cached permanently)
CREATE TABLE IF NOT EXISTS public.pyq_syllabi (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board text NOT NULL,
  class_level text NOT NULL,
  subject text NOT NULL,
  syllabus_key text GENERATED ALWAYS AS (
    lower(trim(board)) || '::' || lower(trim(class_level)) || '::' || lower(trim(subject))
  ) STORED,
  chapters jsonb NOT NULL DEFAULT '[]'::jsonb,
  source text NOT NULL DEFAULT 'ai_generated',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pyq_syllabi_key_unique UNIQUE (syllabus_key)
);

CREATE INDEX IF NOT EXISTS idx_pyq_syllabi_lookup
  ON public.pyq_syllabi (board, class_level, subject);

ALTER TABLE public.pyq_syllabi ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'pyq_syllabi'
      AND policyname = 'pyq_syllabi_public_read'
  ) THEN
    CREATE POLICY "pyq_syllabi_public_read"
      ON public.pyq_syllabi
      FOR SELECT
      TO anon, authenticated
      USING (true);
  END IF;
END $$;

-- 2. Generated Chapter-Wise Analysis Cache
-- Stores detailed Tab 1 analysis JSON per board/class/subject/chapter (plus an 'Unclassified' bucket row)
CREATE TABLE IF NOT EXISTS public.pyq_chapter_analyses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board text NOT NULL,
  class_level text NOT NULL,
  subject text NOT NULL,
  chapter_key text NOT NULL,
  chapter_title text NOT NULL,
  unit_order integer NOT NULL DEFAULT 999,
  papers_signature text NOT NULL DEFAULT 'default',
  analysis_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  question_count integer NOT NULL DEFAULT 0,
  total_marks numeric NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pyq_chapter_analyses_unique UNIQUE (
    board, class_level, subject, chapter_key, papers_signature
  )
);

CREATE INDEX IF NOT EXISTS idx_pyq_chapter_analyses_subject
  ON public.pyq_chapter_analyses (board, class_level, subject, unit_order);

CREATE INDEX IF NOT EXISTS idx_pyq_chapter_analyses_sig
  ON public.pyq_chapter_analyses (papers_signature);

ALTER TABLE public.pyq_chapter_analyses ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'pyq_chapter_analyses'
      AND policyname = 'pyq_chapter_analyses_public_read'
  ) THEN
    CREATE POLICY "pyq_chapter_analyses_public_read"
      ON public.pyq_chapter_analyses
      FOR SELECT
      TO anon, authenticated
      USING (true);
  END IF;
END $$;
