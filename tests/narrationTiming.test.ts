import assert from 'node:assert/strict';
import {
  DEFAULT_SECONDS_PER_SPEECH_UNIT,
  ELEVENLABS_MAX_SINGLE_REQUEST_CHARACTERS,
  getElevenLabsNarrationLimitError,
  NARRATION_ESTIMATE_SAFETY_FACTOR,
  countNarrationSpeechUnits,
  emptyNarrationCalibrationStore,
  estimateNarrationDurationSeconds,
  fitNarrationBeforeTts,
  getCalibratedSecondsPerSpeechUnit,
  getNarrationCalibrationProfileKey,
  parseNarrationCalibrationStore,
  recordNarrationCalibrationSamples
} from '../src/server/narrationTiming';
import { MAX_SHORT_DURATION_SECONDS, MIN_SHORT_DURATION_SECONDS, TARGET_SHORT_DURATION_SECONDS } from '../src/server/sceneContract';

assert.equal(countNarrationSpeechUnits(''), 0);
assert.equal(ELEVENLABS_MAX_SINGLE_REQUEST_CHARACTERS, 4500);
assert.equal(getElevenLabsNarrationLimitError('x'.repeat(4500)), null);
assert.match(getElevenLabsNarrationLimitError('x'.repeat(4501)) || '', /4500/u);
assert.equal(getElevenLabsNarrationLimitError(' x\\ny '), null);
assert.ok(countNarrationSpeechUnits('RPP obniża stopy, a banki zmieniają raty.') > 6);
assert.ok(Math.abs(estimateNarrationDurationSeconds('Dzień dobry.', DEFAULT_SECONDS_PER_SPEECH_UNIT, 1) - 0.928) < 0.001);
assert.ok(estimateNarrationDurationSeconds('Dzień dobry.', 0.4, 1.2) < estimateNarrationDurationSeconds('Dzień dobry.', 0.4, 1));

const profileKey = getNarrationCalibrationProfileKey({ language: 'pl', voiceId: 'voice-1', modelId: 'eleven_multilingual_v2' });
assert.equal(profileKey, 'pl|voice-1|eleven_multilingual_v2');
let calibration = emptyNarrationCalibrationStore();
calibration = recordNarrationCalibrationSamples(calibration, profileKey, [
  { text: 'Raz dwa trzy cztery', durationSeconds: 2, speed: 1 },
  { text: 'Raz dwa trzy cztery', durationSeconds: 2.4, speed: 1 },
  { text: 'Raz dwa trzy cztery', durationSeconds: 2.2, speed: 1 }
]);
assert.ok(Math.abs(
  getCalibratedSecondsPerSpeechUnit(calibration, profileKey) - 0.6 * NARRATION_ESTIMATE_SAFETY_FACTOR
) < 0.001, 'kalibracja wybiera konserwatywny 85. percentyl i dodaje 30% marginesu');
assert.equal(parseNarrationCalibrationStore({ version: 9, profiles: { bad: [0.4] } }).version, 1);
const oneSampleCalibration = recordNarrationCalibrationSamples(emptyNarrationCalibrationStore(), profileKey, [
  { text: 'Raz dwa trzy cztery', durationSeconds: 2.4, speed: 1 }
]);
assert.ok(Math.abs(
  getCalibratedSecondsPerSpeechUnit(oneSampleCalibration, profileKey) - 0.6 * NARRATION_ESTIMATE_SAFETY_FACTOR
) < 0.001, 'już pierwszy pomiar rzeczywistego TTS jest używany bez rozcieńczania medianą defaultu');
const slowSampleCalibration = recordNarrationCalibrationSamples(emptyNarrationCalibrationStore(), profileKey, [
  { text: 'Raz dwa trzy cztery', durationSeconds: 3.2, speed: 1 }
]);
assert.ok(getCalibratedSecondsPerSpeechUnit(slowSampleCalibration, profileKey) > 0.9, 'wolniejsza próbka natychmiast zwiększa estymację');

assert.ok(Math.abs(
  getCalibratedSecondsPerSpeechUnit(emptyNarrationCalibrationStore(), 'missing') -
  DEFAULT_SECONDS_PER_SPEECH_UNIT * NARRATION_ESTIMATE_SAFETY_FACTOR
) < 0.001, 'estymacja bez historii również ma 30% bezpiecznego marginesu');

const base = [2, 2, 2, 2, 2.5, 2.5, 2.5, 2.5];
const shortTexts = [
  'To ważna zmiana dla klientów banków.',
  'To ważna zmiana dla klientów banków.',
  'To ważna zmiana dla klientów banków.',
  'To ważna zmiana dla klientów banków.',
  'To ważna zmiana dla klientów banków.',
  'To ważna zmiana dla klientów banków.',
  'To ważna zmiana dla klientów banków.',
  'Sprawdź szczegóły na stronie raportu.'
];
const noEdit = await fitNarrationBeforeTts({
  sceneTexts: shortTexts,
  baseSceneDurations: base,
  secondsPerSpeechUnit: 0.4,
  speed: 1,
  targetDurationSeconds: TARGET_SHORT_DURATION_SECONDS,
  minimumAcceptableDurationSeconds: MIN_SHORT_DURATION_SECONDS,
  maxTotalDurationSeconds: MAX_SHORT_DURATION_SECONDS,
  revise: async () => { throw new Error('nie powinno wywołać redakcji'); }
});
assert.equal(noEdit.revisionAttempts, 0);
assert.equal(noEdit.reachedTargetDuration, true);

