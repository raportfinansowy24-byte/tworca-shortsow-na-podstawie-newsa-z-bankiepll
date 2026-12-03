import assert from 'node:assert/strict';
import {
  getNextPendingAutopilotRetry,
  getAutopilotRetryDeferredUntil,
  isAutopilotRetryDue,
  isPermanentAutopilotSourceError,
  isTransientAutopilotProviderError,
  MAX_AUTOPILOT_ARTICLE_FAILURES,
  isAutopilotRetryExhausted,
  isAutopilotArticlePermanentlyBlocked,
  normalizeAutopilotRetryQueue,
  findLegacyFailedAutopilotArticleUrl,
  isCompatibleNarrationRetryCache,
  recordAutopilotFailure,
  repairUntilPass,
  resolveAutopilotRetry
} from '../src/server/autopilotRetry';

type QaReport = { status: 'pass' | 'review' | 'blocked'; message: string };

const initialReport: QaReport = { status: 'review', message: 'Powtórzone zapytanie wizualne w scenie 7.' };
let reviseCalls = 0;
const repaired = await repairUntilPass<string, QaReport>({
  initialValue: 'storyboard-with-duplicate-query',
  initialReport,
  maxAttempts: 3,
  revise: async (_report, attempt) => {
    reviseCalls += 1;
    return attempt < 2 ? 'still-invalid' : 'unique-storyboard';
  },
  evaluate: (value) => value === 'unique-storyboard'
    ? { status: 'pass', message: 'Unikalne ujęcia.' }
    : { status: 'review', message: 'Zapytanie nadal jest powtórzone.' },
  sleep: async () => {}
});
assert.equal(repaired.passed, true, 'pętla ma kontynuować poprawki aż do uzyskania PASS');
assert.equal(repaired.attempts, 2);
assert.equal(reviseCalls, 2);
assert.equal(repaired.value, 'unique-storyboard');

let defaultRepairCalls = 0;
const repairedWithDefaultLimit = await repairUntilPass<string, QaReport>({
  initialValue: 'always-invalid',
  initialReport,
  revise: async (_report, attempt) => {
    defaultRepairCalls += 1;
    return attempt < 3 ? 'still-invalid-' + attempt : 'eventually-valid';
  },
  evaluate: (value) => value === 'eventually-valid'
    ? { status: 'pass', message: 'PASS po kolejnej poprawce.' }
    : initialReport,
  sleep: async () => {}
});
assert.equal(repairedWithDefaultLimit.passed, true, 'domyślna pętla może osiągnąć PASS w granicy trzech poprawek');
assert.equal(repairedWithDefaultLimit.attempts, 3, 'domyślny budżet pojedynczego joba wynosi trzy poprawki');
assert.equal(defaultRepairCalls, 3, 'model nie przekracza trzech poprawek w jednym jobie');

let boundedDefaultCalls = 0;
const boundedDefault = await repairUntilPass<string, QaReport>({
  initialValue: 'blocked',
  initialReport,
  revise: async () => { boundedDefaultCalls += 1; return 'still-blocked'; },
  evaluate: () => initialReport,
  sleep: async () => {}
});
assert.equal(boundedDefault.passed, false, 'nieusuwalny blocker kończy pojedynczy job po wyczerpaniu budżetu');
assert.equal(boundedDefault.attempts, 3);
assert.equal(boundedDefaultCalls, 3);

let previousErrorObserved = false;
const repairedAfterTransientError = await repairUntilPass<string, QaReport>({
  initialValue: 'broken',
  initialReport,
  maxAttempts: 3,
  revise: async (_report, attempt, previousError) => {
    if (attempt === 1) throw new Error('timeout dostawcy modelu');
    previousErrorObserved = previousError === 'timeout dostawcy modelu';
    return 'fixed';
  },
  evaluate: (value) => value === 'fixed'
    ? { status: 'pass', message: 'PASS' }
    : initialReport,
  sleep: async () => {}
});
assert.equal(repairedAfterTransientError.passed, true, 'błąd techniczny poprawki nie może zakończyć całej próby');
assert.equal(repairedAfterTransientError.attempts, 2);
assert.equal(repairedAfterTransientError.errors.length, 1);
assert.equal(previousErrorObserved, true, 'kolejna poprawka otrzymuje informację o poprzednim błędzie');

