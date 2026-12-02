import { canRenderMediaOnWeb, renderMediaOnWeb } from '@remotion/web-renderer';
import type { SceneNarrationClip, VideoProject, VideoScene } from '../../types/videoStudio';
import {
  BehindTheReleaseVideoComposition,
  type RemotionVideoProps,
} from './RemotionComposition';
import { getOperatorAuthHeaders } from '../../services/authHeaders';
import { getActiveCaptionDisplayState } from '../../utils/captionTimeline';
import {
  buildSceneTimeline,
  computeTransitionVisuals,
} from '../../utils/sceneTransitions';
import {
  DEFAULT_BGM_DUCKING_VOLUME,
  DEFAULT_BGM_FADE_IN_SECONDS,
  DEFAULT_BGM_FADE_OUT_SECONDS,
  DEFAULT_BGM_VOLUME,
  DEFAULT_NARRATION_VOLUME,
  buildBgmGainAutomationPoints,
  computeBgmPlan,
  extractNarrationSpeechIntervals,
} from '../../utils/bgmMixer';

export type VideoExportResolution = '1080x1920' | '540x960' | '1920x1080';

export interface RawRenderBackup {
  blob: Blob;
  audioWavBlob?: Blob;
  mimeType: string;
  width: number;
  height: number;
  durationSeconds: number;
  fps: number;
}

export interface RenderExportOptions {
  project: VideoProject;
  resolution: VideoExportResolution;
  fps?: number;
  signal?: AbortSignal;
  onProgress?: (progress: number, statusLabel: string) => void;
  onRawRenderBackup?: (raw: RawRenderBackup) => void | Promise<void>;
}

export interface RenderExportResult {
  blob: Blob;
  format: 'mp4';
  mimeType: 'video/mp4';
  engine: 'remotion-web' | 'canvas-ffmpeg-fallback';
  durationSeconds: number;
  width: number;
  height: number;
}

export function resolveExportDimensions(resolution: VideoExportResolution): {
  width: number;
  height: number;
} {
  if (resolution === '540x960') return { width: 540, height: 960 };
  if (resolution === '1920x1080') return { width: 1920, height: 1080 };
  return { width: 1080, height: 1920 };
}

export function computeProjectDurationFrames(project: VideoProject, fps: number): number {
  const timeline = buildSceneTimeline(project.scenes, fps);
  if (timeline.length === 0) return Math.max(15, fps * 2);
  return timeline[timeline.length - 1].endFrame;
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && start + i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function containsFourCC(bytes: Uint8Array, fourcc: string): boolean {
  const c0 = fourcc.charCodeAt(0);
  const c1 = fourcc.charCodeAt(1);
  const c2 = fourcc.charCodeAt(2);
  const c3 = fourcc.charCodeAt(3);
  for (let i = 0; i + 4 <= bytes.length; i += 1) {
    if (bytes[i] === c0 && bytes[i + 1] === c1 && bytes[i + 2] === c2 && bytes[i + 3] === c3) {
      return true;
    }
  }
  return false;
}

export function validateMp4ContainerBytes(bytes: Uint8Array): {
  valid: boolean;
  reason?: string;
} {
  if (bytes.length < 64) {
    return { valid: false, reason: 'MP4 output is empty or truncated.' };
  }

  let offset = 0;
  let hasFtyp = false;
  let moovStart = -1;
  let moovEnd = -1;
  let mdatStart = -1;

  while (offset + 8 <= bytes.length) {
    let boxSize = readUint32BE(bytes, offset);
    const boxType = readAscii(bytes, offset + 4, 4);

    if (boxSize === 1 && offset + 16 <= bytes.length) {
      const hi = readUint32BE(bytes, offset + 8);
      const lo = readUint32BE(bytes, offset + 12);
      boxSize = hi * 4294967296 + lo;
    } else if (boxSize === 0) {
      boxSize = bytes.length - offset;
    }

    if (boxSize < 8 || offset + boxSize > bytes.length) {
      break;
    }

    if (boxType === 'ftyp') hasFtyp = true;
    if (boxType === 'moov' && moovStart === -1) {
      moovStart = offset;
      moovEnd = offset + boxSize;
    }
    if (boxType === 'mdat' && mdatStart === -1) {
      mdatStart = offset;
    }

    offset += boxSize;
  }

  if (!hasFtyp || moovStart === -1 || mdatStart === -1) {
    return {
      valid: false,
      reason: `Invalid MP4 container atoms (ftyp=${hasFtyp}, moov=${moovStart !== -1}, mdat=${mdatStart !== -1}).`,
    };
  }

  if (moovStart >= mdatStart) {
    return {
      valid: false,
      reason: 'MP4 moov atom is placed after mdat (missing +faststart).',
    };
  }

  const moovSlice = bytes.subarray(moovStart, moovEnd);
  const hasAvc1 = containsFourCC(moovSlice, 'avc1');
  const hasMp4a = containsFourCC(moovSlice, 'mp4a');
  if (!hasAvc1 || !hasMp4a) {
    return {
      valid: false,
      reason: `Unexpected MP4 codecs (avc1=${hasAvc1}, mp4a=${hasMp4a}).`,
    };
  }

  return { valid: true };
}

/**
 * Encodes an interleaved/multi-channel AudioBuffer into a clean 16-bit PCM RIFF/WAVE Blob.
 */
export function encodeAudioBufferToWavBlob(audioBuf: AudioBuffer): Blob {
  const numChannels = Math.min(2, Math.max(1, audioBuf.numberOfChannels));
  const sampleRate = Math.max(8000, Math.round(audioBuf.sampleRate || 44100));
  const length = audioBuf.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(off + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch += 1) {
    channels.push(audioBuf.getChannelData(ch));
  }

  let writePos = 44;
  for (let i = 0; i < length; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i] || 0));
      view.setInt16(writePos, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      writePos += 2;
    }
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * Deterministically mixes narration, BGM (with ducking, looping, trim, fades), and scene SFX cues
 * using OfflineAudioContext at 44.1kHz stereo PCM. Eliminates live MediaRecorder main-thread
 * audio buffer underruns, crackling, and skipping during MP4 export.
 */
