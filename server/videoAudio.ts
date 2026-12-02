import type { GoogleGenAI, Part } from '@google/genai';
import type {
  CaptionWordTiming,
  NarrationVoiceName,
  SceneNarrationClip,
  SceneSfxCue,
  VideoAudioCapabilities,
  VideoProject,
  VideoScene,
} from '../src/types/videoStudio';
import {
  BGM_CATEGORIES,
  BGM_LIBRARY_TRACKS,
  getBgmTrackById,
} from '../src/data/bgmLibrary';
import {
  buildCaptionSegments,
  getCanonicalSceneTranscript,
  isClipTranscriptSynced,
} from '../src/utils/captionTimeline';
import { createGeminiClient } from './aiProviders/adapters';
import {
  checkQuotaAndAvailability,
  recordProviderError,
  recordProviderSuccess,
} from './aiProviders/quotaStore';
import { sanitizeDiagnosticMessage } from './aiProviders/types';
import { transcodeAudioBufferToMp3 } from './videoTranscoder';

export const GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const VALID_VOICES: NarrationVoiceName[] = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];

export function sanitizeNarrationVoice(voice?: string): NarrationVoiceName {
  if (voice && VALID_VOICES.includes(voice as NarrationVoiceName)) {
    return voice as NarrationVoiceName;
  }
  return 'Kore';
}

export function getVideoAudioCapabilities(): VideoAudioCapabilities {
  const ai = createGeminiClient('v1beta');
  const quota = checkQuotaAndAvailability('ws-behind-the-release', 'gemini');

  let narrationAvailable = Boolean(ai);
  let narrationReason: string | undefined;

  if (!ai) {
    narrationAvailable = false;
    narrationReason =
      'GEMINI_API_KEY is not configured in Settings > Secrets. Automatic voiceover generation is unavailable; upload a narration file manually or configure GEMINI_API_KEY.';
  } else if (!quota.ok) {
    narrationAvailable = false;
    narrationReason = quota.reason;
  }

  return {
    narration: {
      available: narrationAvailable,
      provider: 'gemini-tts',
      model: GEMINI_TTS_MODEL,
      requiresPaidBilling: false,
      ...(narrationReason ? { reason: narrationReason } : {}),
    },
    bgm: {
      available: false,
      provider: 'none-free-tier',
      requiresPaidBilling: true,
      reason:
        'Automatic AI background music generation (e.g., Gemini Lyria) requires a paid API key/billing tier and is disabled by the app cost-protection policy. Select a track from the Preloaded CC0 Background Music Library or upload your own MP3/WAV.',
    },
    bgmLibrary: {
      available: true,
      provider: 'preloaded-cc0-library',
      requiresPaidBilling: false,
      trackCount: BGM_LIBRARY_TRACKS.length,
      categoryCount: BGM_CATEGORIES.length,
      licenseSummary: 'CC0 1.0 Universal (Commercial & In-App Distribution Cleared)',
    },
    sfx: {
      available: true,
      provider: 'local-dsp-synthesizer',
      requiresPaidBilling: false,
      reason:
        'Local PCM/MP3 audio synthesizer generates scene-transition and chart-reveal SFX cues directly from storyboard transitions and visual mood.',
    },
  };
}

/**
 * Inspects a RIFF/WAVE buffer to determine sample rate, channels, bit depth, and exact duration.
 */
export function parseWavDurationSeconds(wavBuffer: Buffer): number | null {
  if (wavBuffer.length < 44) return null;
  if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let offset = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataSize = 0;

  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'fmt ' && dataStart + 16 <= wavBuffer.length) {
      channels = wavBuffer.readUInt16LE(dataStart + 2) || 1;
      sampleRate = wavBuffer.readUInt32LE(dataStart + 4) || 24000;
      bitsPerSample = wavBuffer.readUInt16LE(dataStart + 14) || 16;
    } else if (chunkId === 'data') {
      dataSize = Math.min(chunkSize, Math.max(0, wavBuffer.length - dataStart));
      break;
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  const bytesPerSecond = sampleRate * channels * Math.max(1, bitsPerSample / 8);
  if (bytesPerSecond <= 0 || dataSize <= 0) return null;
  return Number((dataSize / bytesPerSecond).toFixed(2));
}

export interface WavSpeechEnvelope {
  durationSeconds: number;
  speechStartSeconds: number;
  speechEndSeconds: number;
  pausePointsSeconds: number[];
}

/**
 * Inspects a 16-bit PCM RIFF/WAVE buffer to locate actual speech onset, speech end,
 * and internal breath/pause valleys for caption-to-audio synchronization.
 */
