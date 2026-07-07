// @ts-nocheck
// compute-priority — v2, REPORT_2 Part IX §24-25 / Part XVI Phase 8.
//
// Deterministic weighted-MCDA scoring. Contains NO LLM call — this is the one
// function in the whole pipeline explicitly forbidden from calling a model
// (research bible Part XVII: "LLM as ranking engine" is rejected as unauditable
// for public-money allocation). Every weight is a named constant, overridable by
// the administrator role via the scoring_config table (WeightSettingsPage).
//
// v2 upgrade: implements the full 6-dimension schema from the AI Priority Ranking
// prompt spec, mapping each component to a max-point band that sums to 100:
//   demand_intensity          (max 20)
//   severity_and_urgency      (max 20)
//   population_impact         (max 20) — equity applied as a multiplier here
//   equity_and_vulnerability  (max 15)
//   feasibility_and_cost      (max 15) — merged from v1's separate feasibility+cost
//   alignment_with_dev_plan   (max 10)
//
// Gap-filling: bootstraps a development_proposal from a cluster if proposal_id
// is not yet known (same as v1). Also writes is_recurring_hotspot and channel_mix
// to priority_scores for use by generate-explanation v2.
//
// Auth: service-role only.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { corsHeaders, handleCors } from '../_shared/cors.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const MODEL_VERSION = 'compute-priority-v2-6dim';

// ─── Default weights (max points per dimension, summing to 100) ──────────────
// Overridable per admin via scoring_config.weight_overrides JSON.
// Keys match the score_components.name field exactly.
const DEFAULT_WEIGHTS: Record<string, number> = {
  demand_intensity: 20,
  severity_and_urgency: 20,
  population_impact: 20,
  equity_and_vulnerability: 15,
  feasibility_and_cost: 15,
  alignment_with_dev_plan: 10,
};

// ─── Sector mapping: development_proposals.category → prompt sector ──────────
const CATEGORY_TO_SECTOR: Record<string, string> = {
  school_infrastructure: 'education',
  vocational_training: 'skill_development',
  road_repair: 'roads',
  water_supply: 'water',
  drainage: 'sanitation',
  health_facility: 'health',
  electricity: 'electricity',
};

// ─── Cost-band score lookup (feasibility_and_cost sub-component) ──────────────
// Lower cost → higher cost-effectiveness score (0–1 within the dimension).
const COST_BAND_SCORE: Record<string, number> = {
  under_10L: 1.0,
  '10L_50L': 0.75,
  '50L_1Cr': 0.50,
  over_1Cr: 0.25,
  unknown: 0.40,
};

// ─── Category cost band ───────────────────────────────────────────────────────
const COST_BAND_BY_CATEGORY: Record<string, string> = {
  school_infrastructure: '10L_50L',
  vocational_training: '50L_1Cr',
  road_repair: 'under_10L',
  water_supply: '10L_50L',
  drainage: '50L_1Cr',
  health_facility: 'over_1Cr',
  electricity: 'under_10L',
};

// ─── MPLADS routing heuristic ─────────────────────────────────────────────────
const ROUTING_BY_CATEGORY: Record<string, { routing: string; rationale: string }> = {
  school_infrastructure: { routing: 'mplads_eligible', rationale: 'School building/infrastructure works are a plausible MPLADS-admissible category (illustrative rule, not verified against the current Guidelines annexures).' },
  road_repair: { routing: 'mplads_eligible', rationale: 'Road/infrastructure repair is a plausible MPLADS-admissible category (illustrative rule, not verified against the current Guidelines annexures).' },
  water_supply: { routing: 'mplads_eligible', rationale: 'Water supply infrastructure is a plausible MPLADS-admissible category (illustrative rule, not verified against the current Guidelines annexures).' },
  drainage: { routing: 'mplads_eligible', rationale: 'Drainage infrastructure is a plausible MPLADS-admissible category (illustrative rule, not verified against the current Guidelines annexures).' },
  electricity: { routing: 'mplads_eligible', rationale: 'Electrical infrastructure is a plausible MPLADS-admissible category (illustrative rule, not verified against the current Guidelines annexures).' },
  health_facility: { routing: 'refer_elsewhere', rationale: 'Health facility capital works often route through state health schemes rather than MPLADS — needs case-by-case admissibility check, not assumed eligible.' },
  vocational_training: { routing: 'refer_elsewhere', rationale: 'Skill/vocational training infrastructure typically sits under Skill India / state skill-development schemes rather than MPLADS — advocacy or referral is the safer default.' },
};
const DEFAULT_ROUTING = { routing: 'advocacy_only', rationale: 'No scheme-eligibility rule matched this category — routed as advocacy-only pending manual review, not assumed fundable.' };

