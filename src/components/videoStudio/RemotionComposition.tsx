import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import type {
  SceneNarrationClip,
  SceneTransitionType,
  VideoProject,
  VideoScene,
} from '../../types/videoStudio';
import { StickmanSvg } from './StickmanSvg';
import { CartoonAssetLibrary } from './CartoonAssetLibrary';
import { MotionGraphicsLayer } from './MotionGraphicsLayer';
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
  computeBgmGainAtTime,
  extractNarrationSpeechIntervals,
} from '../../utils/bgmMixer';

export type RemotionVideoProps = {
  project: VideoProject;
};

const SceneRenderer: React.FC<{
  scene: VideoScene;
  sceneClip?: SceneNarrationClip;
  project: VideoProject;
  captionStyle: VideoProject['captionStyle'];
  durFrames: number;
  incomingTransitionType: SceneTransitionType;
  incomingTransitionFrames: number;
  outgoingTransitionType: SceneTransitionType;
  outgoingTransitionFrames: number;
  zIndex: number;
}> = ({
  scene,
  sceneClip,
  project,
  captionStyle,
  durFrames,
  incomingTransitionType,
  incomingTransitionFrames,
  outgoingTransitionType,
  outgoingTransitionFrames,
  zIndex,
}) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();

  const unit = Math.min(width, height);
  const scale = unit / 1080;
  const isPortrait = height > width;

  const isOutgoingPostRoll = frame >= durFrames;
  let layerOpacity = 1;
  let translateXPct = 0;
  let translateYPct = 0;
  let layerScale = 1;

  if (incomingTransitionFrames > 0 && frame < incomingTransitionFrames) {
    const vis = computeTransitionVisuals(
      incomingTransitionType,
      frame / Math.max(1, incomingTransitionFrames)
    );
    layerOpacity = vis.incomingOpacity;
    translateXPct = vis.incomingTranslateXPct;
    translateYPct = vis.incomingTranslateYPct;
    layerScale = vis.incomingScale;
  } else if (outgoingTransitionFrames > 0 && isOutgoingPostRoll) {
    const vis = computeTransitionVisuals(
      outgoingTransitionType,
      (frame - durFrames) / Math.max(1, outgoingTransitionFrames)
    );
    layerOpacity = vis.outgoingOpacity;
    translateXPct = vis.outgoingTranslateXPct;
    translateYPct = vis.outgoingTranslateYPct;
    layerScale = vis.outgoingScale;
  }

  const hasTransform = translateXPct !== 0 || translateYPct !== 0 || layerScale !== 1;
  const localTimeSeconds = frame / Math.max(1, fps);
  const captionState = getActiveCaptionDisplayState({
    scene,
    sceneClip,
    localTimeSeconds,
    project,
  });

  const activeSegment = captionState.activeSegment;
  const activeWordIdx = captionState.activeWordIndexInSegment;
  const phraseWords = activeSegment?.words || [];

  const phraseStartFrame = activeSegment ? Math.round(activeSegment.startSeconds * fps) : 0;
  const framesSincePhraseStart = Math.max(0, frame - phraseStartFrame);
  const enterProgress = captionState.isBeforeSpeech
    ? interpolate(frame, [0, 4], [0, 1], { extrapolateRight: 'clamp' })
    : interpolate(framesSincePhraseStart, [0, 4], [0, 1], { extrapolateRight: 'clamp' });

  const captionOpacity = captionState.isFinished ? 1 : Math.max(0.84, enterProgress);
  const captionTranslateY = captionState.isFinished ? 0 : (1 - enterProgress) * 4;

  // Added scene image works across ALL scene modes (stickman, motion-graphics, cartoon-2d, hybrid)
  const customAssetUrl = scene.customOverlayAssetUrl || scene.cartoon?.customImageUrl;
  const hasCustomAsset = Boolean(customAssetUrl);
  const accentColor = scene.motion.accentColor || '#f59e0b';
  const hasChart = scene.motion.chartType && scene.motion.chartType !== 'none';

  // Position subtitles strictly inside YouTube Shorts & Instagram Reels safe zones:
  // Bottom ~22-24% on portrait 9:16 is covered by platform title, handle, audio & scrub bar;
  // Right ~10% on portrait is occupied by action buttons.
  const subLeft = Math.round(width * 0.055);
  const subRight = Math.round(width * (isPortrait ? 0.11 : 0.055));
  const subBottom =
    captionStyle.position === 'top'
      ? undefined
      : captionStyle.position === 'center'
        ? '42%'
        : isPortrait
          ? Math.round(height * 0.245)
          : Math.round(height * 0.08);
  const subTop = captionStyle.position === 'top' ? Math.round(height * 0.09) : undefined;
  const subFontSize = Math.max(18, Math.round((captionStyle.fontSize || 42) * scale));

  // Crisp added asset showcase geometry kept above the subtitle safe zone and clear of right rail
  const assetCardWidth = isPortrait
    ? Math.round(width * (hasChart ? 0.36 : 0.68))
    : Math.round(width * 0.32);
  const assetCardHeight = isPortrait
    ? Math.round(height * (hasChart ? 0.17 : 0.25))
    : Math.round(height * 0.42);
  const assetFloatY = Math.sin(localTimeSeconds * 2.0) * 6 * scale;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: scene.motion.backgroundColor || '#09090b',
        overflow: 'hidden',
        zIndex,
        opacity: layerOpacity,
        transform: hasTransform
          ? `translate(${translateXPct}%, ${translateYPct}%) scale(${layerScale})`
          : undefined,
      }}
    >
      {/* Animated Ambient Studio Atmosphere (always active so no scene is ever a flat dark void) */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background: `radial-gradient(circle at ${50 + Math.sin(localTimeSeconds * 0.9) * 14}% ${32 + Math.cos(localTimeSeconds * 0.7) * 8}%, ${accentColor}26 0%, rgba(9,9,11,0.12) 55%, rgba(9,9,11,0.92) 100%)`,
        }}
      />

      {/* Background 2D Cartoon Scene Layer */}
      <CartoonAssetLibrary config={scene.cartoon} frame={frame} fps={fps} />

      {/* Atmospheric Backdrop Layer for Added Custom Scene Image (Remotion Img waits for full decode) */}
      {customAssetUrl && (
        <Img
          src={customAssetUrl}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            opacity: Math.max(0.32, scene.customOverlayOpacity ?? 0.42),
          }}
        />
      )}

      {/* Balanced Contrast Scrim for Crisp Typography (kept lighter in the center so assets shine) */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          background:
            'linear-gradient(180deg, rgba(9,9,11,0.72) 0%, rgba(9,9,11,0.22) 45%, rgba(9,9,11,0.78) 100%)',
        }}
      />

      {/* Stickman Character Animation Engine */}
      <StickmanSvg config={scene.stickman} frame={frame} fps={fps} />

      {/* Motion Graphics & Kinetic Typography */}
      <MotionGraphicsLayer
        config={scene.motion}
        frame={frame}
        fps={fps}
        hasCustomAsset={hasCustomAsset}
      />

      {/* Crisp Framed Added Scene Image Card ABOVE the scrim (always visible in ALL scene modes) */}
      {customAssetUrl && (
        <div
          style={{
            position: 'absolute',
            left: hasChart || !isPortrait ? undefined : Math.round(width * 0.065),
            right: Math.round(width * (isPortrait ? 0.11 : 0.055)),
            top: isPortrait
              ? Math.round(height * (hasChart ? 0.34 : 0.45)) + assetFloatY
              : Math.round(height * 0.24) + assetFloatY,
            width: assetCardWidth,
            height: assetCardHeight,
            borderRadius: Math.round(22 * scale),
            overflow: 'hidden',
            border: `${Math.max(2, Math.round(3 * scale))}px solid ${accentColor}`,
            backgroundColor: 'rgba(9, 9, 11, 0.9)',
            boxShadow: '0 22px 54px rgba(0, 0, 0, 0.7)',
            zIndex: 4,
          }}
        >
          <Img
            src={customAssetUrl}
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              display: 'block',
            }}
          />
        </div>
      )}

      {/* Audio-Synced Phrase & Word-Highlight Subtitles (placed strictly above YT Shorts / IG Reels bottom chrome) */}
      {!isOutgoingPostRoll && activeSegment && phraseWords.length > 0 && (
        <div
          style={{
            position: 'absolute',
            left: subLeft,
            right: subRight,
            bottom: subBottom,
            top: subTop,
            textAlign: 'center',
            padding: `${Math.round(16 * scale)}px ${Math.round(24 * scale)}px`,
            borderRadius: Math.round(18 * scale),
            backgroundColor: 'rgba(9, 9, 11, 0.9)',
            border: '1px solid rgba(255,255,255,0.16)',
            boxShadow: '0 14px 36px rgba(0, 0, 0, 0.55)',
            opacity: captionOpacity,
            transform: `translateY(${captionTranslateY}px)`,
            zIndex: 6,
          }}
        >
          <p
            style={{
              margin: 0,
              fontFamily: 'Plus Jakarta Sans, sans-serif',
              fontSize: subFontSize,
              lineHeight: 1.24,
              fontWeight: 700,
              color: '#fafafa',
              letterSpacing: '-0.01em',
            }}
          >
            {phraseWords.map((wordTiming, idx) => {
              const isActiveWord =
                !captionState.isBeforeSpeech && !captionState.isFinished && idx === activeWordIdx;
              const isSpokenWord =
                captionState.isFinished || (!captionState.isBeforeSpeech && idx < activeWordIdx);
              return (
                <span
                  key={`${activeSegment.id}-${idx}-${wordTiming.word}`}
                  style={{
                    color: isActiveWord
                      ? captionStyle.highlightColor || '#f59e0b'
                      : isSpokenWord
                        ? '#fafafa'
                        : '#a1a1aa',
                    fontWeight: isActiveWord ? 800 : 700,
                    marginRight: idx < phraseWords.length - 1 ? '0.26em' : 0,
                    display: 'inline-block',
                  }}
                >
                  {wordTiming.word}
                </span>
              );
            })}
          </p>
        </div>
      )}
    </AbsoluteFill>
  );
};

