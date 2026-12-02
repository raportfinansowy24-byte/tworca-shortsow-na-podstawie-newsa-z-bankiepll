import assert from 'node:assert/strict';
import {
  buildSourceEvidenceVisual,
  fillMissingSourceEvidence,
  selectSourceEvidenceForScene,
  resolveStockWithEvidenceFallback,
  resolveStockWithVerifiedEvidenceFallback,
  selectSourceEvidenceForVisual
} from '../src/server/sourceEvidenceVisual';
import { hasCompleteFinanceSceneVisualAssets, isSafeFinanceDataVisualSvg } from '../src/server/sceneContract';

async function run() {
  const sourceText = 'Ceny żywności wzrosły o 4,3 proc. Firma A&B zapowiedziała dalszą analizę kosztów.';
  const sourceEvidence = 'Ceny żywności wzrosły o 4,3 proc.';
  const visual = buildSourceEvidenceVisual(sourceText, sourceEvidence);
  assert.ok(visual, 'a source-verifiable quote should produce a card');
  assert.equal(visual.visualMode, 'data_visual');
  assert.equal(visual.sourceEvidence, sourceEvidence, 'the verified quote must remain attached for downstream QA');
  assert.equal(isSafeFinanceDataVisualSvg(visual.visualSvg), true);
  const visibleText = visual.visualSvg.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ');
  assert.match(visibleText, /Ceny żywności wzrosły o 4,3 proc\./, 'line wrapping must not change the displayed source quote');
  assert.doesNotMatch(visual.visualSvg, /<script|onload=/i);
  assert.equal(buildSourceEvidenceVisual(sourceText, 'Ceny żywności wzrosły o 9,9 proc.'), null, 'a quote not present in the source must never be invented');
  assert.equal(buildSourceEvidenceVisual(sourceText, 'A&B'), null, 'a too-short source fragment is not a sufficient fallback');

  const escaped = buildSourceEvidenceVisual(sourceText, 'Firma A&B zapowiedziała dalszą analizę kosztów.');
  assert.ok(escaped);
  assert.match(escaped.visualSvg, /A&amp;B/, 'source text must be XML-escaped before it enters the SVG');

  const selectedEvidence = selectSourceEvidenceForVisual(
    sourceText,
    ['Źródło: Ceny żywności wzrosły', 'person reading financial news on laptop'],
    'Ceny żywności'
  );
  assert.equal(selectedEvidence, sourceEvidence, 'the selector should choose the exact source sentence that overlaps scene wording');

  const unsupportedClaimScenes = fillMissingSourceEvidence([
    { voiceover_text: 'Orlen przejął bank.', searchKeyword: 'bank acquisition' },
    { voiceover_text: 'Sprawdź szczegóły.' }
  ], 'Orlen opublikował wyniki finansowe za pierwszy kwartał.');
  assert.equal(unsupportedClaimScenes[0].sourceEvidence, undefined, 'auto-fill must not attach a quote that does not support the narrated action');

  const enrichedScenes = fillMissingSourceEvidence([
    { voiceover_text: 'Ceny żywności wzrosły o 4,3 proc.', searchKeyword: 'grocery price labels' },
    { voiceover_text: 'Firma A&B zapowiedziała dalszą analizę kosztów.' },
    { voiceover_text: 'Sprawdź pełny kontekst.' }
  ], sourceText);
  assert.equal(enrichedScenes[0].sourceEvidence, sourceEvidence, 'missing scene evidence is selected from the exact matching source sentence');
  assert.equal(enrichedScenes[1].sourceEvidence, 'Firma A&B zapowiedziała dalszą analizę kosztów.', 'each factual scene receives its own matching source excerpt');
  assert.equal(enrichedScenes[2].sourceEvidence, undefined, 'the final CTA scene is excluded from factual evidence');
  const invalidEvidenceScenes = fillMissingSourceEvidence([
    { voiceover_text: 'Ceny żywności wzrosły o 4,3 proc.', sourceEvidence: 'Ceny żywności wzrosły o 9,9 proc.' },
    { voiceover_text: 'Sprawdź pełny kontekst.' }
  ], sourceText);
  assert.equal(invalidEvidenceScenes[0].sourceEvidence, sourceEvidence, 'invalid model evidence is replaced with a real source excerpt');

  const multiTopicSource = 'Orlen opublikował wyniki finansowe. Dino zatrudniło 100 nowych pracowników.';
  const mismatchedButLiteralEvidence = fillMissingSourceEvidence([
    {
      voiceover_text: 'Dino zatrudniło 100 nowych pracowników.',
      subtitles: 'Dino zatrudniło 100 nowych pracowników.',
      searchKeyword: 'Dino employees hiring',
      sourceEvidence: 'Orlen opublikował wyniki finansowe.'
    },
    { voiceover_text: 'Sprawdź pełny kontekst.' }
  ], multiTopicSource);
  assert.equal(
    mismatchedButLiteralEvidence[0].sourceEvidence,
    'Dino zatrudniło 100 nowych pracowników.',
    'literal evidence from another topic must be replaced with a source excerpt that supports this scene'
  );


  const longEvidenceSentence = 'Przedsiębiorstwa odnotowały superdlugiezlozoneterminologicznywyrazprzekraczajacylimitylayoutu w zestawieniu kosztów operacyjnych za ostatni kwartał.';
  assert.equal(buildSourceEvidenceVisual(longEvidenceSentence, longEvidenceSentence), null,
    'quote-card layout may reject a long unbreakable word without invalidating the factual quote');
  const longEvidenceRepair = fillMissingSourceEvidence([
    { voiceover_text: longEvidenceSentence, subtitles: longEvidenceSentence, searchKeyword: 'operating costs report' },
    { voiceover_text: 'Sprawdź szczegóły.' }
  ], longEvidenceSentence);
  assert.equal(longEvidenceRepair[0].sourceEvidence, longEvidenceSentence,
    'factual evidence auto-fill must not depend on quote-card line wrapping');

  const sourceWithSeveralFacts = 'Dino opublikowało kwartalne wyniki. Dino zatrudniło 100 nowych pracowników w centrum dystrybucyjnym.';
  const hiringScene = {
    voiceover_text: 'Dino zatrudniło 100 nowych pracowników.',
    subtitles: 'Dino zatrudniło 100 nowych pracowników.'
  };
  assert.equal(
    selectSourceEvidenceForScene(sourceWithSeveralFacts, [hiringScene.voiceover_text], hiringScene),
    'Dino zatrudniło 100 nowych pracowników w centrum dystrybucyjnym.',
    'the selector returns a verbatim excerpt that passes factual QA'
  );

  const mixedScenes = [
    ...Array.from({ length: 7 }, (_, index) => ({ source: 'pexels', pexelsId: index + 1 })),
    { ...visual, source: 'data_visual' }
  ];
  assert.equal(hasCompleteFinanceSceneVisualAssets(mixedScenes), true, 'a verified SVG scene can safely coexist with unique stock scenes');

  const fallback = await resolveStockWithEvidenceFallback(
    async () => { throw new Error('no stock candidate passed visual QA'); },
    () => visual
  );
  assert.equal(fallback.kind, 'data_visual');
  if (fallback.kind === 'data_visual') {
    assert.equal(fallback.value.visualSvg, visual.visualSvg);
    assert.match(String((fallback.stockError as Error).message), /visual QA/);
  }

  const selectedFallback = await resolveStockWithVerifiedEvidenceFallback({
    resolveStock: async () => { throw new Error('no stock candidate passed visual QA'); },
    sourceText,
    sourceEvidence: 'Ceny żywności wzrosły o 9,9 proc.',
    hints: ['Ceny żywności wzrosły o 4,3 proc.', 'grocery store price labels'],
    topicHint: 'Ceny żywności'
  });
  assert.equal(selectedFallback.kind, 'data_visual', 'a stock failure should use a verified article quote when the model evidence is invalid');
  if (selectedFallback.kind === 'data_visual') {
    assert.equal(selectedFallback.value.sourceEvidence, sourceEvidence);
    assert.equal(isSafeFinanceDataVisualSvg(selectedFallback.value.visualSvg), true);
  }

  await assert.rejects(
    () => resolveStockWithVerifiedEvidenceFallback({
      resolveStock: async () => { throw new Error('no stock candidate'); },
      sourceText,
      hints: ['Crypto staking yield on a laptop'],
      topicHint: 'Crypto staking'
    }),
    /no stock candidate/,
    'the fallback must preserve the stock error when no relevant, source-verifiable quote exists'
  );

  let fallbackBuilt = false;
  const stockResult = await resolveStockWithEvidenceFallback(
    async () => ({ stockId: 'pexels:42' }),
    () => { fallbackBuilt = true; return visual; }
  );
  assert.deepEqual(stockResult, { kind: 'stock', value: { stockId: 'pexels:42' } });
  assert.equal(fallbackBuilt, false, 'successful stock remains preferred over a data card');

  await assert.rejects(
    () => resolveStockWithEvidenceFallback(
      async () => { throw new Error('no stock candidate'); },
      () => buildSourceEvidenceVisual(sourceText, 'This statement is not in the article.')
    ),
    /no stock candidate/
  );

  console.log('Source evidence visual fallback tests passed');
}

void run();
