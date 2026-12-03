import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  selectAccessibleAutopilotArticle,
  type AutopilotArticleCandidate
} from '../src/server/autopilotArticleSelection';
import {
  getAutopilotFailureQueueOptions,
  isAutopilotArticlePermanentlyBlocked,
  isAutopilotRetryDue,
  isPermanentAutopilotSourceError,
  recordAutopilotFailure,
  type AutopilotRetryEntry
} from '../src/server/autopilotRetry';
import { buildAutopilotPreflightPlan } from '../src/server/pipelineTelemetry';

interface TestArticle extends AutopilotArticleCandidate {
  title: string;
  link: string;
  description: string;
}

interface TestScore {
  totalScore: number;
}

const article = (id: string): TestArticle => ({
  title: 'Artykuł ' + id,
  link: 'https://www.bankier.pl/wiadomosc/' + id,
  description: 'Opis ' + id
});
const fullText = {
  text: 'Pełna treść artykułu, której użyje kontrola źródła. '.repeat(12),
  source: 'article-html',
  characterCount: 600
};
const denied = new Error('Bankier.pl zwrócił HTTP 403 podczas pobierania pełnej treści artykułu.');
const now = '2026-12-03T08:00:00.000Z';

function makeHistoryWriter(history: Array<{ status: string; job_id: null; plan: Record<string, unknown> }>) {
  return async (error: unknown) => {
    const plan = buildAutopilotPreflightPlan({
      stage: 'storyboard_generation',
      slotTrigger: 'test-render',
      error
    });
    history.push({ status: 'failed', job_id: null, plan });
  };
}

function queuePermanentFailure(queue: AutopilotRetryEntry[], failedArticle: TestArticle, error: string) {
  return recordAutopilotFailure(
    queue,
    failedArticle,
    error,
    undefined,
    now,
    getAutopilotFailureQueueOptions(error)
  );
}

// 1) A 403 article is marked terminal and the next accessible article is selected.
{
  const first = article('first-403');
  const second = article('second-ok');
  let retryQueue: AutopilotRetryEntry[] = [];
  const attemptedUrls: string[] = [];
  const selectedTitles: string[] = [];
  const result = await selectAccessibleAutopilotArticle<TestArticle, TestScore>({
    articles: [first, second],
    isBlocked: (url) => isAutopilotArticlePermanentlyBlocked(url, retryQueue),
    selectCandidate: async (eligible) => ({
      selectedArticle: eligible[0],
      viralityScore: { totalScore: 90 },
      selectionSource: 'test-selector'
    }),
    extractRssArticleText: () => null,
    fetchArticleText: async (url) => {
      attemptedUrls.push(url);
      if (url === first.link) throw denied;
      return fullText;
    },
    isPermanentSourceError: isPermanentAutopilotSourceError,
    onCandidateSelected: ({ selectedArticle }) => { selectedTitles.push(selectedArticle.title); },
    onPermanentSourceFailure: (failedArticle, error) => {
      retryQueue = queuePermanentFailure(retryQueue, failedArticle, error);
    },
    onFailure: () => assert.fail('success after skipping one 403 must not persist a failed preflight')
  });

  assert.deepEqual(attemptedUrls, [first.link, second.link]);
  assert.deepEqual(selectedTitles, [first.title, second.title]);
  assert.equal(result.candidate.link, second.link);
  assert.equal(result.articleSource, fullText);
  assert.equal(retryQueue.length, 1);
  assert.equal(retryQueue[0].status, 'exhausted');
  assert.equal(retryQueue[0].terminalReason, 'source_access_denied');
}

// 2) When every selected article is denied, stop at the bounded attempt count and persist one preflight failure without a job.
{
  const articles = [article('403-a'), article('403-b')];
  let retryQueue: AutopilotRetryEntry[] = [];
  const history: Array<{ status: string; job_id: null; plan: Record<string, unknown> }> = [];
  const attemptedUrls: string[] = [];

  await assert.rejects(
    () => selectAccessibleAutopilotArticle<TestArticle, TestScore>({
      articles,
      maxSourceAttempts: 2,
      isBlocked: (url) => isAutopilotArticlePermanentlyBlocked(url, retryQueue),
      selectCandidate: async (eligible) => ({
        selectedArticle: eligible[0],
        viralityScore: { totalScore: 50 },
        selectionSource: 'test-selector'
      }),
      extractRssArticleText: () => null,
      fetchArticleText: async (url) => {
        attemptedUrls.push(url);
        throw denied;
      },
      isPermanentSourceError: isPermanentAutopilotSourceError,
      onPermanentSourceFailure: (failedArticle, error) => {
        retryQueue = queuePermanentFailure(retryQueue, failedArticle, error);
      },
      onFailure: makeHistoryWriter(history)
    }),
    /maksymalnie 2 wybranych artykułów.*HTTP 403/
  );

  assert.deepEqual(attemptedUrls, articles.map((item) => item.link), 'próby muszą być ograniczone do dwóch newsów');
  assert.equal(retryQueue.length, 2);
  assert.ok(retryQueue.every((item) => item.status === 'exhausted' && item.terminalReason === 'source_access_denied'));
  assert.equal(history.length, 1, 'zapisz jeden nieudany preflight całego przebiegu');
  assert.equal(history[0].status, 'failed');
  assert.equal(history[0].job_id, null, 'preflight nie tworzy render joba');
  assert.equal(history[0].plan.phase, 'preflight');
  assert.equal(history[0].plan.stage, 'storyboard_generation');
}

