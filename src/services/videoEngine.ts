import {
  EditingPreset,
  ReelState,
  SubtitleSegment,
  TimelineClip,
  Workspace,
} from '../types/studio';
import { getMediaBlob } from './idb';
import { getOperatorAuthHeaders } from './authHeaders';

export interface ReelValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  totalDuration: number;
}

export function validateReelForPlatform(reel: ReelState): ReelValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const totalDuration = reel.timelineClips.reduce((acc, clip) => acc + Math.max(0.5, clip.duration), 0);

  if (reel.timelineClips.length === 0) {
    errors.push('Timeline has no clips. Add at least one clip, image, or typography card.');
  }

  if (totalDuration <= 0.5) {
    errors.push('Video duration must be at least 1 second.');
  }

  if (totalDuration > 60) {
    errors.push(`Total duration (${totalDuration.toFixed(1)}s) exceeds the 60-second maximum.`);
  }

  if (reel.destinationProfile === 'instagram-reels') {
    if (totalDuration < 3) {
      warnings.push('Instagram Reels perform best when duration is at least 3 seconds.');
    }
    if (reel.subtitles.length === 0 && reel.timelineClips.every((c) => !c.textOverlay.trim())) {
      warnings.push('No captions or text overlays detected for silent Instagram Reels viewers.');
    }
  } else if (reel.destinationProfile === 'youtube-shorts') {
    if (totalDuration > 59.5) {
      warnings.push('YouTube Shorts recommends staying strictly under 60.0s to avoid standard VOD classification.');
    }
    if (!reel.hookLine.trim()) {
      warnings.push('Consider adding an opening hook or title overlay for YouTube Shorts retention.');
    }
  }

  const totalBytes = reel.assets.reduce((acc, a) => acc + (a.sizeBytes || 0), 0);
  if (totalBytes > 120 * 1024 * 1024) {
    warnings.push('Large media assets (>120 MB) detected. Browser rendering may take longer on lower-memory devices.');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    totalDuration,
  };
}

export function getColorFilterCss(treatment: EditingPreset['colorTreatment']): string {
  switch (treatment) {
    case 'obsidian-silver':
      return 'contrast(1.12) saturate(0.75) brightness(0.96)';
    case 'warm-analog':
      return 'contrast(1.06) sepia(0.18) saturate(1.08)';
    case 'high-contrast-mono':
      return 'grayscale(1) contrast(1.25) brightness(0.98)';
    case 'cinematic-teal':
      return 'contrast(1.1) saturate(0.92) hue-rotate(-6deg)';
    case 'clean-editorial':
    default:
      return 'contrast(1.04) saturate(1.02)';
  }
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width <= maxWidth) {
      line = test;
    } else {
      if (line) lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export interface RenderReelContext {
  reel: ReelState;
  workspace: Workspace;
  width?: number;
  height?: number;
  fps?: number;
  onProgress?: (stage: string, pct: number) => void;
  abortSignal?: AbortSignal;
}

export interface RenderReelOutput {
  blob: Blob;
  mimeType: 'video/mp4';
  extension: 'mp4';
  engineUsed: 'ffmpeg-server' | 'ffmpeg-wasm';
  duration: number;
  width: number;
  height: number;
  fps: number;
  verification: {
    videoCodec: string;
    audioCodec: string;
    faststart: boolean;
  };
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && start + i < bytes.length; i++) {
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
  for (let i = 0; i + 4 <= bytes.length; i++) {
    if (bytes[i] === c0 && bytes[i + 1] === c1 && bytes[i + 2] === c2 && bytes[i + 3] === c3) {
      return true;
    }
  }
  return false;
}

export function validateSocialMp4Bytes(bytes: Uint8Array): {
  valid: boolean;
  faststart: boolean;
  reason?: string;
} {
  if (bytes.length < 64) {
    return { valid: false, faststart: false, reason: 'Exported MP4 file is empty or truncated.' };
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
      faststart: false,
      reason: `Invalid MP4 structure (ftyp=${hasFtyp}, moov=${moovStart !== -1}, mdat=${mdatStart !== -1}).`,
    };
  }

  const faststart = moovStart < mdatStart;
  if (!faststart) {
    return {
      valid: false,
      faststart: false,
      reason: 'MP4 moov atom is placed after mdat (missing +faststart required by Instagram/YouTube).',
    };
  }

  const moovSlice = bytes.subarray(moovStart, moovEnd);
  const hasAvc1 = containsFourCC(moovSlice, 'avc1');
  const hasMp4a = containsFourCC(moovSlice, 'mp4a');
  if (!hasAvc1 || !hasMp4a) {
    return {
      valid: false,
      faststart,
      reason: `Incompatible codecs in MP4 (H.264 avc1=${hasAvc1}, AAC mp4a=${hasMp4a}).`,
    };
  }

  return { valid: true, faststart: true };
}