// ─── Urgency baseline (severity_and_urgency sub-component) ───────────────────
const URGENCY_BASE_BY_CATEGORY: Record<string, number> = {
  health_facility: 0.9,
  drainage: 0.75,
  water_supply: 0.70,
  electricity: 0.65,
  school_infrastructure: 0.55,
  road_repair: 0.50,
  vocational_training: 0.30,
};

const SENTIMENT_SCORE: Record<string, number> = { urgent: 1.0, concerned: 0.65, neutral: 0.35, positive: 0.10 };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

/** Load admin weight overrides from scoring_config (latest row). Falls back to DEFAULT_WEIGHTS. */
async function loadWeights(): Promise<Record<string, number>> {
  const { data } = await supabase
    .from('scoring_config')
    .select('weight_overrides')
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data?.weight_overrides || Object.keys(data.weight_overrides).length === 0) {
    return { ...DEFAULT_WEIGHTS };
  }
  // Merge: admin overrides take precedence over defaults, missing keys stay at default.
  return { ...DEFAULT_WEIGHTS, ...data.weight_overrides };
}

async function ensureProposal(payload: any) {
  if (payload.proposal_id) {
    const { data, error } = await supabase
      .from('development_proposals')
      .select('id, geographic_unit_id, category, source_cluster_id')
      .eq('id', payload.proposal_id)
      .single();
    if (error || !data) throw new Error(`Proposal not found: ${error?.message ?? payload.proposal_id}`);
    return data;
  }
  if (!payload.cluster_id) {
    throw new Error('Provide either proposal_id or cluster_id (+title, +category) to bootstrap a proposal');
  }
  const { data: cluster, error: clusterError } = await supabase
    .from('theme_clusters')
    .select('id, geographic_unit_id, taxonomy_key, label')
    .eq('id', payload.cluster_id)
    .single();
  if (clusterError || !cluster) throw new Error(`Cluster not found: ${clusterError?.message ?? payload.cluster_id}`);
  const { data: created, error: createError } = await supabase
    .from('development_proposals')
    .insert({
      geographic_unit_id: cluster.geographic_unit_id,
      source_cluster_id: cluster.id,
      title: payload.title ?? cluster.label ?? 'Untitled proposal',
      category: payload.category ?? cluster.taxonomy_key ?? null,
      status: 'candidate',
    })
    .select('id, geographic_unit_id, category, source_cluster_id')
    .single();
  if (createError || !created) throw new Error(`Failed to create proposal: ${createError?.message}`);
  return created;
}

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

    // Ensure the caller is an authorized staff role (we check the DB using the service role client)
    const { data: userRow } = await supabase
      .from('users')
      .select('role, role_v2')
      .eq('id', authData.user.id)
      .single();
      
    const role = userRow?.role_v2 || userRow?.role;
    const allowedRoles = ['mp_staff', 'mp', 'administrator', 'analyst', 'supervisor', 'zonal', 'city'];
    if (!role || !allowedRoles.includes(role)) {
      return jsonResponse({ error: `Forbidden: Role '${role}' lacks privileges to trigger priority scoring` }, 403);
    }
  }

  let payload: { proposal_id?: string; cluster_id?: string; title?: string; category?: string };
  try { payload = await req.json(); }
  catch { return jsonResponse({ error: 'Invalid JSON body' }, 400); }

  let proposal;
  try { proposal = await ensureProposal(payload); }
  catch (err) { return jsonResponse({ error: (err as Error).message }, 400); }

  const category = proposal.category as string | null;
  const weights = await loadWeights();

  // ─── Fetch cluster + member data ─────────────────────────────────────────
  const clusterId = proposal.source_cluster_id as string | null;

  const { data: clusterRow } = clusterId
    ? await supabase.from('theme_clusters').select('unique_reporter_count, member_count, created_at').eq('id', clusterId).maybeSingle()
    : { data: null };

  const { data: clusterMembers } = clusterId
    ? await supabase
        .from('submission_cluster_membership')
        .select('citizen_submissions(sentiment, channel, geographic_unit_id, created_at, safety_sensitive)')
        .eq('cluster_id', clusterId)
    : { data: null };

  const submissions = (clusterMembers ?? []).map((m: any) => m.citizen_submissions).filter(Boolean);

  // ─── DIMENSION 1: demand_intensity (max 20) ───────────────────────────────
  // Signals: unique reporter count, channel diversity, recurrence (multi-locality or multi-cycle).
  const uniqueReporters = clusterRow?.unique_reporter_count ?? 0;
  const memberCount = clusterRow?.member_count ?? 0;

  // Channel diversity: how many distinct channel types are present
  const channelSet = new Set(submissions.map((s: any) => s.channel).filter(Boolean));
  const channelMixArray = [...channelSet];
  const channelDiversityScore = Math.min(1.0, channelSet.size / 4); // 4+ channels → full diversity score

  // Recurrence: cluster older than 30 days → evidence of multi-cycle demand
  const clusterAgeDays = clusterRow?.created_at
    ? (Date.now() - new Date(clusterRow.created_at).getTime()) / (1000 * 60 * 60 * 24)
    : 0;
  const recurrenceBonus = clusterAgeDays > 30 ? 0.2 : 0;
  const isRecurringHotspot = clusterAgeDays > 30 || uniqueReporters >= 10;

  // Demand intensity = weighted blend of reporter count + channel diversity + recurrence
  // Cap at max weight for this dimension.
  const demandBase = uniqueReporters > 0
    ? Math.min(1.0, (uniqueReporters / 50) * 0.6 + channelDiversityScore * 0.2 + recurrenceBonus * 0.2)
    : null;
  const demandMissing = demandBase == null;

  // ─── DIMENSION 2: severity_and_urgency (max 20) ───────────────────────────
  // Signals: mean sentiment, category urgency baseline, safety_sensitive flag.
  const sentiments = submissions.map((s: any) => s.sentiment).filter(Boolean);
  const meanSentiment = sentiments.length > 0
    ? sentiments.reduce((sum: number, s: string) => sum + (SENTIMENT_SCORE[s] ?? 0.35), 0) / sentiments.length
    : null;

  const urgencyBase = (category && URGENCY_BASE_BY_CATEGORY[category]) ?? null;
  const hasSafetySensitive = submissions.some((s: any) => s.safety_sensitive === true);
  const safetyBoost = hasSafetySensitive ? 0.15 : 0;

  let severityRaw: number | null = null;
  if (meanSentiment != null && urgencyBase != null) {
    severityRaw = Math.min(1.0, meanSentiment * 0.5 + urgencyBase * 0.35 + safetyBoost);
  } else if (urgencyBase != null) {
    severityRaw = Math.min(1.0, urgencyBase + safetyBoost);
  } else if (meanSentiment != null) {
    severityRaw = Math.min(1.0, meanSentiment + safetyBoost);
  }
  const severityMissing = severityRaw == null;
  const severitySource = [
    meanSentiment != null ? 'mean(citizen_submissions.sentiment)' : null,
    urgencyBase != null ? `urgency_base(${category})` : null,
    hasSafetySensitive ? 'safety_sensitive flag present (+0.15)' : null,
  ].filter(Boolean).join(' + ') || 'none';

  // ─── DIMENSION 3: population_impact (max 20) — equity applied as multiplier ─
  const { data: districtPopEvidence } = await supabase
    .from('evidence_records')
    .select('metric_value')
    .eq('geographic_unit_id', proposal.geographic_unit_id)
    .eq('metric_name', 'district_population')
    .maybeSingle();

  let affectedPopulation: number | null = null;
  let affectedPopulationSource = 'none';
  if (category) {
    const { data: categoryEvidence } = await supabase
      .from('evidence_records')
      .select('metric_value, metric_name')
      .eq('geographic_unit_id', proposal.geographic_unit_id)
      .eq('category', CATEGORY_TO_SECTOR[category] ?? category)
      .maybeSingle();
    if (categoryEvidence) {
      affectedPopulation = categoryEvidence.metric_value;
      affectedPopulationSource = `evidence_records(${categoryEvidence.metric_name})`;
    }
  }
  if (affectedPopulation == null && clusterRow) {
    affectedPopulation = clusterRow.unique_reporter_count;
    affectedPopulationSource = 'cluster:unique_reporter_count (floor estimate — not a true affected-population figure)';
  }
  const districtPopulation = districtPopEvidence?.metric_value ?? null;
  const populationImpactMissing = affectedPopulation == null || districtPopulation == null;
  const populationImpactRaw = populationImpactMissing
    ? null
    : Math.min(1.0, affectedPopulation! / districtPopulation!);

  // ─── DIMENSION 4: equity_and_vulnerability (max 15) ──────────────────────
  // Signals: nearest_facility_distance vs district average; underserved area flag.
  const { data: distanceEvidence } = await supabase
    .from('evidence_records')
    .select('metric_value, freshness_label')
    .eq('geographic_unit_id', proposal.geographic_unit_id)
    .eq('metric_name', 'nearest_facility_distance_km')
    .maybeSingle();

  const { data: avgDistanceEvidence } = await supabase
    .from('evidence_records')
    .select('metric_value')
    .eq('geographic_unit_id', proposal.geographic_unit_id)
    .eq('metric_name', 'district_avg_facility_distance_km')
    .maybeSingle();

  let equityRaw: number | null = null;
  let equitySource = 'none';
  const nearestDistKm = distanceEvidence?.metric_value ?? null;
  const avgDistKm = avgDistanceEvidence?.metric_value ?? null;

  if (nearestDistKm != null && avgDistKm != null && avgDistKm > 0) {
    // If distance is 2× the district average → full equity score; 1× → half; below avg → zero
    const ratio = nearestDistKm / avgDistKm;
    equityRaw = Math.min(1.0, Math.max(0, (ratio - 1) / 1));
    equitySource = `nearest_facility_distance_km(${nearestDistKm}) / district_avg(${avgDistKm}) = ratio ${ratio.toFixed(2)}`;
  }
  const equityMissing = equityRaw == null;
  // Apply equity as multiplier on population_impact (research bible §12-13 design choice).
  // If equity is missing, use neutral multiplier 1.0 but flag it.
  const equityMultiplier = equityRaw != null ? (0.5 + equityRaw * 0.5) : 1.0; // range [0.5, 1.0]
  const populationTermEquityAdjusted = populationImpactRaw != null
    ? populationImpactRaw * equityMultiplier
    : null;

  // Stand-alone equity score (for the dimension score_component row)
  const equityStandalone = equityRaw; // already 0–1

  // ─── DIMENSION 5: feasibility_and_cost (max 15) ───────────────────────────
  // Merged from v1's separate feasibility + cost components.
  const costBand = (category && COST_BAND_BY_CATEGORY[category]) || 'unknown';
  const costScore = COST_BAND_SCORE[costBand] ?? 0.40;
  // Feasibility: no land-availability dataset connected yet — flagged for human verification.
  // Combined: cost alone for now (feasibility component contributes 0, weight excluded from denominator).
  const feasibilityAndCostRaw = costScore; // 0–1
  const feasibilityAndCostMissing = false; // cost band is always computable
  const feasibilityAndCostSource = `cost_band(${costBand}) from internal rule table; feasibility sub-component missing (no land/scheme dataset connected — needs manual verification)`;

  // ─── DIMENSION 6: alignment_with_dev_plan (max 10) ───────────────────────
  // Query development_plan_items for same geography + sector overlap.
  const proposalSector = (category && CATEGORY_TO_SECTOR[category]) ?? 'other';
  const { data: planItems } = await supabase
    .from('development_plan_items')
    .select('id, plan_item_id, title, sector, status, overlaps_geography')
    .eq('geographic_unit_id', proposal.geographic_unit_id)
    .eq('overlaps_geography', true);

  const sameSectorItems = (planItems ?? []).filter((item: any) => item.sector === proposalSector);
  const completedSameSector = sameSectorItems.filter((i: any) => i.status === 'completed');
  const inProgressSameSector = sameSectorItems.filter((i: any) => i.status === 'in_progress');
  const approvedSameSector = sameSectorItems.filter((i: any) => i.status === 'approved');

  // Scoring logic:
  //  - No plan items in this sector: neutral (0.5) — gap not confirmed but not redundant either
  //  - Approved/in-progress items in same sector: lower score (already being addressed)
  //  - Completed items (→ unmet demand still present, strong alignment): boost
  //  - Zero items: could mean unaddressed (boost) or unplanned (neutral)
  let alignmentRaw: number | null = null;
  let alignmentSource = 'none';
  if ((planItems ?? []).length === 0) {
    alignmentRaw = null; // no data → flag missing, not default to neutral
    alignmentSource = 'development_plan_items: no items found for this geography — cannot determine alignment';
  } else if (inProgressSameSector.length > 0 || approvedSameSector.length > 0) {
    // Already in plan and active → complementary demand, moderate score
    alignmentRaw = 0.4;
    alignmentSource = `${inProgressSameSector.length + approvedSameSector.length} active plan item(s) in same sector (${proposalSector}) — complementary demand, not duplicate`;
  } else if (completedSameSector.length > 0) {
    // Prior completion proves need was real; continued demand signals gap remains
    alignmentRaw = 0.7;
    alignmentSource = `${completedSameSector.length} completed plan item(s) in same sector — prior investment validates demand; gap likely remains`;
  } else if (sameSectorItems.length === 0) {
    // Gap confirmed: nothing planned in this sector for this geography
    alignmentRaw = 0.9;
    alignmentSource = `0 plan items in sector '${proposalSector}' for this geography — unaddressed gap, strong alignment`;
  } else {
    alignmentRaw = 0.5;
    alignmentSource = `${sameSectorItems.length} deferred/cancelled plan item(s) in same sector — previous attempts stalled, demand persists`;
  }
  const alignmentMissing = alignmentRaw == null;

  // ─── Assemble score_components ────────────────────────────────────────────
  const components = [
    {
      name: 'demand_intensity',
      value: demandBase,
      weight: weights.demand_intensity,
      source: demandBase != null
        ? `unique_reporters=${uniqueReporters}, channels=[${channelMixArray.join(',')}], recurrence_days=${Math.round(clusterAgeDays)}`
        : 'no cluster data — cannot compute demand intensity',
      confidence: demandMissing ? 'low' : uniqueReporters >= 5 ? 'medium' : 'low',
      missing_data: demandMissing,
    },
    {
      name: 'severity_and_urgency',
      value: severityRaw,
      weight: weights.severity_and_urgency,
      source: severitySource,
      confidence: severityMissing ? 'low' : meanSentiment != null && urgencyBase != null ? 'medium' : 'low',
      missing_data: severityMissing,
    },
    {
      name: 'population_impact',
      value: populationTermEquityAdjusted,
      weight: weights.population_impact,
      source: affectedPopulationSource
        + (equityMissing ? ' | equity_multiplier=1.0 (default, equity data missing)' : ` | equity_multiplier=${equityMultiplier.toFixed(2)} from distance ratio`),
      confidence: populationImpactMissing ? 'low' : 'medium',
      missing_data: populationImpactMissing,
    },
    {
      name: 'equity_and_vulnerability',
      value: equityStandalone,
      weight: weights.equity_and_vulnerability,
      source: equityMissing
        ? 'nearest_facility_distance_km or district_avg_facility_distance_km not found in evidence_records — needs manual verification'
        : equitySource,
      confidence: equityMissing ? 'low' : 'medium',
      missing_data: equityMissing,
    },
    {
      name: 'feasibility_and_cost',
      value: feasibilityAndCostRaw,
      weight: weights.feasibility_and_cost,
      source: feasibilityAndCostSource,
      confidence: 'medium',
      missing_data: feasibilityAndCostMissing,
    },
    {
      name: 'alignment_with_dev_plan',
      value: alignmentRaw,
      weight: weights.alignment_with_dev_plan,
      source: alignmentSource,
      confidence: alignmentMissing ? 'low' : 'medium',
      missing_data: alignmentMissing,
    },
  ];

  // ─── Deterministic weighted sum ───────────────────────────────────────────
  // Missing components excluded from numerator AND denominator — never punishes
  // a proposal for data we simply don't have yet.
  let weightedSum = 0;
  let weightTotal = 0;
  for (const c of components) {
    if (c.missing_data || c.value == null || c.weight === 0) continue;
    // Normalize each dimension's 0–1 raw value → 0–max_weight points.
    weightedSum += c.value * c.weight;
    weightTotal += c.weight;
  }
  // total_score is on 0–100 scale (weight max sums to 100).
  const totalScore = weightTotal > 0 ? weightedSum : 0;
  const overallConfidence = components.filter((c) => !c.missing_data).length >= 4
    ? 'medium'
    : components.filter((c) => !c.missing_data).length >= 2
    ? 'low'
    : 'low';

  // ─── Persist priority_scores ──────────────────────────────────────────────
  const { data: priorityScore, error: scoreError } = await supabase
    .from('priority_scores')
    .upsert(
      {
        proposal_id: proposal.id,
        total_score: totalScore,
        confidence: overallConfidence,
        model_version: MODEL_VERSION,
        is_recurring_hotspot: isRecurringHotspot,
        channel_mix: channelMixArray.length > 0 ? channelMixArray : null,
      },
      { onConflict: 'proposal_id' }
    )
    .select('id')
    .single();
  if (scoreError || !priorityScore) {
    return jsonResponse({ error: `Failed to write priority_scores: ${scoreError?.message}` }, 500);
  }

  // ─── Persist score_components ─────────────────────────────────────────────
  await supabase.from('score_components').delete().eq('priority_score_id', priorityScore.id);
  const { error: componentsError } = await supabase.from('score_components').insert(
    components.map((c) => ({ ...c, priority_score_id: priorityScore.id }))
  );
  if (componentsError) {
    return jsonResponse({ error: `Failed to write score_components: ${componentsError.message}` }, 500);
  }

  // ─── Rank among sibling proposals ────────────────────────────────────────
  const { data: siblingScores } = await supabase
    .from('priority_scores')
    .select('total_score, development_proposals!inner(geographic_unit_id)')
    .eq('development_proposals.geographic_unit_id', proposal.geographic_unit_id)
    .neq('proposal_id', proposal.id);
  const RANK_EPSILON = 1e-9;
  const rank = (siblingScores ?? []).filter((s: any) => s.total_score > totalScore + RANK_EPSILON).length + 1;

  // ─── Routing ──────────────────────────────────────────────────────────────
  const routing = (category && ROUTING_BY_CATEGORY[category]) || DEFAULT_ROUTING;
  const { error: recommendationError } = await supabase.from('recommendations').upsert(
    { proposal_id: proposal.id, routing: routing.routing, rank, rationale: routing.rationale },
    { onConflict: 'proposal_id' }
  );
  if (recommendationError) {
    console.error('Failed to write recommendation:', recommendationError.message);
  }

  // ─── Fire-and-forget → generate-explanation ───────────────────────────────
  const explanationTask = fetch(`${SUPABASE_URL}/functions/v1/generate-explanation`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ proposal_id: proposal.id }),
  }).catch((err) => console.error('generate-explanation hand-off failed for', proposal.id, err));
  // @ts-ignore
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) {
    // @ts-ignore
    EdgeRuntime.waitUntil(explanationTask);
  }

  return jsonResponse({
    proposal_id: proposal.id,
    priority_score_id: priorityScore.id,
    total_score: totalScore,
    confidence: overallConfidence,
    model_version: MODEL_VERSION,
    is_recurring_hotspot: isRecurringHotspot,
    channel_mix: channelMixArray,
    components,
    weights,
    routing: routing.routing,
    rank,
  });
});