export function analyzeWavSpeechEnvelope(wavBuffer: Buffer): WavSpeechEnvelope | null {
  if (wavBuffer.length < 44) return null;
  if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let offset = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStartOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString('ascii', offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;

    if (chunkId === 'fmt ' && chunkDataStart + 16 <= wavBuffer.length) {
      channels = wavBuffer.readUInt16LE(chunkDataStart + 2) || 1;
      sampleRate = wavBuffer.readUInt32LE(chunkDataStart + 4) || 24000;
      bitsPerSample = wavBuffer.readUInt16LE(chunkDataStart + 14) || 16;
    } else if (chunkId === 'data') {
      dataStartOffset = chunkDataStart;
      dataSize = Math.min(chunkSize, Math.max(0, wavBuffer.length - chunkDataStart));
      break;
    }

    offset = chunkDataStart + chunkSize + (chunkSize % 2);
  }

  if (dataStartOffset < 0 || bitsPerSample !== 16 || sampleRate <= 0 || dataSize <= 0) {
    return null;
  }

  const bytesPerSampleFrame = channels * 2;
  const totalSampleFrames = Math.floor(dataSize / bytesPerSampleFrame);
  if (totalSampleFrames <= 0) return null;

  const durationSeconds = totalSampleFrames / sampleRate;
  const windowSec = 0.02; // 20ms RMS analysis frames
  const samplesPerWindow = Math.max(1, Math.floor(sampleRate * windowSec));
  const numWindows = Math.max(1, Math.floor(totalSampleFrames / samplesPerWindow));

  const rmsValues = new Float32Array(numWindows);
  let peakRms = 0;

  for (let w = 0; w < numWindows; w += 1) {
    const startSample = w * samplesPerWindow;
    const endSample = Math.min(totalSampleFrames, startSample + samplesPerWindow);
    let sumSq = 0;
    let count = 0;
    for (let s = startSample; s < endSample; s += 1) {
      const bytePos = dataStartOffset + s * bytesPerSampleFrame;
      if (bytePos + 1 >= wavBuffer.length) break;
      const sampleVal = wavBuffer.readInt16LE(bytePos) / 32768;
      sumSq += sampleVal * sampleVal;
      count += 1;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rmsValues[w] = rms;
    if (rms > peakRms) peakRms = rms;
  }

  if (peakRms < 0.002) {
    return {
      durationSeconds: Number(durationSeconds.toFixed(3)),
      speechStartSeconds: 0,
      speechEndSeconds: Number(durationSeconds.toFixed(3)),
      pausePointsSeconds: [],
    };
  }

  const activeThreshold = Math.max(peakRms * 0.045, 0.006);
  let firstActiveWin = -1;
  let lastActiveWin = -1;
  for (let w = 0; w < numWindows; w += 1) {
    if (rmsValues[w] >= activeThreshold) {
      if (firstActiveWin === -1) firstActiveWin = w;
      lastActiveWin = w;
    }
  }

  if (firstActiveWin === -1 || lastActiveWin === -1) {
    return {
      durationSeconds: Number(durationSeconds.toFixed(3)),
      speechStartSeconds: 0,
      speechEndSeconds: Number(durationSeconds.toFixed(3)),
      pausePointsSeconds: [],
    };
  }

  const speechStartSeconds = Math.max(0, firstActiveWin * windowSec - 0.03);
  const speechEndSeconds = Math.min(durationSeconds, (lastActiveWin + 1) * windowSec + 0.05);

  // Detect internal silence valleys >= 140ms (7 consecutive 20ms windows)
  const pausePointsSeconds: number[] = [];
  const pauseThreshold = Math.max(peakRms * 0.035, 0.005);
  const minSilenceWindows = 7;
  let silenceRunStart = -1;

  for (let w = firstActiveWin + 1; w < lastActiveWin; w += 1) {
    if (rmsValues[w] < pauseThreshold) {
      if (silenceRunStart === -1) silenceRunStart = w;
    } else if (silenceRunStart !== -1) {
      const runLen = w - silenceRunStart;
      if (runLen >= minSilenceWindows) {
        const midWin = silenceRunStart + runLen / 2;
        pausePointsSeconds.push(Number((midWin * windowSec).toFixed(3)));
      }
      silenceRunStart = -1;
    }
  }

  return {
    durationSeconds: Number(durationSeconds.toFixed(3)),
    speechStartSeconds: Number(speechStartSeconds.toFixed(3)),
    speechEndSeconds: Number(Math.max(speechStartSeconds + 0.15, speechEndSeconds).toFixed(3)),
    pausePointsSeconds,
  };
}

function parseProtoDurationSeconds(raw?: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.endsWith('ms')) {
    const ms = Number(trimmed.slice(0, -2));
    return Number.isFinite(ms) ? ms / 1000 : null;
  }
  if (trimmed.endsWith('s')) {
    const sec = Number(trimmed.slice(0, -1));
    return Number.isFinite(sec) ? sec : null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function extractTtsWordTimings(response: unknown): CaptionWordTiming[] | undefined {
  const parts = (
    response as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            audioTranscription?: {
              words?: Array<{ word?: string; startOffset?: string; endOffset?: string }>;
            };
          }>;
        };
      }>;
    }
  )?.candidates?.[0]?.content?.parts;

  if (!Array.isArray(parts)) return undefined;
  for (const part of parts) {
    const rawWords = part?.audioTranscription?.words;
    if (!Array.isArray(rawWords) || rawWords.length === 0) continue;
    const parsed: CaptionWordTiming[] = [];
    for (const w of rawWords) {
      const text = typeof w.word === 'string' ? w.word.trim() : '';
      const start = parseProtoDurationSeconds(w.startOffset);
      const end = parseProtoDurationSeconds(w.endOffset);
      if (text && start !== null && end !== null && end >= start) {
        parsed.push({ word: text, startSeconds: start, endSeconds: end });
      }
    }
    if (parsed.length > 0) return parsed;
  }
  return undefined;
}

function encodeMonoPcmToWav(samples: Float32Array, sampleRate = 24000): Buffer {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }

  return buf;
}

type SfxCueType = 'slide-up' | 'zoom-punch' | 'flash' | 'crossfade' | 'cut' | 'chart-pop';