// 3) A transient provider error does not become a permanent 403; retry is delayed and capped.
{
  const candidate = article('transient-503');
  const providerError = new Error('Dostawca zwrócił HTTP 503 podczas pobierania treści.');
  let retryQueue: AutopilotRetryEntry[] = [];
  const history: Array<{ status: string; job_id: null; plan: Record<string, unknown> }> = [];

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await assert.rejects(
      () => selectAccessibleAutopilotArticle<TestArticle, TestScore>({
        articles: [candidate],
        isBlocked: (url) => isAutopilotArticlePermanentlyBlocked(url, retryQueue),
        selectCandidate: async (eligible) => ({
          selectedArticle: eligible[0],
          viralityScore: { totalScore: 40 },
          selectionSource: 'test-selector'
        }),
        extractRssArticleText: () => null,
        fetchArticleText: async () => { throw providerError; },
        isPermanentSourceError: isPermanentAutopilotSourceError,
        onFailure: makeHistoryWriter(history)
      }),
      /HTTP 503/
    );

    const failedAt = new Date(Date.parse(now) + (attempt - 1) * 60 * 60 * 1000).toISOString();
    retryQueue = recordAutopilotFailure(
      retryQueue,
      candidate,
      providerError.message,
      undefined,
      failedAt,
      getAutopilotFailureQueueOptions(providerError.message)
    );
    if (attempt === 1) {
      assert.equal(retryQueue[0].failedAttempts, 0, 'awaria dostawcy nie zużywa limitu redakcyjnych prób');
      assert.equal(retryQueue[0].transientAttempts, 1);
      assert.equal(retryQueue[0].deferredUntil, '2026-12-03T14:00:00.000Z');
      assert.equal(isAutopilotRetryDue(retryQueue[0], Date.parse('2026-12-03T09:00:00.000Z')), false);
    }
  }

  assert.equal(retryQueue[0].transientAttempts, 3);
  assert.equal(retryQueue[0].status, 'exhausted');
  assert.equal(retryQueue[0].terminalReason, 'transient_retry_limit');
  assert.equal(history.length, 3);
  assert.ok(history.every((item) => item.status === 'failed' && item.job_id === null));
}

// 4) The production flow must pass storyboard QA before creating a job or starting the renderer.
{
  const serverSource = readFileSync('server.ts', 'utf8');
  const qaGate = serverSource.indexOf('if (!qaRepairResult.passed)');
  const jobIdCreation = serverSource.indexOf('const jobId = `job_auto_', qaGate);
  const jobStoreInsert = serverSource.indexOf('jobsStore.set(jobId, newJob)', jobIdCreation);
  const rendererStart = serverSource.indexOf('processCombineScenesJob(jobId, payload, baseUrl)', jobStoreInsert);

  assert.ok(qaGate >= 0, 'musi istnieć jawna bramka QA');
  assert.ok(jobIdCreation > qaGate, 'jobId nie może powstać przed PASS storyboardu');
  assert.ok(jobStoreInsert > jobIdCreation, 'wpis do jobsStore powstaje dopiero po bramce QA');
  assert.ok(rendererStart > jobStoreInsert, 'renderer startuje dopiero po pozytywnej kontroli QA i utworzeniu joba');

  const sourceFailureCallbackStart = serverSource.indexOf('onFailure: async (sourceError) => {');
  const sourceFailureCallbackEnd = serverSource.indexOf('\n        }\n      });', sourceFailureCallbackStart);
  const sourceFailureCallback = serverSource.slice(sourceFailureCallbackStart, sourceFailureCallbackEnd);
  assert.match(sourceFailureCallback, /await persistAutopilotPreflight\('failed', telemetryError\)/);
  assert.match(sourceFailureCallback, /updatePipelineRunStatus\(pipelineRunId, 'failed', undefined,/);
  assert.match(sourceFailureCallback, /preflight: true/);

  const retryQueueFunctionStart = serverSource.indexOf('function queueFailedAutopilotArticle(');
  const retryQueueFunctionEnd = serverSource.indexOf('\nfunction markAutopilotArticleCompleted', retryQueueFunctionStart);
  const retryQueueFunction = serverSource.slice(retryQueueFunctionStart, retryQueueFunctionEnd);
  assert.match(retryQueueFunction, /getAutopilotFailureQueueOptions\(error\)/, 'produkcja musi używać tej samej testowanej polityki cooldownu');
}

console.log('Autopilot article selection integration tests passed');
