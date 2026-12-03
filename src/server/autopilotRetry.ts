import { MAX_AUTOPILOT_ARTICLE_FAILURES } from '../config/autopilotLimits';

export { MAX_AUTOPILOT_ARTICLE_FAILURES };
export const MAX_STORYBOARD_QA_REPAIR_ATTEMPTS = 3;
export const MAX_AUTOPILOT_RETRY_QUEUE_SIZE = 50;
export const MAX_AUTOPILOT_TRANSIENT_RETRIES = 3;

export interface RetryableAutopilotArticle {
  title: string;
  link: string;
  description?: string;
  summary?: string;
  category?: string;
  pubDate?: string;
  imageUrl?: string | null;
  articleText?: string;
  articleTextSource?: 'rss-content';
}

export interface AutopilotRetryEntry {
  article: RetryableAutopilotArticle;
  /** Number of failed full-run attempts. 1 means the initial run failed and one retry is pending. */
  failedAttempts: number;
  status: 'pending' | 'exhausted';
  lastError: string;
  firstFailedAt: string;
  lastFailedAt: string;
  lastFailedJobId?: string;
  retryPayloadJobId?: string;
  deferredUntil?: string;
  /** Consecutive transient provider failures; separate from editorial/full-run failures. */
  transientAttempts?: number;
  terminalReason?: 'source_access_denied' | 'transient_retry_limit';
}

export function recordAutopilotFailure(
  entries: AutopilotRetryEntry[],
  article: RetryableAutopilotArticle,
  error: string,
  jobId?: string,
  now = new Date().toISOString(),
  options: { countFailure?: boolean; deferMs?: number; transient?: boolean; terminalReason?: 'source_access_denied' | 'transient_retry_limit' } = {}
): AutopilotRetryEntry[] {
  const key = String(article.link || article.title || '').trim();
  if (!key) return entries;

  const previous = entries.find((entry) =>
    String(entry.article?.link || entry.article?.title || '').trim() === key
  );
  const countFailure = options.countFailure !== false;
  const failedAttempts = (previous?.failedAttempts || 0) + (countFailure ? 1 : 0);
  const transientAttempts = (previous?.transientAttempts || 0) + (options.transient ? 1 : 0);
  const transientLimitReached = transientAttempts >= MAX_AUTOPILOT_TRANSIENT_RETRIES;
  const terminalReason = options.terminalReason || previous?.terminalReason || (transientLimitReached ? 'transient_retry_limit' : undefined);
  const deferredUntil = Number(options.deferMs) > 0
    ? new Date(Date.parse(now) + Number(options.deferMs)).toISOString()
    : undefined;
  const next: AutopilotRetryEntry = {
    article: { ...article },
    failedAttempts,
    status: terminalReason || failedAttempts >= MAX_AUTOPILOT_ARTICLE_FAILURES ? 'exhausted' : 'pending',
    lastError: String(error || 'Nieznany błąd').slice(0, 3000),
    firstFailedAt: previous?.firstFailedAt || now,
    lastFailedAt: now,
    ...(jobId ? { lastFailedJobId: jobId, retryPayloadJobId: jobId } : previous?.lastFailedJobId ? { lastFailedJobId: previous.lastFailedJobId } : {}),
    ...(!jobId && previous?.retryPayloadJobId ? { retryPayloadJobId: previous.retryPayloadJobId } : {}),
    ...(deferredUntil ? { deferredUntil } : previous?.deferredUntil ? { deferredUntil: previous.deferredUntil } : {}),
    ...(transientAttempts > 0 ? { transientAttempts } : {}),
    ...(terminalReason ? { terminalReason } : {})
  };

  return [next, ...entries.filter((entry) =>
    String(entry.article?.link || entry.article?.title || '').trim() !== key
  )].slice(0, MAX_AUTOPILOT_RETRY_QUEUE_SIZE);
}

export interface LegacyAutopilotFailureState {
  lastRunStatus?: string;
  lastRunArticle?: { link?: string | null } | null;
  processedUrls?: string[];
  history?: Array<{ articleLink?: string; status?: string }>;
  retryQueue?: AutopilotRetryEntry[];
}

/**
 * Before the retry queue existed, the scheduler marked a selected article as
 * processed before QA. Recover only the most recent failed item, and only when
 * no successful history record proves that it already rendered.
 */
export function findLegacyFailedAutopilotArticleUrl(
  state: LegacyAutopilotFailureState
): string | null {
  if (state.lastRunStatus !== 'failed' || (state.retryQueue || []).length > 0) return null;
  const candidateLink = String(
    state.lastRunArticle?.link || state.processedUrls?.[0] || ''
  ).trim();
  if (!candidateLink) return null;
  const alreadyCompleted = (state.history || []).some((entry) =>
    entry.articleLink === candidateLink && entry.status === 'completed'
  );
  return alreadyCompleted ? null : candidateLink;
}

