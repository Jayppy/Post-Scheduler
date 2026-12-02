import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { GoogleGenAI } from '@google/genai';
import express, { type Express } from 'express';

process.env.TOKEN_ENCRYPTION_KEY = 'test-encryption-key-for-video-export-audio';

import type { VideoProject } from '../src/types/videoStudio';
import { projectHasActiveAudio } from '../src/components/videoStudio/videoRenderer';
import {
  attachAutoAudioToProject,
  generateNarrationForProjectScenes,
  generateSceneSfxCues,
  getVideoAudioCapabilities,
  normalizeRawPcmOrWavBuffer,
  parseWavDurationSeconds,
  realignAudioTimelineToScenes,
} from '../server/videoAudio';
import { buildDeterministicFallbackProject, registerVideoStudio } from '../server/videoStudio';
import {
  FfmpegUnavailableError,
  getFfmpegDiagnostics,
  probeAndValidateMp4,
  registerVideoTranscoder,
  resolveMediaBinary,
  transcodeAudioBufferToMp3,
  transcodeBufferToSocialMp4,
  transcodeFileToSocialMp4,
} from '../server/videoTranscoder';

const execFileAsync = promisify(execFile);

function makeSampleWavBuffer(durationSec: number, sampleRate = 24000, freqHz = 440): Buffer {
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
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12000);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

function b64Url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

const rsaKeys = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_KID = 'test-firebase-video-audio-kid';

