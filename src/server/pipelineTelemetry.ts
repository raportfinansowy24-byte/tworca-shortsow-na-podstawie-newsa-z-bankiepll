import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { FinanceShortPlan, QualityGateResult } from './shortPipeline';
import { getSupabaseServiceRoleKey } from './supabaseJobStore';
import { normalizeSupabaseProjectUrl } from './supabaseUrl';

export interface PipelineRunRecord {
  runId: string;
  jobId?: string;
  plan: FinanceShortPlan;
  source?: string;
  status: 'planned' | 'queued' | 'rendering' | 'completed' | 'failed' | 'cancelled';
  selectedHookVariant?: string;
}

export interface PipelineEventRecord {
  runId: string;
  jobId?: string;
  eventType: 'hook_generated' | 'hook_selected' | 'scene_started' | 'scene_completed' | 'motion_applied' | 'sfx_applied' | 'quality_gate' | 'render_completed' | 'render_failed' | 'retention_metric_received' | 'telegram_feedback' | 'revision_created';
  sceneIndex?: number;
  payload?: unknown;
}

export interface RetentionMetricRecord {
  runId?: string;
  jobId?: string;
  platform: string;
  externalVideoId?: string;
  hookText?: string;
  niche?: string;
  views?: number;
  averageWatchSeconds?: number;
  averageCompletionRate?: number;
  retention1s?: number;
  retention3s?: number;
  retention50Percent?: number;
  retention100Percent?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  capturedAt?: string;
  raw?: Record<string, unknown>;
}

export interface LearningSignal {
  platform: string;
  hookText: string;
  sampleSize: number;
  averageCompletionRate: number;
  averageWatchSeconds: number;
  averageShares: number;
}

export interface HookVariantRecord {
  runId: string;
  variantKey: string;
  hookText: string;
  selected?: boolean;
  generatedScore?: number;
}

let client: SupabaseClient | null = null;
let warned = false;

function getClient(): SupabaseClient | null {
  if (client) return client;
  const url = process.env.SUPABASE_URL?.trim();
  const key = getSupabaseServiceRoleKey();
  if (!url || !key) {
    if (!warned) {
      warned = true;
      console.warn('[Pipeline telemetry] Supabase telemetry disabled: SUPABASE_URL or a supported service-role key alias missing.');
    }
    return null;
  }
  client = createClient(normalizeSupabaseProjectUrl(url), key, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });
  return client;
}

function warnError(operation: string, error: { message?: string; code?: string } | null): void {
  if (!error) return;
  console.warn(`[Pipeline telemetry] ${operation} failed (${error.code || 'api'}): ${sanitizePipelineTelemetryMessage(error.message || 'unknown error', 300)}`);
}

export type AutopilotPreflightStage =
  | 'article_selection'
  | 'storyboard_generation'
  | 'storyboard_qa'
  | 'job_creation'
  | 'render_start';

export interface AutopilotPreflightPlanInput {
  stage: AutopilotPreflightStage;
  slotTrigger: string;
  articleTitle?: string;
  articleUrl?: string;
  selectionSource?: string;
  error?: unknown;
}

/** Redact credentials and signed URLs before error text enters durable telemetry. */
export function sanitizePipelineTelemetryMessage(value: unknown, limit = 1000): string {
  return String(value ?? 'Unknown error')
    .replace(/https?:\/\/[^\s)]+/giu, '[url]')
    .replace(/\b(?:sb_secret_|sk-)[A-Za-z0-9_-]{8,}\b/gu, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [redacted]')
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .slice(0, Math.max(1, Math.min(1200, Math.trunc(limit) || 1000)));
}
function safeAutopilotArticleUrl(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !(hostname === 'bankier.pl' || hostname.endsWith('.bankier.pl'))) return null;
    return `${url.origin}${url.pathname}`.slice(0, 500);
  } catch {
    return null;
  }
}