const SFX_LABELS: Record<SfxCueType, string> = {
  'slide-up': 'Ascending Transition Whoosh',
  'zoom-punch': 'Punch Impact Cue',
  flash: 'Highlight Shimmer Chime',
  crossfade: 'Soft Editorial Swell',
  cut: 'Crisp Cut Tick',
  'chart-pop': 'Data Visual Pop Cue',
};

function synthesizeSfxSamples(cueType: SfxCueType, sampleRate = 24000): { samples: Float32Array; durationSeconds: number } {
  // Deterministic seeded PRNG so noise-swept whooshes are repeatable across renders
  let seed = 0x74537475;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  if (cueType === 'cut') {
    const durationSeconds = 0.12;
    const len = Math.floor(sampleRate * durationSeconds);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 42) * Math.min(1, t / 0.003);
      const freq = 1150 - t * 4200;
      out[i] = 0.45 * env * Math.sin(2 * Math.PI * Math.max(200, freq) * t);
    }
    return { samples: out, durationSeconds };
  }

  if (cueType === 'zoom-punch') {
    const durationSeconds = 0.32;
    const len = Math.floor(sampleRate * durationSeconds);
    const out = new Float32Array(len);
    let lp = 0;
    let phase = 0;
    for (let i = 0; i < len; i += 1) {
      const t = i / sampleRate;
      const freq = 42 + 125 * Math.exp(-t * 24);
      phase += (2 * Math.PI * freq) / sampleRate;
      const bodyEnv = Math.exp(-t * 11) * Math.min(1, t / 0.004);
      const noiseBurst = nextRand() * Math.exp(-t * 45);
      lp = lp * 0.78 + noiseBurst * 0.22;
      out[i] = 0.55 * bodyEnv * Math.sin(phase) + 0.25 * lp;
    }
    return { samples: out, durationSeconds };
  }

  if (cueType === 'flash') {
    const durationSeconds = 0.42;
    const len = Math.floor(sampleRate * durationSeconds);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 8.5) * Math.min(1, t / 0.008);
      const tone =
        0.5 * Math.sin(2 * Math.PI * 880 * t) +
        0.32 * Math.sin(2 * Math.PI * 1318.5 * t) +
        0.18 * Math.sin(2 * Math.PI * 1760 * t);
      out[i] = 0.42 * env * tone;
    }
    return { samples: out, durationSeconds };
  }

  if (cueType === 'crossfade') {
    const durationSeconds = 0.45;
    const len = Math.floor(sampleRate * durationSeconds);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / sampleRate;
      const norm = t / durationSeconds;
      const env = Math.sin(Math.PI * norm);
      const tone =
        0.55 * Math.sin(2 * Math.PI * 220 * t) +
        0.35 * Math.sin(2 * Math.PI * 329.63 * t) +
        0.1 * Math.sin(2 * Math.PI * 440 * t);
      out[i] = 0.28 * env * tone;
    }
    return { samples: out, durationSeconds };
  }

  if (cueType === 'chart-pop') {
    const durationSeconds = 0.24;
    const len = Math.floor(sampleRate * durationSeconds);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / sampleRate;
      const env = Math.exp(-t * 16) * Math.min(1, t / 0.005);
      const freq = t < 0.09 ? 523.25 : 783.99;
      out[i] = 0.42 * env * Math.sin(2 * Math.PI * freq * t);
    }
    return { samples: out, durationSeconds };
  }

  // 'slide-up' ascending filtered noise whoosh
  const durationSeconds = 0.36;
  const len = Math.floor(sampleRate * durationSeconds);
  const out = new Float32Array(len);
  let prev = 0;
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    const norm = t / durationSeconds;
    const env = Math.pow(Math.sin(Math.PI * norm), 1.3);
    const alpha = 0.06 + norm * 0.42;
    const n = nextRand();
    prev = prev + alpha * (n - prev);
    const sweepTone = Math.sin(2 * Math.PI * (260 + norm * 520) * t) * 0.18;
    out[i] = 0.45 * env * (prev * 1.4 + sweepTone);
  }
  return { samples: out, durationSeconds };
}

function selectCueTypeForScene(scene: VideoScene): SfxCueType {
  if (scene.motion?.chartType && scene.motion.chartType !== 'none' && scene.orderIndex > 0) {
    return 'chart-pop';
  }
  const transition = scene.motion?.transition;
  if (transition === 'slide' || transition === 'slide-up') {
    return 'slide-up';
  }
  if (transition === 'fade' || transition === 'dissolve' || transition === 'crossfade') {
    return 'crossfade';
  }
  if (transition === 'zoom-punch' || transition === 'flash' || transition === 'cut') {
    return transition;
  }
  return scene.orderIndex === 0 ? 'zoom-punch' : 'crossfade';
}