const exhausted = await repairUntilPass<string, QaReport>({
  initialValue: 'always-invalid',
  initialReport,
  maxAttempts: 3,
  revise: async () => 'still-invalid',
  evaluate: () => initialReport,
  sleep: async () => {}
});
assert.equal(exhausted.passed, false);
assert.equal(exhausted.attempts, 3, 'jawny limit jest dostępny wyłącznie dla kontrolowanych wywołań/testów');
assert.equal(exhausted.value, 'still-invalid');



let repeatedFailureCalls = 0;
const repeatedFailureResult = await repairUntilPass<string, QaReport>({
  initialValue: 'still-invalid',
  initialReport,
  maxAttempts: 3,
  revise: async () => {
    repeatedFailureCalls += 1;
    throw new Error('Generator AI nie zwrócił poprawnego scenariusza');
  },
  evaluate: () => initialReport,
  sleep: async () => {}
});
assert.equal(repeatedFailureResult.passed, false);
assert.equal(repeatedFailureResult.attempts, 2, 'identical consecutive technical failures stop further paid repair calls');
assert.equal(repeatedFailureCalls, 2);
assert.equal(repeatedFailureResult.errors.length, 2);

const cacheExpected = {
  text: 'Rynek rośnie. Sprawdź szczegóły.',
  language: 'pl',
  voiceId: 'voice-123',
  speed: 1
};
const cacheMetadata = {
  ...cacheExpected,
  durationSeconds: 3.4,
  wordTimings: [
    { word: 'Rynek', start: 0, end: 0.5 },
    { word: 'rośnie.', start: 0.5, end: 1.2 },
    { word: 'Sprawdź', start: 1.3, end: 2 },
    { word: 'szczegóły.', start: 2, end: 3.3 }
  ]
};
assert.equal(isCompatibleNarrationRetryCache(cacheMetadata, cacheExpected), true, 'cache audio można wykorzystać tylko dla dokładnie tego samego tekstu i profilu głosu');
assert.equal(isCompatibleNarrationRetryCache({ ...cacheMetadata, text: 'Inny tekst' }, cacheExpected), false);
assert.equal(isCompatibleNarrationRetryCache({ ...cacheMetadata, voiceId: 'different-voice' }, cacheExpected), false);
assert.equal(isCompatibleNarrationRetryCache({ ...cacheMetadata, speed: 0.9 }, cacheExpected), false);
assert.equal(isCompatibleNarrationRetryCache({ ...cacheMetadata, wordTimings: [] }, cacheExpected), false);
assert.equal(isCompatibleNarrationRetryCache({ ...cacheMetadata, wordTimings: cacheMetadata.wordTimings.map((timing, index) => index === 2 ? { ...timing, word: 'inne' } : timing) }, cacheExpected), false);
assert.equal(isCompatibleNarrationRetryCache({ ...cacheMetadata, durationSeconds: 0 }, cacheExpected), false);


const legacyFailureUrl = 'https://www.bankier.pl/wiadomosc/legacy-failed';
assert.equal(findLegacyFailedAutopilotArticleUrl({
  lastRunStatus: 'failed',
  processedUrls: [legacyFailureUrl, 'https://www.bankier.pl/wiadomosc/older'],
  history: [{ articleLink: 'https://www.bankier.pl/wiadomosc/completed', status: 'completed' }],
  retryQueue: []
}), legacyFailureUrl, 'odzyskaj ostatni news oznaczony jako processed przez starszą wersję przed QA');
assert.equal(findLegacyFailedAutopilotArticleUrl({
  lastRunStatus: 'failed',
  lastRunArticle: { link: legacyFailureUrl },
  processedUrls: [],
  history: [],
  retryQueue: []
}), legacyFailureUrl, 'preferuj stabilny link ostatniego artykułu, jeśli jest zapisany');
assert.equal(findLegacyFailedAutopilotArticleUrl({
  lastRunStatus: 'failed',
  processedUrls: [legacyFailureUrl],
  history: [{ articleLink: legacyFailureUrl, status: 'completed' }],
  retryQueue: []
}), null, 'nigdy nie ponawiaj artykułu z potwierdzonym udanym renderem');
assert.equal(findLegacyFailedAutopilotArticleUrl({
  lastRunStatus: 'completed',
  processedUrls: [legacyFailureUrl],
  history: [],
  retryQueue: []
}), null, 'nie odzyskuj artykułu po udanym ostatnim przebiegu');
assert.equal(findLegacyFailedAutopilotArticleUrl({
  lastRunStatus: 'failed',
  processedUrls: [legacyFailureUrl],
  history: [],
  retryQueue: [{ article: { title: 'retry', link: legacyFailureUrl }, failedAttempts: 1, status: 'pending', lastError: 'failed', firstFailedAt: '2026-11-14T00:00:00.000Z', lastFailedAt: '2026-11-14T00:00:00.000Z' }]
}), null, 'nie duplikuj migracji, gdy kolejka retry już istnieje');