export async function renderProjectAudioToWavBlob(
  project: VideoProject,
  fps: number,
  totalFrames: number
): Promise<Blob | null> {
  if (!projectHasActiveAudio(project)) return null;
  const OfflineCtx =
    typeof window !== 'undefined'
      ? window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
          .webkitOfflineAudioContext
      : undefined;
  if (!OfflineCtx) return null;

  const sampleRate = 44100;
  const totalSec = Math.max(1, totalFrames / Math.max(1, fps));
  const totalSamples = Math.max(sampleRate, Math.ceil(totalSec * sampleRate));
  const offlineCtx = new OfflineCtx(2, totalSamples, sampleRate);

  const masterLimiter = offlineCtx.createDynamicsCompressor();
  masterLimiter.threshold.value = -2.0;
  masterLimiter.knee.value = 4;
  masterLimiter.ratio.value = 8;
  masterLimiter.attack.value = 0.003;
  masterLimiter.release.value = 0.12;
  masterLimiter.connect(offlineCtx.destination);

  const decodeCache = new Map<string, AudioBuffer>();
  const decodeAudioUrl = async (audioUrl: string): Promise<AudioBuffer | null> => {
    const cached = decodeCache.get(audioUrl);
    if (cached) return cached;
    try {
      const res = await fetch(audioUrl);
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      const decoded = await offlineCtx.decodeAudioData(arr);
      decodeCache.set(audioUrl, decoded);
      return decoded;
    } catch (err) {
      console.warn('Offline audio decode warning:', err);
      return null;
    }
  };

  const timeline = buildSceneTimeline(project.scenes, fps);
  const sceneStartMap = new Map(timeline.map((t) => [t.scene.id, t.startSec]));
  const speechIntervals = extractNarrationSpeechIntervals(project, timeline);

  const hasNarration =
    !project.audio.narrationMuted &&
    (project.audio.narrationVolume ?? DEFAULT_NARRATION_VOLUME) > 0;
  if (hasNarration) {
    const narGain = offlineCtx.createGain();
    narGain.gain.value = Math.max(0, Math.min(1, project.audio.narrationVolume ?? DEFAULT_NARRATION_VOLUME));
    narGain.connect(masterLimiter);

    const clips = project.audio.sceneNarrationClips || [];
    if (clips.length > 0) {
      for (const clip of clips) {
        if (!clip.dataUrl) continue;
        const audioBuf = await decodeAudioUrl(clip.dataUrl);
        if (!audioBuf) continue;
        const startSec = Math.max(0, sceneStartMap.get(clip.sceneId) ?? clip.startSeconds ?? 0);
        const clipEnd = Math.min(totalSec, startSec + audioBuf.duration);
        if (clipEnd <= startSec) continue;

        const clipFade = offlineCtx.createGain();
        const fadeDur = Math.min(0.01, (clipEnd - startSec) * 0.2);
        clipFade.gain.setValueAtTime(0, startSec);
        clipFade.gain.linearRampToValueAtTime(1, startSec + fadeDur);
        clipFade.gain.setValueAtTime(1, Math.max(startSec + fadeDur, clipEnd - fadeDur));
        clipFade.gain.linearRampToValueAtTime(0, clipEnd);
        clipFade.connect(narGain);

        const src = offlineCtx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(clipFade);
        src.start(startSec);
      }
    } else if (project.audio.narrationDataUrl) {
      const audioBuf = await decodeAudioUrl(project.audio.narrationDataUrl);
      if (audioBuf) {
        const src = offlineCtx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(narGain);
        src.start(0);
      }
    }
  }

  const hasBgm =
    !project.audio.bgmMuted &&
    (project.audio.bgmVolume ?? DEFAULT_BGM_VOLUME) > 0 &&
    Boolean(project.audio.bgmDataUrl);
  if (hasBgm && project.audio.bgmDataUrl) {
    const bgmBuf = await decodeAudioUrl(project.audio.bgmDataUrl);
    if (bgmBuf) {
      const bgmPlan = computeBgmPlan({
        totalVideoDurationSeconds: totalSec,
        trackDurationSeconds: bgmBuf.duration,
        trimStartSeconds: project.audio.trimStartSeconds ?? 0,
        loop: project.audio.bgmLoop !== false,
      });

      const src = offlineCtx.createBufferSource();
      src.buffer = bgmBuf;
      src.loop = bgmPlan.loopEnabled;

      const bgmGain = offlineCtx.createGain();
      const points = buildBgmGainAutomationPoints({
        totalDurationSeconds: totalSec,
        bgmVolume: project.audio.bgmVolume ?? DEFAULT_BGM_VOLUME,
        bgmMuted: project.audio.bgmMuted,
        bgmDuckingVolume: project.audio.bgmDuckingVolume ?? DEFAULT_BGM_DUCKING_VOLUME,
        fadeInSeconds: project.audio.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS,
        fadeOutSeconds: project.audio.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS,
        speechIntervals,
      });

      if (points.length > 0) {
        bgmGain.gain.setValueAtTime(Math.max(0, points[0].gain), 0);
        for (let i = 1; i < points.length; i += 1) {
          bgmGain.gain.linearRampToValueAtTime(Math.max(0, points[i].gain), points[i].timeSeconds);
        }
      }

      src.connect(bgmGain);
      bgmGain.connect(masterLimiter);
      src.start(0, bgmPlan.trimStartSeconds);
      src.stop(totalSec);
    }
  }

  const hasSfx =
    Boolean(project.audio.sfxEnabled) &&
    !project.audio.sfxMuted &&
    (project.audio.sfxVolume ?? 0.4) > 0 &&
    Boolean(project.audio.sceneSfxCues?.length && project.audio.sfxTemplates);
  if (hasSfx && project.audio.sceneSfxCues && project.audio.sfxTemplates) {
    const sfxGain = offlineCtx.createGain();
    sfxGain.gain.value = Math.max(0, Math.min(1, project.audio.sfxVolume ?? 0.4));
    sfxGain.connect(masterLimiter);

    for (const cue of project.audio.sceneSfxCues) {
      const tpl = project.audio.sfxTemplates[cue.cueKey];
      if (!tpl) continue;
      const sfxBuf = await decodeAudioUrl(tpl);
      if (!sfxBuf) continue;
      const offsetSec = Math.max(0, sceneStartMap.get(cue.sceneId) ?? cue.startSeconds ?? 0);
      if (offsetSec >= totalSec) continue;
      const src = offlineCtx.createBufferSource();
      src.buffer = sfxBuf;
      src.connect(sfxGain);
      src.start(offsetSec);
    }
  }

  const rendered = await offlineCtx.startRendering();
  return encodeAudioBufferToWavBlob(rendered);
}

export async function transcodeToVerifiedMp4(opts: {
  rawBlob: Blob;
  audioWavBlob?: Blob;
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  signal?: AbortSignal;
  onProgress?: (progress: number, statusLabel: string) => void;
}): Promise<Blob> {
  const { rawBlob, audioWavBlob, width, height, fps, durationSeconds, signal, onProgress } = opts;

  let audioToken: string | undefined;
  if (audioWavBlob && audioWavBlob.size >= 44) {
    onProgress?.(88, 'Uploading lossless studio audio mix…');
    try {
      const audioHeaders = await getOperatorAuthHeaders({
        'Content-Type': audioWavBlob.type || 'audio/wav',
      });
      const stageRes = await fetch('/api/video/stage-audio', {
        method: 'POST',
        headers: audioHeaders,
        body: audioWavBlob,
        signal,
      });
      if (stageRes.ok) {
        const staged = (await stageRes.json()) as { audioToken?: string };
        audioToken = staged.audioToken;
      }
    } catch (stageErr) {
      if (signal?.aborted) throw stageErr;
      console.warn('Offline WAV staging warning, falling back to embedded audio stream:', stageErr);
    }
  }

  onProgress?.(91, 'Transcoding to H.264/AAC MP4 via server FFmpeg…');
  const headers = await getOperatorAuthHeaders({
    'Content-Type': rawBlob.type || 'application/octet-stream',
  });

  const url =
    `/api/video/transcode-mp4?width=${encodeURIComponent(String(width))}` +
    `&height=${encodeURIComponent(String(height))}` +
    `&fps=${encodeURIComponent(String(fps))}` +
    `&duration=${encodeURIComponent(String(Math.max(1, Math.ceil(durationSeconds))))}` +
    (audioToken ? `&audioToken=${encodeURIComponent(audioToken)}` : '');

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: rawBlob,
    signal,
  });

  if (!res.ok) {
    let errorDetail = `HTTP ${res.status}`;
    const rawText = await res.text().catch(() => '');
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText) as { error?: string };
        errorDetail = parsed.error || rawText;
      } catch {
        errorDetail = rawText;
      }
    }
    throw new Error(`MP4 conversion failed (${errorDetail}). Your original render has been preserved.`);
  }

  onProgress?.(96, 'Verifying MP4 atoms and H.264/AAC streams…');
  const buf = await res.arrayBuffer();
  const mp4Bytes = new Uint8Array(buf);
  const check = validateMp4ContainerBytes(mp4Bytes);
  if (!check.valid) {
    throw new Error(
      `MP4 verification failed (${check.reason || 'invalid container'}). Your original render has been preserved.`
    );
  }

  onProgress?.(100, 'Verified H.264 MP4 export ready');
  return new Blob([buf], { type: 'video/mp4' });
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

async function waitForDocumentFontsReady(): Promise<void> {
  try {
    const fontsApi = typeof document !== 'undefined' ? (document as any).fonts : undefined;
    if (fontsApi && fontsApi.ready && typeof fontsApi.ready.then === 'function') {
      await Promise.race([
        fontsApi.ready,
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
  } catch {
    // Non-fatal in headless environments
  }
}

function wrapCanvasLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines = 4
): string[] {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];

  for (let i = 1; i < words.length; i += 1) {
    const next = `${current} ${words[i]}`;
    if (ctx.measureText(next).width <= maxWidth) {
      current = next;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) {
        return lines;
      }
      current = words[i];
    }
  }
  lines.push(current);
  return lines.slice(0, maxLines);
}

async function preloadSceneImages(project: VideoProject): Promise<Map<string, HTMLImageElement>> {
  const map = new Map<string, HTMLImageElement>();
  const urls = new Set<string>();
  for (const sc of project.scenes) {
    if (sc.customOverlayAssetUrl) urls.add(sc.customOverlayAssetUrl);
    if (sc.cartoon?.customImageUrl) urls.add(sc.cartoon.customImageUrl);
  }
  await Promise.all(
    Array.from(urls).map(
      (url) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          if (/^https?:/i.test(url)) {
            img.crossOrigin = 'anonymous';
          }
          img.onload = async () => {
            if (typeof img.decode === 'function') {
              await img.decode().catch(() => {});
            }
            map.set(url, img);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = url;
        })
    )
  );
  return map;
}