export async function generateSceneSfxCues(scenes: VideoScene[]): Promise<{
  sfxTemplates: Record<string, string>;
  sceneSfxCues: SceneSfxCue[];
}> {
  const neededTypes = new Set<SfxCueType>();
  const sceneCueMeta: Array<{ scene: VideoScene; cueKey: SfxCueType; startSeconds: number }> = [];

  let cursorSeconds = 0;
  for (let i = 0; i < scenes.length; i += 1) {
    const sc = scenes[i];
    const cueKey = selectCueTypeForScene(sc);
    neededTypes.add(cueKey);
    sceneCueMeta.push({
      scene: sc,
      cueKey,
      startSeconds: Number(cursorSeconds.toFixed(2)),
    });
    cursorSeconds += Math.max(1, Number(sc.durationSeconds) || 7);
  }

  const sfxTemplates: Record<string, string> = {};
  const cueDurations: Record<string, number> = {};

  for (const cueType of neededTypes) {
    const { samples, durationSeconds } = synthesizeSfxSamples(cueType, 24000);
    const wavBuf = encodeMonoPcmToWav(samples, 24000);
    cueDurations[cueType] = durationSeconds;

    const mp3 = await transcodeAudioBufferToMp3({
      inputBuffer: wavBuf,
      inputExtension: 'wav',
      bitrate: '128k',
    });
    if (mp3.ok && mp3.mp3Buffer.length > 0) {
      sfxTemplates[cueType] = `data:audio/mpeg;base64,${mp3.mp3Buffer.toString('base64')}`;
    } else {
      sfxTemplates[cueType] = `data:audio/wav;base64,${wavBuf.toString('base64')}`;
    }
  }

  const sceneSfxCues: SceneSfxCue[] = sceneCueMeta.map(({ scene, cueKey, startSeconds }, idx) => ({
    sceneId: scene.id,
    orderIndex: idx,
    cueKey,
    cueLabel: SFX_LABELS[cueKey],
    startSeconds,
    durationSeconds: cueDurations[cueKey] || 0.35,
  }));

  return { sfxTemplates, sceneSfxCues };
}

/**
 * Keeps sceneNarrationClips and sceneSfxCues aligned with current scene order & durations
 * whenever the user edits scene timings or reorders scenes in the Storyboard.
 */
export function realignAudioTimelineToScenes(
  scenes: VideoScene[],
  audio: VideoProject['audio']
): VideoProject['audio'] {
  const ordered = [...scenes].sort((a, b) => a.orderIndex - b.orderIndex);
  const startBySceneId = new Map<string, { start: number; duration: number; orderIndex: number }>();
  let cursor = 0;
  for (let i = 0; i < ordered.length; i += 1) {
    const sc = ordered[i];
    const dur = Math.max(1, Number(sc.durationSeconds) || 7);
    startBySceneId.set(sc.id, {
      start: Number(cursor.toFixed(2)),
      duration: dur,
      orderIndex: i,
    });
    cursor += dur;
  }

  const updatedClips = Array.isArray(audio.sceneNarrationClips)
    ? audio.sceneNarrationClips
        .filter((clip) => startBySceneId.has(clip.sceneId))
        .map((clip) => {
          const pos = startBySceneId.get(clip.sceneId)!;
          return {
            ...clip,
            orderIndex: pos.orderIndex,
            startSeconds: pos.start,
            durationSeconds: pos.duration,
          };
        })
        .sort((a, b) => a.orderIndex - b.orderIndex)
    : undefined;

  const updatedSfx = Array.isArray(audio.sceneSfxCues)
    ? audio.sceneSfxCues
        .filter((cue) => startBySceneId.has(cue.sceneId))
        .map((cue) => {
          const pos = startBySceneId.get(cue.sceneId)!;
          return {
            ...cue,
            orderIndex: pos.orderIndex,
            startSeconds: pos.start,
          };
        })
        .sort((a, b) => a.orderIndex - b.orderIndex)
    : undefined;

  return {
    ...audio,
    ...(updatedClips ? { sceneNarrationClips: updatedClips } : {}),
    ...(updatedSfx ? { sceneSfxCues: updatedSfx } : {}),
  };
}

function buildVoiceStylePrompt(project: VideoProject, scene: VideoScene): string {
  const expression = scene.stickman?.expression || 'focused';
  const visualMood = scene.cartoon?.backgroundPreset || scene.style || 'editorial studio';
  const styleHint =
    expression === 'happy'
      ? 'Warm, upbeat, encouraging music educator'
      : expression === 'surprised'
        ? 'Expressive, engaging hook delivery with crisp emphasis'
        : expression === 'skeptical'
          ? 'Candid, insightful myth-busting tone'
          : 'Clear, authoritative short-form music-industry coach';

  return `${styleHint} for ${project.audience || 'independent recording artists'}. Visual context: ${visualMood}. Keep pacing natural and crisp to fit within ${Math.max(3, Math.round(scene.durationSeconds))} seconds.`;
}

export interface GenerateNarrationOptions {
  project: VideoProject;
  voiceName?: NarrationVoiceName;
  onlySceneId?: string;
  forceAll?: boolean;
  geminiClientOverride?: GoogleGenAI;
}

export interface GenerateNarrationResult {
  status: 'ready' | 'unavailable' | 'error';
  statusNote: string;
  clips: SceneNarrationClip[];
  updatedScenes: VideoScene[];
  failedSceneCount: number;
}

/**
 * Ensures headerless Gemini PCM (`audio/L16;codec=pcm;rate=24000` / `audio/pcm`)
 * becomes a valid RIFF/WAVE buffer and applies a gentle 8ms edge de-click fade so
 * neither preview playback nor MP4 FFmpeg transcoding ever emits start/end pops.
 */
