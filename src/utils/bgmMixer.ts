import type { VideoAudioTrackConfig, VideoProject } from '../types/videoStudio';
import { estimateSceneFallbackAudioDuration } from './captionTimeline';
import { buildSceneTimeline, type SceneTimelineEntry } from './sceneTransitions';

export const DEFAULT_BGM_VOLUME = 0.18; // 18%
export const DEFAULT_NARRATION_VOLUME = 1.0; // 100%
export const DEFAULT_BGM_DUCKING_VOLUME = 0.1; // 10% (within 8-12% target)
export const DEFAULT_BGM_FADE_IN_SECONDS = 1.5;
export const DEFAULT_BGM_FADE_OUT_SECONDS = 2.0;
export const MAX_CUSTOM_BGM_FILE_BYTES = 10 * 1024 * 1024; // 10 MB max for reliable project persistence

export const DUCK_ATTACK_SECONDS = 0.25;
export const DUCK_RELEASE_SECONDS = 0.4;
export const MIN_PAUSE_RESTORE_SECONDS = 0.35;

export interface SpeechInterval {
  startSeconds: number;
  endSeconds: number;
}

export interface BgmTimelinePlan {
  totalVideoDurationSeconds: number;
  trackDurationSeconds: number;
  trimStartSeconds: number;
  loopEnabled: boolean;
  requiresLoop: boolean;
  loopCount: number;
  trimmedEndOffsetSeconds: number;
  computeTrackCursorSeconds: (videoTimeSeconds: number) => number;
}

export interface BgmGainPoint {
  timeSeconds: number;
  gain: number;
}

export interface CustomAudioValidationResult {
  valid: boolean;
  format?: 'mp3' | 'wav';
  error?: string;
}

export function createDefaultAudioConfig(): VideoAudioTrackConfig {
  return {
    narrationVolume: DEFAULT_NARRATION_VOLUME,
    bgmVolume: DEFAULT_BGM_VOLUME,
    bgmDuckingVolume: DEFAULT_BGM_DUCKING_VOLUME,
    bgmLoop: true,
    sfxEnabled: true,
    sfxVolume: 0.4,
    fadeInSeconds: DEFAULT_BGM_FADE_IN_SECONDS,
    fadeOutSeconds: DEFAULT_BGM_FADE_OUT_SECONDS,
    trimStartSeconds: 0,
  };
}

export function clampGain(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1, Number(val)));
}

/**
 * Validates custom uploaded BGM audio files (MP3 or WAV only, <= 10 MB).
 */
export function validateCustomAudioUpload(file: {
  name: string;
  type?: string;
  size: number;
}): CustomAudioValidationResult {
  const nameLower = (file.name || '').trim().toLowerCase();
  const mimeLower = (file.type || '').trim().toLowerCase();

  const isMp3Ext = nameLower.endsWith('.mp3');
  const isWavExt = nameLower.endsWith('.wav');
  const isMp3Mime = mimeLower === 'audio/mpeg' || mimeLower === 'audio/mp3' || mimeLower === 'audio/x-mp3';
  const isWavMime =
    mimeLower === 'audio/wav' ||
    mimeLower === 'audio/wave' ||
    mimeLower === 'audio/x-wav' ||
    mimeLower === 'audio/vnd.wave';

  if (!isMp3Ext && !isWavExt && !isMp3Mime && !isWavMime) {
    return {
      valid: false,
      error: 'Unsupported audio format. Please upload an MP3 (.mp3) or WAV (.wav) file.',
    };
  }

  if ((isMp3Ext && mimeLower && !isMp3Mime && mimeLower !== 'application/octet-stream') ||
      (isWavExt && mimeLower && !isWavMime && mimeLower !== 'application/octet-stream')) {
    return {
      valid: false,
      error: 'File extension does not match its audio MIME type. Please choose a valid MP3 or WAV file.',
    };
  }

  if (!Number.isFinite(file.size) || file.size < 64) {
    return {
      valid: false,
      error: 'Audio file appears empty or corrupted.',
    };
  }

  if (file.size > MAX_CUSTOM_BGM_FILE_BYTES) {
    return {
      valid: false,
      error: 'Audio file exceeds the 10 MB limit. Compress to MP3 (128kbps) or upload a shorter clip.',
    };
  }

  return {
    valid: true,
    format: isWavExt || isWavMime ? 'wav' : 'mp3',
  };
}