async function renderCanvasFallbackRaw(
  opts: RenderExportOptions & {
    width: number;
    height: number;
    fps: number;
    preRenderedAudioWavBlob?: Blob;
  }
): Promise<RawRenderBackup> {
  const { project, width, height, fps, signal, onProgress, preRenderedAudioWavBlob } = opts;
  const totalFrames = computeProjectDurationFrames(project, fps);
  const totalSec = totalFrames / Math.max(1, fps);
  const scaleUnit = Math.min(width, height);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable for fallback export.');
  }

  await waitForDocumentFontsReady();
  const imageCache = await preloadSceneImages(project);

  // Only fall back to real-time WebAudio capture when deterministic OfflineAudioContext WAV was unavailable
  let audioCtx: AudioContext | null = null;
  let destNode: MediaStreamAudioDestinationNode | null = null;

  const timeline = buildSceneTimeline(project.scenes, fps);
  const sceneClipMap = new Map(
    (project.audio.sceneNarrationClips || []).map((clip) => [clip.sceneId, clip])
  );
  const speechIntervals = extractNarrationSpeechIntervals(project, timeline);

  if (!preRenderedAudioWavBlob && projectHasActiveAudio(project)) {
    try {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioContextClass) {
        audioCtx = new AudioContextClass();
        if (audioCtx.state === 'suspended') {
          await audioCtx.resume().catch(() => {});
        }
        destNode = audioCtx.createMediaStreamDestination();
        const masterLimiter = audioCtx.createDynamicsCompressor();
        masterLimiter.threshold.value = -1.5;
        masterLimiter.connect(destNode);
        const baseTime = audioCtx.currentTime + 0.04;

        const decodeAudioUrl = async (audioUrl: string): Promise<AudioBuffer> => {
          const res = await fetch(audioUrl);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return audioCtx!.decodeAudioData(await res.arrayBuffer());
        };
        const sceneStartMap = new Map(timeline.map((t) => [t.scene.id, t.startSec]));
        const clips = project.audio.sceneNarrationClips || [];

        if (!project.audio.narrationMuted && (project.audio.narrationVolume ?? DEFAULT_NARRATION_VOLUME) > 0) {
          const narGain = audioCtx.createGain();
          narGain.gain.value = project.audio.narrationVolume ?? DEFAULT_NARRATION_VOLUME;
          narGain.connect(masterLimiter);
          if (clips.length > 0) {
            for (const clip of clips) {
              if (!clip.dataUrl) continue;
              const buf = await decodeAudioUrl(clip.dataUrl);
              const src = audioCtx.createBufferSource();
              src.buffer = buf;
              src.connect(narGain);
              src.start(baseTime + (sceneStartMap.get(clip.sceneId) ?? clip.startSeconds ?? 0));
            }
          } else if (project.audio.narrationDataUrl) {
            const buf = await decodeAudioUrl(project.audio.narrationDataUrl);
            const src = audioCtx.createBufferSource();
            src.buffer = buf;
            src.connect(narGain);
            src.start(baseTime);
          }
        }

        if (!project.audio.bgmMuted && project.audio.bgmDataUrl && (project.audio.bgmVolume ?? DEFAULT_BGM_VOLUME) > 0) {
          const buf = await decodeAudioUrl(project.audio.bgmDataUrl);
          const bgmPlan = computeBgmPlan({
            totalVideoDurationSeconds: totalSec,
            trackDurationSeconds: buf.duration,
            trimStartSeconds: project.audio.trimStartSeconds ?? 0,
            loop: project.audio.bgmLoop !== false,
          });
          const src = audioCtx.createBufferSource();
          src.buffer = buf;
          src.loop = bgmPlan.loopEnabled;
          const gain = audioCtx.createGain();
          const points = buildBgmGainAutomationPoints({
            totalDurationSeconds: totalSec,
            bgmVolume: project.audio.bgmVolume ?? DEFAULT_BGM_VOLUME,
            bgmMuted: project.audio.bgmMuted,
            bgmDuckingVolume: project.audio.bgmDuckingVolume ?? DEFAULT_BGM_DUCKING_VOLUME,
            fadeInSeconds: project.audio.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS,
            fadeOutSeconds: project.audio.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS,
            speechIntervals,
          });
          if (points.length > 0) {
            gain.gain.setValueAtTime(Math.max(0, points[0].gain), baseTime);
            for (let i = 1; i < points.length; i += 1) {
              gain.gain.linearRampToValueAtTime(Math.max(0, points[i].gain), baseTime + points[i].timeSeconds);
            }
          }
          src.connect(gain);
          gain.connect(masterLimiter);
          src.start(baseTime, bgmPlan.trimStartSeconds);
          src.stop(baseTime + totalSec);
        }
      }
    } catch (audioErr) {
      console.warn('Audio decoding warning in canvas fallback:', audioErr);
    }
  }

  const canvasStream = canvas.captureStream(fps);
  if (destNode && destNode.stream.getAudioTracks().length > 0) {
    canvasStream.addTrack(destNode.stream.getAudioTracks()[0]);
  }

  const hasLiveAudioTrack = canvasStream.getAudioTracks().length > 0;
  const mimeCandidate = hasLiveAudioTrack
    ? MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
      ? 'video/webm;codecs=vp8,opus'
      : 'video/webm'
    : MediaRecorder.isTypeSupported('video/webm;codecs=vp8')
      ? 'video/webm;codecs=vp8'
      : 'video/webm';

  const recorder = new MediaRecorder(canvasStream, {
    mimeType: mimeCandidate,
    videoBitsPerSecond: 5_500_000,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeCandidate }));
    recorder.onerror = () => reject(new Error('MediaRecorder encoding failed.'));
  });

  recorder.start(250);
  const frameIntervalMs = 1000 / fps;
  const renderStartWallClock = performance.now();

  const drawCanvasSceneLayer = (layerOpts: {
    sc: VideoScene;
    sceneClip?: SceneNarrationClip;
    localFrame: number;
    localTimeSeconds: number;
    suppressCaptions?: boolean;
    opacity: number;
    translateXPct: number;
    translateYPct: number;
    scale: number;
  }) => {
    const {
      sc,
      sceneClip,
      localFrame,
      localTimeSeconds,
      suppressCaptions,
      opacity,
      translateXPct,
      translateYPct,
      scale,
    } = layerOpts;
    if (opacity <= 0.001) return;

    const t = localFrame / Math.max(1, fps);
    const sxScale = width / 1080;
    const syScale = height / 1920;
    const accent = sc.motion.accentColor || sc.cartoon.accentColor || '#f59e0b';
    const floatY = Math.sin(t * 2.2) * 8 * syScale;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
    ctx.translate(width / 2 + (translateXPct / 100) * width, height / 2 + (translateYPct / 100) * height);
    if (scale !== 1) ctx.scale(scale, scale);
    ctx.translate(-width / 2, -height / 2);

    // 1. Continuous Animated Ambient Studio Backdrop (never flat black)
    ctx.fillStyle = sc.motion.backgroundColor || '#09090b';
    ctx.fillRect(0, 0, width, height);

    const glowX = width * (0.5 + Math.sin(t * 0.9) * 0.14);
    const glowY = height * (0.34 + Math.cos(t * 0.7) * 0.07);
    const radGrad = ctx.createRadialGradient(glowX, glowY, 10, glowX, glowY, Math.max(width, height) * 0.65);
    radGrad.addColorStop(0, `${accent}40`);
    radGrad.addColorStop(0.55, 'rgba(18, 18, 26, 0.25)');
    radGrad.addColorStop(1, 'rgba(9, 9, 11, 0.95)');
    ctx.fillStyle = radGrad;
    ctx.fillRect(0, 0, width, height);

    // 2. Full 2D Cartoon Studio Environment & Props (matches CartoonAssetLibrary.tsx)
    if (sc.cartoon.enabled) {
      const preset = sc.cartoon.backgroundPreset;
      if (preset === 'recording-studio') {
        for (const ax of [120, 310, 500, 690, 880]) {
          ctx.fillStyle = '#14141b';
          ctx.strokeStyle = '#27272a';
          ctx.lineWidth = 3 * sxScale;
          drawRoundedRect(ctx, ax * sxScale, 280 * syScale, 90 * sxScale, 340 * syScale, 10 * sxScale);
          ctx.fill();
          ctx.stroke();
        }
        ctx.fillStyle = '#1f1f27';
        ctx.strokeStyle = '#3f3f46';
        drawRoundedRect(ctx, 110 * sxScale, 1340 * syScale, 860 * sxScale, 46 * syScale, 12 * sxScale);
        ctx.fill();
        ctx.stroke();
      } else if (preset === 'vocal-booth') {
        ctx.fillStyle = '#121218';
        ctx.strokeStyle = '#27272a';
        ctx.lineWidth = 4 * sxScale;
        drawRoundedRect(ctx, 160 * sxScale, 320 * syScale, 760 * sxScale, 1160 * syScale, 28 * sxScale);
        ctx.fill();
        ctx.stroke();
        ctx.strokeStyle = '#27272a';
        for (let r = 0; r < 8; r += 1) {
          const ry = (420 + r * 120) * syScale;
          ctx.beginPath();
          ctx.moveTo(220 * sxScale, ry);
          ctx.lineTo(860 * sxScale, ry);
          ctx.stroke();
        }
      } else if (preset === 'desk-setup') {
        ctx.fillStyle = '#27272a';
        drawRoundedRect(ctx, 120 * sxScale, 1300 * syScale, 840 * sxScale, 32 * syScale, 8 * sxScale);
        ctx.fill();
        ctx.fillStyle = '#111118';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 4 * sxScale;
        drawRoundedRect(ctx, 360 * sxScale, 1020 * syScale, 360 * sxScale, 240 * syScale, 16 * sxScale);
        ctx.fill();
        ctx.stroke();
      } else if (preset === 'stage-spotlight') {
        ctx.fillStyle = `${accent}1c`;
        ctx.beginPath();
        ctx.moveTo(width * 0.5, 40 * syScale);
        ctx.lineTo(width * 0.11, height * 0.85);
        ctx.lineTo(width * 0.89, height * 0.85);
        ctx.closePath();
        ctx.fill();
      } else if (preset === 'mobile-analytics') {
        ctx.fillStyle = '#111827';
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 6 * sxScale;
        drawRoundedRect(ctx, 220 * sxScale, 420 * syScale, 640 * sxScale, 1120 * syScale, 54 * sxScale);
        ctx.fill();
        ctx.stroke();
      } else {
        for (let ring = 0; ring < 4; ring += 1) {
          ctx.strokeStyle = accent;
          ctx.globalAlpha = opacity * (0.2 - ring * 0.035);
          ctx.lineWidth = 2 * sxScale;
          ctx.beginPath();
          ctx.arc(
            width * 0.5,
            height * 0.52 + floatY * 0.5,
            (170 + ring * 115 + Math.sin(t * 2 + ring) * 10) * sxScale,
            0,
            Math.PI * 2
          );
          ctx.stroke();
        }
        ctx.globalAlpha = opacity;
      }

      // Props
      const props = sc.cartoon.props || [];
      if (props.includes('studio-monitors')) {
        for (const mx of [160, 810]) {
          const px = mx * sxScale;
          const py = 1060 * syScale + floatY * 0.4;
          ctx.fillStyle = '#18181b';
          ctx.strokeStyle = '#52525b';
          ctx.lineWidth = 3 * sxScale;
          drawRoundedRect(ctx, px, py, 110 * sxScale, 180 * syScale, 14 * sxScale);
          ctx.fill();
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(px + 55 * sxScale, py + 55 * syScale, 20 * sxScale, 0, Math.PI * 2);
          ctx.strokeStyle = accent;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(px + 55 * sxScale, py + 125 * syScale, 34 * sxScale, 0, Math.PI * 2);
          ctx.strokeStyle = '#71717a';
          ctx.stroke();
        }
      }
      if (props.includes('condenser-mic')) {
        const mx = 760 * sxScale;
        const my = 980 * syScale + floatY * 0.3;
        ctx.strokeStyle = '#71717a';
        ctx.lineWidth = 8 * sxScale;
        ctx.beginPath();
        ctx.moveTo(mx + 60 * sxScale, my + 110 * syScale);
        ctx.lineTo(mx + 60 * sxScale, my + 380 * syScale);
        ctx.stroke();
        ctx.fillStyle = '#27272a';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 4 * sxScale;
        drawRoundedRect(ctx, mx + 28 * sxScale, my + 24 * syScale, 64 * sxScale, 96 * syScale, 28 * sxScale);
        ctx.fill();
        ctx.stroke();
      }
      if (props.includes('laptop-daw')) {
        const lx = 140 * sxScale;
        const ly = 1110 * syScale + floatY * 0.35;
        ctx.fillStyle = '#14141c';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 3 * sxScale;
        drawRoundedRect(ctx, lx, ly, 280 * sxScale, 175 * syScale, 14 * sxScale);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = accent;
        ctx.fillRect(lx + 18 * sxScale, ly + 66 * syScale, 180 * sxScale, 24 * syScale);
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(lx + 18 * sxScale, ly + 100 * syScale, 220 * sxScale, 24 * syScale);
      }
      if (props.includes('vinyl-record')) {
        ctx.save();
        ctx.translate(820 * sxScale, 620 * syScale + floatY);
        ctx.rotate(t * 0.7);
        ctx.fillStyle = '#111113';
        ctx.strokeStyle = '#3f3f46';
        ctx.lineWidth = 4 * sxScale;
        ctx.beginPath();
        ctx.arc(0, 0, 96 * sxScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(0, 0, 28 * sxScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      if (props.includes('stream-counter')) {
        const cx = 110 * sxScale;
        const cy = 560 * syScale + floatY * 0.4;
        ctx.fillStyle = '#11131b';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 3 * sxScale;
        drawRoundedRect(ctx, cx, cy, 250 * sxScale, 106 * syScale, 18 * sxScale);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#a1a1aa';
        ctx.font = `600 ${Math.round(scaleUnit * 0.02)}px monospace`;
        ctx.fillText('LIVE STREAMS', cx + 24 * sxScale, cy + 40 * syScale);
        ctx.fillStyle = '#fafafa';
        ctx.font = `800 ${Math.round(scaleUnit * 0.036)}px monospace`;
        ctx.fillText(Math.round(12400 + t * 420).toLocaleString(), cx + 24 * sxScale, cy + 84 * syScale);
      }
      if (props.includes('phone-ui')) {
        const px = 760 * sxScale;
        const py = 760 * syScale - floatY * 0.4;
        ctx.fillStyle = '#111827';
        ctx.strokeStyle = '#52525b';
        ctx.lineWidth = 4 * sxScale;
        drawRoundedRect(ctx, px, py, 170 * sxScale, 290 * syScale, 24 * sxScale);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = accent;
        drawRoundedRect(ctx, px + 20 * sxScale, py + 144 * syScale, 130 * sxScale, 22 * syScale, 6 * sxScale);
        ctx.fill();
      }
      if (props.includes('waveform')) {
        for (let b = 0; b < 24; b += 1) {
          const bh = (16 + Math.abs(Math.sin(t * 6 + b * 0.7)) * 42) * syScale;
          ctx.fillStyle = accent;
          drawRoundedRect(
            ctx,
            (220 + b * 27) * sxScale,
            1420 * syScale + (50 * syScale - bh / 2),
            15 * sxScale,
            bh,
            6 * sxScale
          );
          ctx.fill();
        }
      }
      if (props.includes('cash-stack')) {
        const cx = 170 * sxScale;
        const cy = 640 * syScale + floatY;
        ctx.fillStyle = '#064e3b';
        ctx.strokeStyle = '#10b981';
        ctx.lineWidth = 3 * sxScale;
        drawRoundedRect(ctx, cx, cy, 150 * sxScale, 82 * syScale, 12 * sxScale);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#6ee7b7';
        ctx.font = `700 ${Math.round(scaleUnit * 0.036)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText('$$$', cx + 75 * sxScale, cy + 54 * syScale);
        ctx.textAlign = 'left';
      }

      // 2D Stylized Character Bust
      if (sc.cartoon.characterId !== 'none') {
        const bx = 760 * sxScale;
        const by = 1140 * syScale + floatY * 0.5;
        ctx.fillStyle = sc.cartoon.characterColor || '#e4e4e7';
        ctx.strokeStyle = '#18181b';
        ctx.lineWidth = 5 * sxScale;
        ctx.beginPath();
        ctx.arc(bx, by - 105 * syScale, 54 * sxScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = '#1f1f27';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 4 * sxScale;
        ctx.beginPath();
        ctx.arc(bx, by + 90 * syScale, 78 * sxScale, Math.PI, 0);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }

    // 2B. Atmospheric Backdrop for Custom Uploaded Scene Image
    const customUrl = sc.customOverlayAssetUrl || sc.cartoon?.customImageUrl;
    const overlayImg = customUrl ? imageCache.get(customUrl) : undefined;
    if (overlayImg) {
      ctx.save();
      ctx.globalAlpha = opacity * Math.max(0.32, sc.customOverlayOpacity ?? 0.42);
      ctx.drawImage(overlayImg, 0, 0, width, height);
      ctx.restore();
    }

    // Contrast Scrim (kept lighter in the center so added visuals remain sharp)
    const scrim = ctx.createLinearGradient(0, 0, 0, height);
    scrim.addColorStop(0, 'rgba(9,9,11,0.72)');
    scrim.addColorStop(0.45, 'rgba(9,9,11,0.22)');
    scrim.addColorStop(1, 'rgba(9,9,11,0.78)');
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, width, height);

    // 3. Articulated Animated Stickman Engine (18 actions + accessories)
    if (sc.stickman.enabled) {
      const sx = width * ((sc.stickman.positionX ?? 50) / 100);
      const sy = height * ((sc.stickman.positionY ?? 62) / 100);
      const stScale = (sc.stickman.scale || 1) * (scaleUnit / 1080) * 1.15;
      const bodyCol = sc.stickman.bodyColor || '#f4f4f5';
      const pulse = Math.sin(t * 4.5);
      const slow = Math.sin(t * 2.4);
      const fast = Math.sin(t * 9);
      const flipDir = sc.stickman.flipped ? -1 : 1;

      let lArmDeg = 35 + pulse * 14;
      let rArmDeg = -45 - slow * 14;
      let headDX = 0;
      let headDY = pulse * 3;
      let bodyDY = pulse * 4;

      switch (sc.stickman.action) {
        case 'walking':
          bodyDY = Math.abs(Math.sin(t * 6)) * -10;
          lArmDeg = Math.sin(t * 6) * 42;
          rArmDeg = -Math.sin(t * 6) * 42;
          break;
        case 'pointing':
        case 'presenting':
          rArmDeg = -85 + pulse * 6;
          lArmDeg = 28;
          break;
        case 'celebrating':
          bodyDY = -Math.abs(Math.sin(t * 7)) * 18;
          lArmDeg = 135 + pulse * 14;
          rArmDeg = -135 - pulse * 14;
          break;
        case 'head-shake':
          headDX = Math.sin(t * 10) * 10;
          break;
        case 'nodding':
          headDY = Math.sin(t * 8) * 9;
          break;
        case 'typing':
        case 'working-at-desk':
          lArmDeg = 48 + fast * 6;
          rArmDeg = -48 - fast * 6;
          break;
        case 'reacting-surprised':
          bodyDY = -8;
          lArmDeg = 110 + pulse * 8;
          rArmDeg = -110 - pulse * 8;
          break;
        default:
          break;
      }

      ctx.save();
      ctx.translate(sx, sy + bodyDY * stScale);
      ctx.scale(flipDir * stScale, stScale);
      ctx.strokeStyle = bodyCol;
      ctx.lineWidth = sc.stickman.limbThickness || 9;
      ctx.lineCap = 'round';

      // Head
      ctx.beginPath();
      ctx.arc(headDX, -125 + headDY, 44 * (sc.stickman.headScale || 1), 0, Math.PI * 2);
      ctx.fillStyle = bodyCol;
      ctx.fill();
      ctx.stroke();

      // Headphones accessory
      if (sc.stickman.accessories?.includes('headphones')) {
        ctx.strokeStyle = accent;
        ctx.lineWidth = 8;
        ctx.beginPath();
        ctx.arc(headDX, -125 + headDY, 50 * (sc.stickman.headScale || 1), Math.PI, 0);
        ctx.stroke();
      }

      // Eyes
      ctx.fillStyle = '#09090b';
      ctx.beginPath();
      ctx.arc(headDX - 14, -130 + headDY, 4.5, 0, Math.PI * 2);
      ctx.arc(headDX + 14, -130 + headDY, 4.5, 0, Math.PI * 2);
      ctx.fill();

      // Torso + limbs
      ctx.strokeStyle = bodyCol;
      ctx.lineWidth = sc.stickman.limbThickness || 9;
      ctx.beginPath();
      ctx.moveTo(0, -80);
      ctx.lineTo(0, 62);
      // Arms
      const lr = (lArmDeg * Math.PI) / 180;
      const rr = (rArmDeg * Math.PI) / 180;
      ctx.moveTo(0, -48);
      ctx.lineTo(-Math.sin(lr) * 92 - 20, -48 + Math.cos(lr) * 92);
      ctx.moveTo(0, -48);
      ctx.lineTo(-Math.sin(rr) * 92 + 20, -48 + Math.cos(rr) * 92);
      // Legs
      const legStride = sc.stickman.action === 'walking' ? Math.sin(t * 6) * 32 : 0;
      ctx.moveTo(0, 62);
      ctx.lineTo(-42 - legStride, 178);
      ctx.moveTo(0, 62);
      ctx.lineTo(42 + legStride, 178);
      ctx.stroke();
      ctx.restore();
    }

    // 4. Motion Graphics Layer (Kicker, Kinetic Highlighted Headline, Subheadline, KPI, Charts)
    const isPortrait = height > width;
    const padX = width * 0.06;
    const maxContentW = width * (isPortrait ? 0.83 : 0.88);
    const enterAlpha = Math.min(1, localFrame / Math.max(1, fps * 0.28));
    ctx.save();
    ctx.globalAlpha = opacity * enterAlpha;

    ctx.fillStyle = accent;
    ctx.font = `700 ${Math.max(13, Math.round(scaleUnit * 0.022))}px "JetBrains Mono", monospace`;
    ctx.fillText((sc.motion.kicker || 'BEHIND THE RELEASE').toUpperCase(), padX, height * 0.095);

    // Highlighted Headline Wrapping
    const highlightSet = new Set(
      (sc.motion.highlightWords || []).map((w) => w.toLowerCase().trim()).filter(Boolean)
    );
    const hlFontSize = Math.max(24, Math.round(scaleUnit * (isPortrait ? 0.054 : 0.048)));
    ctx.font = `800 ${hlFontSize}px "Plus Jakarta Sans", sans-serif`;
    const hlWords = (sc.motion.headline || sc.title || '').split(/\s+/).filter(Boolean);
    const hlLines: Array<Array<{ word: string; width: number; hi: boolean }>> = [[]];
    const spW = ctx.measureText(' ').width;
    let curW = 0;
    for (const w of hlWords) {
      const clean = w.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();
      const hi = highlightSet.has(clean) || Array.from(highlightSet).some((hw) => hw.split(/\s+/).includes(clean));
      const ww = ctx.measureText(w).width;
      const need = (hlLines[hlLines.length - 1].length > 0 ? spW : 0) + ww;
      if (hlLines[hlLines.length - 1].length > 0 && curW + need > maxContentW) {
        hlLines.push([{ word: w, width: ww, hi }]);
        curW = ww;
      } else {
        hlLines[hlLines.length - 1].push({ word: w, width: ww, hi });
        curW += need;
      }
    }
    let textY = height * 0.145;
    for (const hlRow of hlLines.slice(0, 4)) {
      let wx = padX;
      for (const tok of hlRow) {
        ctx.fillStyle = tok.hi ? accent : '#f4f4f5';
        ctx.fillText(tok.word, wx, textY);
        wx += tok.width + spW;
      }
      textY += hlFontSize * 1.14;
    }

    if (sc.motion.subheadline) {
      const subSize = Math.max(14, Math.round(scaleUnit * 0.027));
      ctx.fillStyle = '#e4e4e7';
      ctx.font = `500 ${subSize}px "Manrope", sans-serif`;
      const subLines = wrapCanvasLines(ctx, sc.motion.subheadline, maxContentW, 3);
      textY += scaleUnit * 0.014;
      for (const line of subLines) {
        ctx.fillText(line, padX, textY);
        textY += subSize * 1.32;
      }
    }

    if (sc.motion.kpiValue) {
      const kpiY = textY + scaleUnit * 0.012;
      const kpiW = Math.min(maxContentW, scaleUnit * 0.72);
      const kpiH = scaleUnit * 0.095;
      ctx.fillStyle = 'rgba(17, 17, 23, 0.88)';
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2.5 * sxScale;
      drawRoundedRect(ctx, padX, kpiY, kpiW, kpiH, 16 * sxScale);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = accent;
      ctx.font = `800 ${Math.max(20, Math.round(scaleUnit * 0.044))}px "JetBrains Mono", monospace`;
      ctx.fillText(sc.motion.kpiValue, padX + 20 * sxScale, kpiY + kpiH * 0.64);
      if (sc.motion.kpiLabel) {
        const valW = ctx.measureText(sc.motion.kpiValue).width;
        const labelX = padX + 34 * sxScale + valW;
        const availW = Math.max(80, kpiW - (labelX - padX) - 18 * sxScale);
        ctx.fillStyle = '#e4e4e7';
        ctx.font = `600 ${Math.max(13, Math.round(scaleUnit * 0.022))}px "Manrope", sans-serif`;
        const lblLines = wrapCanvasLines(ctx, sc.motion.kpiLabel, availW, 2);
        lblLines.forEach((ln, li) => {
          ctx.fillText(ln, labelX, kpiY + kpiH * (lblLines.length > 1 ? 0.42 + li * 0.34 : 0.62));
        });
      }
      textY = kpiY + kpiH + scaleUnit * 0.018;
    }

    // 4B. Crisp Framed Added Scene Image Card ABOVE the Scrim (visible across all scene styles & safe from right-side UI rail)
    const hasCustomImg = Boolean(overlayImg);
    const hasChart = sc.motion.chartType !== 'none';
    if (overlayImg) {
      const cardAssetW = isPortrait ? width * (hasChart ? 0.35 : 0.68) : width * 0.32;
      const cardAssetH = isPortrait ? height * (hasChart ? 0.165 : 0.22) : height * 0.38;
      const cardAssetX = hasChart || !isPortrait
        ? width * (isPortrait ? 0.89 : 0.945) - cardAssetW
        : padX;
      const cardAssetY = Math.max(
        textY + scaleUnit * 0.012,
        isPortrait ? height * (hasChart ? 0.36 : 0.41) : height * 0.24
      ) + Math.sin(t * 2.0) * 5 * syScale;

      ctx.save();
      drawRoundedRect(ctx, cardAssetX, cardAssetY, cardAssetW, cardAssetH, 20 * sxScale);
      ctx.fillStyle = 'rgba(9, 9, 11, 0.92)';
      ctx.fill();
      ctx.save();
      ctx.clip();
      const coverScale = Math.max(cardAssetW / overlayImg.naturalWidth, cardAssetH / overlayImg.naturalHeight);
      const dw = overlayImg.naturalWidth * coverScale;
      const dh = overlayImg.naturalHeight * coverScale;
      ctx.drawImage(
        overlayImg,
        cardAssetX + (cardAssetW - dw) / 2,
        cardAssetY + (cardAssetH - dh) / 2,
        dw,
        dh
      );
      ctx.restore();
      ctx.strokeStyle = accent;
      ctx.lineWidth = Math.max(2, 3 * sxScale);
      drawRoundedRect(ctx, cardAssetX, cardAssetY, cardAssetW, cardAssetH, 20 * sxScale);
      ctx.stroke();
      ctx.restore();
    }

    // Middle Chart / Comparison / Timeline / Equalizer Visual Card (positioned safely below headline/KPI and above bottom subtitles)
    const cardX = padX;
    const cardW = hasCustomImg && isPortrait ? width * 0.48 : maxContentW;
    const cardH = !hasChart ? height * 0.095 : height * 0.21;
    const maxCardY = (isPortrait ? height * 0.61 : height * 0.74) - cardH;
    const cardY = Math.min(maxCardY, Math.max(height * 0.41, textY + scaleUnit * 0.018));

    if (hasChart || !hasCustomImg) {
      ctx.fillStyle = 'rgba(13, 13, 18, 0.88)';
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 2 * sxScale;
      drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 20 * sxScale);
      ctx.fill();
      ctx.stroke();
    }

    const drawFrac = Math.min(1, localFrame / Math.max(1, fps * 0.75));
    if (sc.motion.chartType === 'bar' && sc.motion.chartData?.length) {
      const bars = sc.motion.chartData;
      const gap = 18 * sxScale;
      const innerW = cardW - 56 * sxScale;
      const barW = (innerW - gap * (bars.length - 1)) / bars.length;
      bars.forEach((item, idx) => {
        const bx = cardX + 28 * sxScale + idx * (barW + gap);
        const maxH = cardH - 84 * syScale;
        const bh = Math.max(16 * syScale, (item.value / 100) * maxH * drawFrac + Math.sin(t * 3 + idx) * 4 * syScale);
        const by = cardY + cardH - 38 * syScale - bh;
        ctx.fillStyle = idx === bars.length - 1 ? accent : '#3f3f46';
        drawRoundedRect(ctx, bx, by, barW, bh, 9 * sxScale);
        ctx.fill();
        ctx.fillStyle = '#fafafa';
        ctx.font = `700 ${Math.max(12, Math.round(scaleUnit * 0.02))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.fillText(`${Math.round(item.value * drawFrac)}%`, bx + barW / 2, by - 8 * syScale);
        ctx.fillStyle = '#a1a1aa';
        ctx.fillText(item.label, bx + barW / 2, cardY + cardH - 14 * syScale);
        ctx.textAlign = 'left';
      });
    } else if (sc.motion.chartType === 'line' && sc.motion.chartData?.length) {
      const pts = sc.motion.chartData;
      const padInX = 48 * sxScale;
      const baseLineY = cardY + cardH - 46 * syScale;
      const usableH = cardH - 96 * syScale;
      const coords = pts.map((pt, i) => ({
        x: cardX + padInX + (i / Math.max(1, pts.length - 1)) * (cardW - padInX * 2),
        y: baseLineY - (Math.max(0, Math.min(100, pt.value)) / 100) * usableH * drawFrac,
        pt,
      }));
      ctx.strokeStyle = accent;
      ctx.lineWidth = 5 * sxScale;
      ctx.beginPath();
      coords.forEach((c, idx) => {
        if (idx === 0) ctx.moveTo(c.x, c.y);
        else ctx.lineTo(c.x, c.y);
      });
      ctx.stroke();
      coords.forEach((c) => {
        ctx.fillStyle = '#fafafa';
        ctx.strokeStyle = accent;
        ctx.lineWidth = 3 * sxScale;
        ctx.beginPath();
        ctx.arc(c.x, c.y, 7 * sxScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#fafafa';
        ctx.font = `700 ${Math.max(12, Math.round(scaleUnit * 0.019))}px "JetBrains Mono", monospace`;
        ctx.textAlign = 'center';
        ctx.fillText(`${Math.round(c.pt.value * drawFrac)}%`, c.x, c.y - 14 * syScale);
        ctx.fillStyle = '#a1a1aa';
        ctx.fillText(c.pt.label, c.x, cardY + cardH - 14 * syScale);
        ctx.textAlign = 'left';
      });
    } else if (sc.motion.chartType === 'comparison' && sc.motion.comparisonLeft && sc.motion.comparisonRight) {
      const colW = (cardW - 60 * sxScale) / 2;
      const colH = cardH - 40 * syScale;
      const cy = cardY + 20 * syScale;
      const hdrFont = `700 ${Math.max(12, Math.round(scaleUnit * 0.021))}px "Plus Jakarta Sans", sans-serif`;
      const ptFont = `500 ${Math.max(11, Math.round(scaleUnit * 0.018))}px "Manrope", sans-serif`;
      // Left
      ctx.fillStyle = 'rgba(239, 68, 68, 0.1)';
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.4)';
      drawRoundedRect(ctx, cardX + 20 * sxScale, cy, colW, colH, 14 * sxScale);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fca5a5';
      ctx.font = hdrFont;
      wrapCanvasLines(ctx, sc.motion.comparisonLeft.label, colW - 24 * sxScale, 1).forEach((ln) => {
        ctx.fillText(ln, cardX + 32 * sxScale, cy + 30 * syScale);
      });
      ctx.fillStyle = '#d4d4d8';
      ctx.font = ptFont;
      let ly = cy + 62 * syScale;
      sc.motion.comparisonLeft.points.slice(0, 3).forEach((pt) => {
        const lines = wrapCanvasLines(ctx, `- ${pt}`, colW - 24 * sxScale, 2);
        lines.forEach((ln) => {
          if (ly < cy + colH - 10 * syScale) {
            ctx.fillText(ln, cardX + 32 * sxScale, ly);
            ly += scaleUnit * 0.025;
          }
        });
      });
      // Right
      const rx = cardX + 40 * sxScale + colW;
      ctx.fillStyle = 'rgba(16, 185, 129, 0.1)';
      ctx.strokeStyle = 'rgba(16, 185, 129, 0.45)';
      drawRoundedRect(ctx, rx, cy, colW, colH, 14 * sxScale);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#6ee7b7';
      ctx.font = hdrFont;
      wrapCanvasLines(ctx, sc.motion.comparisonRight.label, colW - 24 * sxScale, 1).forEach((ln) => {
        ctx.fillText(ln, rx + 14 * sxScale, cy + 30 * syScale);
      });
      ctx.fillStyle = '#fafafa';
      ctx.font = ptFont;
      let ry = cy + 62 * syScale;
      sc.motion.comparisonRight.points.slice(0, 3).forEach((pt) => {
        const lines = wrapCanvasLines(ctx, `+ ${pt}`, colW - 24 * sxScale, 2);
        lines.forEach((ln) => {
          if (ry < cy + colH - 10 * syScale) {
            ctx.fillText(ln, rx + 14 * sxScale, ry);
            ry += scaleUnit * 0.025;
          }
        });
      });
    } else if ((sc.motion.chartType === 'timeline' || sc.motion.chartType === 'flowchart') && sc.motion.timelineSteps?.length) {
      const steps = sc.motion.timelineSteps.slice(0, 3);
      const activeIdx = Math.floor((t / 1.6) % steps.length);
      const rowH = (cardH - 54 * syScale) / steps.length;
      steps.forEach((st, idx) => {
        const ry = cardY + 20 * syScale + idx * (rowH + 8 * syScale);
        const focused = idx === activeIdx;
        ctx.fillStyle = focused ? 'rgba(245, 158, 11, 0.16)' : '#18181f';
        ctx.strokeStyle = focused ? accent : '#27272a';
        drawRoundedRect(ctx, cardX + 20 * sxScale, ry, cardW - 40 * sxScale, rowH - 4 * syScale, 12 * sxScale);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = accent;
        ctx.font = `700 ${Math.max(12, Math.round(scaleUnit * 0.021))}px "JetBrains Mono", monospace`;
        ctx.fillText(st.step, cardX + 36 * sxScale, ry + rowH * 0.54);
        ctx.fillStyle = '#f4f4f5';
        ctx.font = `600 ${Math.max(12, Math.round(scaleUnit * 0.021))}px "Manrope", sans-serif`;
        const detailLines = wrapCanvasLines(ctx, st.detail, cardW - 165 * sxScale, 2);
        detailLines.forEach((ln, li) => {
          ctx.fillText(
            ln,
            cardX + 128 * sxScale,
            ry + rowH * (detailLines.length > 1 ? 0.38 + li * 0.34 : 0.54)
          );
        });
      });
    } else if (!hasCustomImg) {
      // Animated EQ visual bar focal card so no scene is ever plain text on black
      for (let b = 0; b < 12; b += 1) {
        const bh = (16 + Math.abs(Math.sin(t * 7 + b * 0.65)) * 40) * syScale;
        ctx.fillStyle = accent;
        drawRoundedRect(
          ctx,
          cardX + (24 + b * 14) * sxScale,
          cardY + cardH / 2 - bh / 2,
          8 * sxScale,
          bh,
          5 * sxScale
        );
        ctx.fill();
      }
      ctx.fillStyle = '#e4e4e7';
      ctx.font = `600 ${Math.max(13, Math.round(scaleUnit * 0.022))}px "Manrope", sans-serif`;
      const eqLines = wrapCanvasLines(
        ctx,
        sc.motion.calloutBadge || sc.motion.subheadline || sc.motion.kicker || 'Studio Release Breakdown',
        cardW - 220 * sxScale,
        2
      );
      eqLines.forEach((ln, li) => {
        ctx.fillText(
          ln,
          cardX + 206 * sxScale,
          cardY + cardH * (eqLines.length > 1 ? 0.38 + li * 0.28 : 0.56)
        );
      });
    }
    ctx.restore();

    // 5. Audio-Synced Phrase & Word-Highlight Subtitle Box (lifted strictly above YT Shorts / IG Reels bottom 24% UI chrome)
    if (!suppressCaptions) {
      const captionState = getActiveCaptionDisplayState({
        scene: sc,
        sceneClip,
        localTimeSeconds,
        project,
      });
      const activeSeg = captionState.activeSegment;
      if (activeSeg && activeSeg.words.length > 0) {
        const boxX = width * 0.055;
        const boxW = width * (isPortrait ? 0.835 : 0.89);
        const boxH = height * (isPortrait ? 0.125 : 0.15);
        const boxY =
          project.captionStyle.position === 'top'
            ? height * 0.09
            : project.captionStyle.position === 'center'
              ? height * 0.44
              : isPortrait
                ? height * 0.635
                : height * 0.77;

        ctx.fillStyle = 'rgba(9, 9, 11, 0.88)';
        drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 18 * sxScale);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.14)';
        ctx.lineWidth = 2;
        ctx.stroke();

        const fontSizePx = Math.round(scaleUnit * 0.036);
        ctx.font = `700 ${fontSizePx}px sans-serif`;
        const maxRowWidth = boxW * 0.9;

        const rows: Array<Array<{ word: string; idx: number; width: number }>> = [[]];
        let currentRowWidth = 0;
        const spaceWidth = ctx.measureText(' ').width;

        for (let i = 0; i < activeSeg.words.length; i += 1) {
          const wordText = activeSeg.words[i].word;
          const wordWidth = ctx.measureText(wordText).width;
          const needed = (rows[rows.length - 1].length > 0 ? spaceWidth : 0) + wordWidth;
          if (rows[rows.length - 1].length > 0 && currentRowWidth + needed > maxRowWidth) {
            rows.push([{ word: wordText, idx: i, width: wordWidth }]);
            currentRowWidth = wordWidth;
          } else {
            rows[rows.length - 1].push({ word: wordText, idx: i, width: wordWidth });
            currentRowWidth += needed;
          }
        }

        const lineHeight = fontSizePx * 1.28;
        const totalBlockHeight = rows.length * lineHeight;
        let rowY = boxY + (boxH - totalBlockHeight) / 2 + fontSizePx * 0.86;

        for (const row of rows) {
          const rowWidth =
            row.reduce((sum, item) => sum + item.width, 0) + Math.max(0, row.length - 1) * spaceWidth;
          let wordX = boxX + (boxW - rowWidth) / 2;
          for (const item of row) {
            const isActiveWord =
              !captionState.isBeforeSpeech &&
              !captionState.isFinished &&
              item.idx === captionState.activeWordIndexInSegment;
            const isSpokenWord =
              captionState.isFinished ||
              (!captionState.isBeforeSpeech && item.idx < captionState.activeWordIndexInSegment);

            ctx.fillStyle = isActiveWord
              ? project.captionStyle.highlightColor || '#f59e0b'
              : isSpokenWord
                ? '#fafafa'
                : '#a1a1aa';
            ctx.fillText(item.word, wordX, rowY);
            wordX += item.width + spaceWidth;
          }
          rowY += lineHeight;
        }
      }
    }

    ctx.restore();
  };

  for (let frame = 0; frame < totalFrames; frame += 1) {
    if (signal?.aborted) {
      if (audioCtx && audioCtx.state !== 'closed') audioCtx.close();
      try {
        recorder.stop();
      } catch {
        // Ignore recorder stop error during cancellation
      }
      throw new Error('Render cancelled by user.');
    }

    const active =
      timeline.find((t) => frame >= t.startFrame && frame < t.endFrame) ||
      timeline[timeline.length - 1];
    const prevEntry = active.index > 0 ? timeline[active.index - 1] : null;
    const framesIntoScene = Math.max(0, frame - active.startFrame);
    const inActiveTransition =
      Boolean(prevEntry) &&
      active.transitionFrames > 0 &&
      framesIntoScene < active.transitionFrames;

    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, width, height);

    if (inActiveTransition && prevEntry) {
      const vis = computeTransitionVisuals(
        active.transitionType,
        framesIntoScene / Math.max(1, active.transitionFrames)
      );
      const prevLocalFrame = Math.max(0, frame - prevEntry.startFrame);
      drawCanvasSceneLayer({
        sc: prevEntry.scene,
        sceneClip: sceneClipMap.get(prevEntry.scene.id),
        localFrame: prevLocalFrame,
        localTimeSeconds: prevLocalFrame / fps,
        suppressCaptions: true,
        opacity: vis.outgoingOpacity,
        translateXPct: vis.outgoingTranslateXPct,
        translateYPct: vis.outgoingTranslateYPct,
        scale: vis.outgoingScale,
      });
      drawCanvasSceneLayer({
        sc: active.scene,
        sceneClip: sceneClipMap.get(active.scene.id),
        localFrame: framesIntoScene,
        localTimeSeconds: framesIntoScene / fps,
        suppressCaptions: false,
        opacity: vis.incomingOpacity,
        translateXPct: vis.incomingTranslateXPct,
        translateYPct: vis.incomingTranslateYPct,
        scale: vis.incomingScale,
      });
    } else {
      drawCanvasSceneLayer({
        sc: active.scene,
        sceneClip: sceneClipMap.get(active.scene.id),
        localFrame: framesIntoScene,
        localTimeSeconds: framesIntoScene / fps,
        suppressCaptions: false,
        opacity: 1,
        translateXPct: 0,
        translateYPct: 0,
        scale: 1,
      });
    }

    if (project.captionStyle.showProgressBar) {
      ctx.fillStyle = project.captionStyle.highlightColor || '#f59e0b';
      ctx.fillRect(0, 0, width * (frame / Math.max(1, totalFrames)), 8);
    }

    if (project.captionStyle.showBrandWatermark) {
      ctx.fillStyle = 'rgba(244, 244, 245, 0.78)';
      ctx.font = `700 ${Math.max(12, Math.round(scaleUnit * 0.02))}px "JetBrains Mono", monospace`;
      ctx.fillText('BEHIND THE RELEASE', width * 0.055, height * 0.048);
      ctx.textAlign = 'right';
      ctx.fillText(project.destination === 'youtube-shorts' ? 'SHORTS' : 'REELS', width * 0.945, height * 0.048);
      ctx.textAlign = 'left';
    }

    if (frame % Math.max(1, Math.round(fps / 2)) === 0) {
      onProgress?.(Math.round((frame / totalFrames) * 84), `Rendering canvas frame ${frame}/${totalFrames}…`);
    }

    const expectedElapsed = (frame + 1) * frameIntervalMs;
    const actualElapsed = performance.now() - renderStartWallClock;
    if (expectedElapsed > actualElapsed) {
      await new Promise((r) => setTimeout(r, expectedElapsed - actualElapsed));
    }
  }

  if (audioCtx && audioCtx.state !== 'closed') {
    try {
      audioCtx.close();
    } catch {
      // Ignore close error
    }
  }

  recorder.stop();
  const webmBlob = await stopPromise;
  return {
    blob: webmBlob,
    audioWavBlob: preRenderedAudioWavBlob,
    mimeType: webmBlob.type || mimeCandidate,
    width,
    height,
    durationSeconds: totalSec,
    fps,
  };
}

