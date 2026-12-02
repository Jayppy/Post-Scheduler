import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { GoogleGenAI } from '@google/genai';

process.env.TOKEN_ENCRYPTION_KEY = 'test-encryption-key-for-video-transitions';

import type { VideoProject } from '../src/types/videoStudio';
import {
  DEFAULT_TRANSITION_DURATION_SECONDS,
  MAX_TRANSITION_DURATION_SECONDS,
  MIN_TRANSITION_DURATION_SECONDS,
  TRANSITION_OPTIONS,
  buildSceneTimeline,
  clampTransitionDurationSeconds,
  computeTransitionVisuals,
  countOversizedSceneGaps,
  fitScenesToNarrationDuration,
  normalizeTransitionUiChoice,
  tightenProjectSceneGaps,
} from '../src/utils/sceneTransitions';
import { getActiveCaptionDisplayState } from '../src/utils/captionTimeline';
import { computeProjectDurationFrames } from '../src/components/videoStudio/videoRenderer';
import { attachAutoAudioToProject } from '../server/videoAudio';
import { probeAndValidateMp4, transcodeFileToSocialMp4 } from '../server/videoTranscoder';

const execFileAsync = promisify(execFile);

function makeSpeechWav(durationSec: number, sampleRate = 24000, freqHz = 440): Buffer {
  const numSamples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    // Slight speech-like amplitude contour inside the window
    const env = t > 0.1 && t < durationSec - 0.1 ? 1 : 0.15;
    const sample = Math.round(Math.sin(2 * Math.PI * freqHz * t) * 12000 * env);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function makeTransitionProject(): VideoProject {
  const now = new Date().toISOString();
  return {
    id: `vid_${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: 'ws-behind-the-release',
    title: 'Zero-Gap Scene Transitions',
    topic: 'Smooth transitions without dead air',
    audience: 'Independent artists',
    destination: 'both',
    primaryStyle: 'hybrid',
    targetDurationSeconds: 26,
    workflowStage: 'storyboard',
    approvedForRender: true,
    status: 'approved',
    script: {
      id: `scr_${crypto.randomBytes(4).toString('hex')}`,
      hook: 'Cut dead air between your scenes immediately.',
      bodySummary: 'Tight pacing keeps viewer retention high.',
      closingCta: 'Follow for more studio tips.',
      fullNarration:
        'Cut dead air between your scenes immediately. Tight pacing keeps viewer retention high. Follow for more studio tips.',
      estimatedDurationSeconds: 26,
      targetDurationSeconds: 26,
      educationalTakeaway: 'Zero gaps plus overlapping transitions.',
      suggestedCaption: 'Editing rhythm matters',
      hashtags: ['#74studio'],
      providerId: 'gemini',
      model: 'gemini-3-flash-preview',
      wasFallback: false,
    },
    scenes: [
      {
        id: 'sc_tr_1',
        orderIndex: 0,
        title: 'Scene One',
        durationSeconds: 9,
        style: 'hybrid',
        narrationText: 'Cut dead air between your scenes immediately.',
        subtitleText: 'Cut dead air between your scenes immediately.',
        visualDirection: 'Opening presenter',
        stickman: {
          enabled: true,
          action: 'pointing',
          bodyColor: '#f4f4f5',
          outlineColor: '#18181b',
          headShape: 'circle',
          headScale: 1,
          limbThickness: 8,
          expression: 'focused',
          accessories: [],
          positionX: 30,
          positionY: 62,
          scale: 1,
          flipped: false,
        },
        cartoon: {
          enabled: true,
          backgroundPreset: 'recording-studio',
          characterId: 'producer',
          characterColor: '#e4e4e7',
          accentColor: '#f59e0b',
          props: [],
        },
        motion: {
          headline: 'No Dead Air',
          highlightWords: ['Dead'],
          chartType: 'none',
          transition: 'cut',
          transitionDurationSeconds: 0.7,
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_tr_2',
        orderIndex: 1,
        title: 'Scene Two',
        durationSeconds: 9,
        style: 'motion-graphics',
        narrationText: 'Tight pacing keeps viewer retention high.',
        subtitleText: 'Tight pacing keeps viewer retention high.',
        visualDirection: 'Kinetic chart',
        stickman: {
          enabled: false,
          action: 'explaining',
          bodyColor: '#f4f4f5',
          outlineColor: '#18181b',
          headShape: 'circle',
          headScale: 1,
          limbThickness: 8,
          expression: 'focused',
          accessories: [],
          positionX: 50,
          positionY: 62,
          scale: 1,
          flipped: false,
        },
        cartoon: {
          enabled: false,
          backgroundPreset: 'minimal-dark',
          characterId: 'none',
          characterColor: '#e4e4e7',
          accentColor: '#f59e0b',
          props: [],
        },
        motion: {
          headline: 'Keep Attention',
          highlightWords: ['Attention'],
          chartType: 'bar',
          transition: 'crossfade',
          transitionDurationSeconds: 0.7,
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_tr_3',
        orderIndex: 2,
        title: 'Scene Three',
        durationSeconds: 8,
        style: 'stickman',
        narrationText: 'Follow for more studio tips.',
        subtitleText: 'Follow for more studio tips.',
        visualDirection: 'Outro',
        stickman: {
          enabled: true,
          action: 'celebrating',
          bodyColor: '#f4f4f5',
          outlineColor: '#18181b',
          headShape: 'circle',
          headScale: 1,
          limbThickness: 8,
          expression: 'happy',
          accessories: [],
          positionX: 50,
          positionY: 62,
          scale: 1,
          flipped: false,
        },
        cartoon: {
          enabled: false,
          backgroundPreset: 'stage-spotlight',
          characterId: 'artist',
          characterColor: '#e4e4e7',
          accentColor: '#f59e0b',
          props: [],
        },
          motion: {
            headline: 'Follow Now',
            highlightWords: ['Follow'],
            chartType: 'none',
            transition: 'dissolve',
            transitionDurationSeconds: 0.6,
            accentColor: '#f59e0b',
            backgroundColor: '#09090b',
          },
      },
    ],
    audio: {
      narrationVolume: 1,
      bgmDataUrl: 'data:audio/mpeg;base64,SUQzAwAAAAAA',
      bgmName: 'Continuous Backing.mp3',
      bgmVolume: 0.25,
      sfxEnabled: true,
      sfxVolume: 0.4,
      fadeInSeconds: 0.5,
      fadeOutSeconds: 1.0,
      trimStartSeconds: 0,
    },
    captionStyle: {
      position: 'bottom',
      highlightColor: '#f59e0b',
      fontSize: 42,
      showProgressBar: true,
      showBrandWatermark: true,
    },
    renders: [],
    createdAt: now,
    updatedAt: now,
  };
}

test('Scene Transitions & Zero-Gap Pacing', async (t) => {
  await t.test('1. Transition options and duration bounds default to 0.2s and clamp to 0.1s–0.8s', () => {
    assert.deepEqual(
      TRANSITION_OPTIONS.map((o) => o.id),
      ['cut', 'fade', 'crossfade', 'dissolve', 'slide']
    );
    assert.equal(DEFAULT_TRANSITION_DURATION_SECONDS, 0.2);
    assert.equal(MIN_TRANSITION_DURATION_SECONDS, 0.1);
    assert.equal(MAX_TRANSITION_DURATION_SECONDS, 0.8);
    assert.equal(clampTransitionDurationSeconds(undefined), 0.2);
    assert.equal(clampTransitionDurationSeconds(0.02), 0.1);
    assert.equal(clampTransitionDurationSeconds(4.5), 0.8);
    assert.equal(clampTransitionDurationSeconds(0.56), 0.6);

    // Backward compatibility with legacy transition identifiers + instant cut default
    assert.equal(normalizeTransitionUiChoice(undefined), 'cut');
    assert.equal(normalizeTransitionUiChoice('slide-up'), 'slide');
    assert.equal(normalizeTransitionUiChoice('zoom-punch'), 'crossfade');
    assert.equal(normalizeTransitionUiChoice('flash'), 'crossfade');
    assert.equal(normalizeTransitionUiChoice('fade'), 'fade');
    assert.equal(normalizeTransitionUiChoice('dissolve'), 'dissolve');
  });

  await t.test('2. buildSceneTimeline has zero blank/gap frames and preserves total video length', () => {
    const project = makeTransitionProject();
    const fps = 30;
    const timeline = buildSceneTimeline(project.scenes, fps);

    assert.equal(timeline.length, 3);
    assert.equal(timeline[0].startFrame, 0);
    assert.equal(timeline[0].transitionFrames, 0);
    assert.equal(timeline[0].transitionType, 'cut');

    // Every adjacent scene begins on the exact frame the previous scene ends
    for (let i = 1; i < timeline.length; i += 1) {
      assert.equal(timeline[i].startFrame, timeline[i - 1].endFrame);
      assert.equal(timeline[i].startSec, timeline[i - 1].endSec);
    }

    assert.equal(timeline[1].transitionType, 'crossfade');
    assert.equal(timeline[1].transitionFrames, Math.round(0.7 * fps)); // 21 frames
    assert.equal(timeline[2].transitionType, 'dissolve');
    assert.equal(timeline[2].transitionFrames, Math.round(0.6 * fps)); // 18 frames

    // Changing transitions across cut/fade/crossfade/dissolve/slide never extends total duration
    const baseTotalFrames = computeProjectDurationFrames(project, fps);
    assert.equal(baseTotalFrames, timeline[timeline.length - 1].endFrame);

    for (const tr of ['cut', 'fade', 'crossfade', 'dissolve', 'slide'] as const) {
      const variant: VideoProject = {
        ...project,
        scenes: project.scenes.map((sc, idx) => ({
          ...sc,
          motion: {
            ...sc.motion,
            transition: idx === 0 ? 'cut' : tr,
            transitionDurationSeconds: tr === 'cut' ? 0 : 0.6,
          },
        })),
      };
      const varTimeline = buildSceneTimeline(variant.scenes, fps);
      assert.equal(computeProjectDurationFrames(variant, fps), baseTotalFrames);
      if (tr === 'cut') {
        assert.equal(varTimeline[1].transitionFrames, 0);
      } else {
        assert.equal(varTimeline[1].transitionFrames, Math.round(0.6 * fps));
      }
    }

    // Safety cap prevents long transitions from colliding on short 1.2s scenes
    const shortProject: VideoProject = {
      ...project,
      scenes: project.scenes.map((sc) => ({
        ...sc,
        durationSeconds: 1.2,
        motion: { ...sc.motion, transition: 'slide', transitionDurationSeconds: 0.8 },
      })),
    };
    const shortTimeline = buildSceneTimeline(shortProject.scenes, fps);
    assert.ok(shortTimeline[1].transitionFrames <= Math.floor(1.2 * fps * 0.45));
    assert.equal(shortTimeline[1].startFrame, shortTimeline[0].endFrame);
  });

  await t.test('3. Overlapping transition visuals render continuous frames with zero dark/blank dips on fade/crossfade/dissolve/slide', () => {
    for (const tr of ['crossfade', 'dissolve', 'fade', 'slide'] as const) {
      const start = computeTransitionVisuals(tr, 0);
      const mid = computeTransitionVisuals(tr, 0.5);
      const end = computeTransitionVisuals(tr, 1);

      assert.ok(start.outgoingOpacity >= 0.99, `${tr} start outgoing visible`);
      assert.ok(end.incomingOpacity >= 0.99, `${tr} end incoming visible`);

      // Never blank (both layers zero) at midpoint
      assert.ok(
        mid.outgoingOpacity > 0.05 || mid.incomingOpacity > 0.05,
        `${tr} midpoint must remain visually populated`
      );

      if (tr === 'crossfade' || tr === 'dissolve' || tr === 'fade') {
        // Outgoing remains opaque underneath while incoming fades in on top -> zero darkness dip
        assert.equal(mid.outgoingOpacity, 1);
        assert.ok(mid.incomingOpacity > 0.4 && mid.incomingOpacity < 0.75);
      }
      if (tr === 'slide') {
        assert.equal(mid.incomingOpacity, 1);
        assert.ok(start.incomingTranslateXPct === 100);
        assert.ok(mid.incomingTranslateXPct > 0 && mid.incomingTranslateXPct < 100);
        assert.equal(end.incomingTranslateXPct, 0);
      }
    }
  });

  await t.test('4. Short TTS narration automatically eliminates 5–6s silent waits while preserving audio, captions & BGM', async () => {
    const project = makeTransitionProject();
    // 9s, 9s, 8s planned scenes, but spoken TTS clips are only 2.8s, 3.1s, 2.2s -> previously left 5.8–6.2s dead air per scene!
    const durations = [2.8, 3.1, 2.2];
    let callIdx = 0;
    const mockAi = {
      models: {
        generateContent: async () => {
          const d = durations[callIdx++] ?? 2.5;
          const wav = makeSpeechWav(d, 24000, 460);
          return {
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }],
                },
              },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;

    const attached = await attachAutoAudioToProject(project, {
      mode: 'all',
      voiceName: 'Puck',
      geminiClientOverride: mockAi,
    });

    // All 5-6 second silent waiting periods are gone!
    assert.equal(countOversizedSceneGaps(attached.project), 0);
    assert.ok(attached.project.scenes[0].durationSeconds <= 3.5);
    assert.ok(attached.project.scenes[1].durationSeconds <= 4.0);
    assert.ok(attached.project.scenes[2].durationSeconds <= 3.0);

    // Narration offsets align seamlessly with updated gap-free scene boundaries & BGM stays untouched
    const timeline = buildSceneTimeline(attached.project.scenes, 30);
    assert.equal(attached.project.audio.bgmName, 'Continuous Backing.mp3');
    assert.equal(attached.project.audio.bgmDataUrl, 'data:audio/mpeg;base64,SUQzAwAAAAAA');
    assert.equal(attached.project.audio.sceneNarrationClips!.length, 3);
    assert.equal(attached.project.audio.sceneNarrationClips![0].startSeconds, 0);
    assert.equal(attached.project.audio.sceneNarrationClips![1].startSeconds, timeline[1].startSec);
    assert.equal(attached.project.audio.sceneNarrationClips![2].startSeconds, timeline[2].startSec);

    // Caption synchronization remains completely intact on every tightened scene
    const clip2 = attached.project.audio.sceneNarrationClips![1];
    assert.ok((clip2.captionSegments?.length || 0) >= 1);
    const midCaption = getActiveCaptionDisplayState({
      scene: attached.project.scenes[1],
      sceneClip: clip2,
      localTimeSeconds: 1.4,
      project: attached.project,
    });
    assert.equal(midCaption.isFinished, false);
    assert.ok((midCaption.activeSegment?.text || '').length > 0);

    // Manual gap helper tightens legacy projects with 6s silent tails cleanly
    const legacyWithGaps: VideoProject = {
      ...attached.project,
      scenes: attached.project.scenes.map((sc) => ({ ...sc, durationSeconds: sc.durationSeconds + 6 })),
    };
    assert.equal(countOversizedSceneGaps(legacyWithGaps), 3);
    const tightened = tightenProjectSceneGaps(legacyWithGaps);
    assert.equal(countOversizedSceneGaps(tightened), 0);

    // Single uploaded voiceover fits full project duration proportionally with zero trailing silence
    const fittedManual = fitScenesToNarrationDuration(project, 15.0);
    const manualTotal = Number(fittedManual.scenes.reduce((s, sc) => s + sc.durationSeconds, 0).toFixed(1));
    assert.equal(manualTotal, 15.0);
  });

  await t.test('5. Exported MP4 preserves continuous zero-gap timeline duration matching preview', async () => {
    const project = makeTransitionProject();
    // Set crisp 2.0s + 2.0s + 2.0s = 6.0s project with 0.7s crossfade & 0.7s dissolve
    const tightProject: VideoProject = {
      ...project,
      scenes: project.scenes.map((sc, i) => ({
        ...sc,
        durationSeconds: 2.0,
        motion: {
          ...sc.motion,
          transition: i === 0 ? 'cut' : i === 1 ? 'crossfade' : 'dissolve',
          transitionDurationSeconds: 0.7,
        },
      })),
    };
    const fps = 30;
    const previewFrames = computeProjectDurationFrames(tightProject, fps);
    const expectedSeconds = previewFrames / fps;
    assert.equal(previewFrames, 180);
    assert.equal(expectedSeconds, 6);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '74studio-tr-mp4-'));
    try {
      const rawWebmPath = path.join(tmpDir, 'preview-equivalent.webm');
      const outMp4Path = path.join(tmpDir, 'exported.mp4');

      await execFileAsync('/usr/bin/ffmpeg', [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=#09090b:s=540x960:d=${expectedSeconds}:r=${fps}`,
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=440:duration=${expectedSeconds}`,
        '-c:v',
        'libvpx',
        '-c:a',
        'libopus',
        '-shortest',
        rawWebmPath,
      ]);

      await transcodeFileToSocialMp4({
        inputPath: rawWebmPath,
        outputPath: outMp4Path,
        width: 540,
        height: 960,
        fps,
        maxDurationSeconds: expectedSeconds,
      });

      const probe = await probeAndValidateMp4(outMp4Path);
      assert.equal(probe.valid, true, probe.reason);
      assert.equal(probe.videoCodec, 'h264');
      assert.equal(probe.audioCodec, 'aac');
      // Exported MP4 matches preview timeline duration within 0.25s without extending or adding gaps
      assert.ok(
        typeof probe.duration === 'number' && Math.abs(probe.duration - expectedSeconds) <= 0.25,
        `Expected MP4 duration ~${expectedSeconds}s, got ${probe.duration}s`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