/** Compact, privacy-conscious checkpoint stored in short_pipeline_runs.plan before a render job exists. */
export function buildAutopilotPreflightPlan(input: AutopilotPreflightPlanInput): Record<string, unknown> {
  const clean = (value: string | undefined, max: number) => value
    ? sanitizePipelineTelemetryMessage(value, max).trim() || null
    : null;
  return {
    telemetryVersion: 1,
    phase: 'preflight',
    stage: input.stage,
    slotTrigger: clean(input.slotTrigger, 80),
    articleTitle: clean(input.articleTitle, 180),
    articleUrl: safeAutopilotArticleUrl(input.articleUrl),
    selectionSource: clean(input.selectionSource, 80),
    error: input.error === undefined || input.error === null
      ? null
      : sanitizePipelineTelemetryMessage(input.error, 1000)
  };
}

export function toPlanTelemetry(run: PipelineRunRecord): Record<string, unknown> {
  const gate: QualityGateResult = run.plan.qualityGate;
  return {
    id: run.runId,
    job_id: run.jobId || null,
    plan_id: run.plan.planId,
    source: run.source || 'finance-v2',
    status: run.status,
    title: run.plan.title,
    article_url: run.plan.sourceUrl || null,
    niche: run.plan.article.category || 'Finanse',
    hook_text: run.plan.hook,
    cta_text: run.plan.cta,
    selected_hook_variant: run.selectedHookVariant || run.plan.hook,
    facts: run.plan.facts,
    plan: run.plan,
    quality_gate: gate,
    architecture: run.plan.architecture
  };
}

export async function recordPipelineRun(run: PipelineRunRecord): Promise<void> {
  const supabase = getClient();
  if (!supabase) return;
  const { error } = await supabase.from('short_pipeline_runs').upsert(toPlanTelemetry(run), { onConflict: 'id' });
  warnError('recordPipelineRun', error);
}

export interface AutopilotPipelineRunRecord {
  runId: string;
  jobId?: string;
  title: string;
  articleUrl?: string;
  niche?: string;
  hookText?: string;
  source?: string;
  plan: Record<string, unknown>;
  status: 'queued' | 'rendering' | 'completed' | 'failed' | 'cancelled';
}

export interface AutopilotPreflightHistoryEntry {
  id: string;
  createdAt: string;
  title: string;
  stage: string;
  slotTrigger: string;
  articleUrl: string | null;
  error: string | null;
  source: 'autopilot' | 'autopilot-test';
}

/** Reject unrelated rows, linked render jobs, and non-preflight failures before exposing history. */
export function mapAutopilotPreflightHistoryRow(value: unknown): AutopilotPreflightHistoryEntry | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (row.status !== 'failed' || (row.job_id !== null && row.job_id !== undefined && row.job_id !== '')) return null;
  if (row.source !== 'autopilot' && row.source !== 'autopilot-test') return null;
  const plan = row.plan && typeof row.plan === 'object' && !Array.isArray(row.plan)
    ? row.plan as Record<string, unknown>
    : null;
  if (!plan || plan.phase !== 'preflight') return null;
  const id = typeof row.id === 'string' ? row.id : '';
  const createdAt = typeof row.created_at === 'string' ? row.created_at : '';
  if (!id || !createdAt) return null;
  const cleanText = (input: unknown, limit: number) => typeof input === 'string'
    ? sanitizePipelineTelemetryMessage(input, limit).trim() || null
    : null;
  return {
    id,
    createdAt,
    title: cleanText(row.title, 180) || 'Nieudany preflight Auto-Pilot',
    stage: cleanText(plan.stage, 80) || 'unknown',
    slotTrigger: cleanText(plan.slotTrigger, 80) || 'unknown',
    articleUrl: safeAutopilotArticleUrl(typeof plan.articleUrl === 'string' ? plan.articleUrl : undefined),
    error: cleanText(plan.error, 600),
    source: row.source
  };
}

