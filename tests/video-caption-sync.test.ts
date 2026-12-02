import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import type { GoogleGenAI } from '@google/genai';
import express, { type Express } from 'express';

process.env.TOKEN_ENCRYPTION_KEY = 'test-encryption-key-for-caption-sync';

import type { VideoProject } from '../src/types/videoStudio';
import {
  buildCaptionSegments,
  getActiveCaptionDisplayState,
  getCanonicalSceneTranscript,
  isClipTranscriptSynced,
  splitTranscriptIntoPhrases,
} from '../src/utils/captionTimeline';
import {
  analyzeWavSpeechEnvelope,
  attachAutoAudioToProject,
  generateNarrationForProjectScenes,
} from '../server/videoAudio';
import { registerVideoStudio } from '../server/videoStudio';

/**
 * Generates a synthetic 24kHz 16-bit mono PCM WAV with distinct speech bursts
 * separated by measurable silence windows to verify acoustic envelope alignment.
 */
function makeSegmentedSpeechWav(opts: {
  sampleRate?: number;
  totalSeconds: number;
  bursts: Array<{ startSec: number; endSec: number; freqHz?: number }>;
}): Buffer {
  const sampleRate = opts.sampleRate ?? 24000;
  const numSamples = Math.max(1, Math.round(opts.totalSeconds * sampleRate));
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
    const activeBurst = opts.bursts.find((b) => t >= b.startSec && t < b.endSec);
    if (!activeBurst) continue;
    const freq = activeBurst.freqHz ?? 440;
    const sample = Math.round(Math.sin(2 * Math.PI * freq * t) * 14000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }

  return buf;
}

