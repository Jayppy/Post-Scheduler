import type {
  SceneTransitionType,
  VideoProject,
  VideoScene,
} from '../types/videoStudio';

export const DEFAULT_TRANSITION_DURATION_SECONDS = 0.2;
export const MIN_TRANSITION_DURATION_SECONDS = 0.1;
export const MAX_TRANSITION_DURATION_SECONDS = 0.8;

export const TRANSITION_OPTIONS: Array<{
  id: 'cut' | 'fade' | 'crossfade' | 'dissolve' | 'slide';
  label: string;
  description: string;
}> = [
  { id: 'cut', label: 'Cut', description: 'Instant switch (0.0s)' },
  { id: 'fade', label: 'Fade', description: 'Crisp studio fade' },
  { id: 'crossfade', label: 'Crossfade', description: 'Quick blended switch' },
  { id: 'dissolve', label: 'Dissolve', description: 'Fast optical dissolve' },
  { id: 'slide', label: 'Slide', description: 'Brisk directional slide' },
];

const VALID_TRANSITION_TYPES: SceneTransitionType[] = [
  'cut',
  'fade',
  'crossfade',
  'dissolve',
  'slide',
  'slide-up',
  'zoom-punch',
  'flash',
];

export function normalizeTransitionType(raw?: string | null): SceneTransitionType {
  if (raw && VALID_TRANSITION_TYPES.includes(raw as SceneTransitionType)) {
    return raw as SceneTransitionType;
  }
  return 'cut';
}

export function normalizeTransitionUiChoice(
  raw?: string | null
): 'cut' | 'fade' | 'crossfade' | 'dissolve' | 'slide' {
  const norm = normalizeTransitionType(raw);
  if (norm === 'slide-up') return 'slide';
  if (norm === 'zoom-punch' || norm === 'flash') return 'crossfade';
  return norm;
}

export function clampTransitionDurationSeconds(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_TRANSITION_DURATION_SECONDS;
  }
  const clamped = Math.max(
    MIN_TRANSITION_DURATION_SECONDS,
    Math.min(MAX_TRANSITION_DURATION_SECONDS, raw)
  );
  return Number(clamped.toFixed(1));
}

export interface SceneTimelineEntry {
  scene: VideoScene;
  index: number;
  startFrame: number;
  endFrame: number;
  durFrames: number;
  startSec: number;
  endSec: number;
  durSec: number;
  transitionType: SceneTransitionType;
  transitionDurationSec: number;
  transitionFrames: number;
}

/**
 * Builds gap-free sequential scene boundaries anchored to frame units.
 * Transitions overlap adjacent scenes without extending total video duration or
 * adding black/blank gap frames.
 */
export function buildSceneTimeline(
  scenes: VideoScene[],
  fps = 30
): SceneTimelineEntry[] {
  const safeFps = Math.max(1, fps);
  let cursorFrame = 0;

  const entries: SceneTimelineEntry[] = scenes.map((scene, index) => {
    const durSec = Math.max(1, Number(scene.durationSeconds) || 7);
    const durFrames = Math.max(15, Math.round(durSec * safeFps));
    const startFrame = cursorFrame;
    const endFrame = startFrame + durFrames;
    cursorFrame = endFrame;

    const transitionType =
      index === 0 ? 'cut' : normalizeTransitionType(scene.motion?.transition);

    return {
      scene,
      index,
      startFrame,
      endFrame,
      durFrames,
      startSec: Number((startFrame / safeFps).toFixed(3)),
      endSec: Number((endFrame / safeFps).toFixed(3)),
      durSec: Number((durFrames / safeFps).toFixed(3)),
      transitionType,
      transitionDurationSec: 0,
      transitionFrames: 0,
    };
  });

  for (let i = 1; i < entries.length; i += 1) {
    const prev = entries[i - 1];
    const curr = entries[i];
    if (curr.transitionType === 'cut') {
      curr.transitionDurationSec = 0;
      curr.transitionFrames = 0;
      continue;
    }

    const requestedSec = clampTransitionDurationSeconds(
      curr.scene.motion?.transitionDurationSeconds
    );
    const maxSafeFrames = Math.floor(Math.min(prev.durFrames, curr.durFrames) * 0.45);
    const requestedFrames = Math.max(1, Math.round(requestedSec * safeFps));
    const transitionFrames = Math.max(0, Math.min(requestedFrames, maxSafeFrames));

    curr.transitionFrames = transitionFrames;
    curr.transitionDurationSec = Number((transitionFrames / safeFps).toFixed(3));
  }

  return entries;
}