const longTexts = [
  Array.from({ length: 30 }, () => 'konkret').join(' ') + '.',
  ...shortTexts.slice(1)
];

const tooShortTexts = [
  'Krótki fakt.',
  'Krótki fakt.',
  'Krótki fakt.',
  'Krótki fakt.',
  'Krótki fakt.',
  'Krótki fakt.',
  'Krótki fakt.',
  shortTexts[7]
];
let observedExpansionDirection = '';
const expandedNarration = await fitNarrationBeforeTts({
  sceneTexts: tooShortTexts,
  baseSceneDurations: base,
  secondsPerSpeechUnit: 0.4,
  speed: 1,
  targetDurationSeconds: TARGET_SHORT_DURATION_SECONDS,
  minimumAcceptableDurationSeconds: MIN_SHORT_DURATION_SECONDS,
  maxTotalDurationSeconds: MAX_SHORT_DURATION_SECONDS,
  maxRevisionAttempts: 1,
  revise: async ({ sceneTexts, direction }) => {
    observedExpansionDirection = direction;
    const candidate = [...sceneTexts];
    for (let index = 0; index < candidate.length - 1; index++) {
      candidate[index] += ' Ważny kontekst dla klientów.';
    }
    return candidate;
  }
});
assert.equal(observedExpansionDirection, 'expand', 'short narration requests source-grounded expansion, not shortening');
assert.ok(expandedNarration.minimumEstimatedDurationSeconds >= TARGET_SHORT_DURATION_SECONDS, 'expanded narration reaches the 18-second editorial target using the lower duration estimate');
assert.ok(expandedNarration.totalEstimatedDurationSeconds <= MAX_SHORT_DURATION_SECONDS, 'expanded narration stays below the 28-second hard cap using the conservative estimate');
assert.equal(expandedNarration.sceneTexts[7], tooShortTexts[7], 'expansion never changes the final CTA');

// The 18s target is editorial: a valid 17–18s narration must survive when
// source-grounded expansion cannot add more factual material.
const nearMinimumTexts = [
  ...Array.from({ length: 6 }, () => Array.from({ length: 24 }, () => 'fakt').join(' ')),
  Array.from({ length: 29 }, () => 'fakt').join(' '),
  shortTexts[7]
];
let nearMinimumRevisionDirection = '';
const acceptedNearMinimumNarration = await fitNarrationBeforeTts({
  sceneTexts: nearMinimumTexts,
  baseSceneDurations: base,
  secondsPerSpeechUnit: 0.1,
  minimumSecondsPerSpeechUnit: 0.1,
  speed: 1,
  targetDurationSeconds: TARGET_SHORT_DURATION_SECONDS,
  minimumAcceptableDurationSeconds: MIN_SHORT_DURATION_SECONDS,
  maxTotalDurationSeconds: MAX_SHORT_DURATION_SECONDS,
  maxRevisionAttempts: 1,
  narrationPaddingSeconds: 0,
  revise: async ({ direction }) => {
    nearMinimumRevisionDirection = direction;
    return null;
  }
});
assert.equal(nearMinimumRevisionDirection, 'expand', '17–18s narration still attempts to reach the editorial target');
assert.ok(
  acceptedNearMinimumNarration.minimumEstimatedDurationSeconds >= MIN_SHORT_DURATION_SECONDS &&
  acceptedNearMinimumNarration.minimumEstimatedDurationSeconds < TARGET_SHORT_DURATION_SECONDS,
  'a narration between the absolute 17s minimum and 18s editorial target is accepted when expansion is unavailable'
);
assert.equal(acceptedNearMinimumNarration.reachedTargetDuration, false, 'accepted 17–18s narration is not reported as having reached the 18s target');

await assert.rejects(() => fitNarrationBeforeTts({
  sceneTexts: tooShortTexts,
  baseSceneDurations: base,
  secondsPerSpeechUnit: 0.4,
  speed: 1,
  targetDurationSeconds: TARGET_SHORT_DURATION_SECONDS,
  minimumAcceptableDurationSeconds: MIN_SHORT_DURATION_SECONDS,
  maxTotalDurationSeconds: MAX_SHORT_DURATION_SECONDS,
  maxRevisionAttempts: 1,
  revise: async () => null
}), /TTS nie został uruchomiony/, 'an unexpandable source is rejected before TTS');
let revisionAttemptsForHardFail = 0;
await assert.rejects(() => fitNarrationBeforeTts({
  sceneTexts: longTexts,
  baseSceneDurations: base,
  secondsPerSpeechUnit: 0.6,
  speed: 1,
  targetDurationSeconds: TARGET_SHORT_DURATION_SECONDS,
  minimumAcceptableDurationSeconds: MIN_SHORT_DURATION_SECONDS,
  maxTotalDurationSeconds: MAX_SHORT_DURATION_SECONDS,
  revise: async () => {
    revisionAttemptsForHardFail++;
    return longTexts;
  }
}), /scenariusz odrzucono/);
assert.equal(revisionAttemptsForHardFail, 0, 'over-limit original is rejected before any editorial revision or TTS call');

console.log('Narration timing tests passed');