/** Read failed preflights through the server-side service-role client; browser access stays behind app auth. */
export async function getAutopilotPreflightHistory(limit = 30): Promise<AutopilotPreflightHistoryEntry[] | null> {
  const supabase = getClient();
  if (!supabase) return null;
  const boundedLimit = Math.min(50, Math.max(1, Math.trunc(limit) || 30));
  const { data, error } = await supabase
    .from('short_pipeline_runs')
    .select('id,job_id,source,status,title,plan,created_at')
    .in('source', ['autopilot', 'autopilot-test'])
    .eq('status', 'failed')
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) {
    warnError('getAutopilotPreflightHistory', error);
    throw new Error('Nie udało się odczytać historii preflight z Supabase.');
  }
  return (data || [])
    .map((row) => mapAutopilotPreflightHistoryRow(row))
    .filter((row): row is AutopilotPreflightHistoryEntry => row !== null)
    .slice(0, boundedLimit);
}

/** Persist non-Finance-v2 Auto-Pilot runs in the same durable pipeline history. */
export async function recordAutopilotPipelineRun(run: AutopilotPipelineRunRecord): Promise<void> {
  try {
    const supabase = getClient();
    if (!supabase) return;
    const { error } = await supabase.from('short_pipeline_runs').upsert({
      id: run.runId, job_id: run.jobId || null, plan_id: run.runId, source: run.source || 'autopilot',
      status: run.status, title: run.title, article_url: run.articleUrl || null, niche: run.niche || 'Finanse & Biznes',
      hook_text: run.hookText || '', cta_text: '', selected_hook_variant: run.hookText || '',
      facts: [], plan: run.plan, quality_gate: {}, architecture: []
    }, { onConflict: 'id' });
    warnError('recordAutopilotPipelineRun', error);
  } catch (error) {
    console.warn('[Pipeline telemetry] recordAutopilotPipelineRun threw:', sanitizePipelineTelemetryMessage(error instanceof Error ? error.message : error, 300));
  }
}

export async function recordHookVariants(runId: string, variants: HookVariantRecord[]): Promise<void> {
  const supabase = getClient();
  if (!supabase || variants.length === 0) return;
  const { error } = await supabase.from('short_pipeline_hook_variants').upsert(variants.map((variant) => ({
    run_id: runId,
    variant_key: variant.variantKey,
    hook_text: variant.hookText,
    selected: variant.selected === true,
    generated_score: variant.generatedScore ?? null
  })), { onConflict: 'run_id,variant_key' });
  warnError('recordHookVariants', error);
}

export async function updatePipelineRunStatus(runId: string, status: PipelineRunRecord['status'], jobId?: string, extra: Record<string, unknown> = {}): Promise<void> {
  try {
    const supabase = getClient();
    if (!supabase) return;
    const { error } = await supabase.from('short_pipeline_runs').update({ status, job_id: jobId || null, ...extra, updated_at: new Date().toISOString() }).eq('id', runId);
    warnError('updatePipelineRunStatus', error);
  } catch (error) {
    console.warn('[Pipeline telemetry] updatePipelineRunStatus threw:', sanitizePipelineTelemetryMessage(error instanceof Error ? error.message : error, 300));
  }
}

export type QaRepairTelemetryEventType =
  | 'repair_started'
  | 'asset_selected'
  | 'repair_succeeded'
  | 'repair_failed'
  | 'repair_cancelled';

export interface QaRepairTelemetryQaSnapshot {
  status?: string;
  score?: number;
  findings?: Array<{ code?: string; severity?: string; scene?: number }>;
}