export interface TransitionVisualState {
  outgoingOpacity: number;
  outgoingTranslateXPct: number;
  outgoingTranslateYPct: number;
  outgoingScale: number;
  incomingOpacity: number;
  incomingTranslateXPct: number;
  incomingTranslateYPct: number;
  incomingScale: number;
}

function easeInOutSine(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return 0.5 - Math.cos(Math.PI * c) / 2;
}

/**
 * Computes exact overlapping opacity & spatial transforms for an active transition
 * progress `progress` in [0, 1]. Uses complementary Porter-Duff source-over alpha
 * blending so crossfades and dissolves never dip dark in the middle.
 */
export function computeTransitionVisuals(
  transitionType: SceneTransitionType,
  progress: number
): TransitionVisualState {
  const p = Math.max(0, Math.min(1, progress));
  const eased = easeInOutSine(p);

  switch (transitionType) {
    case 'cut':
      return {
        outgoingOpacity: p < 1 ? 0 : 0,
        outgoingTranslateXPct: 0,
        outgoingTranslateYPct: 0,
        outgoingScale: 1,
        incomingOpacity: 1,
        incomingTranslateXPct: 0,
        incomingTranslateYPct: 0,
        incomingScale: 1,
      };

    case 'crossfade':
      return {
        outgoingOpacity: 1,
        outgoingTranslateXPct: 0,
        outgoingTranslateYPct: 0,
        outgoingScale: 1,
        incomingOpacity: eased,
        incomingTranslateXPct: 0,
        incomingTranslateYPct: 0,
        incomingScale: 1,
      };

    case 'dissolve':
      return {
        outgoingOpacity: 1,
        outgoingTranslateXPct: 0,
        outgoingTranslateYPct: 0,
        outgoingScale: 1 - eased * 0.02,
        incomingOpacity: Math.pow(eased, 0.92),
        incomingTranslateXPct: 0,
        incomingTranslateYPct: 0,
        incomingScale: 1.03 - eased * 0.03,
      };

    case 'fade':
      return {
        outgoingOpacity: 1,
        outgoingTranslateXPct: 0,
        outgoingTranslateYPct: 0,
        outgoingScale: 1 - eased * 0.015,
        incomingOpacity: Math.min(1, eased * 1.15),
        incomingTranslateXPct: 0,
        incomingTranslateYPct: 0,
        incomingScale: 1,
      };

    case 'slide':
      return {
        outgoingOpacity: 1 - eased * 0.25,
        outgoingTranslateXPct: -eased * 25,
        outgoingTranslateYPct: 0,
        outgoingScale: 1,
        incomingOpacity: 1,
        incomingTranslateXPct: (1 - eased) * 100,
        incomingTranslateYPct: 0,
        incomingScale: 1,
      };

    case 'slide-up':
      return {
        outgoingOpacity: 1 - eased * 0.25,
        outgoingTranslateXPct: 0,
        outgoingTranslateYPct: -eased * 20,
        outgoingScale: 1,
        incomingOpacity: 1,
        incomingTranslateXPct: 0,
        incomingTranslateYPct: (1 - eased) * 100,
        incomingScale: 1,
      };

    case 'zoom-punch':
      return {
        outgoingOpacity: 1,
        outgoingTranslateXPct: 0,
        outgoingTranslateYPct: 0,
        outgoingScale: 1 + eased * 0.05,
        incomingOpacity: Math.min(1, eased * 1.3),
        incomingTranslateXPct: 0,
        incomingTranslateYPct: 0,
        incomingScale: 1.07 - eased * 0.07,
      };

    case 'flash':
      return {
        outgoingOpacity: 1,
        outgoingTranslateXPct: 0,
        outgoingTranslateYPct: 0,
        outgoingScale: 1,
        incomingOpacity: eased,
        incomingTranslateXPct: 0,
        incomingTranslateYPct: 0,
        incomingScale: 1,
      };
  }
}

/**
 * Checks whether any scene in a project has an unnecessary silent wait (>0.5s)
 * after its voiceover audio clip ends.
 */
export function countOversizedSceneGaps(project: VideoProject): number {
  const clips = project.audio.sceneNarrationClips;
  if (!clips || clips.length === 0) return 0;
  const clipMap = new Map(clips.map((c) => [c.sceneId, c]));
  let count = 0;
  for (const sc of project.scenes) {
    const clip = clipMap.get(sc.id);
    if (clip && clip.audioDurationSeconds > 0 && sc.durationSeconds - clip.audioDurationSeconds > 0.5) {
      count += 1;
    }
  }
  return count;
}

/**
 * Removes artificial silent gaps after each scene's voiceover ends while
 * preserving audio resonance and caption sync.
 */