export function drawReelFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  elapsed: number,
  totalDuration: number,
  reel: ReelState,
  workspace: Workspace,
  mediaMap: Map<string, HTMLVideoElement | HTMLImageElement>
) {
  ctx.save();
  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, width, height);

  // Locate active clip & clip local time
  let cursor = 0;
  let activeClip: TimelineClip | null = null;
  let clipLocalTime = 0;
  for (const clip of reel.timelineClips) {
    if (elapsed >= cursor && elapsed < cursor + clip.duration) {
      activeClip = clip;
      clipLocalTime = elapsed - cursor;
      break;
    }
    cursor += clip.duration;
  }
  if (!activeClip && reel.timelineClips.length > 0) {
    activeClip = reel.timelineClips[reel.timelineClips.length - 1];
    clipLocalTime = activeClip.duration;
  }

  if (activeClip) {
    const mediaEl = mediaMap.get(activeClip.assetId);
    const transitionDur = Math.min(0.45, activeClip.duration * 0.25);
    let transitionOpacity = 1;
    let offsetY = 0;
    let extraScale = 1;

    if (clipLocalTime < transitionDur) {
      const t = clipLocalTime / transitionDur;
      if (activeClip.transition === 'crossfade') {
        transitionOpacity = t;
      } else if (activeClip.transition === 'slide-up') {
        offsetY = (1 - t) * 48;
        transitionOpacity = 0.2 + 0.8 * t;
      } else if (activeClip.transition === 'zoom-punch') {
        extraScale = 1.12 - 0.12 * t;
      } else if (activeClip.transition === 'flash-silver') {
        transitionOpacity = t;
      }
    }

    ctx.save();
    ctx.globalAlpha = transitionOpacity;
    ctx.filter = getColorFilterCss(reel.colorTreatment);

    if (mediaEl) {
      const naturalW =
        mediaEl instanceof HTMLVideoElement ? mediaEl.videoWidth || width : mediaEl.naturalWidth || width;
      const naturalH =
        mediaEl instanceof HTMLVideoElement ? mediaEl.videoHeight || height : mediaEl.naturalHeight || height;

      const scaleCover = Math.max(width / naturalW, height / naturalH) * (activeClip.zoom || 1) * extraScale;
      const drawW = naturalW * scaleCover;
      const drawH = naturalH * scaleCover;
      const shiftX = ((activeClip.cropX || 0) / 100) * (drawW - width);
      const shiftY = ((activeClip.cropY || 0) / 100) * (drawH - height);
      const drawX = (width - drawW) / 2 - shiftX;
      const drawY = (height - drawH) / 2 - shiftY + offsetY;

      ctx.drawImage(mediaEl, drawX, drawY, drawW, drawH);
    } else {
      // Typography card backdrop
      ctx.fillStyle = activeClip.bgColor || '#111115';
      ctx.fillRect(0, 0, width, height);
      const grad = ctx.createRadialGradient(width / 2, height * 0.35, 40, width / 2, height * 0.5, width);
      grad.addColorStop(0, 'rgba(228,228,231,0.12)');
      grad.addColorStop(1, 'rgba(9,9,11,0.95)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);
    }
    ctx.restore();

    // Contrast scrim for text legibility
    const scrim = ctx.createLinearGradient(0, 0, 0, height);
    scrim.addColorStop(0, 'rgba(0,0,0,0.48)');
    scrim.addColorStop(0.45, 'rgba(0,0,0,0.18)');
    scrim.addColorStop(1, 'rgba(0,0,0,0.72)');
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, width, height);

    // Flash transition peak
    if (activeClip.transition === 'flash-silver' && clipLocalTime < 0.14) {
      ctx.fillStyle = `rgba(244,244,245,${(1 - clipLocalTime / 0.14) * 0.35})`;
      ctx.fillRect(0, 0, width, height);
    }

    // Motion Text Overlay (positioned inside YT Shorts / IG Reels safe zone)
    if (activeClip.textOverlay.trim()) {
      ctx.save();
      const appear = Math.min(1, clipLocalTime / 0.25);
      ctx.globalAlpha = appear;
      const isPortrait = height > width;
      const fontSize = Math.round(width * 0.054);
      ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const maxOverlayW = isPortrait ? width * 0.76 : width * 0.82;
      const centerX = isPortrait ? width * 0.475 : width * 0.5;
      const lines = wrapCanvasText(ctx, activeClip.textOverlay, maxOverlayW);
      const lineH = fontSize * 1.22;
      const startY =
        activeClip.kind === 'typography-card'
          ? height * 0.42 - ((lines.length - 1) * lineH) / 2
          : height * 0.22 - ((lines.length - 1) * lineH) / 2;

      if (mediaEl) {
        const widest = lines.reduce((m, ln) => Math.max(m, ctx.measureText(ln).width), 0);
        const pillPadX = width * 0.04;
        const pillPadY = fontSize * 0.45;
        const pillW = Math.min(width * 0.86, widest + pillPadX * 2);
        const pillH = lines.length * lineH + pillPadY * 2;
        const pillX = centerX - pillW / 2;
        const pillY = startY - lineH / 2 - pillPadY;
        ctx.fillStyle = 'rgba(9, 9, 11, 0.56)';
        ctx.beginPath();
        ctx.roundRect(pillX, pillY, pillW, pillH, 16);
        ctx.fill();
      }

      lines.forEach((line, i) => {
        const y = startY + i * lineH + (1 - appear) * 14;
        ctx.fillStyle = 'rgba(0,0,0,0.68)';
        ctx.fillText(line, centerX + 2, y + 3);
        ctx.fillStyle = '#fafafa';
        ctx.fillText(line, centerX, y);
      });
      ctx.restore();
    }

    // Lower Third (wrapped cleanly and lifted above bottom subtitle safe zone)
    if (activeClip.lowerThird.trim()) {
      ctx.save();
      const isPortrait = height > width;
      const lFont = Math.round(width * 0.027);
      ctx.font = `600 ${lFont}px "Manrope", sans-serif`;
      const boxW = Math.min(width * (isPortrait ? 0.78 : 0.74), 760);
      const ltLines = wrapCanvasText(ctx, activeClip.lowerThird, boxW - 44).slice(0, 2);
      const lineH = lFont * 1.3;
      const boxH = Math.max(Math.round(height * 0.05), Math.round(ltLines.length * lineH + lFont * 0.9));
      const bx = Math.round(width * 0.06);
      const by = Math.round(height * (isPortrait ? 0.57 : 0.72));
      ctx.fillStyle = 'rgba(17, 17, 20, 0.88)';
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeStyle = 'rgba(228, 228, 231, 0.45)';
      ctx.lineWidth = 2;
      ctx.strokeRect(bx, by, boxW, boxH);
      ctx.fillStyle = '#f4f4f5';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const firstLineY = by + (boxH - (ltLines.length - 1) * lineH) / 2;
      ltLines.forEach((ln, li) => {
        ctx.fillText(ln, bx + 22, firstLineY + li * lineH);
      });
      ctx.restore();
    }
  }

  // Intro template (light slate accent frame on first 1.2s so user footage/assets remain clearly visible)
  if (reel.introTemplate !== 'none' && elapsed < 1.2) {
    const fade = elapsed > 0.9 ? 1 - (elapsed - 0.9) / 0.3 : 1;
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.fillStyle = reel.introTemplate === 'studio-slate' ? 'rgba(9,9,11,0.34)' : 'rgba(9,9,11,0.22)';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.lineWidth = 2;
    ctx.strokeRect(width * 0.06, height * 0.08, width * 0.82, height * 0.68);
    ctx.font = `600 ${Math.round(width * 0.025)}px "JetBrains Mono", monospace`;
    ctx.fillStyle = '#e4e4e7';
    ctx.textAlign = 'center';
    ctx.fillText(workspace.name.toUpperCase(), width * 0.475, height * 0.12);
    ctx.restore();
  }

  // Outro template (last 1.4s cleanly framed inside safe zone)
  if (reel.outroTemplate !== 'none' && totalDuration > 2.5 && elapsed > totalDuration - 1.4) {
    const t = Math.min(1, (elapsed - (totalDuration - 1.4)) / 0.35);
    ctx.save();
    ctx.globalAlpha = t;
    ctx.fillStyle = 'rgba(9, 9, 11, 0.84)';
    ctx.fillRect(0, 0, width, height);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `700 ${Math.round(width * 0.05)}px "Plus Jakarta Sans", sans-serif`;
    ctx.fillStyle = '#fafafa';
    ctx.fillText(workspace.name, width * 0.475, height * 0.4);
    ctx.font = `400 ${Math.round(width * 0.028)}px "Manrope", sans-serif`;
    ctx.fillStyle = '#d4d4d8';
    const outroLines = wrapCanvasText(
      ctx,
      reel.closingCta || workspace.defaultOutroText,
      width * 0.72
    );
    outroLines.forEach((line, idx) => {
      ctx.fillText(line, width * 0.475, height * 0.48 + idx * width * 0.042);
    });
    ctx.restore();
  }

  // Brand logo/watermark
  if (reel.showBrandLogo) {
    ctx.save();
    ctx.font = `600 ${Math.round(width * 0.024)}px "JetBrains Mono", monospace`;
    ctx.fillStyle = 'rgba(244, 244, 245, 0.78)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(workspace.watermarkText || workspace.name.toUpperCase(), width * 0.06, height * 0.045);
    ctx.restore();
  }

  // Top progress indicator bar
  if (reel.showProgressBar && totalDuration > 0) {
    const pct = Math.min(1, Math.max(0, elapsed / totalDuration));
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(0, 0, width, Math.max(4, Math.round(height * 0.005)));
    ctx.fillStyle = '#e4e4e7';
    ctx.fillRect(0, 0, width * pct, Math.max(4, Math.round(height * 0.005)));
  }

  // Animated Subtitles (clamped strictly inside YT Shorts / IG Reels safe zones above bottom 24% chrome)
  const activeSub: SubtitleSegment | undefined = reel.subtitles.find(
    (s) => elapsed >= s.startTime && elapsed <= s.endTime
  );
  if (activeSub && activeSub.text.trim()) {
    ctx.save();
    const isPortrait = height > width;
    const scaleFactor = width / 1080;
    const fSize = Math.round(reel.subtitleSettings.fontSize * scaleFactor);
    ctx.font = `700 ${fSize}px "${reel.subtitleSettings.fontFamily}", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const subLines = wrapCanvasText(ctx, activeSub.text, width * (isPortrait ? 0.78 : 0.84));
    const lineH = fSize * 1.32;
    const safeBottomMax = height * (isPortrait ? 0.73 : 0.86) - Math.max(0, subLines.length - 1) * lineH;
    const subYBase =
      reel.subtitleSettings.position === 'top'
        ? height * 0.16
        : reel.subtitleSettings.position === 'center'
          ? height * 0.52
          : safeBottomMax;
    const centerX = isPortrait ? width * 0.475 : width / 2;

    if (reel.subtitleSettings.animationPreset === 'bold-box') {
      const boxH = subLines.length * lineH + 24 * scaleFactor;
      const boxW = width * (isPortrait ? 0.82 : 0.88);
      ctx.fillStyle = 'rgba(9, 9, 11, 0.88)';
      ctx.fillRect(centerX - boxW / 2, subYBase - lineH / 2 - 12 * scaleFactor, boxW, boxH);
    }

    subLines.forEach((line, i) => {
      const ly = subYBase + i * lineH;
      const hl = activeSub.highlightWord.trim();
      if (hl && line.toLowerCase().includes(hl.toLowerCase())) {
        // Render word highlight cleanly
        const words = line.split(' ');
        const totalW = ctx.measureText(line).width;
        let wx = centerX - totalW / 2;
        ctx.textAlign = 'left';
        for (const word of words) {
          const isMatch = word.toLowerCase().replace(/[^a-z0-9]/g, '') === hl.toLowerCase().replace(/[^a-z0-9]/g, '');
          ctx.fillStyle = 'rgba(0,0,0,0.75)';
          ctx.fillText(word, wx + 2, ly + 2);
          ctx.fillStyle = isMatch ? reel.subtitleSettings.highlightColor || '#f59e0b' : '#ffffff';
          ctx.fillText(word, wx, ly);
          wx += ctx.measureText(`${word} `).width;
        }
      } else {
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(0,0,0,0.75)';
        ctx.fillText(line, centerX + 2, ly + 2);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(line, centerX, ly);
      }
    });
    ctx.restore();
  }

  ctx.restore();
}

export async function renderReelVideo({
  reel,
  workspace,
  width = 1080,
  height = 1920,
  fps = 30,
  onProgress,
  abortSignal,
}: RenderReelContext): Promise<RenderReelOutput> {
  const validation = validateReelForPlatform(reel);
  if (!validation.valid) {
    throw new Error(validation.errors[0]);
  }

  const totalDuration = validation.totalDuration;
  onProgress?.('Loading media assets from local vault...', 5);

  const objectUrls: string[] = [];
  const mediaMap = new Map<string, HTMLVideoElement | HTMLImageElement>();
  let audioBuffer: AudioBuffer | null = null;
  let voiceBuffer: AudioBuffer | null = null;

  const audioCtx = new AudioContext();

  try {
    // Wait for Google Fonts so canvas text draws cleanly from frame 0
    try {
      const fontsApi = typeof document !== 'undefined' ? (document as any).fonts : undefined;
      if (fontsApi?.ready) {
        await Promise.race([fontsApi.ready, new Promise<void>((r) => setTimeout(r, 1500))]);
      }
    } catch {
      // Non-fatal
    }

    // Load visual assets
    for (const asset of reel.assets) {
      if (abortSignal?.aborted) throw new Error('Export cancelled.');
      const blob = await getMediaBlob(asset.blobKey);
      if (!blob) continue;

      if (asset.kind === 'image') {
        const url = URL.createObjectURL(blob);
        objectUrls.push(url);
        const img = await new Promise<HTMLImageElement | null>((resolve) => {
          const el = new Image();
          el.onload = async () => {
            if (typeof el.decode === 'function') {
              await el.decode().catch(() => {});
            }
            resolve(el);
          };
          el.onerror = () => resolve(null);
          el.src = url;
        });
        if (img) mediaMap.set(asset.id, img);
      } else if (asset.kind === 'video') {
        const url = URL.createObjectURL(blob);
        objectUrls.push(url);
        const vid = await new Promise<HTMLVideoElement | null>((resolve) => {
          const el = document.createElement('video');
          el.muted = true;
          el.playsInline = true;
          el.preload = 'auto';
          const finish = () => resolve(el);
          el.oncanplay = finish;
          el.onloadeddata = finish;
          el.onerror = () => resolve(null);
          el.src = url;
          el.load();
        });
        if (vid) mediaMap.set(asset.id, vid);
      } else if (asset.kind === 'audio' && asset.id === reel.audioTrackAssetId) {
        const buf = await blob.arrayBuffer();
        audioBuffer = await audioCtx.decodeAudioData(buf.slice(0));
      } else if (asset.kind === 'voice' && asset.id === reel.voiceTrackAssetId) {
        const buf = await blob.arrayBuffer();
        voiceBuffer = await audioCtx.decodeAudioData(buf.slice(0));
      }
    }

    // Pre-seek initial clip(s) to trimStart BEFORE starting MediaRecorder so first frames are never black
    const seekVideoClip = (vid: HTMLVideoElement, targetSec: number) =>
      new Promise<void>((resolve) => {
        if (Math.abs(vid.currentTime - targetSec) < 0.04 && vid.readyState >= 2) {
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          vid.removeEventListener('seeked', finish);
          resolve();
        };
        vid.addEventListener('seeked', finish, { once: true });
        try {
          vid.currentTime = targetSec;
        } catch {
          finish();
          return;
        }
        setTimeout(finish, 250);
      });

    for (const clip of reel.timelineClips) {
      const el = mediaMap.get(clip.assetId);
      if (el instanceof HTMLVideoElement) {
        await seekVideoClip(el, clip.trimStart || 0);
        break;
      }
    }

    onProgress?.('Initializing vertical 9:16 compositor...', 15);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not initialize video canvas.');

    const stream = canvas.captureStream(fps);
    const dest = audioCtx.createMediaStreamDestination();
    dest.channelCount = 2;

    const attachAudioBuffer = (buffer: AudioBuffer, gainLevel: number) => {
      const source = audioCtx.createBufferSource();
      source.buffer = buffer;
      const gain = audioCtx.createGain();
      const now = audioCtx.currentTime;
      const fadeIn = Math.min(reel.audioFadeIn, totalDuration * 0.4);
      const fadeOut = Math.min(reel.audioFadeOut, totalDuration * 0.4);

      if (fadeIn > 0.05) {
        gain.gain.setValueAtTime(0.001, now);
        gain.gain.linearRampToValueAtTime(gainLevel, now + fadeIn);
      } else {
        gain.gain.setValueAtTime(gainLevel, now);
      }

      if (fadeOut > 0.05 && totalDuration > fadeOut) {
        gain.gain.setValueAtTime(gainLevel, now + totalDuration - fadeOut);
        gain.gain.linearRampToValueAtTime(0.001, now + totalDuration);
      }

      source.connect(gain);
      gain.connect(dest);
      source.start(now, 0, totalDuration);
    };

    if (audioBuffer) {
      attachAudioBuffer(audioBuffer, reel.musicVolume);
    }
    if (voiceBuffer) {
      attachAudioBuffer(voiceBuffer, reel.voiceVolume);
    }

    // Social platforms (Instagram Reels & YouTube Shorts) reject or fail ingestion on video-only files without an AAC audio stream.
    // Inject a valid 44.1kHz stereo silent track if no music/voiceover was attached.
    if (!audioBuffer && !voiceBuffer) {
      const silentLen = Math.max(1, Math.ceil(audioCtx.sampleRate * Math.min(60, totalDuration)));
      const silentBuf = audioCtx.createBuffer(2, silentLen, audioCtx.sampleRate);
      const silentSrc = audioCtx.createBufferSource();
      silentSrc.buffer = silentBuf;
      silentSrc.connect(dest);
      silentSrc.start(audioCtx.currentTime, 0, totalDuration);
    }

    dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));

    // Prefer high-bitrate WebM VP8/VP9 during intermediate canvas capture so FFmpeg produces clean non-fragmented H.264/AAC MP4
    const preferredMimes = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
    ];
    const selectedMime =
      preferredMimes.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) || '';

    if (!selectedMime) {
      throw new Error('This browser does not support MediaRecorder video encoding.');
    }

    const recorder = new MediaRecorder(stream, {
      mimeType: selectedMime,
      videoBitsPerSecond: 8_000_000,
    });
    const chunks: BlobPart[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const recordingComplete = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: selectedMime }));
      recorder.onerror = () => reject(new Error('MediaRecorder encoding failed.'));
    });

    recorder.start(250);
    onProgress?.('Rendering vertical timeline frames...', 20);

    const startTime = performance.now();
    let lastStartedClipId: string | null = null;
    const preseekedNextIds = new Set<string>();

    await new Promise<void>((resolve, reject) => {
      const tick = () => {
        if (abortSignal?.aborted) {
          recorder.stop();
          reject(new Error('Export cancelled by user.'));
          return;
        }
        const elapsed = (performance.now() - startTime) / 1000;
        if (elapsed >= totalDuration) {
          drawReelFrame(ctx, width, height, totalDuration - 0.01, totalDuration, reel, workspace, mediaMap);
          resolve();
          return;
        }

        // Sync active video element playhead and pre-seek upcoming video clip 0.25s early so frames are decoded on cut
        let cursor = 0;
        for (let ci = 0; ci < reel.timelineClips.length; ci += 1) {
          const clip = reel.timelineClips[ci];
          if (elapsed >= cursor && elapsed < cursor + clip.duration) {
            const clipLocal = elapsed - cursor;
            const el = mediaMap.get(clip.assetId);
            if (el instanceof HTMLVideoElement) {
              if (lastStartedClipId !== clip.id) {
                lastStartedClipId = clip.id;
                if (Math.abs(el.currentTime - (clip.trimStart || 0)) > 0.15) {
                  el.currentTime = clip.trimStart || 0;
                }
                el.play().catch(() => {});
              } else if (el.paused && !el.ended) {
                el.play().catch(() => {});
              }
            } else {
              lastStartedClipId = clip.id;
            }

            const nextClip = reel.timelineClips[ci + 1];
            if (
              nextClip &&
              clip.duration - clipLocal <= 0.3 &&
              !preseekedNextIds.has(nextClip.id) &&
              nextClip.assetId !== clip.assetId
            ) {
              preseekedNextIds.add(nextClip.id);
              const nextEl = mediaMap.get(nextClip.assetId);
              if (nextEl instanceof HTMLVideoElement) {
                try {
                  nextEl.currentTime = nextClip.trimStart || 0;
                } catch {
                  // Ignore preseek failure
                }
              }
            }
            break;
          }
          cursor += clip.duration;
        }

        drawReelFrame(ctx, width, height, elapsed, totalDuration, reel, workspace, mediaMap);
        const pct = 20 + Math.round((elapsed / totalDuration) * 52);
        onProgress?.(`Rendering frames (${elapsed.toFixed(1)}s / ${totalDuration.toFixed(1)}s)...`, pct);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    recorder.stop();
    const rawBlob = await recordingComplete;

    // Pause any playing video elements
    mediaMap.forEach((el) => {
      if (el instanceof HTMLVideoElement) {
        el.pause();
      }
    });

    // ALWAYS transcode through FFmpeg to guarantee social-compatible H.264 High@L4.0 yuv420p + AAC 44.1kHz stereo + 30 FPS CFR + +faststart
    let finalMp4Bytes: Uint8Array | null = null;
    let engineUsed: RenderReelOutput['engineUsed'] = 'ffmpeg-server';
    let serverFaststart = false;
    let videoCodec = 'h264';
    let audioCodec = 'aac';

    onProgress?.('Encoding social-ready H.264/AAC MP4 (+faststart)...', 76);

    const transcodeUrl = `/api/video/transcode-mp4?width=${encodeURIComponent(
      String(width)
    )}&height=${encodeURIComponent(String(height))}&fps=${encodeURIComponent(
      String(fps)
    )}&duration=${encodeURIComponent(totalDuration.toFixed(3))}`;

    const authHeaders = await getOperatorAuthHeaders({
      'Content-Type': rawBlob.type || 'application/octet-stream',
    });

    const res = await fetch(transcodeUrl, {
      method: 'POST',
      headers: authHeaders,
      body: rawBlob,
      signal: abortSignal,
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(
        `Social-ready MP4 encoding failed (${errJson.error || `HTTP ${res.status}`}). Export halted so an incompatible file is not saved.`
      );
    }

    const buf = await res.arrayBuffer();
    finalMp4Bytes = new Uint8Array(buf);
    engineUsed = 'ffmpeg-server';
    serverFaststart = res.headers.get('X-Faststart-Verified') === 'true';
    videoCodec = res.headers.get('X-Video-Codec') || 'h264';
    audioCodec = res.headers.get('X-Audio-Codec') || 'aac';

    onProgress?.('Verifying MP4 container atoms (ftyp/moov/avc1/mp4a)...', 94);
    const atomCheck = validateSocialMp4Bytes(finalMp4Bytes);
    if (!atomCheck.valid) {
      throw new Error(
        `Export blocked: MP4 failed Instagram/YouTube compatibility validation (${atomCheck.reason}).`
      );
    }

    const mp4ArrayBuffer = new ArrayBuffer(finalMp4Bytes.byteLength);
    new Uint8Array(mp4ArrayBuffer).set(finalMp4Bytes);
    const mp4Blob = new Blob([mp4ArrayBuffer], { type: 'video/mp4' });
    onProgress?.('Verified social-ready MP4 export complete.', 100);

    return {
      blob: mp4Blob,
      mimeType: 'video/mp4',
      extension: 'mp4',
      engineUsed,
      duration: totalDuration,
      width,
      height,
      fps,
      verification: {
        videoCodec,
        audioCodec,
        faststart: serverFaststart || atomCheck.faststart,
      },
    };
  } finally {
    objectUrls.forEach((u) => URL.revokeObjectURL(u));
    await audioCtx.close().catch(() => {});
  }
}

export function formatTimecode(seconds: number): string {
  const s = Math.max(0, seconds);
  const mins = Math.floor(s / 60);
  const secs = Math.floor(s % 60);
  const tenths = Math.floor((s % 1) * 10);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

export function parseSrtOrTranscript(raw: string, totalDuration = 30): SubtitleSegment[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  // Check SRT timestamp pattern: 00:00:01,000 --> 00:00:03,500
  const srtRegex = /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*\n([\s\S]*?)(?=\n\s*\n|\n\d+\s*\n|$)/g;
  const srtMatches = Array.from(trimmed.matchAll(srtRegex));

  if (srtMatches.length > 0) {
    return srtMatches.map((m, idx) => {
      const start = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
      const end = Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8]) / 1000;
      const text = m[9].replace(/\n/g, ' ').trim();
      const words = text.split(' ');
      return {
        id: `sub-${Date.now()}-${idx}`,
        startTime: start,
        endTime: Math.max(start + 0.8, end),
        text,
        highlightWord: words.length > 2 ? words[Math.floor(words.length / 2)] : '',
      };
    });
  }

  // Plain text lines distributed evenly across duration
  const lines = trimmed
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const segDur = Math.max(1.5, totalDuration / Math.max(1, lines.length));
  return lines.map((text, idx) => {
    const startTime = Number((idx * segDur).toFixed(2));
    const endTime = Number(((idx + 1) * segDur).toFixed(2));
    const words = text.split(' ');
    return {
      id: `sub-${Date.now()}-${idx}`,
      startTime,
      endTime,
      text,
      highlightWord: words.length > 2 ? words[words.length - 1].replace(/[^a-zA-Z0-9]/g, '') : '',
    };
  });
}