export interface QaRepairTelemetryRecord {
  repairId: string;
  jobId: string;
  attempt: number;
  eventType: QaRepairTelemetryEventType;
  sceneIndex?: number;
  provider?: 'pexels' | 'pixabay';
  providerAssetId?: string | number;
  canonicalAssetId?: string;
  causeCode?: string;
  reason?: string;
  action?: string;
  outcome?: string;
  qaBefore?: QaRepairTelemetryQaSnapshot;
  qaAfter?: QaRepairTelemetryQaSnapshot;
  details?: {
    candidateCount?: number;
    originalQuery?: string;
    repairQuery?: string;
    width?: number;
    height?: number;
    durationSeconds?: number;
  };
}

function sanitizeQaRepairTelemetryText(value?: string): string | null {
  if (!value) return null;
  return value
    .replace(/https?:\/\/[^\s)]+/giu, '[url]')
    .replace(/\b(?:sb_secret_|sk-)[A-Za-z0-9_-]{8,}\b/gu, '[redacted]')
    .slice(0, 1000);
}

/** Build a privacy-conscious append-only row; narration and signed media URLs are never persisted. */
export function toQaRepairTelemetryRow(
  event: QaRepairTelemetryRecord,
  occurredAt = new Date().toISOString()
): Record<string, unknown> {
  const snapshot = (value?: QaRepairTelemetryQaSnapshot) => ({
    status: typeof value?.status === 'string' ? value.status.slice(0, 40) : null,
    score: typeof value?.score === 'number' && Number.isFinite(value.score) ? value.score : null,
    findings: Array.isArray(value?.findings) ? value.findings.slice(0, 30).map((finding) => ({
      code: typeof finding.code === 'string' ? finding.code.slice(0, 100) : null,
      severity: typeof finding.severity === 'string' ? finding.severity.slice(0, 30) : null,
      scene: Number.isInteger(finding.scene) ? finding.scene : null
    })) : []
  });
  const details = event.details || {};
  return {
    repair_id: event.repairId,
    job_id: event.jobId,
    attempt: Math.max(1, Math.trunc(event.attempt)),
    event_type: event.eventType,
    scene_index: Number.isInteger(event.sceneIndex) ? event.sceneIndex : null,
    provider: event.provider || null,
    provider_asset_id: event.providerAssetId === undefined ? null : String(event.providerAssetId).slice(0, 120),
    canonical_asset_id: event.canonicalAssetId?.slice(0, 160) || null,
    cause_code: event.causeCode?.slice(0, 120) || null,
    reason: sanitizeQaRepairTelemetryText(event.reason),
    action: event.action?.slice(0, 120) || null,
    outcome: event.outcome?.slice(0, 80) || null,
    qa_before: snapshot(event.qaBefore),
    qa_after: snapshot(event.qaAfter),
    metadata: {
      candidate_count: Number.isInteger(details.candidateCount) ? details.candidateCount : null,
      original_query: sanitizeQaRepairTelemetryText(details.originalQuery)?.slice(0, 240) || null,
      repair_query: sanitizeQaRepairTelemetryText(details.repairQuery)?.slice(0, 240) || null,
      width: Number.isFinite(details.width) ? details.width : null,
      height: Number.isFinite(details.height) ? details.height : null,
      duration_seconds: Number.isFinite(details.durationSeconds) ? details.durationSeconds : null
    },
    occurred_at: occurredAt
  };
}

export async function recordQaRepairTelemetry(event: QaRepairTelemetryRecord): Promise<boolean> {
  const supabase = getClient();
  if (!supabase) return false;
  try {
    const { error } = await supabase
      .from('short_qa_repair_events')
      .insert(toQaRepairTelemetryRow(event));
    if (error) {
      warnError('recordQaRepairTelemetry', error);
      return false;
    }
    return true;
  } catch (error) {
    console.warn('[Pipeline telemetry] recordQaRepairTelemetry failed:', error instanceof Error ? error.message.slice(0, 300) : 'unknown error');
    return false;
  }
}

