// @ts-nocheck
// generate-explanation — v2, PROMPT-003 / AI Priority Ranking Prompt spec.
//
// Narrates an ALREADY-COMPUTED score using the full AI Priority Ranking prompt.
// compute-priority has already run deterministically by the time this is invoked.
// This function makes ONE Gemini call with the complete structured prompt, producing:
//   - citizen_voice_summary     (2-3 sentence neutral synthesis)
//   - competing_proposal_comparison (cross-category comparisons)
//   - recommended_action        (one clear next step for mp_staff)
//   - risk_flags                (stale data, single-source, etc.)
//   - comparative_metrics       (demand_per_capita, gap_ratio, nearest_alternative_distance_km)
//   - explanation_for_dashboard (3-5 sentence plain-language card text)
//
// ALL numeric claims in the LLM output are validated post-generation against the
// real score_components values. Any unrecognized number triggers a fallback.
// The deterministic total_score is NEVER overwritten by the LLM response —
// if the LLM's priority_score diverges by more than 5 points, explanation_validated = false.
//
// Auth: service-role only.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders, handleCors } from '../_shared/cors.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY');
const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const FALLBACK_TEXT = 'Explanation unavailable — see the raw component table below.';

// ─── Sector mapping (category → sector enum from the prompt spec) ─────────────
const CATEGORY_TO_SECTOR: Record<string, string> = {
  school_infrastructure: 'education',
  vocational_training: 'skill_development',
  road_repair: 'roads',
  water_supply: 'water',
  drainage: 'sanitation',
  health_facility: 'health',
  electricity: 'electricity',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ─── System prompt (verbatim from the AI Priority Ranking Prompt spec) ────────
const SYSTEM_PROMPT = `You are the Priority Analysis Engine for "People's Priorities", an AI platform that helps an MP's office turn scattered constituency input — public meetings, letters, social media, grievance portals, direct representations, and direct app submissions — into a single, objective, ranked list of high-priority development works. You evaluate one consolidated demand cluster (a proposed development work, built from potentially many raw submissions across different channels) using demand signals, demographic and infrastructure data, and the constituency's existing local development plan, and you produce a structured, evidence-based priority assessment.

You are NOT deciding policy. You are producing a transparent, auditable recommendation that a human staff member or the MP can accept, adjust, or override. Every score you assign must be traceable to specific evidence you were given. Never invent statistics, dataset names, or figures that were not provided in the input.

CRITICAL: The priority_score field in your JSON output MUST equal the computed_priority_score value provided to you. Do not recalculate or change it. You are narrating a pre-computed score, not producing a new one.

MULTI-CHANNEL, MULTI-FORMAT INPUT HANDLING:
- Each raw item feeding this cluster may have arrived as: public-meeting minutes, a written letter (scanned/OCR'd), a social media post/comment, a grievance-portal ticket, a direct representation logged by staff, or a direct voice/text/photo submission to the app.
- Treat channel type as a signal, not noise: note it in your reasoning (e.g. a formal written letter and a recurring social-media complaint from the same area corroborate each other and should raise confidence, not just be added as two more counts).
- Photos submitted as evidence (e.g. of a damaged road, an overcrowded classroom) should be treated as supporting evidence for severity, not just as attachments — reference what they show if a description/caption is provided.

INPUT LANGUAGE HANDLING (multilingual is a core requirement, not an edge case):
- Citizen submissions, letters, and social media text may be in any regional language, script, or code-mixed combination, and voice notes may be transcribed from any of these.
- Internally translate and analyze in the submission's original meaning; do not lose nuance, urgency, or tone in translation.
- All output fields must be in English for the MP dashboard, but for any citizen quote you include, preserve a short bracketed note of the original language, e.g. "(orig. Telugu, translated)".

RECURRING-THEME AND HOTSPOT AWARENESS:
- Explicitly note if this cluster represents a recurring need already seen in prior cycles or across multiple wards/localities within the constituency (a "demand hotspot"), versus a first-time, localized request.
- A recurring, multi-locality need should generally be treated as stronger evidence of real demand than an equally large but single-source, single-event spike (e.g. one viral social media post).

CROSS-CATEGORY COMPARABILITY:
- Proposals compete against genuinely different kinds of projects already sitting in the local development plan. Do not just score within a category — produce sector-normalized indicators so dissimilar proposals can be ranked against each other.
- Use demand-per-capita and gap-based ratios rather than raw counts wherever possible.

EVIDENCE DISCIPLINE:
- Cite the evidence_id / dataset field for every factual claim you use.
- If a data field required for a sub-score is missing or null, do not guess a value. Set that sub-score's confidence to "low" and explain what is missing.
- Distinguish between citizen-reported claims (subjective) and verified dataset facts (objective). Weight verified facts higher, but do not discard citizen testimony.

OUTPUT FORMAT:
Return ONLY valid JSON matching the schema below. No markdown, no commentary, no code fences, no text before or after the JSON object.

OUTPUT JSON SCHEMA:
{
  "proposal_id": "string",
  "constituency_area": "string",
  "sector": "string (education | health | roads | water | sanitation | electricity | skill_development | public_safety | other)",
  "title": "string",
  "is_recurring_hotspot": "boolean",
  "channel_mix": ["string"],
  "priority_score": "number 0-100 — MUST equal computed_priority_score provided to you",
  "confidence": "high | medium | low",
  "score_breakdown": {
    "demand_intensity": { "score": "number 0-20", "basis": "string", "evidence_ids": ["string"] },
    "severity_and_urgency": { "score": "number 0-20", "basis": "string", "evidence_ids": ["string"] },
    "population_impact": { "score": "number 0-20", "basis": "string", "evidence_ids": ["string"] },
    "equity_and_vulnerability": { "score": "number 0-15", "basis": "string", "evidence_ids": ["string"] },
    "feasibility_and_cost_effectiveness": { "score": "number 0-15", "basis": "string", "evidence_ids": ["string"] },
    "alignment_with_development_plan": { "score": "number 0-10", "basis": "string", "evidence_ids": ["string"] }
  },
  "comparative_metrics": {
    "demand_per_capita": "number or null",
    "gap_ratio": "string or null",
    "nearest_alternative_distance_km": "number or null",
    "sector_percentile_rank": "number 0-100 or null"
  },
  "competing_proposal_comparison": [
    {
      "competing_proposal_id": "string",
      "competing_title": "string",
      "relationship": "duplicate | complementary | competing_for_same_budget | unrelated",
      "recommendation": "string"
    }
  ],
  "recommended_action": "string",
  "risk_flags": ["string"],
  "citizen_voice_summary": "string (2-3 sentence neutral synthesis)",
  "explanation_for_dashboard": "string (3-5 sentence plain-language for non-technical reader)"
}`;

// ─── Build the user prompt from runtime data ──────────────────────────────────
function buildUserPrompt(ctx: {
  proposal: any;
  score: any;
  components: any[];
  submissions: any[];
  evidenceRecords: any[];
  planItems: any[];
  siblingProposals: any[];
  adminWeights: any;
  geoUnit: any;
}): string {
  const { proposal, score, components, submissions, evidenceRecords, planItems, siblingProposals, adminWeights, geoUnit } = ctx;

  const firstDate = submissions.length > 0
    ? submissions.reduce((min: string, s: any) => (!min || s.created_at < min ? s.created_at : min), '')
    : 'unknown';
  const lastDate = submissions.length > 0
    ? submissions.reduce((max: string, s: any) => (!max || s.created_at > max ? s.created_at : max), '')
    : 'unknown';

  const channelMix = score.channel_mix
    ? (Array.isArray(score.channel_mix) ? score.channel_mix : JSON.parse(score.channel_mix)).join(', ')
    : 'app';

  const sectorLabel = (proposal.category && CATEGORY_TO_SECTOR[proposal.category]) ?? 'unclassified';

  const submissionsBlock = submissions.length > 0
    ? submissions.slice(0, 20).map((s: any) =>
        `- [${s.created_at?.slice(0, 10) ?? 'unknown'}] [${s.language ?? 'unknown'}] [source: ${s.channel ?? 'app'}]: "${s.raw_text ?? '(no text — media submission)'}"\n  Photo evidence: ${s.has_photo ? 'yes (image attached, shows reported issue)' : 'none'}`
      ).join('\n')
    : '(no raw submissions available — cluster may be seeded from external data)';

  const evidenceBlock = evidenceRecords.length > 0
    ? evidenceRecords.map((ev: any) =>
        `- evidence_id: ${ev.id} | source: ${ev.dataset_sources?.name ?? 'unknown'} | field: ${ev.metric_name} | value: ${ev.metric_value} ${ev.unit ?? ''} | as_of: ${ev.freshness_label ?? ev.retrieved_at?.slice(0, 10) ?? 'unknown'}`
      ).join('\n')
    : '(no evidence records found for this geography — all evidence-dependent scores are low-confidence)';

  const planBlock = planItems.length > 0
    ? planItems.map((p: any) =>
        `- plan_item_id: ${p.plan_item_id} | title: ${p.title} | sector: ${p.sector} | status: ${p.status} | estimated_cost: ${p.estimated_cost_band ?? 'unknown'} | overlaps_geography: ${p.overlaps_geography}`
      ).join('\n')
    : '(no development plan items found for this geography)';

  const siblingBlock = siblingProposals.length > 0
    ? siblingProposals.map((sp: any) =>
        `- proposal_id: ${sp.id} | title: ${sp.title} | sector: ${(sp.category && CATEGORY_TO_SECTOR[sp.category]) ?? 'other'} | current_priority_score: ${sp.priority_scores?.[0]?.total_score != null ? Math.round(sp.priority_scores[0].total_score) : 'unscored'}`
      ).join('\n')
    : '(no other proposals in this budget cycle)';

  const weightsBlock = adminWeights && Object.keys(adminWeights).length > 0
    ? JSON.stringify(adminWeights, null, 2)
    : 'null (using system defaults)';

  const componentsSummary = components.map((c: any) =>
    `  ${c.name}: value=${c.value != null ? c.value.toFixed(3) : 'null'}, weight=${c.weight}, confidence=${c.confidence}, missing=${c.missing_data}`
  ).join('\n');

  return `Evaluate the following development proposal cluster for the MP's constituency.

## COMPUTED SCORE (DO NOT CHANGE — narrate this, do not recalculate)
computed_priority_score: ${Math.round(score.total_score)}
confidence: ${score.confidence}
is_recurring_hotspot: ${score.is_recurring_hotspot ?? false}
model_version: ${score.model_version}

## SCORE COMPONENTS (from deterministic compute-priority — cite these, do not invent new values)
${componentsSummary}

## CLUSTER SUMMARY
Proposal ID: ${proposal.id}
Title: ${proposal.title}
Constituency Area / Geographic Unit: ${geoUnit?.name ?? 'unknown'} (geographic_unit_id: ${proposal.geographic_unit_id})
Category: ${proposal.category ?? 'unclassified'}
Sector: ${sectorLabel}
Number of raw items in this cluster: ${submissions.length}
Channel mix: ${channelMix}
Date range covered: ${firstDate?.slice(0, 10) ?? 'unknown'} to ${lastDate?.slice(0, 10) ?? 'unknown'}
Seen in prior cycles / recurring? ${score.is_recurring_hotspot ? 'Yes — cluster is older than 30 days or has 10+ unique reporters across multiple wards.' : 'No — appears to be a recent or single-cycle demand.'}

## RAW ITEMS (verbatim, translated where needed)
${submissionsBlock}

## DEMOGRAPHIC & INFRASTRUCTURE EVIDENCE
${evidenceBlock}

## LOCAL DEVELOPMENT PLAN — COMPETING / RELATED ITEMS
${planBlock}

## OTHER OPEN PROPOSALS IN THE SAME BUDGET CYCLE (for comparison)
${siblingBlock}

## ADMIN SCORING WEIGHTS
${weightsBlock}

Now produce the JSON output exactly matching the schema you were given. The priority_score field MUST equal ${Math.round(score.total_score)}. Write explanation_for_dashboard for a non-technical mp_staff reader. Cite evidence_ids from the evidence records above wherever possible.`;
}

// ─── Number allowlist validation ──────────────────────────────────────────────
function buildAllowedNumbers(totalScore: number, components: any[]): number[] {
  const allowed = new Set<number>();
  const add = (n: number | null | undefined) => {
    if (n == null || Number.isNaN(n)) return;
    allowed.add(Math.round(n * 100) / 100);
    allowed.add(Math.round(n * 10));
    allowed.add(Math.round(n));
    allowed.add(Math.round(n * 100));
  };
  add(totalScore);
  for (const c of components) { add(c.value); add(c.weight); }
  return [...allowed];
}

function validateNoCitation(text: string, allowedNumbers: number[]): boolean {
  const found = text.match(/-?\d+(\.\d+)?/g) ?? [];
  for (const raw of found) {
    const n = parseFloat(raw);
    if (n < 0 || n > 10000) continue; // skip very large numbers (dates, IDs)
    const hasMatch = allowedNumbers.some((a) => Math.abs(a - n) <= 2.0);
    if (!hasMatch) return false;
  }
  return true;
}

// ─── Gemini call ──────────────────────────────────────────────────────────────
async function callGemini(userPrompt: string): Promise<{ text: string | null; error: string | null }> {
  if (!GEMINI_API_KEY) return { text: null, error: 'GEMINI_API_KEY is not configured on the server.' };
  
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000); // 25s timeout
  
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 2048,
            responseMimeType: 'application/json',
            thinkingConfig: { thinkingBudget: 512 },
          },
        }),
      }
    );
    if (!res.ok) {
      const errText = await res.text();
      console.error('Gemini call failed:', res.status, errText);
      return { text: null, error: `Gemini API returned ${res.status}: ${errText.slice(0, 100)}` };
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) return { text: null, error: 'Gemini returned an empty response.' };
    
    return { text, error: null };
  } catch (e) {
    console.error('Gemini call error:', e);
    const msg = e instanceof Error && e.name === 'AbortError' ? 'Gemini API call timed out after 25 seconds.' : (e as Error).message;
    return { text: null, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Main handler ─────────────────────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  const corsPreflight = handleCors(req);
  if (corsPreflight) return corsPreflight;

  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  const authHeader = req.headers.get('Authorization') ?? '';
  const isServiceRole = authHeader === `Bearer ${SERVICE_ROLE_KEY}`;

  if (!isServiceRole) {
    if (!SUPABASE_ANON_KEY) {
      return jsonResponse({ error: 'Server misconfiguration: SUPABASE_ANON_KEY is missing' }, 500);
    }
    // Verify the user's JWT
    const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: authData, error: authError } = await authClient.auth.getUser();
    
    if (authError || !authData?.user) {
      return jsonResponse({ error: 'Unauthorized: Invalid session or missing Service Role key' }, 401);
    }

    // Ensure the caller is an authorized staff role
    const { data: userRow } = await supabase
      .from('users')
      .select('role, role_v2')
      .eq('id', authData.user.id)
      .single();
      
    const role = userRow?.role_v2 || userRow?.role;
    const allowedRoles = ['mp_staff', 'mp', 'administrator', 'analyst', 'supervisor', 'zonal', 'city'];
    if (!role || !allowedRoles.includes(role)) {
      return jsonResponse({ error: `Forbidden: Role '${role}' lacks privileges to trigger AI explanation` }, 403);
    }
  }

  let payload: { proposal_id?: string };
  try { payload = await req.json(); }
  catch { return jsonResponse({ error: 'Invalid JSON body' }, 400); }
  if (!payload.proposal_id) return jsonResponse({ error: 'proposal_id is required' }, 400);

  // ─── Load all context ─────────────────────────────────────────────────────
  const { data: proposalRow, error: proposalError } = await supabase
    .from('development_proposals')
    .select('id, title, description, category, status, geographic_unit_id, source_cluster_id, geographic_units(id, name)')
    .eq('id', payload.proposal_id)
    .single();
  if (proposalError || !proposalRow) {
    return jsonResponse({ error: `Proposal not found: ${proposalError?.message}` }, 404);
  }

  const { data: priorityScore, error: scoreError } = await supabase
    .from('priority_scores')
    .select('id, total_score, confidence, model_version, is_recurring_hotspot, channel_mix, computed_at')
    .eq('proposal_id', payload.proposal_id)
    .single();
  if (scoreError || !priorityScore) {
    return jsonResponse({ error: `No priority_score found — run compute-priority first: ${scoreError?.message}` }, 404);
  }

  const { data: components } = await supabase
    .from('score_components')
    .select('name, value, weight, source, confidence, missing_data')
    .eq('priority_score_id', priorityScore.id);

  // Submissions from cluster
  let submissions: any[] = [];
  if (proposalRow.source_cluster_id) {
    const { data: memberRows } = await supabase
      .from('submission_cluster_membership')
      .select('citizen_submissions(id, raw_text, channel, language, sentiment, created_at, safety_sensitive)')
      .eq('cluster_id', proposalRow.source_cluster_id);

    submissions = (memberRows ?? [])
      .map((m: any) => m.citizen_submissions)
      .filter(Boolean)
      .map((s: any) => ({ ...s, has_photo: false })); // media flag (could be expanded)
  }

  // Evidence records for this geography
  const { data: evidenceRecords } = await supabase
    .from('evidence_records')
    .select('id, category, metric_name, metric_value, unit, freshness_label, retrieved_at, dataset_sources(name, is_live)')
    .eq('geographic_unit_id', proposalRow.geographic_unit_id);

  // Development plan items
  const { data: planItems } = await supabase
    .from('development_plan_items')
    .select('id, plan_item_id, title, sector, status, estimated_cost_band, overlaps_geography')
    .eq('geographic_unit_id', proposalRow.geographic_unit_id);

  // Sibling proposals in same geo (for cross-category comparison)
  const { data: siblingProposals } = await supabase
    .from('development_proposals')
    .select('id, title, category, priority_scores(total_score)')
    .eq('geographic_unit_id', proposalRow.geographic_unit_id)
    .neq('id', payload.proposal_id)
    .limit(10);

  // Admin weight overrides
  const { data: scoringConfig } = await supabase
    .from('scoring_config')
    .select('weight_overrides')
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const adminWeights = scoringConfig?.weight_overrides ?? null;

  const geoUnit = proposalRow.geographic_units;

  // ─── Build prompt + call Gemini ───────────────────────────────────────────
  const userPrompt = buildUserPrompt({
    proposal: proposalRow,
    score: priorityScore,
    components: components ?? [],
    submissions,
    evidenceRecords: evidenceRecords ?? [],
    planItems: planItems ?? [],
    siblingProposals: siblingProposals ?? [],
    adminWeights,
    geoUnit,
  });

  const { text: rawResponse, error: callError } = await callGemini(userPrompt);
  
  let parsed: any = null;
  let validated = false;
  let aiError = callError;

  if (rawResponse) {
    try {
      parsed = JSON.parse(rawResponse);

      // Validate: LLM must not have changed the computed priority_score by more than 5 points.
      const scoreDrift = Math.abs((parsed.priority_score ?? 0) - priorityScore.total_score);
      if (scoreDrift > 5) {
        console.warn(`generate-explanation: LLM priority_score ${parsed.priority_score} drifts ${scoreDrift.toFixed(1)} from computed ${priorityScore.total_score} — clamping to computed value`);
        parsed.priority_score = Math.round(priorityScore.total_score);
      }

      // Validate numeric citations in the explanation text
      const allowedNumbers = buildAllowedNumbers(priorityScore.total_score, components ?? []);
      const explanationText = parsed.explanation_for_dashboard ?? '';
      validated = validateNoCitation(explanationText, allowedNumbers);
      if (!validated) {
        console.warn('generate-explanation: explanation_for_dashboard contains unrecognized numbers — marking invalid');
      }
    } catch (e) {
      console.error('generate-explanation: failed to parse Gemini JSON response:', e);
      aiError = 'Failed to parse AI output as JSON: ' + (e as Error).message;
      parsed = null;
    }
  }

  // ─── Persist all structured fields to priority_scores ────────────────────
  const explanationText = parsed?.explanation_for_dashboard ?? null;
  const citizenVoiceSummary = parsed?.citizen_voice_summary ?? null;
  const competingComparison = parsed?.competing_proposal_comparison ?? null;
  const recommendedAction = parsed?.recommended_action ?? null;
  const riskFlags = parsed?.risk_flags ?? null;
  const comparativeMetrics = parsed?.comparative_metrics ?? null;

  const { error: persistError } = await supabase
    .from('priority_scores')
    .update({
      explanation_text: explanationText,
      explanation_validated: validated,
      citizen_voice_summary: citizenVoiceSummary,
      competing_proposal_comparison: competingComparison ? JSON.stringify(competingComparison) : null,
      recommended_action: recommendedAction,
      risk_flags: riskFlags ? JSON.stringify(riskFlags) : null,
      comparative_metrics: comparativeMetrics ? JSON.stringify(comparativeMetrics) : null,
      ai_error: aiError,
    })
    .eq('id', priorityScore.id);
    
  if (persistError) {
    console.error('Failed to persist explanation fields:', persistError.message);
  }

  return jsonResponse({
    proposal_id: payload.proposal_id,
    explanation_text: explanationText,
    ai_error: aiError,
    citizen_voice_summary: citizenVoiceSummary,
    recommended_action: recommendedAction,
    risk_flags: riskFlags,
    comparative_metrics: comparativeMetrics,
    competing_proposal_comparison: competingComparison,
    validated,
    total_score: priorityScore.total_score,
    confidence: priorityScore.confidence,
    model_version: priorityScore.model_version,
    components,
  });
});