export function normalizeRawPcmOrWavBuffer(
  rawBuf: Buffer,
  rawMime: string
): { wavBuffer: Buffer; isWav: boolean } {
  const lower = (rawMime || '').toLowerCase();
  const hasRiffHeader =
    rawBuf.length >= 44 &&
    rawBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    rawBuf.subarray(8, 12).toString('ascii') === 'WAVE';

  const applyEdgeFade = (pcmTarget: Buffer, dataOffset: number, dataBytes: number, sampleRate: number, channels: number) => {
    const fadeSamples = Math.min(Math.floor(sampleRate * 0.008), Math.floor(dataBytes / (4 * channels)));
    if (fadeSamples <= 1) return;
    const frameBytes = channels * 2;
    const totalFrames = Math.floor(dataBytes / frameBytes);
    for (let i = 0; i < fadeSamples; i += 1) {
      const gain = i / fadeSamples;
      for (let ch = 0; ch < channels; ch += 1) {
        const startPos = dataOffset + i * frameBytes + ch * 2;
        if (startPos + 1 < pcmTarget.length) {
          pcmTarget.writeInt16LE(Math.round(pcmTarget.readInt16LE(startPos) * gain), startPos);
        }
        const endFrame = totalFrames - 1 - i;
        const endPos = dataOffset + endFrame * frameBytes + ch * 2;
        if (endPos >= dataOffset && endPos + 1 < pcmTarget.length) {
          pcmTarget.writeInt16LE(Math.round(pcmTarget.readInt16LE(endPos) * gain), endPos);
        }
      }
    }
  };

  if (hasRiffHeader) {
    const copy = Buffer.from(rawBuf);
    let offset = 12;
    let sampleRate = 24000;
    let channels = 1;
    let bitsPerSample = 16;
    while (offset + 8 <= copy.length) {
      const id = copy.toString('ascii', offset, offset + 4);
      const size = copy.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (id === 'fmt ' && start + 16 <= copy.length) {
        channels = copy.readUInt16LE(start + 2) || 1;
        sampleRate = copy.readUInt32LE(start + 4) || 24000;
        bitsPerSample = copy.readUInt16LE(start + 14) || 16;
      } else if (id === 'data' && bitsPerSample === 16) {
        applyEdgeFade(copy, start, Math.min(size, copy.length - start), sampleRate, channels);
        break;
      }
      offset = start + size + (size % 2);
    }
    return { wavBuffer: copy, isWav: true };
  }

  if (lower.includes('mpeg') || lower.includes('mp3') || lower.includes('ogg')) {
    return { wavBuffer: rawBuf, isWav: false };
  }

  // Raw PCM (`audio/L16`, `audio/pcm`, or unlabeled raw 16-bit PCM)
  const rateMatch = lower.match(/rate=(\d+)/);
  const chanMatch = lower.match(/channels?=(\d+)/);
  const sampleRate = rateMatch ? Math.max(8000, Math.min(96000, Number(rateMatch[1]))) : 24000;
  const channels = chanMatch ? Math.max(1, Math.min(2, Number(chanMatch[1]))) : 1;
  const pcmDataSize = rawBuf.length - (rawBuf.length % (channels * 2));
  const wav = Buffer.alloc(44 + pcmDataSize);

  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcmDataSize, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * 2, 28);
  wav.writeUInt16LE(channels * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcmDataSize, 40);

  rawBuf.copy(wav, 44, 0, pcmDataSize);
  applyEdgeFade(wav, 44, pcmDataSize, sampleRate, channels);
  return { wavBuffer: wav, isWav: true };
}

