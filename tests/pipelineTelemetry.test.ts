import assert from 'node:assert/strict';
import {
  buildAutopilotPreflightPlan,
  mapAutopilotPreflightHistoryRow,
  sanitizePipelineTelemetryMessage
} from '../src/server/pipelineTelemetry';

const plan = buildAutopilotPreflightPlan({
  stage: 'storyboard_qa',
  slotTrigger: 'test-render',
  articleTitle: 'RPP utrzymuje stopy procentowe',
  articleUrl: 'https://www.bankier.pl/wiadomosc/rpp-stopy-123?utm_source=private#section',
  selectionSource: 'gemini-primary',
  error: 'Visual QA failed at https://cdn.example/video.mp4?token=hidden sk-1234567890abcdefghijklmnop sb_secret_1234567890abcdef'
});

assert.equal(plan.phase, 'preflight');
assert.equal(plan.stage, 'storyboard_qa');
assert.equal(plan.slotTrigger, 'test-render');
assert.equal(plan.articleTitle, 'RPP utrzymuje stopy procentowe');
assert.equal(plan.articleUrl, 'https://www.bankier.pl/wiadomosc/rpp-stopy-123');
assert.equal(plan.selectionSource, 'gemini-primary');
const errorText = String(plan.error);
assert.match(errorText, /Visual QA failed/);
assert.equal(errorText.includes('https://'), false, 'nie zapisuj URL-i ani podpisanych adresów mediów');
assert.equal(errorText.includes('sk-1234567890'), false, 'redaguj klucze API');
assert.equal(errorText.includes('sb_secret_1234567890'), false, 'redaguj klucze Supabase');

const rejectedUrl = buildAutopilotPreflightPlan({
  stage: 'article_selection',
  slotTrigger: '11:00',
  articleUrl: 'https://bankier.pl.evil.example/news?token=secret'
});
assert.equal(rejectedUrl.articleUrl, null, 'nie zapisuj obcego hosta podszywającego się pod Bankier.pl');

const oversized = sanitizePipelineTelemetryMessage('x'.repeat(5000), 1200);
assert.equal(oversized.length, 1200, 'ogranicz rozmiar zapisywanego komunikatu');
assert.equal(
  sanitizePipelineTelemetryMessage('Bearer abc.def.ghi').includes('abc.def.ghi'),
  false,
  'redaguj tokeny Bearer'
);

const historyEntry = mapAutopilotPreflightHistoryRow({
  id: 'run_autopilot_123',
  created_at: '2026-12-03T00:00:00.000Z',
  job_id: null,
  source: 'autopilot',
  status: 'failed',
  title: 'RPP utrzymuje stopy procentowe',
  plan: {
    phase: 'preflight',
    stage: 'storyboard_qa',
    slotTrigger: 'test-render',
    articleUrl: 'https://www.bankier.pl/wiadomosc/rpp-123?tracking=private',
    error: 'Nie udało się przejść kontroli storyboardu'
  }
});
assert.ok(historyEntry, 'zwróć nieudany preflight bez render joba');
assert.equal(historyEntry.id, 'run_autopilot_123');
assert.equal(historyEntry.stage, 'storyboard_qa');
assert.equal(historyEntry.slotTrigger, 'test-render');
assert.equal(historyEntry.articleUrl, 'https://www.bankier.pl/wiadomosc/rpp-123');
assert.equal(historyEntry.error, 'Nie udało się przejść kontroli storyboardu');
assert.equal(mapAutopilotPreflightHistoryRow({
  id: 'run_with_job',
  created_at: '2026-12-03T00:00:00.000Z',
  job_id: 'render-123',
  source: 'autopilot',
  status: 'failed',
  title: 'Should not be preflight history',
  plan: { phase: 'preflight', stage: 'render_start' }
}), null, 'nie pokazuj przebiegów z utworzonym render jobem');
assert.equal(mapAutopilotPreflightHistoryRow({
  id: 'run_not_preflight',
  created_at: '2026-12-03T00:00:00.000Z',
  job_id: null,
  source: 'autopilot',
  status: 'failed',
  title: 'Not a preflight',
  plan: { phase: 'render' }
}), null, 'odfiltruj awarie renderu');
assert.equal(mapAutopilotPreflightHistoryRow({
  id: 'run_other_source',
  created_at: '2026-12-03T00:00:00.000Z',
  job_id: null,
  source: 'finance-v2',
  status: 'failed',
  title: 'Other source',
  plan: { phase: 'preflight' }
}), null, 'odfiltruj pozostałe źródła');

console.log('Pipeline telemetry preflight tests passed');