export async function recordPipelineEvent(event: PipelineEventRecord): Promise<void> {
  try {
    const supabase = getClient();
    if (!supabase) return;
    const { error } = await supabase.from('short_pipeline_events').insert({
      run_id: event.runId,
      job_id: event.jobId || null,
      event_type: event.eventType,
      scene_index: typeof event.sceneIndex === 'number' ? event.sceneIndex : null,
      payload: event.payload || {},
      occurred_at: new Date().toISOString()
    });
    warnError('recordPipelineEvent', error);
  } catch (error) {
    console.warn('[Pipeline telemetry] recordPipelineEvent threw:', sanitizePipelineTelemetryMessage(error instanceof Error ? error.message : error, 300));
  }
}

export async function recordRetentionMetric(metric: RetentionMetricRecord): Promise<void> {
  const supabase = getClient();
  if (!supabase) return;
  const { error } = await supabase.from('short_retention_metrics').insert({
    run_id: metric.runId || null,
    job_id: metric.jobId || null,
    platform: metric.platform,
    external_video_id: metric.externalVideoId || null,
    hook_text: metric.hookText || null,
    niche: metric.niche || null,
    views: metric.views ?? null,
    average_watch_seconds: metric.averageWatchSeconds ?? null,
    average_completion_rate: metric.averageCompletionRate ?? null,
    retention_1s: metric.retention1s ?? null,
    retention_3s: metric.retention3s ?? null,
    retention_50_percent: metric.retention50Percent ?? null,
    retention_100_percent: metric.retention100Percent ?? null,
    likes: metric.likes ?? null,
    comments: metric.comments ?? null,
    shares: metric.shares ?? null,
    saves: metric.saves ?? null,
    captured_at: metric.capturedAt || new Date().toISOString(),
    raw: metric.raw || {}
  });
  warnError('recordRetentionMetric', error);
}

export async function getLearningSignals(niche: string, limit = 20, platform?: string): Promise<LearningSignal[]> {
  const supabase = getClient();
  if (!supabase) return [];
  let query = supabase
    .from('short_retention_metrics')
    .select('platform,hook_text,average_completion_rate,average_watch_seconds,shares')
    .eq('niche', niche)
    .not('hook_text', 'is', null)
    .order('captured_at', { ascending: false })
    .limit(5000);
  if (platform) query = query.eq('platform', platform);
  const { data, error } = await query;
  if (error) {
    warnError('getLearningSignals', error);
    return [];
  }
  const groups = new Map<string, LearningSignal & { completionTotal: number; watchTotal: number; watchSamples: number; shareTotal: number }>();
  for (const row of data || []) {
    const hookText = String((row as any).hook_text || '').trim();
    const rowPlatform = String((row as any).platform || 'unknown');
    const completion = Number((row as any).average_completion_rate);
    if (!hookText || !Number.isFinite(completion) || completion < 0 || completion > 1) continue;
    const key = `${rowPlatform}\u0000${hookText}`;
    const group = groups.get(key) || {
      platform: rowPlatform, hookText, sampleSize: 0, averageCompletionRate: 0,
      averageWatchSeconds: 0, averageShares: 0, completionTotal: 0, watchTotal: 0, watchSamples: 0, shareTotal: 0
    };
    group.sampleSize += 1;
    group.completionTotal += completion;
    const watch = Number((row as any).average_watch_seconds);
    if (Number.isFinite(watch) && watch >= 0) { group.watchTotal += watch; group.watchSamples += 1; }
    group.shareTotal += Math.max(0, Number((row as any).shares) || 0);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map(({ completionTotal, watchTotal, watchSamples, shareTotal, ...signal }) => ({
      ...signal,
      averageCompletionRate: completionTotal / signal.sampleSize,
      averageWatchSeconds: watchSamples ? watchTotal / watchSamples : 0,
      averageShares: shareTotal / signal.sampleSize
    }))
    .sort((a, b) => b.averageCompletionRate - a.averageCompletionRate)
    .slice(0, Math.min(Math.max(limit, 1), 100));
}
