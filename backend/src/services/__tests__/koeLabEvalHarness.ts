import { analyzeMoraPronunciation, type KoeErrorType } from '../moraAnalysis.js';

export interface LabelledRecordingSample {
  id: string;
  targetJapanese: string;
  targetReading: string;
  expectedError: KoeErrorType | null;
  simulatedTranscript: string;
  nativeLanguage?: string;
}

export interface EvalSampleResult {
  id: string;
  expectedError: KoeErrorType | null;
  detectedErrors: KoeErrorType[];
  detectedExpectedError: boolean;
  score: number;
}

export interface KoeEvalReport {
  measurementStatus: 'not_yet_measured_with_real_recordings';
  sampleCount: number;
  results: EvalSampleResult[];
}

/**
 * Reusable evaluation harness for Koe Lab pronunciation error detection.
 * Run against a labelled real-recording dataset once collected; never fabricates live accuracy.
 */
export function runKoeEvalHarness(samples: LabelledRecordingSample[]): KoeEvalReport {
  const results: EvalSampleResult[] = samples.map((s) => {
    const analysis = analyzeMoraPronunciation({
      targetJapanese: s.targetJapanese,
      targetReading: s.targetReading,
      heardTranscript: s.simulatedTranscript,
      nativeLanguage: s.nativeLanguage ?? 'Tamil',
    });
    const detectedExpectedError = s.expectedError
      ? analysis.errorTypes.includes(s.expectedError)
      : analysis.errorTypes.length === 0;
    return {
      id: s.id,
      expectedError: s.expectedError,
      detectedErrors: analysis.errorTypes,
      detectedExpectedError,
      score: analysis.score,
    };
  });

  return {
    measurementStatus: 'not_yet_measured_with_real_recordings',
    sampleCount: samples.length,
    results,
  };
}