const article = {
  title: 'Powtórzone ujęcia w materiale o rynku',
  link: 'https://www.bankier.pl/wiadomosc/retry-test',
  description: 'Opis źródłowego artykułu.',
  category: 'Wiadomości'
};
let queue = recordAutopilotFailure([], article, 'QA odrzuciło storyboard', 'job-1', '2026-11-14T00:00:00.000Z');
assert.equal(queue.length, 1);
assert.equal(queue[0].failedAttempts, 1);
assert.equal(queue[0].status, 'pending');
assert.equal(getNextPendingAutopilotRetry(queue)?.article.link, article.link);

const sourceAccessDenied = 'Bankier.pl zwrócił HTTP 403 podczas pobierania pełnej treści artykułu.';
assert.equal(isPermanentAutopilotSourceError(sourceAccessDenied), true, 'Bankier article access denial is terminal');
assert.equal(isTransientAutopilotProviderError(sourceAccessDenied), false, 'HTTP 403 must not be deferred as a temporary outage');
const blockedSourceQueue = recordAutopilotFailure([], article, sourceAccessDenied, undefined, '2026-12-02T12:00:00.000Z', { terminalReason: 'source_access_denied' });
assert.equal(blockedSourceQueue[0].failedAttempts, 1, 'the actual failed run remains visible');
assert.equal(blockedSourceQueue[0].status, 'exhausted', 'a permanent source denial is terminal after one failed fetch');
assert.equal(blockedSourceQueue[0].terminalReason, 'source_access_denied');
assert.equal(getNextPendingAutopilotRetry(blockedSourceQueue), null, 'a forbidden article is not retried automatically');
const staleBlockedSource = {
  ...blockedSourceQueue[0],
  status: 'pending' as const
};
const normalizedBlockedSource = normalizeAutopilotRetryQueue([staleBlockedSource])[0];
assert.equal(normalizedBlockedSource.status, 'exhausted', 'terminal source denials stay blocked after a state reload');
assert.equal(getNextPendingAutopilotRetry([staleBlockedSource]), null, 'terminalReason blocks retry even if persisted status is stale');
assert.equal(isAutopilotArticlePermanentlyBlocked(article.link, blockedSourceQueue), true, 'a source denied with HTTP 403 is excluded from future article selection');
assert.equal(isAutopilotArticlePermanentlyBlocked('https://www.bankier.pl/wiadomosc/other', blockedSourceQueue), false, 'unrelated articles remain eligible');
assert.equal(isAutopilotArticlePermanentlyBlocked('', blockedSourceQueue), false, 'missing URLs are not accidentally blocked');