export function projectHasActiveAudio(project: VideoProject): boolean {
  const hasNarration =
    !project.audio.narrationMuted &&
    (project.audio.narrationVolume ?? DEFAULT_NARRATION_VOLUME) > 0 &&
    Boolean(project.audio.narrationDataUrl || project.audio.sceneNarrationClips?.length);
  const hasBgm =
    !project.audio.bgmMuted &&
    (project.audio.bgmVolume ?? DEFAULT_BGM_VOLUME) > 0 &&
    Boolean(project.audio.bgmDataUrl);
  const hasSfx =
    Boolean(project.audio.sfxEnabled) &&
    !project.audio.sfxMuted &&
    (project.audio.sfxVolume ?? 0.4) > 0 &&
    Boolean(project.audio.sceneSfxCues?.length && project.audio.sfxTemplates);
  return hasNarration || hasBgm || hasSfx;
}

export async function renderVideoProjectToFile(
  opts: RenderExportOptions
): Promise<RenderExportResult> {
  const { project, resolution, signal, onProgress, onRawRenderBackup } = opts;
  const fps = opts.fps || 30;
  const { width, height } = resolveExportDimensions(resolution);
  const durationInFrames = computeProjectDurationFrames(project, fps);
  const totalSec = Number((durationInFrames / fps).toFixed(1));
  const hasAudio = projectHasActiveAudio(project);

  await waitForDocumentFontsReady();

  let audioWavBlob: Blob | undefined;
  if (hasAudio) {
    onProgress?.(2, 'Pre-rendering deterministic 44.1kHz studio audio mix…');
    try {
      const renderedAudio = await renderProjectAudioToWavBlob(project, fps, durationInFrames);
      if (renderedAudio) {
        audioWavBlob = renderedAudio;
      }
    } catch (audioMixErr) {
      if (signal?.aborted) throw audioMixErr;
      console.warn('Deterministic OfflineAudioContext mix failed, falling back to inline audio:', audioMixErr);
    }
  }

  onProgress?.(5, 'Checking WebCodecs / Remotion renderer capabilities…');

  let rawBackup: RawRenderBackup | null = null;
  let engine: RenderExportResult['engine'] = 'canvas-ffmpeg-fallback';

  try {
    const muteWebRenderer = !hasAudio || Boolean(audioWavBlob);
    const mp4Check = await canRenderMediaOnWeb({
      width,
      height,
      container: 'mp4',
      muted: muteWebRenderer,
    });

    const targetContainer: 'mp4' | 'webm' = mp4Check.canRender ? 'mp4' : 'webm';
    const webmCheck = mp4Check.canRender
      ? mp4Check
      : await canRenderMediaOnWeb({
          width,
          height,
          container: 'webm',
          muted: muteWebRenderer,
        });

    if (webmCheck.canRender) {
      onProgress?.(7, `Rendering via Remotion Web Renderer (${targetContainer.toUpperCase()})…`);
      const { getBlob } = await renderMediaOnWeb<never, RemotionVideoProps>({
        composition: {
          id: `btr-video-${project.id}`,
          component: BehindTheReleaseVideoComposition,
          width,
          height,
          fps,
          durationInFrames,
          defaultProps: { project },
        },
        inputProps: { project },
        container: targetContainer,
        videoCodec: targetContainer === 'mp4' ? 'h264' : 'vp8',
        muted: muteWebRenderer,
        signal: signal ?? null,
        onProgress: (p) => {
          const pct = Math.min(86, Math.max(7, Math.round(p.progress * 86)));
          onProgress?.(pct, `Encoding ${p.encodedFrames}/${durationInFrames} frames…`);
        },
      });

      const rawBlob = await getBlob();
      engine = 'remotion-web';
      rawBackup = {
        blob: rawBlob,
        audioWavBlob,
        mimeType: targetContainer === 'mp4' ? 'video/mp4' : 'video/webm',
        width,
        height,
        durationSeconds: totalSec,
        fps,
      };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    console.warn('Remotion web renderer fell back to Canvas capture before MP4 transcode:', err);
  }

  if (!rawBackup) {
    rawBackup = await renderCanvasFallbackRaw({
      ...opts,
      width,
      height,
      fps,
      preRenderedAudioWavBlob: audioWavBlob,
    });
    engine = 'canvas-ffmpeg-fallback';
  }

  if (onRawRenderBackup) {
    await onRawRenderBackup(rawBackup);
  }

  const mp4Blob = await transcodeToVerifiedMp4({
    rawBlob: rawBackup.blob,
    audioWavBlob: rawBackup.audioWavBlob,
    width: rawBackup.width,
    height: rawBackup.height,
    fps: rawBackup.fps,
    durationSeconds: rawBackup.durationSeconds,
    signal,
    onProgress,
  });

  return {
    blob: mp4Blob,
    format: 'mp4',
    mimeType: 'video/mp4',
    engine,
    durationSeconds: totalSec,
    width,
    height,
  };
}
