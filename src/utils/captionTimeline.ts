import type {
  CaptionSegment,
  CaptionTimingSource,
  CaptionWordTiming,
  SceneNarrationClip,
  VideoProject,
  VideoScene,
} from '../types/videoStudio';

export function normalizeNarrationTranscript(text?: string | null): string {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function getCanonicalSceneTranscript(
  scene: Pick<VideoScene, 'narrationText' | 'subtitleText'>
): string {
  return normalizeNarrationTranscript(scene.narrationText || scene.subtitleText || '');
}

export function isClipTranscriptSynced(
  scene: Pick<VideoScene, 'narrationText' | 'subtitleText'>,
  clip?: Pick<SceneNarrationClip, 'spokenText'> | null
): boolean {
  if (!clip) return false;
  const transcript = getCanonicalSceneTranscript(scene);
  if (!transcript) return false;
  if (!clip.spokenText) return true; // Legacy clip created before spokenText tracking
  return normalizeNarrationTranscript(clip.spokenText) === transcript;
}

function countSyllablesApprox(word: string): number {
  const clean = word.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) return 1;
  if (clean.length <= 3) return 1;
  if (/^\d+$/.test(clean)) {
    return Math.min(5, Math.max(1, Math.ceil(clean.length * 0.8)));
  }
  const withoutSilentE = clean.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '');
  const groups = withoutSilentE.replace(/^y/, '').match(/[aeiouy]{1,2}/g);
  return Math.max(1, groups ? groups.length : 1);
}

