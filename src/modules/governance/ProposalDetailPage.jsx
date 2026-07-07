import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  ArrowLeft, Sparkles, Database, AlertTriangle, History, Send,
  Radio, Repeat2, Zap, Users, BarChart3, GitCompare, Flag, Megaphone,
} from 'lucide-react';
import AppShell from '../../components/layout/AppShell';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import LoadingSpinner from '../../components/shared/LoadingSpinner';

const CONFIDENCE_STYLES = {
  high: 'text-accent-emerald',
  medium: 'text-accent-amber',
  low: 'text-accent-red',
};

const CONFIDENCE_BADGE = {
  high: 'badge-cyan',
  medium: 'badge-amber',
  low: 'badge-violet',
};

const ROUTING_DISPLAY = {
  mplads_eligible: { label: 'MP recommends (MPLADS-eligible)', badgeClass: 'badge-cyan' },
  refer_elsewhere: { label: 'Referred to District Authority', badgeClass: 'badge-amber' },
  advocacy_only: { label: 'Advocacy only — no scheme match', badgeClass: 'badge-violet' },
};

const RELATIONSHIP_STYLE = {
  duplicate: 'badge-violet',
  complementary: 'badge-cyan',
  competing_for_same_budget: 'badge-amber',
  unrelated: 'text-text-hint text-xs',
};

const CHANNEL_ICONS = {
  app: '📱', app_text: '📝', app_voice: '🎤', app_photo: '📷',
  public_meeting: '🏛️', letter: '✉️', social_media: '📣',
  grievance_portal: '🗳️', direct_representation: '🤝',
  voice: '🎤', photo: '📷', letter_ocr: '✉️', assisted: '🤝', whatsapp_import: '💬',
};

function SectionCard({ icon: Icon, title, children }) {
  return (
    <div className="card-elevated p-4 space-y-3">
      <p className="font-semibold text-text-primary flex items-center gap-2">
        {Icon && <Icon size={15} className="text-accent-cyan" />}
        {title}
      </p>
      {children}
    </div>
  );
}

function RiskFlag({ text }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-amber/10 border border-accent-amber/25 px-2.5 py-1 text-[11px] text-accent-amber">
      <AlertTriangle size={10} />
      {text}
    </span>
  );
}