function makeTestProject(): VideoProject {
  const now = new Date().toISOString();
  return {
    id: `vid_${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: 'ws-behind-the-release',
    title: 'Caption Sync Verification',
    topic: 'Voiceover and caption sync',
    audience: 'Independent artists',
    destination: 'both',
    primaryStyle: 'hybrid',
    targetDurationSeconds: 24,
    workflowStage: 'preview',
    approvedForRender: false,
    status: 'script-ready',
    script: {
      id: `scr_${crypto.randomBytes(4).toString('hex')}`,
      hook: 'Stop rushing your mix. Lock your arrangement first!',
      bodySummary: 'Fix pacing before mixing.',
      closingCta: 'Save this guide now.',
      fullNarration:
        'Stop rushing your mix. Lock your arrangement first! Every edit later costs real studio money. Save this guide now.',
      estimatedDurationSeconds: 24,
      targetDurationSeconds: 24,
      educationalTakeaway: 'Arrangement before mix.',
      suggestedCaption: 'Studio tip',
      hashtags: ['#74studio'],
      providerId: 'gemini',
      model: 'gemini-3-flash-preview',
      wasFallback: false,
    },
    scenes: [
      {
        id: 'sc_sync_1',
        orderIndex: 0,
        title: 'Opening Hook',
        durationSeconds: 8,
        style: 'hybrid',
        narrationText: 'Stop rushing your mix. Lock your arrangement first!',
        subtitleText: 'Different mismatched screen text that should be normalized',
        visualDirection: 'Presenter speaks to mic',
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
          headline: 'Lock Arrangement First',
          highlightWords: ['Arrangement'],
          chartType: 'none',
          transition: 'zoom-punch',
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_sync_2',
        orderIndex: 1,
        title: 'Studio Cost',
        durationSeconds: 8,
        style: 'motion-graphics',
        narrationText: 'Every edit later costs real studio money.',
        subtitleText: 'Every edit later costs real studio money.',
        visualDirection: 'Bar chart',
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
          headline: 'Avoid Recall Fees',
          highlightWords: ['Recall'],
          chartType: 'bar',
          transition: 'slide-up',
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_sync_3',
        orderIndex: 2,
        title: 'Call To Action',
        durationSeconds: 8,
        style: 'stickman',
        narrationText: 'Save this guide now.',
        subtitleText: 'Save this guide now.',
        visualDirection: 'CTA',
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
          headline: 'Save For Next Session',
          highlightWords: ['Save'],
          chartType: 'none',
          transition: 'flash',
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
    ],
    audio: {
      narrationVolume: 1,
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

test('Caption & Narration Timeline Synchronization', async (t) => {
  await t.test('1. Phrase splitting preserves exact words, punctuation, and sentence order', () => {
    const transcript = '  Stop rushing your mix.   Lock your arrangement first!  ';
    const phrases = splitTranscriptIntoPhrases(transcript);
    assert.equal(phrases.length, 2);
    assert.equal(phrases[0].text, 'Stop rushing your mix.');
    assert.equal(phrases[1].text, 'Lock your arrangement first!');
    assert.equal(phrases.map((p) => p.text).join(' '), 'Stop rushing your mix. Lock your arrangement first!');
  });

  await t.test('2. WAV acoustic envelope detects leading silence, internal pause, and trailing silence accurately', () => {
    const wav = makeSegmentedSpeechWav({
      totalSeconds: 5.0,
      bursts: [
        { startSec: 0.36, endSec: 1.46, freqHz: 440 },
        { startSec: 1.76, endSec: 3.10, freqHz: 520 },
      ],
    });

    const envelope = analyzeWavSpeechEnvelope(wav);
    assert.ok(envelope, 'Expected non-null WAV envelope');
    assert.equal(envelope.durationSeconds, 5);
    assert.ok(
      envelope.speechStartSeconds >= 0.28 && envelope.speechStartSeconds <= 0.40,
      `Expected speechStartSeconds near 0.36, got ${envelope.speechStartSeconds}`
    );
    assert.ok(
      envelope.speechEndSeconds >= 3.05 && envelope.speechEndSeconds <= 3.25,
      `Expected speechEndSeconds near 3.10, got ${envelope.speechEndSeconds}`
    );
    assert.equal(envelope.pausePointsSeconds.length, 1);
    assert.ok(
      envelope.pausePointsSeconds[0] >= 1.50 && envelope.pausePointsSeconds[0] <= 1.72,
      `Expected pause midpoint near 1.61s, got ${envelope.pausePointsSeconds[0]}`
    );

    const built = buildCaptionSegments({
      transcript: 'Stop rushing your mix. Lock your arrangement first!',
      totalDurationSeconds: envelope.durationSeconds,
      speechStartSeconds: envelope.speechStartSeconds,
      speechEndSeconds: envelope.speechEndSeconds,
      acousticPausePointsSeconds: envelope.pausePointsSeconds,
    });

    assert.equal(built.timingSource, 'wav-acoustic-aligned-approx');
    assert.equal(built.segments.length, 2);
    // Boundary between phrase 1 and phrase 2 snapped to the 1.61s pause valley!
    assert.ok(
      Math.abs(built.segments[0].endSeconds - envelope.pausePointsSeconds[0]) < 0.05,
      `Expected phrase 0 end (${built.segments[0].endSeconds}) snapped near pause (${envelope.pausePointsSeconds[0]})`
    );
    assert.equal(built.segments[1].startSeconds, built.segments[0].endSeconds);
    assert.equal(built.segments[1].endSeconds, built.speechEndSeconds);
  });

  await t.test('3. Exact TTS word timestamps are used verbatim when present', () => {
    const built = buildCaptionSegments({
      transcript: 'Lock arrangement first.',
      totalDurationSeconds: 2.0,
      ttsWordTimings: [
        { word: 'Lock', startSeconds: 0.1, endSeconds: 0.45 },
        { word: 'arrangement', startSeconds: 0.45, endSeconds: 1.15 },
        { word: 'first.', startSeconds: 1.15, endSeconds: 1.65 },
      ],
    });
    assert.equal(built.timingSource, 'tts-word-timestamps');
    assert.equal(built.segments[0].words[1].startSeconds, 0.45);
    assert.equal(built.segments[0].words[1].endSeconds, 1.15);
    assert.equal(built.speechStartSeconds, 0.1);
    assert.equal(built.speechEndSeconds, 1.65);
  });

  await t.test('4. Captions follow audio window (not slow scene duration), freeze after speech ends, and seek deterministically', async () => {
    const project = makeTestProject();
    // 5s WAV where speech occupies 0.36s..3.10s inside an 8s scene!
    const wavScene1 = makeSegmentedSpeechWav({
      totalSeconds: 5.0,
      bursts: [
        { startSec: 0.36, endSec: 1.46, freqHz: 440 },
        { startSec: 1.76, endSec: 3.10, freqHz: 520 },
      ],
    });
    const wavScene23 = makeSegmentedSpeechWav({
      totalSeconds: 2.5,
      bursts: [{ startSec: 0.15, endSec: 2.15, freqHz: 480 }],
    });

    const sentPrompts: string[] = [];
    const mockAi = {
      models: {
        generateContent: async (args: { contents: Array<{ parts: Array<{ text: string }> }> }) => {
          const text = args.contents[0].parts[0].text;
          sentPrompts.push(text);
          const payload = sentPrompts.length === 1 ? wavScene1 : wavScene23;
          return {
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'audio/wav', data: payload.toString('base64') } }],
                },
              },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;

    const attached = await attachAutoAudioToProject(project, {
      mode: 'narration',
      voiceName: 'Puck',
      geminiClientOverride: mockAi,
    });

    assert.equal(sentPrompts.length, 3);
    // TTS received canonical narrationText verbatim & scene.subtitleText now matches narrationText
    assert.equal(sentPrompts[0], 'Stop rushing your mix. Lock your arrangement first!');
    assert.equal(attached.project.scenes[0].narrationText, sentPrompts[0]);
    assert.equal(attached.project.scenes[0].subtitleText, sentPrompts[0]);

    const clip1 = attached.project.audio.sceneNarrationClips![0];
    assert.equal(clip1.spokenText, sentPrompts[0]);
    assert.equal(clip1.captionTimingSource, 'wav-acoustic-aligned-approx');

    // Check pre-speech (< speechStartSeconds)
    const statePre = getActiveCaptionDisplayState({
      scene: attached.project.scenes[0],
      sceneClip: clip1,
      localTimeSeconds: 0.05,
      project: attached.project,
    });
    assert.equal(statePre.isBeforeSpeech, true);
    assert.equal(statePre.activeWordIndexInSegment, -1);

    // Check mid-speech during Burst 2 (~2.2s, long before 8s scene end!)
    const stateMid = getActiveCaptionDisplayState({
      scene: attached.project.scenes[0],
      sceneClip: clip1,
      localTimeSeconds: 2.2,
      project: attached.project,
    });
    assert.equal(stateMid.isBeforeSpeech, false);
    assert.equal(stateMid.isFinished, false);
    assert.equal(stateMid.activeSegmentIndex, 1);

    // Pause / scrub / seek determinism: calling again with 0.9s then 2.2s gives identical result
    getActiveCaptionDisplayState({
      scene: attached.project.scenes[0],
      sceneClip: clip1,
      localTimeSeconds: 0.9,
      project: attached.project,
    });
    const stateMidRepeat = getActiveCaptionDisplayState({
      scene: attached.project.scenes[0],
      sceneClip: clip1,
      localTimeSeconds: 2.2,
      project: attached.project,
    });
    assert.deepEqual(stateMidRepeat, stateMid);

    // Post-speech check: speech ended around ~3.1s; captions MUST stop moving for remaining ~4.9s of the 8s scene
    const stateAfter4s = getActiveCaptionDisplayState({
      scene: attached.project.scenes[0],
      sceneClip: clip1,
      localTimeSeconds: 4.0,
      project: attached.project,
    });
    const stateAfter7_5s = getActiveCaptionDisplayState({
      scene: attached.project.scenes[0],
      sceneClip: clip1,
      localTimeSeconds: 7.5,
      project: attached.project,
    });
    assert.equal(stateAfter4s.isFinished, true);
    assert.deepEqual(stateAfter7_5s, stateAfter4s);

    // Re-running with unchanged text makes 0 TTS calls (preserves quota & existing audio)
    let callsOnRepeat = 0;
    const repeatMockAi = {
      models: {
        generateContent: async () => {
          callsOnRepeat += 1;
          return {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavScene23.toString('base64') } }] } },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;

    const repeatRes = await generateNarrationForProjectScenes({
      project: attached.project,
      voiceName: 'Puck',
      geminiClientOverride: repeatMockAi,
    });
    assert.equal(callsOnRepeat, 0);
    assert.equal(repeatRes.clips.length, 3);

    // Editing ONLY Scene 2 narrationText triggers stale detection & regenerates ONLY Scene 2
    const editedProject: VideoProject = {
      ...attached.project,
      scenes: attached.project.scenes.map((s) =>
        s.id === 'sc_sync_2'
          ? { ...s, narrationText: 'Updated line saves real budget.', subtitleText: 'Updated line saves real budget.' }
          : s
      ),
    };
    assert.equal(isClipTranscriptSynced(editedProject.scenes[0], editedProject.audio.sceneNarrationClips![0]), true);
    assert.equal(isClipTranscriptSynced(editedProject.scenes[1], editedProject.audio.sceneNarrationClips![1]), false);

    const editedCalls: string[] = [];
    const partialMockAi = {
      models: {
        generateContent: async (args: { contents: Array<{ parts: Array<{ text: string }> }> }) => {
          editedCalls.push(args.contents[0].parts[0].text);
          return {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavScene23.toString('base64') } }] } },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;

    const partialRes = await generateNarrationForProjectScenes({
      project: editedProject,
      voiceName: 'Puck',
      geminiClientOverride: partialMockAi,
    });
    assert.equal(editedCalls.length, 1);
    assert.equal(editedCalls[0], 'Updated line saves real budget.');
    assert.equal(partialRes.clips.length, 3);
    assert.equal(partialRes.clips[0].dataUrl, attached.project.audio.sceneNarrationClips![0].dataUrl);
    assert.equal(partialRes.clips[2].dataUrl, attached.project.audio.sceneNarrationClips![2].dataUrl);
    assert.equal(partialRes.clips[1].spokenText, 'Updated line saves real budget.');
  });

  await t.test('5. Canonical scene transcript is enforced by server route helpers', () => {
    const sc = {
      narrationText: '  First sentence.   Second sentence. ',
      subtitleText: 'Legacy mismatched caption',
    };
    assert.equal(getCanonicalSceneTranscript(sc), 'First sentence. Second sentence.');
  });
});