export function isAutopilotRetryExhausted(
  entry: Pick<AutopilotRetryEntry, 'status' | 'failedAttempts' | 'terminalReason'>
): boolean {
  return entry.status === 'exhausted' || Boolean(entry.terminalReason) ||
    !Number.isFinite(entry.failedAttempts) ||
    entry.failedAttempts >= MAX_AUTOPILOT_ARTICLE_FAILURES;
}

/** True when a source URL has a terminal failure recorded in the retry queue. */
export function isAutopilotArticlePermanentlyBlocked(
  articleUrl: string,
  entries: AutopilotRetryEntry[]
): boolean {
  const key = String(articleUrl || '').trim();
  if (!key) return false;
  return entries.some((entry) =>
    String(entry.article?.link || '').trim() === key &&
    (Boolean(entry.terminalReason) || entry.status === 'exhausted' ||
      !Number.isFinite(entry.failedAttempts) ||
      entry.failedAttempts >= MAX_AUTOPILOT_ARTICLE_FAILURES)
  );
}

export function isAutopilotRetryPending(
  entry: Pick<AutopilotRetryEntry, 'status' | 'failedAttempts' | 'terminalReason'>
): boolean {
  return entry.status === 'pending' && !isAutopilotRetryExhausted(entry);
}

export function isAutopilotRetryDue(
  entry: Pick<AutopilotRetryEntry, 'status' | 'failedAttempts' | 'deferredUntil' | 'terminalReason'>,
  now = Date.now()
): boolean {
  if (!isAutopilotRetryPending(entry)) return false;
  if (!entry.deferredUntil) return true;
  const deferredAt = Date.parse(entry.deferredUntil);
  return !Number.isFinite(deferredAt) || deferredAt <= now;
}

/** Return the active provider cooldown deadline, if this retry is still deferred. */
export function getAutopilotRetryDeferredUntil(
  entry: Pick<AutopilotRetryEntry, 'status' | 'failedAttempts' | 'deferredUntil'>,
  now = Date.now()
): string | null {
  if (!isAutopilotRetryPending(entry) || !entry.deferredUntil) return null;
  const deferredAt = Date.parse(entry.deferredUntil);
  return Number.isFinite(deferredAt) && deferredAt > now ? entry.deferredUntil : null;
}

export function isPermanentAutopilotSourceError(error: string): boolean {
  return /Bankier\.pl zwrócił HTTP\s*403 podczas pobierania pełnej treści artykułu/iu.test(String(error || ''));
}

export interface AutopilotFailureQueueOptions {
  countFailure: boolean;
  transient: boolean;
  deferMs: number;
  terminalReason?: 'source_access_denied';
}

/** Keep permanent access denials terminal and provider outages on a bounded six-hour retry cooldown. */
export function getAutopilotFailureQueueOptions(error: string): AutopilotFailureQueueOptions {
  const transient = isTransientAutopilotProviderError(error);
  return {
    countFailure: !transient,
    transient,
    deferMs: transient ? 6 * 60 * 60 * 1000 : 0,
    ...(isPermanentAutopilotSourceError(error) ? { terminalReason: 'source_access_denied' as const } : {})
  };
}

export function isTransientAutopilotProviderError(error: string): boolean {
  // HTTP 403 is an access/permission denial, not a transient provider outage.
  return /HTTP\s*(?:408|425|429|5\d\d)|timeout|timed?\s*out|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|fetch failed|network error|provider.*(?:unavailable|overload|rate.?limit)/iu.test(String(error || ''));
}

/**
 * Normalize persisted retry entries so stale `pending` rows over the finite cap
 * cannot become retryable after a deploy or restart.
 */
export function normalizeAutopilotRetryQueue(
  entries: AutopilotRetryEntry[]
): AutopilotRetryEntry[] {
  return entries.map((entry) => {
    const failedAttempts = Number.isFinite(entry.failedAttempts)
      ? Math.max(0, Math.floor(entry.failedAttempts))
      : MAX_AUTOPILOT_ARTICLE_FAILURES;
    return {
      ...entry,
      failedAttempts,
      status: entry.status === 'exhausted' || Boolean(entry.terminalReason) || failedAttempts >= MAX_AUTOPILOT_ARTICLE_FAILURES
        ? 'exhausted'
        : 'pending'
    };
  });
}