export const BehindTheReleaseVideoComposition: React.FC<RemotionVideoProps> = ({ project }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames, width, height } = useVideoConfig();

  const unit = Math.min(width, height);
  const scale = unit / 1080;

  const timeline = buildSceneTimeline(project.scenes, fps);
  const totalDurationSeconds = durationInFrames / Math.max(1, fps);

  const progressPct = Math.min(100, Math.max(0, (frame / Math.max(1, durationInFrames)) * 100));

  const narrationMuted = Boolean(project.audio.narrationMuted);
  const bgmMuted = Boolean(project.audio.bgmMuted);
  const sfxMuted = Boolean(project.audio.sfxMuted) || !project.audio.sfxEnabled;
  const narrationVol = narrationMuted
    ? 0
    : Math.max(0, Math.min(1, project.audio.narrationVolume ?? DEFAULT_NARRATION_VOLUME));
  const bgmBaseVol = bgmMuted
    ? 0
    : Math.max(0, Math.min(1, project.audio.bgmVolume ?? DEFAULT_BGM_VOLUME));
  const bgmDuckingVol = Math.max(
    0,
    Math.min(1, project.audio.bgmDuckingVolume ?? DEFAULT_BGM_DUCKING_VOLUME)
  );
  const sfxVol = sfxMuted ? 0 : Math.max(0, Math.min(1, project.audio.sfxVolume ?? 0.4));

  const sceneClipMap = new Map(
    (project.audio.sceneNarrationClips || []).map((clip) => [clip.sceneId, clip])
  );
  const hasPerSceneNarration = sceneClipMap.size > 0;
  const speechIntervals = extractNarrationSpeechIntervals(project, timeline);

  const sfxTemplates = project.audio.sfxTemplates || {};
  const sceneSfxMap = new Map(
    (project.audio.sceneSfxCues || []).map((cue) => [cue.sceneId, cue])
  );

  const fadeInSeconds = Math.max(0, project.audio.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS);
  const fadeOutSeconds = Math.max(0, project.audio.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS);
  const bgmTrimFrames = Math.max(0, Math.round((project.audio.trimStartSeconds ?? 0) * fps));
  const bgmLoopEnabled = project.audio.bgmLoop !== false;

  return (
    <AbsoluteFill style={{ backgroundColor: '#09090b', color: '#fafafa' }}>
      {timeline.map((entry, idx) => {
        const { scene, startFrame: start, durFrames } = entry;
        const nextEntry = timeline[idx + 1];
        const outgoingTransitionFrames = nextEntry ? nextEntry.transitionFrames : 0;
        const outgoingTransitionType = nextEntry ? nextEntry.transitionType : 'cut';
        const sceneClip = hasPerSceneNarration ? sceneClipMap.get(scene.id) : undefined;
        const sfxCue = !sfxMuted ? sceneSfxMap.get(scene.id) : undefined;
        const sfxSrc = sfxCue ? sfxTemplates[sfxCue.cueKey] : undefined;
        const sfxFrames = sfxCue
          ? Math.max(10, Math.min(durFrames, Math.ceil((sfxCue.durationSeconds || 0.45) * fps) + 4))
          : 0;

        return (
          <React.Fragment key={scene.id}>
            <Sequence from={start} durationInFrames={durFrames + outgoingTransitionFrames}>
              <SceneRenderer
                scene={scene}
                sceneClip={sceneClip}
                project={project}
                captionStyle={project.captionStyle}
                durFrames={durFrames}
                incomingTransitionType={entry.transitionType}
                incomingTransitionFrames={entry.transitionFrames}
                outgoingTransitionType={outgoingTransitionType}
                outgoingTransitionFrames={outgoingTransitionFrames}
                zIndex={idx + 1}
              />
            </Sequence>
            {!narrationMuted && narrationVol > 0 && sceneClip?.dataUrl && (() => {
              const tailMarginFrames = Math.min(4, Math.max(0, durationInFrames - (start + durFrames)));
              const clipFrames = durFrames + tailMarginFrames;
              return (
                <Sequence from={start} durationInFrames={clipFrames}>
                  <Audio
                    src={sceneClip.dataUrl}
                    volume={(f) => {
                      const fadeIn = Math.min(1, f / 2);
                      const fadeOut =
                        f >= clipFrames - 2 ? Math.max(0, (clipFrames - f) / 2) : 1;
                      return narrationVol * fadeIn * fadeOut;
                    }}
                  />
                </Sequence>
              );
            })()}
            {!sfxMuted && sfxVol > 0 && sfxSrc && sfxFrames > 0 && (
              <Sequence from={start} durationInFrames={sfxFrames}>
                <Audio src={sfxSrc} volume={sfxVol} />
              </Sequence>
            )}
          </React.Fragment>
        );
      })}

      {/* Fallback Single-Track Manual Narration when Per-Scene Clips Are Absent */}
      {!hasPerSceneNarration && !narrationMuted && narrationVol > 0 && project.audio.narrationDataUrl && (
        <Audio src={project.audio.narrationDataUrl} volume={narrationVol} />
      )}

      {/* Continuous Background Music Track with Smooth Fades & Dynamic Narration Ducking */}
      {!bgmMuted && bgmBaseVol > 0 && project.audio.bgmDataUrl && (
        <Audio
          src={project.audio.bgmDataUrl}
          loop={bgmLoopEnabled}
          trimBefore={bgmTrimFrames}
          volume={(f) =>
            computeBgmGainAtTime({
              timeSeconds: f / Math.max(1, fps),
              totalDurationSeconds,
              bgmVolume: bgmBaseVol,
              bgmMuted,
              bgmDuckingVolume: bgmDuckingVol,
              fadeInSeconds,
              fadeOutSeconds,
              speechIntervals,
            })
          }
        />
      )}

      {/* Top Reel Progress Bar */}
      {project.captionStyle.showProgressBar && (
        <div
          style={{
            position: 'absolute',
            top: Math.round(height * 0.022),
            left: Math.round(width * 0.045),
            right: Math.round(width * 0.045),
            height: Math.max(4, Math.round(7 * scale)),
            borderRadius: 99,
            backgroundColor: 'rgba(255,255,255,0.16)',
            overflow: 'hidden',
            zIndex: 20,
          }}
        >
          <div
            style={{
              width: `${progressPct}%`,
              height: '100%',
              backgroundColor: project.captionStyle.highlightColor || '#f59e0b',
            }}
          />
        </div>
      )}

      {/* Brand Identity Watermark placed in the safe top header band so YT/IG bottom chrome never covers it */}
      {project.captionStyle.showBrandWatermark && (
        <div
          style={{
            position: 'absolute',
            top: Math.round(height * 0.036),
            left: Math.round(width * 0.055),
            right: Math.round(width * 0.055),
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: Math.max(12, Math.round(20 * scale)),
            letterSpacing: '0.14em',
            color: 'rgba(244, 244, 245, 0.78)',
            zIndex: 20,
          }}
        >
          <span>BEHIND THE RELEASE</span>
          <span>{project.destination === 'youtube-shorts' ? 'SHORTS' : 'REELS'}</span>
        </div>
      )}
    </AbsoluteFill>
  );
};