export async function generateNarrationForProjectScenes(
  opts: GenerateNarrationOptions
): Promise<GenerateNarrationResult> {
  const voice = sanitizeNarrationVoice(opts.voiceName || opts.project.audio.narrationVoice);
  const ai = opts.geminiClientOverride || createGeminiClient('v1beta');

  if (!ai) {
    return {
      status: 'unavailable',
      statusNote:
        'GEMINI_API_KEY is not configured in Settings > Secrets. Automatic voiceover generation could not run; upload a narration file manually or add GEMINI_API_KEY.',
      clips: opts.project.audio.sceneNarrationClips || [],
      updatedScenes: opts.project.scenes,
      failedSceneCount: 0,
    };
  }

  const quota = checkQuotaAndAvailability('ws-behind-the-release', 'gemini');
  if (!quota.ok) {
    return {
      status: 'unavailable',
      statusNote: quota.reason,
      clips: opts.project.audio.sceneNarrationClips || [],
      updatedScenes: opts.project.scenes,
      failedSceneCount: 0,
    };
  }

  const orderedScenes = [...opts.project.scenes].sort((a, b) => a.orderIndex - b.orderIndex);
  const targetScenes = opts.onlySceneId
    ? orderedScenes.filter((s) => s.id === opts.onlySceneId)
    : orderedScenes;

  if (targetScenes.length === 0) {
    return {
      status: 'error',
      statusNote: 'No matching scene narration text found to synthesize.',
      clips: opts.project.audio.sceneNarrationClips || [],
      updatedScenes: opts.project.scenes,
      failedSceneCount: 0,
    };
  }

  const existingClipMap = new Map<string, SceneNarrationClip>();
  for (const clip of opts.project.audio.sceneNarrationClips || []) {
    existingClipMap.set(clip.sceneId, clip);
  }

  const durationUpdates = new Map<string, number>();
  const transcriptUpdates = new Map<string, string>();
  let generatedCount = 0;
  let skippedCount = 0;
  let failedSceneCount = 0;
  let lastErrorMsg = '';

  const scenesToAttempt: VideoScene[] = [];
  for (const scene of targetScenes) {
    const spokenText = getCanonicalSceneTranscript(scene);
    if (!spokenText) continue;
    transcriptUpdates.set(scene.id, spokenText);

    const existingClip = existingClipMap.get(scene.id);
    const hasValidExistingClip =
      existingClip &&
      existingClip.dataUrl &&
      existingClip.voiceName === voice &&
      isClipTranscriptSynced(scene, existingClip) &&
      !opts.forceAll &&
      opts.onlySceneId !== scene.id;

    if (hasValidExistingClip) {
      let currentClip = existingClip;
      if (!existingClip.captionSegments?.length) {
        const built = buildCaptionSegments({
          transcript: spokenText,
          totalDurationSeconds: existingClip.audioDurationSeconds || scene.durationSeconds,
          speechStartSeconds: existingClip.speechStartSeconds,
          speechEndSeconds: existingClip.speechEndSeconds,
          timingSource: existingClip.captionTimingSource || 'duration-weighted-approx',
        });
        currentClip = {
          ...existingClip,
          spokenText,
          speechStartSeconds: built.speechStartSeconds,
          speechEndSeconds: built.speechEndSeconds,
          captionTimingSource: built.timingSource,
          captionSegments: built.segments,
        };
        existingClipMap.set(scene.id, currentClip);
      }
      if (
        currentClip.audioDurationSeconds > 0 &&
        (currentClip.audioDurationSeconds > scene.durationSeconds - 0.15 ||
          scene.durationSeconds - currentClip.audioDurationSeconds > 0.5)
      ) {
        durationUpdates.set(
          scene.id,
          Math.min(25, Math.max(1.2, Number((currentClip.audioDurationSeconds + 0.3).toFixed(1))))
        );
      }
      skippedCount += 1;
      continue;
    }

    scenesToAttempt.push(scene);
  }

  for (let sIdx = 0; sIdx < scenesToAttempt.length; sIdx += 1) {
    const scene = scenesToAttempt[sIdx];
    const spokenText = transcriptUpdates.get(scene.id) || getCanonicalSceneTranscript(scene);
    if (!spokenText) continue;

    const startedAt = Date.now();
    try {
      const part: Part = {
        text: spokenText,
        speechMetadata: {
          style: buildVoiceStylePrompt(opts.project, scene),
        },
      };

      let response: Awaited<ReturnType<GoogleGenAI['models']['generateContent']>> | null = null;
      let attemptErr: unknown;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          response = await ai.models.generateContent({
            model: GEMINI_TTS_MODEL,
            contents: [{ role: 'user', parts: [part] }],
            config: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: voice },
                },
              },
            },
          });
          break;
        } catch (innerErr) {
          attemptErr = innerErr;
          const m = (innerErr instanceof Error ? innerErr.message : String(innerErr)).toLowerCase();
          const retryable =
            m.includes('429') || m.includes('503') || m.includes('unavailable') || m.includes('timeout');
          if (attempt < 2 && retryable) {
            await new Promise((r) => setTimeout(r, 2200));
            continue;
          }
          throw innerErr;
        }
      }
      if (!response) throw attemptErr || new Error('Gemini TTS call failed.');

      const inline = response.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData?.data
      )?.inlineData;

      if (!inline?.data) {
        throw new Error('Gemini TTS returned no audio payload for scene.');
      }

      const decodedRawBuf = Buffer.from(inline.data, 'base64');
      if (decodedRawBuf.length < 64) {
        throw new Error('Gemini TTS returned empty or truncated audio.');
      }

      const rawMime = (inline.mimeType || 'audio/wav').toLowerCase();
      const { wavBuffer: rawBuf, isWav } = normalizeRawPcmOrWavBuffer(decodedRawBuf, rawMime);
      const wavDuration = isWav ? parseWavDurationSeconds(rawBuf) : null;
      const wavEnvelope = isWav ? analyzeWavSpeechEnvelope(rawBuf) : null;
      const ttsWordTimings = extractTtsWordTimings(response);

      let finalMimeType = rawMime.includes('mpeg') ? 'audio/mpeg' : 'audio/wav';
      let finalBase64 = isWav ? rawBuf.toString('base64') : inline.data;
      let audioDurationSeconds =
        wavDuration || Math.max(1.2, Number((spokenText.split(/\s+/).length / 2.5).toFixed(2)));

      // Compress WAV -> 128kbps 44.1kHz MP3 via FFmpeg for crisp vocal clarity without pre-echo/crackling
      if (isWav) {
        const compressed = await transcodeAudioBufferToMp3({
          inputBuffer: rawBuf,
          inputExtension: 'wav',
          bitrate: '128k',
        });
        if (compressed.ok && compressed.mp3Buffer.length > 0) {
          finalMimeType = 'audio/mpeg';
          finalBase64 = compressed.mp3Buffer.toString('base64');
          if (compressed.durationSeconds) {
            audioDurationSeconds = compressed.durationSeconds;
          }
        }
      }

      // Scale acoustic envelope timings if transcoded MP3 duration differs slightly from raw WAV
      let speechStartSeconds: number | undefined;
      let speechEndSeconds: number | undefined;
      let acousticPausePointsSeconds: number[] | undefined;
      if (wavEnvelope && wavEnvelope.durationSeconds > 0) {
        const ratio = audioDurationSeconds / wavEnvelope.durationSeconds;
        speechStartSeconds = Number((wavEnvelope.speechStartSeconds * ratio).toFixed(3));
        speechEndSeconds = Number(
          Math.min(audioDurationSeconds, wavEnvelope.speechEndSeconds * ratio).toFixed(3)
        );
        acousticPausePointsSeconds = wavEnvelope.pausePointsSeconds.map((p) =>
          Number((p * ratio).toFixed(3))
        );
      }

      const captionTimeline = buildCaptionSegments({
        transcript: spokenText,
        totalDurationSeconds: audioDurationSeconds,
        speechStartSeconds,
        speechEndSeconds,
        acousticPausePointsSeconds,
        ttsWordTimings,
      });

      const fittedDuration = Math.min(
        25,
        Math.max(1.2, Number((audioDurationSeconds + 0.3).toFixed(1)))
      );
      const adjustedSceneDuration =
        audioDurationSeconds > scene.durationSeconds - 0.15 ||
        scene.durationSeconds - audioDurationSeconds > 0.5
          ? fittedDuration
          : scene.durationSeconds;

      if (adjustedSceneDuration !== scene.durationSeconds) {
        durationUpdates.set(scene.id, adjustedSceneDuration);
      }

      const inTok = Math.max(8, Math.ceil(spokenText.length / 4));
      const outTok = Math.max(32, Math.round(audioDurationSeconds * 25));
      recordProviderSuccess({
        workspaceId: 'ws-behind-the-release',
        providerId: 'gemini',
        inputTokens: inTok,
        outputTokens: outTok,
        totalTokens: inTok + outTok,
        latencyMs: Date.now() - startedAt,
      });

      existingClipMap.set(scene.id, {
        sceneId: scene.id,
        orderIndex: scene.orderIndex,
        startSeconds: 0, // Recomputed cleanly after all scenes settle
        durationSeconds: adjustedSceneDuration,
        audioDurationSeconds,
        mimeType: finalMimeType,
        dataUrl: `data:${finalMimeType};base64,${finalBase64}`,
        voiceName: voice,
        spokenText,
        speechStartSeconds: captionTimeline.speechStartSeconds,
        speechEndSeconds: captionTimeline.speechEndSeconds,
        captionTimingSource: captionTimeline.timingSource,
        captionSegments: captionTimeline.segments,
      });
      generatedCount += 1;

      // Polite short delay between sequential API calls (skip after the final scene)
      if (sIdx < scenesToAttempt.length - 1) {
        await new Promise((r) => setTimeout(r, 650));
      }
    } catch (err) {
      failedSceneCount += 1;
      const rawMsg = err instanceof Error ? err.message : String(err);
      lastErrorMsg = sanitizeDiagnosticMessage(rawMsg);
      const lower = rawMsg.toLowerCase();
      const isAuth = lower.includes('401') || lower.includes('403') || lower.includes('api_key');
      const isQuota = lower.includes('429') || lower.includes('quota') || lower.includes('resource_exhausted');
      recordProviderError({
        workspaceId: 'ws-behind-the-release',
        providerId: 'gemini',
        taskType: 'audio-transcribe',
        errorClass: isAuth ? 'AUTH_INVALID' : isQuota ? 'QUOTA_EXCEEDED' : 'UPSTREAM_ERROR',
        statusCode: isAuth ? 403 : isQuota ? 429 : 500,
        message: lastErrorMsg,
        authError: isAuth,
        cooldownMs: isQuota ? 30_000 : undefined,
      });

      if (isAuth || (isQuota && failedSceneCount >= 2)) {
        break;
      }
    }
  }

  const updatedScenes = orderedScenes.map((sc, idx) => {
    const canonical = transcriptUpdates.get(sc.id) || getCanonicalSceneTranscript(sc);
    return {
      ...sc,
      orderIndex: idx,
      narrationText: canonical || sc.narrationText,
      subtitleText: canonical || sc.subtitleText,
      durationSeconds: durationUpdates.get(sc.id) ?? sc.durationSeconds,
    };
  });

  let cursor = 0;
  const alignedClips: SceneNarrationClip[] = [];
  for (let i = 0; i < updatedScenes.length; i += 1) {
    const sc = updatedScenes[i];
    const clip = existingClipMap.get(sc.id);
    if (clip) {
      alignedClips.push({
        ...clip,
        orderIndex: i,
        startSeconds: Number(cursor.toFixed(2)),
        durationSeconds: sc.durationSeconds,
      });
    }
    cursor += Math.max(1, sc.durationSeconds);
  }

  if (generatedCount === 0 && skippedCount === 0 && failedSceneCount > 0) {
    return {
      status: 'error',
      statusNote: `Gemini TTS voiceover generation failed (${lastErrorMsg || 'upstream error'}). No synthetic placeholder audio was created; retry shortly or upload narration manually.`,
      clips: alignedClips,
      updatedScenes,
      failedSceneCount,
    };
  }

  const parts: string[] = [];
  if (generatedCount > 0) parts.push(`Generated voiceover (${voice}) for ${generatedCount} scene(s)`);
  if (skippedCount > 0) parts.push(`kept ${skippedCount} existing clip(s)`);
  if (failedSceneCount > 0) {
    parts.push(
      `covered ${alignedClips.length}/${updatedScenes.length} scenes — ${failedSceneCount} scene(s) failed (${lastErrorMsg}); retry Generate Voiceover to fill missing scenes`
    );
  }

  const note =
    parts.length > 0
      ? parts.join('; ') + '.'
      : `Synchronized voiceover (${voice} via ${GEMINI_TTS_MODEL}) across ${alignedClips.length}/${updatedScenes.length} scenes.`;

  return {
    status: 'ready',
    statusNote: note,
    clips: alignedClips,
    updatedScenes,
    failedSceneCount,
  };
}