export function getNextPendingAutopilotRetry(
  entries: AutopilotRetryEntry[],
  now = Date.now()
): AutopilotRetryEntry | null {
  return entries.find((entry) => isAutopilotRetryDue(entry, now)) || null;
}

export function resolveAutopilotRetry(
  entries: AutopilotRetryEntry[],
  articleLink: string
): AutopilotRetryEntry[] {
  const key = String(articleLink || '').trim();
  if (!key) return entries;
  return entries.filter((entry) => String(entry.article?.link || '').trim() !== key);
}

export interface NarrationRetryCacheMetadata {
  text: string;
  durationSeconds: number;
  language: string;
  voiceId: string;
  speed: number;
  wordTimings: Array<{ word: string; start: number; end: number }>;
}

export function isCompatibleNarrationRetryCache(
  value: unknown,
  expected: { text: string; language: string; voiceId: string; speed: number }
): value is NarrationRetryCacheMetadata {
  if (!value || typeof value !== 'object') return false;
  const metadata = value as Partial<NarrationRetryCacheMetadata>;
  if (
    metadata.text !== expected.text ||
    metadata.language !== expected.language ||
    metadata.voiceId !== expected.voiceId ||
    !Number.isFinite(metadata.speed) ||
    Math.abs(Number(metadata.speed) - expected.speed) > 0.0001 ||
    !Number.isFinite(metadata.durationSeconds) ||
    Number(metadata.durationSeconds) <= 0 ||
    !Array.isArray(metadata.wordTimings)
  ) return false;

  const expectedWords = expected.text.replace(/\[(?:[^\]]+)\]/gu, ' ').trim().split(/\s+/u).filter(Boolean);
  if (metadata.wordTimings.length !== expectedWords.length) return false;
  const normalizeWord = (word: string) => String(word || '').toLocaleLowerCase('pl-PL')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
  return metadata.wordTimings.every((timing, index) =>
    Boolean(timing) &&
    typeof timing.word === 'string' &&
    normalizeWord(timing.word) === normalizeWord(expectedWords[index]) &&
    Number.isFinite(timing.start) &&
    Number.isFinite(timing.end) &&
    Number(timing.start) >= 0 &&
    Number(timing.end) > Number(timing.start)
  );
}

export interface QaRepairLoopResult<T, R extends { status: string }> {
  value: T;
  report: R;
  attempts: number;
  errors: string[];
  passed: boolean;
}

/**
 * Bound expensive storyboard revisions within one render job.
 * Failed articles remain retryable in the persistent autopilot queue across separate runs;
 * provider failures preserve the current candidate and use capped exponential backoff.
 */
export async function repairUntilPass<T, R extends { status: string }>(options: {
  initialValue: T;
  initialReport: R;
  maxAttempts?: number;
  revise: (report: R, attempt: number, previousError?: string) => Promise<T>;
  evaluate: (value: T) => R;
  onAttempt?: (attempt: number, report: R, previousError?: string) => void;
  sleep?: (delayMs: number) => Promise<void>;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
}): Promise<QaRepairLoopResult<T, R>> {
  const requestedMaxAttempts = options.maxAttempts ?? MAX_STORYBOARD_QA_REPAIR_ATTEMPTS;
  const maxAttempts = requestedMaxAttempts === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Math.floor(requestedMaxAttempts));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 1000);
  const maxRetryDelayMs = Math.max(retryDelayMs, options.maxRetryDelayMs ?? 15_000);
  const sleep = options.sleep ?? ((delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  let consecutiveUnresolvedAttempts = 0;
  let value = options.initialValue;
  let report = options.initialReport;
  let attempts = 0;
  let previousError: string | undefined;
  const errors: string[] = [];

  while (report.status !== 'pass' && attempts < maxAttempts) {
    attempts += 1;
    options.onAttempt?.(attempts, report, previousError);
    try {
      const revisedValue = await options.revise(report, attempts, previousError);
      const revisedReport = options.evaluate(revisedValue);
      value = revisedValue;
      report = revisedReport;
      previousError = undefined;
    } catch (error) {
      previousError = error instanceof Error ? error.message : String(error);
      const repeatedFailure = errors.includes(previousError);
      if (errors.length >= 50) errors.shift();
      errors.push(previousError.slice(0, 1200));
      if (repeatedFailure) break;
    }

    if (report.status !== 'pass') {
      const exponent = Math.min(consecutiveUnresolvedAttempts, 8);
      const delayMs = Math.min(maxRetryDelayMs, retryDelayMs * (2 ** exponent));
      consecutiveUnresolvedAttempts += 1;
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  return {
    value,
    report,
    attempts,
    errors,
    passed: report.status === 'pass'
  };
}