export default function ProposalDetailPage() {
  const { id } = useParams();
  const { roleV2 } = useAuth();
  const canOverride = ['mp_staff', 'mp'].includes(roleV2);

  const [proposal, setProposal] = useState(null);
  const [score, setScore] = useState(null);
  const [components, setComponents] = useState([]);
  const [evidence, setEvidence] = useState([]);
  const [recommendation, setRecommendation] = useState(null);
  const [overrides, setOverrides] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [overrideReason, setOverrideReason] = useState('');
  const [justification, setJustification] = useState('');
  const [newRank, setNewRank] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitMessage, setSubmitMessage] = useState('');
  
  const [scoring, setScoring] = useState(false);
  const [scoreMessage, setScoreMessage] = useState('');
  
  const [retryingAI, setRetryingAI] = useState(false);
  const [retryMessage, setRetryMessage] = useState('');

  async function loadAll() {
    setLoading(true);
    const { data: proposalRow, error: proposalError } = await supabase
      .from('development_proposals')
      .select('id, title, description, category, status, geographic_unit_id, geographic_units(name)')
      .eq('id', id)
      .single();
    if (proposalError || !proposalRow) {
      setError(proposalError?.message || 'Proposal not found');
      setLoading(false);
      return;
    }
    setProposal(proposalRow);

    const { data: scoreRow } = await supabase
      .from('priority_scores')
      .select(`
        id, total_score, confidence, model_version, computed_at,
        explanation_text, explanation_validated,
        is_recurring_hotspot, channel_mix,
        citizen_voice_summary, competing_proposal_comparison,
        recommended_action, risk_flags, comparative_metrics,
        ai_error
      `)
      .eq('proposal_id', id)
      .maybeSingle();
    setScore(scoreRow ?? null);

    if (scoreRow) {
      const { data: componentRows } = await supabase
        .from('score_components')
        .select('name, value, weight, source, confidence, missing_data')
        .eq('priority_score_id', scoreRow.id);
      setComponents(componentRows ?? []);
    }

    const { data: evidenceRows } = await supabase
      .from('evidence_records')
      .select('id, category, metric_name, metric_value, unit, freshness_label, confidence, dataset_sources(name, is_live)')
      .eq('geographic_unit_id', proposalRow.geographic_unit_id);
    setEvidence(evidenceRows ?? []);

    const { data: recRows } = await supabase
      .from('recommendations')
      .select('id, routing, rank, rationale, created_at')
      .eq('proposal_id', id)
      .order('created_at', { ascending: false })
      .limit(1);
    const rec = recRows?.[0] ?? null;
    setRecommendation(rec);

    if (rec) {
      const { data: overrideRows } = await supabase
        .from('human_overrides')
        .select('id, previous_rank, new_rank, override_reason, justification, created_at, users(name)')
        .eq('recommendation_id', rec.id)
        .order('created_at', { ascending: false });
      setOverrides(overrideRows ?? []);
    }

    setLoading(false);
  }

  useEffect(() => {
    loadAll();

    // Subscribe to realtime updates for this proposal's score
    const channel = supabase
      .channel(`score-updates-${id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'priority_scores', filter: `proposal_id=eq.${id}` },
        (payload) => {
          console.log('Realtime update received for priority_scores:', payload);
          // When the AI finishes (or a new score is computed), reload the UI automatically.
          // Note: using loadAll directly here works because it doesn't depend on complex local state,
          // but we can also just fetch the single row if we wanted to be perfectly optimized.
          loadAll();
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const handleComputeScore = async () => {
    setScoring(true);
    setScoreMessage('');
    const { error: fnError } = await supabase.functions.invoke('compute-priority', {
      body: { proposal_id: proposal.id },
    });
    
    if (fnError) {
      setScoreMessage(`Failed: ${fnError.message}`);
    } else {
      setScoreMessage('Score computed! AI is generating explanation (refresh in 10s).');
      await loadAll();
    }
    setScoring(false);
  };

  const handleRetryAI = async () => {
    setRetryingAI(true);
    setRetryMessage('');
    const { error: fnError } = await supabase.functions.invoke('generate-explanation', {
      body: { proposal_id: proposal.id },
    });
    
    if (fnError) {
      setRetryMessage(`Failed: ${fnError.message}`);
    } else {
      setRetryMessage('AI explanation generated successfully!');
      await loadAll();
    }
    setRetryingAI(false);
  };

  const handleOverride = async (e) => {
    e.preventDefault();
    if (!recommendation) return;
    setSubmitting(true);
    setSubmitMessage('');
    const { error: fnError } = await supabase.functions.invoke('log-override', {
      body: {
        recommendation_id: recommendation.id,
        new_rank: newRank ? Number(newRank) : null,
        override_reason: overrideReason.trim(),
        justification: justification.trim() || null,
      },
    });
    if (fnError) {
      setSubmitMessage(`Failed: ${fnError.message}`);
    } else {
      setSubmitMessage('Override logged.');
      setOverrideReason('');
      setJustification('');
      setNewRank('');
      await loadAll();
    }
    setSubmitting(false);
  };

  if (loading) {
    return (
      <AppShell title="Proposal" breadcrumb={[{ label: 'Staff' }, { label: 'Proposals' }]}>
        <div className="flex justify-center py-12"><LoadingSpinner size="lg" /></div>
      </AppShell>
    );
  }

  if (error || !proposal) {
    return (
      <AppShell title="Proposal" breadcrumb={[{ label: 'Staff' }, { label: 'Proposals' }]}>
        <p className="text-sm text-accent-red">{error || 'Not found'}</p>
      </AppShell>
    );
  }

  // Parse JSONB fields that may come back as strings from Supabase
  const parseMaybeJson = (v) => {
    if (!v) return null;
    if (typeof v === 'string') { try { return JSON.parse(v); } catch { return null; } }
    return v;
  };
  const riskFlags = parseMaybeJson(score?.risk_flags) ?? [];
  const channelMix = parseMaybeJson(score?.channel_mix) ?? [];
  const competingComparisons = parseMaybeJson(score?.competing_proposal_comparison) ?? [];
  const comparativeMetrics = parseMaybeJson(score?.comparative_metrics);

  return (
    <AppShell
      title={proposal.title}
      breadcrumb={[{ label: 'Staff' }, { label: 'Proposals' }, { label: proposal.title }]}
    >
      <div className="max-w-2xl mx-auto space-y-5">
        <Link to="/staff/proposals" className="text-sm text-text-secondary hover:text-text-primary flex items-center gap-1.5">
          <ArrowLeft size={14} /> Back to proposals
        </Link>

        {/* ── Proposal header ──────────────────────────────────────────── */}
        <div className="card-elevated p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs uppercase tracking-wide text-text-hint">{proposal.geographic_units?.name}</p>
              <h2 className="text-lg font-semibold text-text-primary mt-1">{proposal.title}</h2>
              <p className="text-sm text-text-secondary mt-0.5">{proposal.category?.replace(/_/g, ' ')}</p>
              {proposal.description && <p className="text-sm text-text-secondary mt-2">{proposal.description}</p>}
            </div>
            {score?.is_recurring_hotspot && (
              <span className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-accent-red/10 border border-accent-red/25 px-2.5 py-1 text-[11px] text-accent-red font-medium">
                <Repeat2 size={11} /> Recurring hotspot
              </span>
            )}
          </div>

          {/* Channel mix pills */}
          {channelMix.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
              {channelMix.map((ch) => (
                <span key={ch} className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] border border-white/10 px-2 py-0.5 text-[11px] text-text-secondary">
                  {CHANNEL_ICONS[ch] ?? '📨'} {ch.replace(/_/g, ' ')}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* ── Priority score card ──────────────────────────────────────── */}
        {score ? (
          <SectionCard icon={BarChart3} title="Priority score">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs text-text-muted">
                  Model: {score.model_version} · Computed {new Date(score.computed_at).toLocaleString()}
                </p>
                <p className="text-xs text-text-muted mt-0.5">
                  Confidence: <span className={CONFIDENCE_BADGE[score.confidence]}>{score.confidence}</span>
                </p>
              </div>
              <span className={`text-3xl font-bold tabular-nums ${CONFIDENCE_STYLES[score.confidence]}`}>
                {Math.round(score.total_score)}
                <span className="text-base font-normal text-text-hint">/100</span>
              </span>
            </div>

            {/* Score components */}
            <div className="space-y-2 mt-1">
              {components.map((c) => {
                const filled = !c.missing_data && c.value != null;
                const pct = filled ? Math.round((c.value / 1) * c.weight) : 0;
                return (
                  <div key={c.name}>
                    <div className="flex items-center justify-between text-sm mb-1">
                      <span className="text-text-secondary">
                        {c.name.replace(/_/g, ' ')}
                        <span className="text-text-hint ml-1">(max {c.weight})</span>
                      </span>
                      <span className={c.missing_data ? 'text-text-hint italic text-xs' : 'text-text-primary font-medium tabular-nums'}>
                        {c.missing_data ? 'needs verification' : `${pct} pts`}
                      </span>
                    </div>
                    {filled && (
                      <div className="h-1 bg-white/[0.06] rounded-full overflow-hidden">
                        <div
                          className="h-full bg-accent-cyan/60 rounded-full transition-all duration-500"
                          style={{ width: `${Math.min(100, (pct / c.weight) * 100)}%` }}
                        />
                      </div>
                    )}
                    {c.source && (
                      <p className="text-[10px] text-text-hint mt-0.5 truncate" title={c.source}>{c.source}</p>
                    )}
                  </div>
                );
              })}
            </div>

            {/* AI explanation */}
            {score.explanation_text && (
              <div className="mt-3 pt-3 border-t border-border-default">
                <p className="text-xs uppercase tracking-wide text-text-hint mb-1.5 flex items-center gap-1.5">
                  <Sparkles size={12} />
                  AI Explanation
                  {score.explanation_validated === false && (
                    <span className="text-accent-amber">(fallback — citation validation failed)</span>
                  )}
                </p>
                <p className="text-sm text-text-secondary leading-relaxed">{score.explanation_text}</p>
              </div>
            )}

            {/* AI Error state */}
            {score.ai_error && (
              <div className="mt-3 pt-3 border-t border-border-default">
                <p className="text-xs uppercase tracking-wide text-accent-red mb-1.5 flex items-center gap-1.5">
                  <AlertTriangle size={12} /> AI Generation Failed
                </p>
                <p className="text-sm text-accent-red/80 bg-accent-red/10 border border-accent-red/20 rounded-md p-2 font-mono text-[11px] mb-3 break-all">
                  {score.ai_error}
                </p>
                <button 
                  onClick={handleRetryAI} 
                  disabled={retryingAI} 
                  className="btn-secondary text-xs"
                >
                  {retryingAI ? 'Retrying AI...' : 'Retry AI Generation'}
                </button>
                {retryMessage && <p className="text-xs text-text-secondary mt-1">{retryMessage}</p>}
              </div>
            )}
            
            <div className="mt-3 pt-3 border-t border-border-default flex items-center gap-3">
              <button 
                onClick={handleComputeScore} 
                disabled={scoring} 
                className="btn-secondary text-xs"
              >
                {scoring ? 'Re-computing...' : 'Re-compute Score'}
              </button>
              {scoreMessage && <span className="text-xs text-text-secondary">{scoreMessage}</span>}
            </div>
          </SectionCard>
        ) : (
          <div className="card-elevated p-6 text-center border border-dashed border-border-strong bg-bg-surface/50">
            <p className="text-sm text-text-secondary mb-4">This proposal has not been scored yet.</p>
            <button 
              onClick={handleComputeScore} 
              disabled={scoring} 
              className="btn-primary mx-auto"
            >
              {scoring ? 'Computing...' : 'Compute Priority Score'}
            </button>
            {scoreMessage && <p className="text-xs text-text-secondary mt-3">{scoreMessage}</p>}
          </div>
        )}

        {/* ── Citizen voice summary ──────────────────────────────────── */}
        {score?.citizen_voice_summary && (
          <SectionCard icon={Megaphone} title="What citizens are saying">
            <p className="text-sm text-text-secondary leading-relaxed">{score.citizen_voice_summary}</p>
          </SectionCard>
        )}

        {/* ── Recommended action ────────────────────────────────────── */}
        {score?.recommended_action && (
          <div className="rounded-xl border border-accent-cyan/25 bg-accent-cyan/[0.06] p-4">
            <p className="text-xs uppercase tracking-wide text-accent-cyan/70 mb-1 flex items-center gap-1.5">
              <Zap size={11} /> Recommended next action
            </p>
            <p className="text-sm font-semibold text-text-primary">{score.recommended_action}</p>
          </div>
        )}

        {/* ── Risk flags ────────────────────────────────────────────── */}
        {riskFlags.length > 0 && (
          <SectionCard icon={Flag} title="Risk flags">
            <div className="flex flex-wrap gap-2">
              {riskFlags.map((flag, i) => <RiskFlag key={i} text={flag} />)}
            </div>
          </SectionCard>
        )}

        {/* ── Comparative metrics ───────────────────────────────────── */}
        {comparativeMetrics && (
          <SectionCard icon={Users} title="Comparative metrics">
            <div className="grid grid-cols-2 gap-3">
              {comparativeMetrics.demand_per_capita != null && (
                <div className="rounded-lg bg-white/[0.04] p-3">
                  <p className="text-[10px] uppercase text-text-hint tracking-wide">Demand per capita</p>
                  <p className="text-lg font-bold text-text-primary tabular-nums">
                    {comparativeMetrics.demand_per_capita.toFixed(4)}
                  </p>
                </div>
              )}
              {comparativeMetrics.nearest_alternative_distance_km != null && (
                <div className="rounded-lg bg-white/[0.04] p-3">
                  <p className="text-[10px] uppercase text-text-hint tracking-wide">Nearest alternative</p>
                  <p className="text-lg font-bold text-text-primary tabular-nums">
                    {comparativeMetrics.nearest_alternative_distance_km} km
                  </p>
                </div>
              )}
              {comparativeMetrics.sector_percentile_rank != null && (
                <div className="rounded-lg bg-white/[0.04] p-3">
                  <p className="text-[10px] uppercase text-text-hint tracking-wide">Sector percentile</p>
                  <p className="text-lg font-bold text-text-primary tabular-nums">
                    {comparativeMetrics.sector_percentile_rank}th
                  </p>
                </div>
              )}
              {comparativeMetrics.gap_ratio && (
                <div className="rounded-lg bg-white/[0.04] p-3 col-span-2">
                  <p className="text-[10px] uppercase text-text-hint tracking-wide mb-1">Gap ratio</p>
                  <p className="text-xs text-text-secondary">{comparativeMetrics.gap_ratio}</p>
                </div>
              )}
            </div>
          </SectionCard>
        )}

        {/* ── Competing proposal comparison ─────────────────────────── */}
        {competingComparisons.length > 0 && (
          <SectionCard icon={GitCompare} title="Cross-category comparison">
            <div className="space-y-3">
              {competingComparisons.map((comp, i) => {
                const relStyle = RELATIONSHIP_STYLE[comp.relationship] ?? 'badge-cyan';
                return (
                  <div key={i} className="border-l-2 border-l-border-strong pl-3 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-medium text-text-primary">{comp.competing_title}</p>
                      <span className={relStyle}>{comp.relationship?.replace(/_/g, ' ')}</span>
                    </div>
                    {comp.recommendation && (
                      <p className="text-xs text-text-secondary leading-relaxed">{comp.recommendation}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </SectionCard>
        )}

        {/* ── Routing ───────────────────────────────────────────────── */}
        {recommendation && (
          <SectionCard icon={Radio} title="Routing">
            {(() => {
              const display = ROUTING_DISPLAY[recommendation.routing] ?? {
                label: recommendation.routing.replace(/_/g, ' '),
                badgeClass: 'badge-cyan',
              };
              return (
                <>
                  <span className={display.badgeClass}>{display.label}</span>
                  {recommendation.rationale && (
                    <p className="text-xs text-text-muted mt-1">{recommendation.rationale}</p>
                  )}
                </>
              );
            })()}
          </SectionCard>
        )}

        {/* ── Evidence ──────────────────────────────────────────────── */}
        {evidence.length > 0 && (
          <SectionCard icon={Database} title="Evidence records">
            <div className="space-y-2">
              {evidence.map((ev) => (
                <div key={ev.id} className="text-sm border-l-2 border-l-border-strong pl-3">
                  <p className="text-text-primary">
                    {ev.metric_value?.toLocaleString()} {ev.unit} — {ev.metric_name.replace(/_/g, ' ')}
                  </p>
                  <p className="text-xs text-text-muted flex items-center gap-1">
                    <AlertTriangle size={10} />
                    {ev.dataset_sources?.name} · {ev.freshness_label}
                    {ev.dataset_sources?.is_live === false && (
                      <span className="ml-1 text-accent-amber">(cached extract)</span>
                    )}
                  </p>
                </div>
              ))}
            </div>
          </SectionCard>
        )}

        {/* ── Override form ──────────────────────────────────────────── */}
        {canOverride && recommendation && (
          <SectionCard icon={Send} title="Override this recommendation">
            <form onSubmit={handleOverride} className="space-y-3">
              <div>
                <label className="text-sm text-text-secondary mb-1 block">Reason (required)</label>
                <textarea
                  className="input-field min-h-[70px]"
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  required
                  placeholder="e.g. Ward councillor confirmed urgent structural risk not reflected in the score"
                />
              </div>
              <div>
                <label className="text-sm text-text-secondary mb-1 block">
                  Justification (reference an evidence field, or state political/contextual judgment)
                </label>
                <input
                  className="input-field"
                  value={justification}
                  onChange={(e) => setJustification(e.target.value)}
                  placeholder="Optional"
                />
              </div>
              <div>
                <label className="text-sm text-text-secondary mb-1 block">New rank (optional)</label>
                <input
                  type="number"
                  className="input-field"
                  value={newRank}
                  onChange={(e) => setNewRank(e.target.value)}
                />
              </div>
              <button
                type="submit"
                disabled={submitting || !overrideReason.trim()}
                className="btn-primary flex items-center gap-2 disabled:opacity-50"
              >
                <Send size={16} /> {submitting ? 'Logging…' : 'Log override'}
              </button>
              {submitMessage && <p className="text-sm text-text-secondary">{submitMessage}</p>}
            </form>
          </SectionCard>
        )}

        {/* ── Override history ──────────────────────────────────────── */}
        {overrides.length > 0 && (
          <SectionCard icon={History} title="Override history">
            <div className="space-y-2">
              {overrides.map((o) => (
                <div key={o.id} className="text-sm border-l-2 border-l-border-strong pl-3">
                  <p className="text-text-primary">{o.override_reason}</p>
                  {o.justification && <p className="text-xs text-text-muted italic">{o.justification}</p>}
                  <p className="text-xs text-text-muted">
                    {o.users?.name} · rank {o.previous_rank ?? '—'} → {o.new_rank ?? '—'} ·{' '}
                    {new Date(o.created_at).toLocaleString()}
                  </p>
                </div>
              ))}
            </div>
          </SectionCard>
        )}
      </div>
    </AppShell>
  );
}
