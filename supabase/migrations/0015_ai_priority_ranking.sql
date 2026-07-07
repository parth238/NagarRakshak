-- Migration 0015: development_plan_items, scoring_config, extend priority_scores
-- Supports the AI Priority Ranking prompt (compute-priority v2 + generate-explanation v2).
--
-- Three additions:
--   1. development_plan_items — the constituency's existing local development plan.
--      Required by the alignment_with_development_plan scoring dimension.
--   2. scoring_config — admin-adjustable weight overrides (WeightSettingsPage).
--      Passed into generate-explanation as admin_weight_overrides_json_or_null.
--   3. New columns on priority_scores — stores the structured output of
--      generate-explanation's full AI Priority Ranking prompt call:
--      is_recurring_hotspot, channel_mix, comparative_metrics,
--      competing_proposal_comparison, recommended_action, risk_flags,
--      citizen_voice_summary. These are LLM-produced; the total_score column
--      remains 100% compute-priority's deterministic output (never touched by LLM).
--
-- Rollback: DROP TABLE IF EXISTS scoring_config, development_plan_items CASCADE;
--           ALTER TABLE priority_scores DROP COLUMN IF EXISTS is_recurring_hotspot,
--             channel_mix, comparative_metrics, competing_proposal_comparison,
--             recommended_action, risk_flags, citizen_voice_summary;

-- ─── 1. development_plan_items ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS development_plan_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  geographic_unit_id UUID REFERENCES geographic_units(id),
  plan_item_id TEXT UNIQUE NOT NULL,  -- human-readable ref, e.g. 'DP-2031-14'
  title TEXT NOT NULL,
  sector TEXT NOT NULL CHECK (sector IN (
    'education', 'health', 'roads', 'water', 'sanitation',
    'electricity', 'skill_development', 'public_safety', 'other'
  )),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN (
    'proposed', 'approved', 'in_progress', 'completed', 'deferred', 'cancelled'
  )),
  estimated_cost_band TEXT,   -- e.g. 'under_10L', '10L_50L', '50L_1Cr', 'over_1Cr'
  overlaps_geography BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dev_plan_geo ON development_plan_items (geographic_unit_id);
CREATE INDEX IF NOT EXISTS idx_dev_plan_sector ON development_plan_items (sector);

-- RLS: readable by all authenticated staff roles; insert/update by administrator only.
ALTER TABLE development_plan_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Dev plan items readable by staff" ON development_plan_items
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM users u WHERE u.id = auth.uid()
      AND u.role_v2 IN ('mp_staff', 'mp', 'analyst', 'administrator', 'district_authority_liaison'))
  );

CREATE POLICY "Dev plan items managed by administrator" ON development_plan_items
  FOR ALL USING (
    EXISTS (SELECT 1 FROM users u WHERE u.id = auth.uid() AND u.role_v2 = 'administrator')
  );

-- ─── 2. scoring_config ───────────────────────────────────────────────────────
-- Stores administrator-customizable weight overrides. Only one active row is
-- expected (the singleton pattern from WeightSettingsPage). generate-explanation
-- reads this and passes it as admin_weight_overrides_json_or_null.

CREATE TABLE IF NOT EXISTS scoring_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  weight_overrides JSONB NOT NULL DEFAULT '{}'::JSONB,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE scoring_config ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Scoring config readable by staff" ON scoring_config
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM users u WHERE u.id = auth.uid()
      AND u.role_v2 IN ('mp_staff', 'mp', 'analyst', 'administrator'))
  );

CREATE POLICY "Scoring config managed by administrator" ON scoring_config
  FOR ALL USING (
    EXISTS (SELECT 1 FROM users u WHERE u.id = auth.uid() AND u.role_v2 = 'administrator')
  );

-- Seed a default empty config row so WeightSettingsPage always finds one.
INSERT INTO scoring_config (weight_overrides) VALUES ('{}') ON CONFLICT DO NOTHING;

-- ─── 3. Extend priority_scores ───────────────────────────────────────────────
-- All new columns are nullable — existing scored proposals remain valid;
-- generate-explanation v2 will populate these on next run.

ALTER TABLE priority_scores
  ADD COLUMN IF NOT EXISTS is_recurring_hotspot BOOLEAN,
  ADD COLUMN IF NOT EXISTS channel_mix JSONB,             -- ["public_meeting", "app_text", ...]
  ADD COLUMN IF NOT EXISTS comparative_metrics JSONB,     -- {demand_per_capita, gap_ratio, ...}
  ADD COLUMN IF NOT EXISTS competing_proposal_comparison JSONB,  -- [{competing_proposal_id, ...}]
  ADD COLUMN IF NOT EXISTS recommended_action TEXT,       -- one clear next step for mp_staff
  ADD COLUMN IF NOT EXISTS risk_flags JSONB,              -- ["stale data", ...]
  ADD COLUMN IF NOT EXISTS citizen_voice_summary TEXT,    -- 2-3 sentence neutral synthesis
  ADD COLUMN IF NOT EXISTS ai_error TEXT;                 -- stores Gemini timeouts, API key missing errors, etc.

-- ─── 4. Seed demo development_plan_items ─────────────────────────────────────
-- 3 demo items for the existing LGD-coded demo constituency so the
-- alignment_with_development_plan dimension is testable immediately.
-- Uses a sub-select to find the demo geography (safe if it doesn't exist yet —
-- nothing inserted, no error raised).

INSERT INTO development_plan_items
  (geographic_unit_id, plan_item_id, title, sector, status, estimated_cost_band, overlaps_geography, notes)
SELECT
  gu.id,
  'DP-2031-14',
  'Government Middle School Renovation — Banjara Hills Zone',
  'education',
  'approved',
  '10L_50L',
  TRUE,
  'Approved under constituency development fund. Structural work pending contractor assignment.'
FROM geographic_units gu LIMIT 1
ON CONFLICT (plan_item_id) DO NOTHING;

INSERT INTO development_plan_items
  (geographic_unit_id, plan_item_id, title, sector, status, estimated_cost_band, overlaps_geography, notes)
SELECT
  gu.id,
  'DP-2031-22',
  'Ward 12 Road Widening — Old Borabanda Road',
  'roads',
  'proposed',
  '50L_1Cr',
  TRUE,
  'Under land acquisition review. Expected completion FY 2026-27.'
FROM geographic_units gu LIMIT 1
ON CONFLICT (plan_item_id) DO NOTHING;

INSERT INTO development_plan_items
  (geographic_unit_id, plan_item_id, title, sector, status, estimated_cost_band, overlaps_geography, notes)
SELECT
  gu.id,
  'DP-2031-31',
  'Vocational Training Centre — Musheerabad',
  'skill_development',
  'proposed',
  '50L_1Cr',
  TRUE,
  'NSDC-aligned proposal. Awaiting state skill-development scheme eligibility confirmation.'
FROM geographic_units gu LIMIT 1
ON CONFLICT (plan_item_id) DO NOTHING;

-- Validation: SELECT count(*) FROM development_plan_items; -- should be >= 3
-- SELECT id, is_recurring_hotspot, recommended_action FROM priority_scores LIMIT 5; -- new columns present