/**
 * Verifies binary header bytes for uploaded MP3 or WAV payloads.
 */
export function validateAudioBinarySignature(
  bytes: Uint8Array,
  expectedFormat: 'mp3' | 'wav'
): boolean {
  if (bytes.length < 12) return false;
  if (expectedFormat === 'wav') {
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    return riff === 'RIFF' && wave === 'WAVE';
  }
  // MP3 starts either with ID3v2 header or MPEG audio frame sync (0xFF 0xE0..0xFF)
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return true;
  }
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

/**
 * Merges nearby intervals (gap < MIN_PAUSE_RESTORE_SECONDS) so short natural breaths
 * keep narration ducking steady while real pauses (> 0.35s) let BGM restore smoothly.
 */
export function mergeSpeechIntervals(
  intervals: SpeechInterval[],
  minPauseGapSeconds: number = MIN_PAUSE_RESTORE_SECONDS
): SpeechInterval[] {
  const clean = intervals
    .filter((it) => Number.isFinite(it.startSeconds) && Number.isFinite(it.endSeconds) && it.endSeconds > it.startSeconds + 0.02)
    .map((it) => ({
      startSeconds: Math.max(0, Number(it.startSeconds.toFixed(3))),
      endSeconds: Math.max(0, Number(it.endSeconds.toFixed(3))),
    }))
    .sort((a, b) => a.startSeconds - b.startSeconds);

  if (clean.length === 0) return [];
  const merged: SpeechInterval[] = [{ ...clean[0] }];
  for (let i = 1; i < clean.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = clean[i];
    if (curr.startSeconds - prev.endSeconds <= minPauseGapSeconds) {
      prev.endSeconds = Math.max(prev.endSeconds, curr.endSeconds);
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

/**
 * Extracts exact global speech windows (in video timeline seconds) from either
 * per-scene Gemini TTS clips/caption segments or single-track uploaded narration.
 * Returns [] when narration is absent or muted so BGM plays at full base volume.
 */
export function extractNarrationSpeechIntervals(
  project: Pick<VideoProject, 'scenes' | 'audio'>,
  timeline?: SceneTimelineEntry[]
): SpeechInterval[] {
  const narrationMuted = Boolean(project.audio.narrationMuted);
  const narrationVol = project.audio.narrationVolume ?? DEFAULT_NARRATION_VOLUME;
  if (narrationMuted || narrationVol <= 0) {
    return [];
  }

  const orderedTimeline = timeline || buildSceneTimeline(project.scenes, 30);
  const sceneStartMap = new Map(orderedTimeline.map((entry) => [entry.scene.id, entry]));

  const clips = project.audio.sceneNarrationClips || [];
  if (clips.length > 0) {
    const raw: SpeechInterval[] = [];
    for (const clip of clips) {
      if (!clip.dataUrl) continue;
      const timelineEntry = sceneStartMap.get(clip.sceneId);
      const sceneStart = timelineEntry ? timelineEntry.startSec : Math.max(0, clip.startSeconds || 0);
      const maxSceneEnd = timelineEntry
        ? timelineEntry.endSec
        : sceneStart + Math.max(0.5, clip.durationSeconds || clip.audioDurationSeconds || 5);

      if (Array.isArray(clip.captionSegments) && clip.captionSegments.length > 0) {
        for (const seg of clip.captionSegments) {
          const segStart = sceneStart + Math.max(0, seg.startSeconds);
          const segEnd = Math.min(maxSceneEnd, sceneStart + Math.max(seg.startSeconds + 0.05, seg.endSeconds));
          if (segEnd > segStart + 0.04) {
            raw.push({ startSeconds: segStart, endSeconds: segEnd });
          }
        }
      } else {
        const localStart = Math.max(0, clip.speechStartSeconds ?? 0);
        const localEnd = Math.max(
          localStart + 0.2,
          clip.speechEndSeconds ?? clip.audioDurationSeconds ?? clip.durationSeconds ?? 2
        );
        raw.push({
          startSeconds: sceneStart + localStart,
          endSeconds: Math.min(maxSceneEnd, sceneStart + localEnd),
        });
      }
    }
    return mergeSpeechIntervals(raw);
  }

  if (project.audio.narrationDataUrl) {
    const raw: SpeechInterval[] = [];
    for (const entry of orderedTimeline) {
      const spokenDur = estimateSceneFallbackAudioDuration(entry.scene, project);
      if (spokenDur > 0.1) {
        raw.push({
          startSeconds: entry.startSec,
          endSeconds: Math.min(entry.endSec, entry.startSec + spokenDur),
        });
      }
    }
    return mergeSpeechIntervals(raw);
  }

  return [];
}

/**
 * Computes how a selected BGM track loops (when shorter than the video) or trims
 * (when longer than the video) across a continuous multi-scene project timeline.
 */
export function computeBgmPlan(opts: {
  totalVideoDurationSeconds: number;
  trackDurationSeconds?: number;
  trimStartSeconds?: number;
  loop?: boolean;
}): BgmTimelinePlan {
  const totalSec = Math.max(0.1, Number(opts.totalVideoDurationSeconds) || 0.1);
  const trackDur = Math.max(0, Number(opts.trackDurationSeconds) || 0);
  const loopEnabled = opts.loop !== false;
  const rawTrim = Math.max(0, Number(opts.trimStartSeconds) || 0);
  const safeTrim =
    trackDur > 0.5
      ? Math.min(trackDur - 0.5, loopEnabled ? rawTrim % trackDur : rawTrim)
      : rawTrim;

  if (trackDur <= 0) {
    return {
      totalVideoDurationSeconds: totalSec,
      trackDurationSeconds: 0,
      trimStartSeconds: safeTrim,
      loopEnabled,
      requiresLoop: false,
      loopCount: 1,
      trimmedEndOffsetSeconds: Number((safeTrim + totalSec).toFixed(3)),
      computeTrackCursorSeconds: (t: number) => safeTrim + Math.max(0, t),
    };
  }

  const remainingAfterTrim = Math.max(0.1, trackDur - safeTrim);
  const requiresLoop = loopEnabled && remainingAfterTrim < totalSec - 0.05;
  const loopCount = requiresLoop
    ? Math.max(1, Math.ceil((totalSec + safeTrim) / trackDur))
    : 1;
  const trimmedEndOffsetSeconds = requiresLoop
    ? Number(((safeTrim + totalSec) % trackDur || trackDur).toFixed(3))
    : Number(Math.min(trackDur, safeTrim + totalSec).toFixed(3));

  return {
    totalVideoDurationSeconds: totalSec,
    trackDurationSeconds: trackDur,
    trimStartSeconds: Number(safeTrim.toFixed(3)),
    loopEnabled,
    requiresLoop,
    loopCount,
    trimmedEndOffsetSeconds,
    computeTrackCursorSeconds: (videoTimeSeconds: number) => {
      const elapsed = Math.max(0, videoTimeSeconds);
      if (loopEnabled) {
        return (safeTrim + elapsed) % trackDur;
      }
      return Math.min(trackDur, safeTrim + elapsed);
    },
  };
}

/**
 * Evaluates BGM linear gain at exact `timeSeconds` with:
 * - Smooth fade-in (default 1.5s)
 * - Smooth fade-out (default 2.0s)
 * - Continuous envelope across scene cuts/transitions
 * - Dynamic narration ducking (drops to ~8-12% during speech, restores to bgmVolume during pauses)
 * - Anti-clipping safety clamping
 */
export function computeBgmGainAtTime(opts: {
  timeSeconds: number;
  totalDurationSeconds: number;
  bgmVolume?: number;
  bgmMuted?: boolean;
  bgmDuckingVolume?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
  speechIntervals: SpeechInterval[];
}): number {
  if (opts.bgmMuted) return 0;
  const baseVol = clampGain(opts.bgmVolume ?? DEFAULT_BGM_VOLUME);
  if (baseVol <= 0) return 0;

  const totalSec = Math.max(0.1, Number(opts.totalDurationSeconds) || 0.1);
  const t = Math.max(0, Math.min(totalSec, Number(opts.timeSeconds) || 0));

  const requestedFadeIn = Math.max(0, Number(opts.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS) || 0);
  const requestedFadeOut = Math.max(0, Number(opts.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS) || 0);

  // If a very short clip has fadeIn + fadeOut > totalSec, scale proportionally so they never clip mid-ramp
  const fadeSum = requestedFadeIn + requestedFadeOut;
  const fadeScale = fadeSum > totalSec && fadeSum > 0 ? totalSec / fadeSum : 1;
  const fadeIn = requestedFadeIn * fadeScale;
  const fadeOut = requestedFadeOut * fadeScale;

  const fadeInFactor = fadeIn > 0.001 ? Math.min(1, t / fadeIn) : 1;
  const fadeOutFactor = fadeOut > 0.001 ? Math.min(1, Math.max(0, totalSec - t) / fadeOut) : 1;

  // Dynamic ducking level (never exceeds baseVol)
  const duckFloor = Math.min(
    baseVol,
    clampGain(opts.bgmDuckingVolume ?? DEFAULT_BGM_DUCKING_VOLUME)
  );

  let speechEngagement = 0;
  if (opts.speechIntervals.length > 0 && duckFloor < baseVol) {
    for (const iv of opts.speechIntervals) {
      if (t >= iv.startSeconds && t <= iv.endSeconds) {
        speechEngagement = 1;
        break;
      }
      if (t >= iv.startSeconds - DUCK_ATTACK_SECONDS && t < iv.startSeconds) {
        const ramp = (t - (iv.startSeconds - DUCK_ATTACK_SECONDS)) / DUCK_ATTACK_SECONDS;
        if (ramp > speechEngagement) speechEngagement = ramp;
      } else if (t > iv.endSeconds && t <= iv.endSeconds + DUCK_RELEASE_SECONDS) {
        const ramp = 1 - (t - iv.endSeconds) / DUCK_RELEASE_SECONDS;
        if (ramp > speechEngagement) speechEngagement = ramp;
      }
    }
  }

  const duckedLevel =
    baseVol * (1 - speechEngagement) + duckFloor * speechEngagement;

  return clampGain(duckedLevel * fadeInFactor * fadeOutFactor);
}

/**
 * Generates sorted Web Audio GainNode automation keyframes matching `computeBgmGainAtTime`
 * so the Canvas+WebAudio+FFmpeg MP4 export mirrors Remotion Preview gain curves identically.
 */
export function buildBgmGainAutomationPoints(opts: {
  totalDurationSeconds: number;
  bgmVolume?: number;
  bgmMuted?: boolean;
  bgmDuckingVolume?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
  speechIntervals: SpeechInterval[];
}): BgmGainPoint[] {
  const totalSec = Math.max(0.1, Number(opts.totalDurationSeconds) || 0.1);
  const requestedFadeIn = Math.max(0, Number(opts.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS) || 0);
  const requestedFadeOut = Math.max(0, Number(opts.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS) || 0);
  const fadeSum = requestedFadeIn + requestedFadeOut;
  const fadeScale = fadeSum > totalSec && fadeSum > 0 ? totalSec / fadeSum : 1;
  const fadeIn = requestedFadeIn * fadeScale;
  const fadeOut = requestedFadeOut * fadeScale;

  const times = new Set<number>([0, totalSec]);
  if (fadeIn > 0.01) times.add(Number(fadeIn.toFixed(3)));
  if (fadeOut > 0.01 && totalSec > fadeOut) times.add(Number((totalSec - fadeOut).toFixed(3)));

  for (const iv of opts.speechIntervals) {
    const pts = [
      iv.startSeconds - DUCK_ATTACK_SECONDS,
      iv.startSeconds,
      iv.endSeconds,
      iv.endSeconds + DUCK_RELEASE_SECONDS,
    ];
    for (const p of pts) {
      if (p >= 0 && p <= totalSec) {
        times.add(Number(p.toFixed(3)));
      }
    }
  }

  const sorted = Array.from(times).sort((a, b) => a - b);
  return sorted.map((t) => ({
    timeSeconds: t,
    gain: Number(
      computeBgmGainAtTime({
        ...opts,
        timeSeconds: t,
      }).toFixed(4)
    ),
  }));
}