function getPunctuationPauseKind(word: string): 'strong' | 'soft' | 'none' {
  const trimmed = word.trim();
  if (/[.!?]["')\]]*$/.test(trimmed)) return 'strong';
  if (/[,;:\u2014\u2013-]["')\]]*$/.test(trimmed)) return 'soft';
  return 'none';
}

function computeWordSpeechWeight(word: string): number {
  const clean = word.replace(/[^a-zA-Z0-9]/g, '');
  const syllables = countSyllablesApprox(word);
  const pauseKind = getPunctuationPauseKind(word);
  const baseWeight = 0.65 + syllables * 0.72 + Math.min(10, clean.length) * 0.08;
  const pauseBoost = pauseKind === 'strong' ? 1.35 : pauseKind === 'soft' ? 0.75 : 0;
  return baseWeight + pauseBoost;
}

export interface PhraseChunk {
  text: string;
  words: string[];
  wordStartIndex: number;
  wordEndIndex: number;
  endsWithPunctuation: 'strong' | 'soft' | 'none';
}

const MAX_WORDS_PER_PHRASE = 6;
const MIN_WORDS_FOR_SOFT_BREAK = 3;
const MAX_CHARS_PER_PHRASE = 36;

/**
 * Splits a canonical narration transcript into natural, mobile-readable caption phrases
 * while preserving exact words, punctuation, and sentence order.
 */
export function splitTranscriptIntoPhrases(transcript: string): PhraseChunk[] {
  const normalized = normalizeNarrationTranscript(transcript);
  if (!normalized) return [];

  const allWords = normalized.split(' ').filter(Boolean);
  if (allWords.length === 0) return [];

  const chunks: PhraseChunk[] = [];
  let startIdx = 0;
  let charCount = 0;

  for (let i = 0; i < allWords.length; i += 1) {
    const w = allWords[i];
    const wordCount = i - startIdx + 1;
    charCount += (wordCount > 1 ? 1 : 0) + w.length;

    const punct = getPunctuationPauseKind(w);
    const isLastWord = i === allWords.length - 1;
    const remainingWords = allWords.length - 1 - i;

    const shouldBreak =
      isLastWord ||
      punct === 'strong' ||
      (punct === 'soft' && wordCount >= MIN_WORDS_FOR_SOFT_BREAK) ||
      (wordCount >= MAX_WORDS_PER_PHRASE && remainingWords >= 2) ||
      (charCount >= MAX_CHARS_PER_PHRASE && wordCount >= 4 && remainingWords >= 2);

    if (shouldBreak) {
      const slice = allWords.slice(startIdx, i + 1);
      chunks.push({
        text: slice.join(' '),
        words: slice,
        wordStartIndex: startIdx,
        wordEndIndex: i,
        endsWithPunctuation: punct,
      });
      startIdx = i + 1;
      charCount = 0;
    }
  }

  return chunks;
}

function roundTime(sec: number): number {
  return Number(Math.max(0, sec).toFixed(3));
}

export interface BuildCaptionSegmentsOptions {
  transcript: string;
  totalDurationSeconds: number;
  speechStartSeconds?: number;
  speechEndSeconds?: number;
  acousticPausePointsSeconds?: number[];
  ttsWordTimings?: CaptionWordTiming[];
  timingSource?: CaptionTimingSource;
}

export function buildCaptionSegments(opts: BuildCaptionSegmentsOptions): {
  segments: CaptionSegment[];
  speechStartSeconds: number;
  speechEndSeconds: number;
  timingSource: CaptionTimingSource;
} {
  const normalized = normalizeNarrationTranscript(opts.transcript);
  const phrases = splitTranscriptIntoPhrases(normalized);
  const safeTotal = Math.max(0.25, Number(opts.totalDurationSeconds) || 0.25);

  if (phrases.length === 0) {
    return {
      segments: [],
      speechStartSeconds: 0,
      speechEndSeconds: safeTotal,
      timingSource: opts.timingSource || 'duration-weighted-approx',
    };
  }

  const allWords = normalized.split(' ').filter(Boolean);

  // 1. If real word-level timestamps came directly from the TTS response, use them verbatim.
  if (
    Array.isArray(opts.ttsWordTimings) &&
    opts.ttsWordTimings.length === allWords.length &&
    opts.ttsWordTimings.every(
      (w) => Number.isFinite(w.startSeconds) && Number.isFinite(w.endSeconds) && w.endSeconds >= w.startSeconds
    )
  ) {
    const segments: CaptionSegment[] = phrases.map((phrase, idx) => {
      const phraseWords = opts.ttsWordTimings!.slice(phrase.wordStartIndex, phrase.wordEndIndex + 1);
      const startSeconds = roundTime(phraseWords[0]?.startSeconds ?? 0);
      const endSeconds = roundTime(
        Math.max(startSeconds + 0.05, phraseWords[phraseWords.length - 1]?.endSeconds ?? startSeconds + 0.1)
      );
      return {
        id: `seg_${idx}`,
        text: phrase.text,
        startSeconds,
        endSeconds,
        wordStartIndex: phrase.wordStartIndex,
        wordEndIndex: phrase.wordEndIndex,
        words: phraseWords.map((w, wIdx) => ({
          word: phrase.words[wIdx] || w.word,
          startSeconds: roundTime(w.startSeconds),
          endSeconds: roundTime(w.endSeconds),
        })),
      };
    });

    return {
      segments,
      speechStartSeconds: segments[0]?.startSeconds ?? 0,
      speechEndSeconds: segments[segments.length - 1]?.endSeconds ?? safeTotal,
      timingSource: 'tts-word-timestamps',
    };
  }

  // 2. Otherwise align across active speech window [speechStart, speechEnd]
  const rawStart =
    typeof opts.speechStartSeconds === 'number' && Number.isFinite(opts.speechStartSeconds)
      ? Math.max(0, Math.min(safeTotal - 0.15, opts.speechStartSeconds))
      : 0;
  const rawEnd =
    typeof opts.speechEndSeconds === 'number' && Number.isFinite(opts.speechEndSeconds)
      ? Math.max(rawStart + 0.15, Math.min(safeTotal, opts.speechEndSeconds))
      : safeTotal;

  const speechWindow = Math.max(0.15, rawEnd - rawStart);
  const wordWeights = allWords.map(computeWordSpeechWeight);
  const totalWeight = wordWeights.reduce((acc, w) => acc + w, 0) || allWords.length;

  // Compute initial proportional phrase boundaries
  const phraseEndTimes: number[] = [];
  let runningWeight = 0;
  for (let pIdx = 0; pIdx < phrases.length; pIdx += 1) {
    const phrase = phrases[pIdx];
    for (let wi = phrase.wordStartIndex; wi <= phrase.wordEndIndex; wi += 1) {
      runningWeight += wordWeights[wi];
    }
    const proportionalTime = rawStart + (runningWeight / totalWeight) * speechWindow;
    phraseEndTimes.push(pIdx === phrases.length - 1 ? rawEnd : proportionalTime);
  }

  // 3. If WAV acoustic pause valleys are available, snap internal punctuated phrase boundaries
  //    to nearby real pauses in the spoken waveform while preserving strictly monotonic bounds.
  let usedAcousticAlignment = false;
  const pauses = (opts.acousticPausePointsSeconds || [])
    .filter((t) => Number.isFinite(t) && t > rawStart + 0.15 && t < rawEnd - 0.15)
    .sort((a, b) => a - b);

  if (pauses.length > 0 && phrases.length > 1) {
    const usedPauses = new Set<number>();
    let prevBoundary = rawStart;

    for (let pIdx = 0; pIdx < phrases.length - 1; pIdx += 1) {
      const phrase = phrases[pIdx];
      const estimated = phraseEndTimes[pIdx];
      const remainingPhrases = phrases.length - 1 - pIdx;
      const minAllowed = prevBoundary + Math.max(0.22, phrase.words.length * 0.14);
      const maxAllowed = rawEnd - remainingPhrases * 0.28;

      if (phrase.endsWithPunctuation !== 'none' && minAllowed < maxAllowed) {
        let bestPauseIdx = -1;
        let bestDist = Infinity;
        const maxSnapDelta = Math.min(0.85, speechWindow * 0.18);

        for (let k = 0; k < pauses.length; k += 1) {
          if (usedPauses.has(k)) continue;
          const candidate = pauses[k];
          if (candidate < minAllowed || candidate > maxAllowed) continue;
          const dist = Math.abs(candidate - estimated);
          if (dist <= maxSnapDelta && dist < bestDist) {
            bestDist = dist;
            bestPauseIdx = k;
          }
        }

        if (bestPauseIdx !== -1) {
          phraseEndTimes[pIdx] = pauses[bestPauseIdx];
          usedPauses.add(bestPauseIdx);
          usedAcousticAlignment = true;
        }
      }

      phraseEndTimes[pIdx] = Math.max(minAllowed, Math.min(maxAllowed, phraseEndTimes[pIdx]));
      prevBoundary = phraseEndTimes[pIdx];
    }
  }

  // Build segments and per-word timings inside each phrase's calibrated window
  const segments: CaptionSegment[] = [];
  let segStart = rawStart;
  for (let pIdx = 0; pIdx < phrases.length; pIdx += 1) {
    const phrase = phrases[pIdx];
    const segEnd = pIdx === phrases.length - 1 ? rawEnd : Math.max(segStart + 0.08, phraseEndTimes[pIdx]);
    const segDur = Math.max(0.08, segEnd - segStart);

    const pWeights = phrase.words.map(computeWordSpeechWeight);
    const pTotalWeight = pWeights.reduce((acc, w) => acc + w, 0) || phrase.words.length;

    const wordsTiming: CaptionWordTiming[] = [];
    let wordCursor = segStart;
    for (let wIdx = 0; wIdx < phrase.words.length; wIdx += 1) {
      const share = (pWeights[wIdx] / pTotalWeight) * segDur;
      const wEnd = wIdx === phrase.words.length - 1 ? segEnd : wordCursor + share;
      wordsTiming.push({
        word: phrase.words[wIdx],
        startSeconds: roundTime(wordCursor),
        endSeconds: roundTime(Math.max(wordCursor + 0.02, wEnd)),
      });
      wordCursor = wEnd;
    }

    segments.push({
      id: `seg_${pIdx}`,
      text: phrase.text,
      startSeconds: roundTime(segStart),
      endSeconds: roundTime(segEnd),
      wordStartIndex: phrase.wordStartIndex,
      wordEndIndex: phrase.wordEndIndex,
      words: wordsTiming,
    });

    segStart = segEnd;
  }

  const resolvedSource: CaptionTimingSource =
    opts.timingSource ||
    (usedAcousticAlignment || typeof opts.speechStartSeconds === 'number'
      ? 'wav-acoustic-aligned-approx'
      : 'duration-weighted-approx');

  return {
    segments,
    speechStartSeconds: roundTime(rawStart),
    speechEndSeconds: roundTime(rawEnd),
    timingSource: resolvedSource,
  };
}

export interface ActiveCaptionDisplayState {
  transcript: string;
  segments: CaptionSegment[];
  activeSegment: CaptionSegment | null;
  activeSegmentIndex: number;
  activeWordIndexInSegment: number;
  activeGlobalWordIndex: number;
  speechStartSeconds: number;
  speechEndSeconds: number;
  isBeforeSpeech: boolean;
  isFinished: boolean;
  timingSource: CaptionTimingSource;
}

/**
 * Estimates per-scene audio duration for a single uploaded full-narration audio file
 * so manual uploads stay evenly paced with the scene transcript instead of trailing.
 */
export function estimateSceneFallbackAudioDuration(
  scene: VideoScene,
  project?: Pick<VideoProject, 'scenes' | 'audio'>
): number {
  const manualDuration = project?.audio?.narrationDurationSeconds;
  if (
    project &&
    !project.audio.sceneNarrationClips?.length &&
    project.audio.narrationDataUrl &&
    typeof manualDuration === 'number' &&
    manualDuration > 0.5
  ) {
    const wordCounts = project.scenes.map((s) => {
      const t = getCanonicalSceneTranscript(s);
      return Math.max(1, t ? t.split(' ').length : 1);
    });
    const totalWords = wordCounts.reduce((a, b) => a + b, 0) || 1;
    const idx = project.scenes.findIndex((s) => s.id === scene.id);
    if (idx >= 0) {
      const share = (wordCounts[idx] / totalWords) * manualDuration;
      return Math.max(0.8, Math.min(scene.durationSeconds, Number(share.toFixed(2))));
    }
  }

  const transcript = getCanonicalSceneTranscript(scene);
  const wordCount = transcript ? transcript.split(' ').length : 0;
  if (wordCount > 0) {
    // Natural conversational narration pace (~2.65 words/sec), capped by scene duration
    const naturalSec = wordCount / 2.65;
    return Math.max(1.2, Math.min(scene.durationSeconds, Number(naturalSec.toFixed(2))));
  }

  return Math.max(1, scene.durationSeconds);
}

/**
 * Computes exact, deterministic caption state at `localTimeSeconds` within a scene.
 * Anchors captions strictly to actual audio playback duration & stops advancing after speech ends.
 */
export function getActiveCaptionDisplayState(opts: {
  scene: VideoScene;
  sceneClip?: SceneNarrationClip;
  localTimeSeconds: number;
  project?: Pick<VideoProject, 'scenes' | 'audio'>;
}): ActiveCaptionDisplayState {
  const { scene, sceneClip, localTimeSeconds, project } = opts;
  const transcript = getCanonicalSceneTranscript(scene);

  if (!transcript) {
    return {
      transcript: '',
      segments: [],
      activeSegment: null,
      activeSegmentIndex: -1,
      activeWordIndexInSegment: -1,
      activeGlobalWordIndex: -1,
      speechStartSeconds: 0,
      speechEndSeconds: 0,
      isBeforeSpeech: false,
      isFinished: true,
      timingSource: 'duration-weighted-approx',
    };
  }

  let segments: CaptionSegment[];
  let speechStartSeconds: number;
  let speechEndSeconds: number;
  let timingSource: CaptionTimingSource;

  const clipSynced = isClipTranscriptSynced(scene, sceneClip);

  if (
    sceneClip &&
    clipSynced &&
    Array.isArray(sceneClip.captionSegments) &&
    sceneClip.captionSegments.length > 0
  ) {
    segments = sceneClip.captionSegments;
    speechStartSeconds =
      typeof sceneClip.speechStartSeconds === 'number'
        ? sceneClip.speechStartSeconds
        : segments[0].startSeconds;
    speechEndSeconds =
      typeof sceneClip.speechEndSeconds === 'number'
        ? sceneClip.speechEndSeconds
        : segments[segments.length - 1].endSeconds;
    timingSource = sceneClip.captionTimingSource || 'duration-weighted-approx';
  } else {
    const effectiveAudioDur =
      sceneClip && clipSynced && sceneClip.audioDurationSeconds > 0
        ? Math.min(scene.durationSeconds, sceneClip.audioDurationSeconds)
        : estimateSceneFallbackAudioDuration(scene, project);

    const built = buildCaptionSegments({
      transcript,
      totalDurationSeconds: effectiveAudioDur,
      speechStartSeconds: sceneClip && clipSynced ? sceneClip.speechStartSeconds : 0,
      speechEndSeconds:
        sceneClip && clipSynced && typeof sceneClip.speechEndSeconds === 'number'
          ? Math.min(effectiveAudioDur, sceneClip.speechEndSeconds)
          : effectiveAudioDur,
      timingSource:
        sceneClip && clipSynced ? sceneClip.captionTimingSource : 'duration-weighted-approx',
    });
    segments = built.segments;
    speechStartSeconds = built.speechStartSeconds;
    speechEndSeconds = built.speechEndSeconds;
    timingSource = built.timingSource;
  }

  if (segments.length === 0) {
    return {
      transcript,
      segments: [],
      activeSegment: null,
      activeSegmentIndex: -1,
      activeWordIndexInSegment: -1,
      activeGlobalWordIndex: -1,
      speechStartSeconds: 0,
      speechEndSeconds: 0,
      isBeforeSpeech: false,
      isFinished: true,
      timingSource,
    };
  }

  const t = Math.max(0, localTimeSeconds);

  if (t < speechStartSeconds) {
    const first = segments[0];
    return {
      transcript,
      segments,
      activeSegment: first,
      activeSegmentIndex: 0,
      activeWordIndexInSegment: -1,
      activeGlobalWordIndex: -1,
      speechStartSeconds,
      speechEndSeconds,
      isBeforeSpeech: true,
      isFinished: false,
      timingSource,
    };
  }

  if (t >= speechEndSeconds) {
    const lastIdx = segments.length - 1;
    const lastSeg = segments[lastIdx];
    return {
      transcript,
      segments,
      activeSegment: lastSeg,
      activeSegmentIndex: lastIdx,
      activeWordIndexInSegment: lastSeg.words.length,
      activeGlobalWordIndex: lastSeg.wordEndIndex + 1,
      speechStartSeconds,
      speechEndSeconds,
      isBeforeSpeech: false,
      isFinished: true,
      timingSource,
    };
  }

  let activeSegIdx = segments.findIndex(
    (seg) => t >= seg.startSeconds && t < seg.endSeconds
  );
  if (activeSegIdx === -1) {
    activeSegIdx = segments.length - 1;
  }

  const activeSeg = segments[activeSegIdx];
  let wordIdx = activeSeg.words.findIndex(
    (w) => t >= w.startSeconds && t < w.endSeconds
  );
  if (wordIdx === -1) {
    wordIdx = t >= activeSeg.endSeconds ? activeSeg.words.length - 1 : 0;
  }

  return {
    transcript,
    segments,
    activeSegment: activeSeg,
    activeSegmentIndex: activeSegIdx,
    activeWordIndexInSegment: wordIdx,
    activeGlobalWordIndex: activeSeg.wordStartIndex + wordIdx,
    speechStartSeconds,
    speechEndSeconds,
    isBeforeSpeech: false,
    isFinished: false,
    timingSource,
  };
}