export async function attachAutoAudioToProject(
  project: VideoProject,
  options?: {
    mode?: 'all' | 'narration' | 'sfx';
    sceneId?: string;
    voiceName?: NarrationVoiceName;
    geminiClientOverride?: GoogleGenAI;
  }
): Promise<{
  project: VideoProject;
  audioReport: {
    narrationStatus: 'ready' | 'unavailable' | 'error' | 'none';
    narrationNote: string;
    bgmStatus: 'ready' | 'unavailable' | 'none';
    bgmNote: string;
    sfxStatus: 'ready' | 'unavailable' | 'none';
    sfxNote: string;
  };
}> {
  const mode = options?.mode || 'all';
  const voice = sanitizeNarrationVoice(options?.voiceName || project.audio.narrationVoice);
  const capabilities = getVideoAudioCapabilities();

  let workingScenes = [...project.scenes].sort((a, b) => a.orderIndex - b.orderIndex);
  let nextAudio: VideoProject['audio'] = {
    ...project.audio,
    narrationVoice: voice,
  };

  let narrationStatus: 'ready' | 'unavailable' | 'error' | 'none' =
    project.audio.narrationStatus || (project.audio.narrationDataUrl || project.audio.sceneNarrationClips?.length ? 'ready' : 'none');
  let narrationNote = project.audio.narrationStatusNote || '';

  if (mode === 'all' || mode === 'narration') {
    const narrationRes = await generateNarrationForProjectScenes({
      project: { ...project, scenes: workingScenes },
      voiceName: voice,
      onlySceneId: options?.sceneId,
      geminiClientOverride: options?.geminiClientOverride,
    });

    workingScenes = narrationRes.updatedScenes;
    narrationStatus = narrationRes.status;
    narrationNote = narrationRes.statusNote;

    if (narrationRes.clips.length > 0 && narrationRes.status === 'ready') {
      nextAudio = {
        ...nextAudio,
        narrationName: `AI Voiceover (${voice} · ${narrationRes.clips.length} scenes)`,
        narrationDataUrl: undefined, // Per-scene synced clips are authoritative
        narrationSource: 'auto-gemini-tts',
        narrationStatus: 'ready',
        narrationStatusNote: narrationRes.statusNote,
        narrationMuted: false,
        sceneNarrationClips: narrationRes.clips,
      };
    } else if (!nextAudio.narrationDataUrl && !(nextAudio.sceneNarrationClips && nextAudio.sceneNarrationClips.length > 0)) {
      nextAudio = {
        ...nextAudio,
        narrationStatus: narrationRes.status,
        narrationStatusNote: narrationRes.statusNote,
      };
    } else {
      nextAudio = {
        ...nextAudio,
        narrationStatus: narrationRes.status === 'error' ? 'error' : nextAudio.narrationStatus,
        narrationStatusNote: narrationRes.statusNote,
      };
    }
  }

  let sfxStatus: 'ready' | 'unavailable' | 'none' = project.audio.sfxStatus || 'none';
  let sfxNote = project.audio.sfxStatusNote || '';
  if (mode === 'all' || mode === 'sfx') {
    const sfx = await generateSceneSfxCues(workingScenes);
    sfxStatus = 'ready';
    sfxNote = `Attached ${sfx.sceneSfxCues.length} scene-synchronized transition & motion SFX cues (${capabilities.sfx.provider}).`;
    nextAudio = {
      ...nextAudio,
      sfxEnabled: true,
      sfxMuted: false,
      sfxSource: 'auto-scene-cues',
      sfxStatus: 'ready',
      sfxStatusNote: sfxNote,
      sfxTemplates: sfx.sfxTemplates,
      sceneSfxCues: sfx.sceneSfxCues,
    };
  }

  const hasBgm = Boolean(nextAudio.bgmDataUrl);
  const builtInTrack = hasBgm ? getBgmTrackById(nextAudio.bgmTrackId) : undefined;
  const isBuiltInBgm =
    hasBgm && (nextAudio.bgmSource === 'built-in-library' || Boolean(builtInTrack));

  const bgmStatus: 'ready' | 'unavailable' | 'none' = hasBgm ? 'ready' : 'unavailable';
  const bgmSource: VideoProject['audio']['bgmSource'] = isBuiltInBgm
    ? 'built-in-library'
    : hasBgm
      ? 'manual-upload'
      : 'unavailable';
  const bgmNote = isBuiltInBgm
    ? `Built-in CC0 library track selected (${nextAudio.bgmName || builtInTrack?.title || 'Library Track'}).`
    : hasBgm
      ? `Manual background music attached (${nextAudio.bgmName || 'Uploaded Track'}).`
      : capabilities.bgm.reason;

  nextAudio = realignAudioTimelineToScenes(workingScenes, {
    ...nextAudio,
    bgmSource,
    bgmStatus,
    bgmStatusNote: bgmNote,
    autoGeneratedAt: new Date().toISOString(),
  });

  const totalSec = Number(workingScenes.reduce((acc, s) => acc + Math.max(1, s.durationSeconds), 0).toFixed(1));
  const updatedProject: VideoProject = {
    ...project,
    scenes: workingScenes,
    script: {
      ...project.script,
      estimatedDurationSeconds: totalSec,
    },
    audio: nextAudio,
    updatedAt: new Date().toISOString(),
  };

  return {
    project: updatedProject,
    audioReport: {
      narrationStatus,
      narrationNote,
      bgmStatus,
      bgmNote,
      sfxStatus,
      sfxNote,
    },
  };
}