export function tightenProjectSceneGaps(project: VideoProject): VideoProject {
  const clips = project.audio.sceneNarrationClips;
  if (!clips || clips.length === 0) return project;
  const clipMap = new Map(clips.map((c) => [c.sceneId, c]));

  const nextScenes = project.scenes.map((sc, idx) => {
    const clip = clipMap.get(sc.id);
    if (!clip || clip.audioDurationSeconds <= 0) {
      return { ...sc, orderIndex: idx };
    }
    const fitted = Math.min(
      25,
      Math.max(1.2, Number((clip.audioDurationSeconds + 0.3).toFixed(1)))
    );
    const shouldTighten =
      sc.durationSeconds - clip.audioDurationSeconds > 0.5 ||
      clip.audioDurationSeconds > sc.durationSeconds - 0.15;
    return {
      ...sc,
      orderIndex: idx,
      durationSeconds: shouldTighten ? fitted : sc.durationSeconds,
    };
  });

  const posMap = new Map<string, { start: number; dur: number; idx: number }>();
  let cursor = 0;
  for (let i = 0; i < nextScenes.length; i += 1) {
    const sc = nextScenes[i];
    const dur = Math.max(1, Number(sc.durationSeconds) || 7);
    posMap.set(sc.id, { start: Number(cursor.toFixed(2)), dur, idx: i });
    cursor += dur;
  }

  const nextClips = clips.map((c) => {
    const pos = posMap.get(c.sceneId);
    return pos
      ? { ...c, orderIndex: pos.idx, startSeconds: pos.start, durationSeconds: pos.dur }
      : c;
  });

  const nextSfx = project.audio.sceneSfxCues?.map((cue) => {
    const pos = posMap.get(cue.sceneId);
    return pos ? { ...cue, orderIndex: pos.idx, startSeconds: pos.start } : cue;
  });

  return {
    ...project,
    scenes: nextScenes,
    script: {
      ...project.script,
      estimatedDurationSeconds: Number(cursor.toFixed(1)),
    },
    audio: {
      ...project.audio,
      sceneNarrationClips: nextClips,
      ...(nextSfx ? { sceneSfxCues: nextSfx } : {}),
    },
  };
}

/**
 * Proportionally scales scene durations so a single uploaded full-length voiceover
 * covers the entire timeline without trailing silence.
 */
export function fitScenesToNarrationDuration(
  project: VideoProject,
  narrationDurationSeconds?: number
): VideoProject {
  if (
    typeof narrationDurationSeconds !== 'number' ||
    !Number.isFinite(narrationDurationSeconds) ||
    narrationDurationSeconds <= 1 ||
    project.scenes.length === 0
  ) {
    return project;
  }

  const weights = project.scenes.map((sc) =>
    Math.max(1, (sc.narrationText || '').trim().split(/\s+/).filter(Boolean).length || sc.durationSeconds || 5)
  );
  const weightSum = weights.reduce((a, b) => a + b, 0) || project.scenes.length;
  const targetTotal = Math.max(project.scenes.length * 1.2, Number(narrationDurationSeconds.toFixed(1)));

  const scaled = project.scenes.map((sc, idx) => ({
    ...sc,
    orderIndex: idx,
    durationSeconds: Math.max(
      1.2,
      Number(((weights[idx] / weightSum) * targetTotal).toFixed(1))
    ),
  }));

  const currentTotal = scaled.reduce((sum, sc) => sum + sc.durationSeconds, 0);
  const delta = Number((targetTotal - currentTotal).toFixed(1));
  if (Math.abs(delta) >= 0.1 && scaled.length > 0) {
    const last = scaled[scaled.length - 1];
    last.durationSeconds = Math.max(1.2, Number((last.durationSeconds + delta).toFixed(1)));
  }

  let cursor = 0;
  const posMap = new Map<string, { start: number; idx: number }>();
  scaled.forEach((sc, idx) => {
    posMap.set(sc.id, { start: Number(cursor.toFixed(2)), idx });
    cursor += sc.durationSeconds;
  });

  const nextSfx = project.audio.sceneSfxCues?.map((cue) => {
    const pos = posMap.get(cue.sceneId);
    return pos ? { ...cue, orderIndex: pos.idx, startSeconds: pos.start } : cue;
  });

  return {
    ...project,
    scenes: scaled,
    script: {
      ...project.script,
      estimatedDurationSeconds: Number(cursor.toFixed(1)),
    },
    audio: {
      ...project.audio,
      ...(nextSfx ? { sceneSfxCues: nextSfx } : {}),
    },
  };
}