function mintFirebaseToken(uid: string): string {
  const header = b64Url(JSON.stringify({ alg: 'RS256', kid: TEST_KID, typ: 'JWT' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = b64Url(
    JSON.stringify({
      aud: 'smooth-triumph-59brs',
      iss: 'https://securetoken.google.com/smooth-triumph-59brs',
      sub: uid,
      exp: nowSec + 3600,
      iat: nowSec - 10,
      email: 'producer@74-studio.com',
      email_verified: true,
    })
  );
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  signer.end();
  return `${header}.${payload}.${b64Url(signer.sign(rsaKeys.privateKey))}`;
}

function makeSampleProject(): VideoProject {
  const now = new Date().toISOString();
  return {
    id: `vid_${crypto.randomBytes(4).toString('hex')}`,
    workspaceId: 'ws-behind-the-release',
    title: 'Mixing Vocals Last Saves Budget',
    topic: 'Why mixing vocals before arrangement wastes studio budget',
    audience: 'Independent artists',
    destination: 'both',
    primaryStyle: 'hybrid',
    targetDurationSeconds: 60,
    workflowStage: 'assets',
    approvedForRender: false,
    status: 'script-ready',
    script: {
      id: `scr_${crypto.randomBytes(4).toString('hex')}`,
      hook: 'Stop paying to mix rough arrangements twice.',
      bodySummary: 'Lock arrangement before stems hit the mix bus.',
      closingCta: 'Save this studio checklist.',
      fullNarration: 'Stop paying to mix rough arrangements twice. Lock arrangement first. Save this checklist.',
      estimatedDurationSeconds: 20,
      targetDurationSeconds: 60,
      educationalTakeaway: 'Finalize arrangement before vocal mix.',
      suggestedCaption: 'Studio tip',
      hashtags: ['#74studio'],
      providerId: 'gemini',
      model: 'gemini-3-flash-preview',
      wasFallback: false,
    },
    scenes: [
      {
        id: 'sc_1',
        orderIndex: 0,
        title: 'The Trap',
        durationSeconds: 6,
        style: 'hybrid',
        narrationText: 'Stop paying to mix rough arrangements twice.',
        subtitleText: 'Stop paying to mix rough arrangements twice.',
        visualDirection: 'Presenter points at daw',
        stickman: {
          enabled: true,
          action: 'pointing',
          bodyColor: '#f4f4f5',
          outlineColor: '#18181b',
          headShape: 'circle',
          headScale: 1,
          limbThickness: 8,
          expression: 'surprised',
          accessories: ['headphones'],
          positionX: 28,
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
          props: ['condenser-mic', 'laptop-daw'],
        },
        motion: {
          headline: 'Stop Mixing Rough Demos',
          highlightWords: ['Rough', 'Demos'],
          chartType: 'none',
          transition: 'zoom-punch',
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_2',
        orderIndex: 1,
        title: 'Cost Impact',
        durationSeconds: 7,
        style: 'motion-graphics',
        narrationText: 'Every post-mix arrangement edit forces expensive stem recalls.',
        subtitleText: 'Every post-mix arrangement edit forces expensive stem recalls.',
        visualDirection: 'Bar chart rises',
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
          headline: 'Stem Recalls Burn Budget',
          highlightWords: ['Burn', 'Budget'],
          chartType: 'bar',
          transition: 'slide-up',
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_3',
        orderIndex: 2,
        title: 'Action Step',
        durationSeconds: 7,
        style: 'stickman',
        narrationText: 'Lock your arrangement first and finish with confidence.',
        subtitleText: 'Lock your arrangement first and finish with confidence.',
        visualDirection: 'Celebrating',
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
          headline: 'Lock Arrangement First',
          highlightWords: ['Arrangement', 'First'],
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
      fontSize: 44,
      showProgressBar: true,
      showBrandWatermark: true,
    },
    renders: [],
    createdAt: now,
    updatedAt: now,
  };
}

async function startMinimalServer(): Promise<{ app: Express; baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  registerVideoStudio(app);
  registerVideoTranscoder(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
  return {
    app,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Issue 1 & Issue 2: FFmpeg Binary Resolution, H.264/AAC/+faststart Transcode, and Automatic Audio Workflow', async (t) => {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), '74studio-va-test-'));
  const originalFetch = globalThis.fetch;
  const prevFfmpegPath = process.env.FFMPEG_PATH;
  const prevFfprobePath = process.env.FFPROBE_PATH;
  const prevDisableFallback = process.env.FFMPEG_DISABLE_FALLBACK;
  const prevGeminiKey = process.env.GEMINI_API_KEY;

  const srv = await startMinimalServer();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr === 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com') {
      return new Response(JSON.stringify({ [TEST_KID]: rsaKeys.publicKey }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
      });
    }
    return originalFetch(input as any, init);
  }) as typeof fetch;

  t.after(async () => {
    globalThis.fetch = originalFetch;
    await srv.close();
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    if (prevFfmpegPath === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = prevFfmpegPath;
    if (prevFfprobePath === undefined) delete process.env.FFPROBE_PATH;
    else process.env.FFPROBE_PATH = prevFfprobePath;
    if (prevDisableFallback === undefined) delete process.env.FFMPEG_DISABLE_FALLBACK;
    else process.env.FFMPEG_DISABLE_FALLBACK = prevDisableFallback;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
  });

  await t.test('1. FFmpeg & FFprobe resolution checks env, system, PATH, and bundled static fallback cleanly', async () => {
    delete process.env.FFMPEG_PATH;
    delete process.env.FFPROBE_PATH;
    delete process.env.FFMPEG_DISABLE_FALLBACK;

    const diagDefault = await getFfmpegDiagnostics();
    assert.equal(diagDefault.ready, true);
    assert.equal(diagDefault.ffmpegAvailable, true);
    assert.equal(diagDefault.ffprobeAvailable, true);
    assert.ok(diagDefault.ffmpegVersion?.toLowerCase().includes('ffmpeg version'));
    assert.ok(diagDefault.ffprobeVersion?.toLowerCase().includes('ffprobe version'));

    // Explicitly verify bundled @ffmpeg-installer/ffmpeg + @ffprobe-installer/ffprobe override via env
    const bundledFfmpeg = path.resolve(process.cwd(), 'node_modules/@ffmpeg-installer/linux-x64/ffmpeg');
    const bundledFfprobe = path.resolve(process.cwd(), 'node_modules/@ffprobe-installer/linux-x64/ffprobe');
    assert.equal(fs.existsSync(bundledFfmpeg), true);
    assert.equal(fs.existsSync(bundledFfprobe), true);

    process.env.FFMPEG_PATH = bundledFfmpeg;
    process.env.FFPROBE_PATH = bundledFfprobe;
    const resolvedEnv = resolveMediaBinary('ffmpeg');
    assert.equal(resolvedEnv.source, 'env');
    assert.equal(resolvedEnv.path, bundledFfmpeg);

    const diagBundled = await getFfmpegDiagnostics();
    assert.equal(diagBundled.ready, true);
    assert.equal(diagBundled.ffmpegSource, 'env');
    assert.equal(diagBundled.ffprobeSource, 'env');
  });

  await t.test('2. Missing FFmpeg produces explicit FfmpegUnavailableError & HTTP 503 FFMPEG_UNAVAILABLE diagnostic', async () => {
    process.env.FFMPEG_PATH = '/nonexistent/missing-ffmpeg';
    process.env.FFPROBE_PATH = '/nonexistent/missing-ffprobe';
    process.env.FFMPEG_DISABLE_FALLBACK = 'true';

    const diagMissing = await getFfmpegDiagnostics();
    assert.equal(diagMissing.ready, false);
    assert.equal(diagMissing.ffmpegAvailable, false);
    assert.equal(diagMissing.ffprobeAvailable, false);
    assert.match(diagMissing.diagnostic || '', /FFmpeg binary missing/i);

    await assert.rejects(
      async () => {
        await transcodeBufferToSocialMp4({
          inputBuffer: Buffer.from('dummy-video-bytes'),
          width: 540,
          height: 960,
          fps: 30,
          maxDurationSeconds: 2,
        });
      },
      (err: unknown) => err instanceof FfmpegUnavailableError && err.statusCode === 503 && err.code === 'FFMPEG_UNAVAILABLE'
    );

    const token = mintFirebaseToken('firebase-uid-video-test');
    const res = await originalFetch(`${srv.baseUrl}/api/video/transcode-mp4?width=540&height=960&fps=30`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'video/webm',
      },
      body: new Uint8Array(Buffer.alloc(256, 1)),
    });
    assert.equal(res.status, 503);
    const json = (await res.json()) as { error: string; code: string };
    assert.equal(json.code, 'FFMPEG_UNAVAILABLE');
    assert.match(json.error, /Social-compatible MP4 encoding unavailable/i);

    // Restore valid binary resolution
    delete process.env.FFMPEG_PATH;
    delete process.env.FFPROBE_PATH;
    delete process.env.FFMPEG_DISABLE_FALLBACK;
  });

  await t.test('3. Real H.264 + AAC +faststart transcode works with BOTH system FFmpeg and bundled static FFmpeg', async () => {
    const sampleWebmPath = path.join(fixtureDir, 'input-with-audio.webm');
    await execFileAsync('/usr/bin/ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=540x960:rate=30:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=523.25:sample_rate=48000:duration=1.2',
      '-c:v', 'libvpx', '-b:v', '300k',
      '-c:a', 'libvorbis',
      sampleWebmPath,
    ]);

    const targets: Array<{ label: string; ffmpeg: string; ffprobe: string }> = [
      {
        label: 'system',
        ffmpeg: '/usr/bin/ffmpeg',
        ffprobe: '/usr/bin/ffprobe',
      },
      {
        label: 'bundled',
        ffmpeg: path.resolve(process.cwd(), 'node_modules/@ffmpeg-installer/linux-x64/ffmpeg'),
        ffprobe: path.resolve(process.cwd(), 'node_modules/@ffprobe-installer/linux-x64/ffprobe'),
      },
    ];

    for (const target of targets) {
      process.env.FFMPEG_PATH = target.ffmpeg;
      process.env.FFPROBE_PATH = target.ffprobe;
      const outMp4 = path.join(fixtureDir, `out-${target.label}.mp4`);
      const res = await transcodeFileToSocialMp4({
        inputPath: sampleWebmPath,
        outputPath: outMp4,
        width: 540,
        height: 960,
        fps: 30,
        maxDurationSeconds: 2,
      });
      assert.equal(res.inspection.valid, true, `${target.label} inspection invalid: ${res.inspection.reason}`);
      assert.equal(res.inspection.videoCodec, 'h264');
      assert.equal(res.inspection.audioCodec, 'aac');
      assert.equal(res.inspection.pixelFormat, 'yuv420p');
      assert.equal(res.inspection.sampleRate, 44100);
      assert.equal(res.inspection.channels, 2);
      assert.equal(res.inspection.hasFtyp, true);
      assert.equal(res.inspection.hasMoovBeforeMdat, true);
      assert.equal(res.inspection.faststart, true);
    }

    delete process.env.FFMPEG_PATH;
    delete process.env.FFPROBE_PATH;
  });

  await t.test('4. Automatic audio workflow: SFX cues synthesize + compress cleanly, TTS attaches synced narration, and missing key never fabricates silent audio', async () => {
    delete process.env.GEMINI_API_KEY;

    // Capabilities reflect free-tier boundaries accurately
    const capsNoKey = getVideoAudioCapabilities();
    assert.equal(capsNoKey.narration.available, false);
    assert.equal(capsNoKey.bgm.available, false);
    assert.equal(capsNoKey.bgm.requiresPaidBilling, true);
    assert.equal(capsNoKey.sfx.available, true);

    const project = makeSampleProject();

    // Missing GEMINI_API_KEY returns honest unavailable status without placeholder narration clips
    const noKeyNarration = await generateNarrationForProjectScenes({ project });
    assert.equal(noKeyNarration.status, 'unavailable');
    assert.equal(noKeyNarration.clips.length, 0);
    assert.match(noKeyNarration.statusNote, /GEMINI_API_KEY is not configured/i);

    // Local DSP SFX cues generate real audio templates mapped by scene
    const sfxResult = await generateSceneSfxCues(project.scenes);
    assert.equal(sfxResult.sceneSfxCues.length, 3);
    assert.equal(sfxResult.sceneSfxCues[0].cueKey, 'zoom-punch');
    assert.equal(sfxResult.sceneSfxCues[1].cueKey, 'chart-pop');
    assert.equal(sfxResult.sceneSfxCues[2].cueKey, 'flash');
    assert.equal(sfxResult.sceneSfxCues[0].startSeconds, 0);
    assert.equal(sfxResult.sceneSfxCues[1].startSeconds, 6);
    assert.equal(sfxResult.sceneSfxCues[2].startSeconds, 13);
    for (const cue of sfxResult.sceneSfxCues) {
      const dataUrl = sfxResult.sfxTemplates[cue.cueKey];
      assert.ok(dataUrl?.startsWith('data:audio/mpeg;base64,') || dataUrl?.startsWith('data:audio/wav;base64,'));
    }

    // Mock Gemini TTS returning valid 24kHz PCM WAV (including one clip longer than planned scene duration to verify auto-extension)
    const wavShort = makeSampleWavBuffer(2.4, 24000, 440);
    const wavLong = makeSampleWavBuffer(8.2, 24000, 520);
    assert.equal(parseWavDurationSeconds(wavLong), 8.2);

    let ttsCalls = 0;
    const mockAi = {
      models: {
        generateContent: async () => {
          ttsCalls += 1;
          const payload = ttsCalls === 1 ? wavLong : wavShort;
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: 'audio/wav',
                        data: payload.toString('base64'),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;

    const attached = await attachAutoAudioToProject(project, {
      mode: 'all',
      voiceName: 'Zephyr',
      geminiClientOverride: mockAi,
    });

    assert.equal(attached.audioReport.narrationStatus, 'ready');
    assert.equal(attached.audioReport.sfxStatus, 'ready');
    assert.equal(attached.audioReport.bgmStatus, 'unavailable');
    assert.equal(attached.project.audio.narrationVoice, 'Zephyr');
    assert.equal(attached.project.audio.narrationSource, 'auto-gemini-tts');
    assert.equal(attached.project.audio.sceneNarrationClips?.length, 3);
    assert.equal(attached.project.audio.sceneSfxCues?.length, 3);

    // Scene 1 was extended from 6s to >= 8.5s to fit the 8.2s spoken audio without clipping!
    const scene1Updated = attached.project.scenes[0];
    assert.ok(scene1Updated.durationSeconds >= 8.5, `Expected scene 1 duration >= 8.5, got ${scene1Updated.durationSeconds}`);
    assert.equal(attached.project.audio.sceneNarrationClips![1].startSeconds, scene1Updated.durationSeconds);
    assert.equal(attached.project.audio.sceneSfxCues![1].startSeconds, scene1Updated.durationSeconds);

    // Every generated clip should be compressed to valid non-empty MP3/WAV
    for (const clip of attached.project.audio.sceneNarrationClips!) {
      assert.ok(clip.dataUrl.startsWith('data:audio/mpeg;base64,'));
      assert.ok(clip.audioDurationSeconds > 1);
    }

    // Reordering scenes keeps narration & SFX offsets synchronized (and short scene 3 was tightened to remove silent tail)
    const reorderedScenes = [
      { ...attached.project.scenes[2], orderIndex: 0 },
      { ...attached.project.scenes[0], orderIndex: 1 },
      { ...attached.project.scenes[1], orderIndex: 2 },
    ];
    assert.ok(reorderedScenes[0].durationSeconds <= 3.5, `Expected short scene 3 to be tightened from 7s to <= 3.5s, got ${reorderedScenes[0].durationSeconds}`);
    const realigned = realignAudioTimelineToScenes(reorderedScenes, attached.project.audio);
    assert.equal(realigned.sceneNarrationClips![0].sceneId, 'sc_3');
    assert.equal(realigned.sceneNarrationClips![0].startSeconds, 0);
    assert.equal(realigned.sceneNarrationClips![1].sceneId, 'sc_1');
    assert.equal(realigned.sceneNarrationClips![1].startSeconds, reorderedScenes[0].durationSeconds);

    // Client render helper detects active audio tracks vs muted state
    assert.equal(projectHasActiveAudio(attached.project), true);
    const mutedProject: VideoProject = {
      ...attached.project,
      audio: {
        ...attached.project.audio,
        narrationMuted: true,
        bgmMuted: true,
        sfxMuted: true,
      },
    };
    assert.equal(projectHasActiveAudio(mutedProject), false);

    // Verify transcodeAudioBufferToMp3 compresses WAV cleanly
    const mp3Check = await transcodeAudioBufferToMp3({ inputBuffer: wavShort, inputExtension: 'wav' });
    assert.equal(mp3Check.ok, true);
    if (mp3Check.ok) {
      assert.ok(mp3Check.mp3Buffer.length < wavShort.length);
      assert.ok((mp3Check.durationSeconds || 0) >= 2.0);
    }

    // Verify HTTP audio capabilities endpoint
    const token = mintFirebaseToken('firebase-uid-audio-caps');
    const capsRes = await originalFetch(`${srv.baseUrl}/api/video-studio/audio-capabilities`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(capsRes.status, 200);
    const capsJson = (await capsRes.json()) as { capabilities: { sfx: { available: boolean }; bgm: { requiresPaidBilling: boolean } } };
    assert.equal(capsJson.capabilities.sfx.available, true);
    assert.equal(capsJson.capabilities.bgm.requiresPaidBilling, true);
  });

  await t.test('5. Headerless Gemini L16 raw PCM gets valid RIFF/WAVE header, click-free edges, and clean 128k MP3 compression', async () => {
    const sampleRate = 24000;
    const durationSec = 1.5;
    const numSamples = Math.round(sampleRate * durationSec);
    // Raw 16-bit PCM without any RIFF header (what audio/L16;codec=pcm;rate=24000 returns)
    const rawPcm = Buffer.alloc(numSamples * 2);
    for (let i = 0; i < numSamples; i += 1) {
      const sample = Math.round(Math.sin((2 * Math.PI * 330 * i) / sampleRate) * 14000);
      rawPcm.writeInt16LE(sample, i * 2);
    }

    const normalized = normalizeRawPcmOrWavBuffer(rawPcm, 'audio/L16;codec=pcm;rate=24000');
    assert.equal(normalized.isWav, true);
    assert.equal(normalized.wavBuffer.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(normalized.wavBuffer.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(parseWavDurationSeconds(normalized.wavBuffer), 1.5);
    // Edge fade-in/out zeroes boundary sample to eliminate click/pop
    assert.equal(normalized.wavBuffer.readInt16LE(44), 0);

    const mp3Res = await transcodeAudioBufferToMp3({
      inputBuffer: normalized.wavBuffer,
      inputExtension: 'wav',
      bitrate: '128k',
    });
    assert.equal(mp3Res.ok, true);
    if (mp3Res.ok) {
      assert.ok((mp3Res.durationSeconds || 0) >= 1.4);
      assert.ok(mp3Res.mp3Buffer.length > 5000);
    }
  });

  await t.test('6. /api/video/stage-audio + /api/video/transcode-mp4 muxes silent WebM + stereo WAV into H.264/AAC MP4', async () => {
    const silentWebmPath = path.join(fixtureDir, 'silent-video.webm');
    await execFileAsync('/usr/bin/ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=540x960:rate=30:duration=2',
      '-an',
      '-c:v', 'libvpx', '-b:v', '250k',
      silentWebmPath,
    ]);
    const rawWebm = await fs.promises.readFile(silentWebmPath);
    const wavMix = makeSampleWavBuffer(2.0, 44100, 440);
    const token = mintFirebaseToken('firebase-uid-stage-mux');

    const stageRes = await originalFetch(`${srv.baseUrl}/api/video/stage-audio`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'audio/wav',
      },
      body: new Uint8Array(wavMix),
    });
    assert.equal(stageRes.status, 200);
    const stageJson = (await stageRes.json()) as { audioToken: string; bytes: number };
    assert.ok(stageJson.audioToken.startsWith('aud_'));
    assert.equal(stageJson.bytes, wavMix.length);

    const transcodeRes = await originalFetch(
      `${srv.baseUrl}/api/video/transcode-mp4?width=540&height=960&fps=30&duration=2&audioToken=${encodeURIComponent(stageJson.audioToken)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'video/webm',
        },
        body: new Uint8Array(rawWebm),
      }
    );
    assert.equal(transcodeRes.status, 200);
    assert.equal(transcodeRes.headers.get('x-video-codec'), 'h264');
    assert.equal(transcodeRes.headers.get('x-audio-codec'), 'aac');
    assert.equal(transcodeRes.headers.get('x-faststart-verified'), 'true');

    const mp4Path = path.join(fixtureDir, 'muxed-staged.mp4');
    const mp4Buf = Buffer.from(await transcodeRes.arrayBuffer());
    await fs.promises.writeFile(mp4Path, mp4Buf);
    const probe = await probeAndValidateMp4(mp4Path, { width: 540, height: 960, fps: 30 });
    assert.equal(probe.valid, true, probe.reason);
    assert.equal(probe.sampleRate, 44100);
    assert.equal(probe.channels, 2);
  });

  await t.test('7. Generated deterministic video project has instant cuts, full narration lines, and zero blank scenes', () => {
    const project = buildDeterministicFallbackProject({
      topic: 'How Independent Artists Structure a Release',
      audience: 'Independent artists',
      style: 'hybrid',
      targetDurationSeconds: 72,
      destination: 'both',
    });

    assert.ok(project.scenes.length >= 8);
    for (const scene of project.scenes) {
      assert.equal(scene.motion.transition, 'cut');
      const wordCount = scene.narrationText.trim().split(/\s+/).filter(Boolean).length;
      assert.ok(wordCount >= 18, `Scene "${scene.title}" narration too short (${wordCount} words)`);
      const hasVisual =
        scene.stickman.enabled ||
        scene.cartoon.enabled ||
        scene.motion.chartType !== 'none';
      assert.equal(hasVisual, true, `Scene "${scene.title}" must never be visually blank`);
    }
  });
});