const transientProviderFailure = 'Dostawca zwrócił HTTP 503 podczas pobierania treści.';
assert.equal(isTransientAutopilotProviderError(transientProviderFailure), true);
assert.equal(isTransientAutopilotProviderError('Shorts Editor QA nie uzyskało statusu pass'), false);
assert.equal(
  isTransientAutopilotProviderError('Generator AI nie zwrócił poprawnego scenariusza; nie tworzę wersji, która mogłaby pominąć komentarz.'),
  false,
  'malformed AI script output is a failed run, not a provider outage eligible for endless cooldown retries'
);
const deferredQueue = recordAutopilotFailure(queue, article, transientProviderFailure, undefined, '2026-12-02T12:00:00.000Z', { countFailure: false, transient: true, deferMs: 6 * 60 * 60 * 1000 });
assert.equal(deferredQueue[0].failedAttempts, 1, 'provider outage must not consume editorial failure budget');
assert.equal(deferredQueue[0].transientAttempts, 1, 'transient failures use a separate bounded counter');
let boundedTransientQueue = deferredQueue;
for (let attempt = 2; attempt <= 3; attempt += 1) {
  boundedTransientQueue = recordAutopilotFailure(
    boundedTransientQueue, article, transientProviderFailure, undefined,
    '2026-12-02T' + String(12 + attempt).padStart(2, '0') + ':00:00.000Z',
    { countFailure: false, transient: true, deferMs: 6 * 60 * 60 * 1000 }
  );
}
assert.equal(boundedTransientQueue[0].failedAttempts, 1, 'transient failures do not consume the editorial failure budget');
assert.equal(boundedTransientQueue[0].transientAttempts, 3, 'transient retry counter is capped at three');
assert.equal(boundedTransientQueue[0].status, 'exhausted', 'repeated transient failures stop automatic retries');
assert.equal(boundedTransientQueue[0].terminalReason, 'transient_retry_limit');
assert.equal(getNextPendingAutopilotRetry(boundedTransientQueue), null, 'transient retry exhaustion cannot loop indefinitely');
assert.equal(isAutopilotArticlePermanentlyBlocked(article.link, boundedTransientQueue), true, 'exhausted transient source is not automatically reselected');
assert.equal(deferredQueue[0].status, 'pending');
assert.equal(isAutopilotRetryDue(deferredQueue[0], Date.parse('2026-12-02T13:00:00.000Z')), false);
assert.equal(isAutopilotRetryDue(deferredQueue[0], Date.parse('2026-12-02T18:00:00.000Z')), true);
assert.equal(getAutopilotRetryDeferredUntil(deferredQueue[0], Date.parse('2026-12-02T13:00:00.000Z')), '2026-12-02T18:00:00.000Z', 'cooldown exposes its exact resume deadline');
assert.equal(getAutopilotRetryDeferredUntil(deferredQueue[0], Date.parse('2026-12-02T18:00:00.000Z')), null, 'expired cooldown no longer blocks manual retry');
assert.equal(getNextPendingAutopilotRetry(deferredQueue, Date.parse('2026-12-02T13:00:00.000Z')), null, 'bulk retry selector skips entries inside provider cooldown');

for (let attempt = 2; attempt <= MAX_AUTOPILOT_ARTICLE_FAILURES; attempt += 1) {
  queue = recordAutopilotFailure(
    queue,
    article,
    'Nieudany przebieg numer ' + attempt,
    'job-' + attempt,
    '2026-11-14T00:' + String(attempt).padStart(2, '0') + ':00.000Z'
  );
}
assert.equal(queue[0].failedAttempts, MAX_AUTOPILOT_ARTICLE_FAILURES);
assert.equal(queue[0].status, 'exhausted', 'artykuł zostaje trwale wyłączony po trzech nieudanych przebiegach');
assert.equal(getNextPendingAutopilotRetry(queue), null, 'wyczerpany artykuł nie wraca do kolejki automatycznych ponowień');

const legacyExhaustedEntry = { ...queue[0], status: 'exhausted' as const, failedAttempts: 27 };
const migratedLegacyQueue = normalizeAutopilotRetryQueue([legacyExhaustedEntry]);
assert.equal(migratedLegacyQueue[0].status, 'exhausted', 'wyczerpany wpis pozostaje wyłączony również po restarcie');
assert.equal(migratedLegacyQueue[0].failedAttempts, 27, 'migracja zachowuje licznik prób');
assert.equal(getNextPendingAutopilotRetry(migratedLegacyQueue), null, 'restart nie reaktywuje wyczerpanego artykułu');

const stalePendingEntry = { ...legacyExhaustedEntry, status: 'pending' as const, failedAttempts: 4 };
const normalizedStaleEntry = normalizeAutopilotRetryQueue([stalePendingEntry])[0];
assert.equal(normalizedStaleEntry.status, 'exhausted', 'stary wpis pending ponad limitem staje się terminalny');
assert.equal(isAutopilotRetryExhausted(normalizedStaleEntry), true);
assert.equal(getNextPendingAutopilotRetry([stalePendingEntry]), null, 'licznik ponad limitem blokuje retry nawet przed normalizacją');

queue = resolveAutopilotRetry(queue, article.link);
assert.equal(queue.length, 0, 'udany render usuwa artykuł z kolejki ponowień');
console.log('Autopilot retry tests passed');
