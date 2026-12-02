import assert from 'node:assert/strict';
import {
  buildAutopilotPreflightPlan,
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

console.log('Pipeline telemetry preflight tests passed');
