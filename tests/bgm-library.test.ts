import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';

import {
  BGM_CATEGORIES,
  BGM_LIBRARY_TRACKS,
  filterBgmTracks,
  getBgmTrackById,
} from '../src/data/bgmLibrary';
import type { BgmCategoryId, VideoProject } from '../src/types/videoStudio';
import {
  DEFAULT_BGM_DUCKING_VOLUME,
  DEFAULT_BGM_FADE_IN_SECONDS,
  DEFAULT_BGM_FADE_OUT_SECONDS,
  DEFAULT_BGM_VOLUME,
  DEFAULT_NARRATION_VOLUME,
  buildBgmGainAutomationPoints,
  computeBgmGainAtTime,
  computeBgmPlan,
  createDefaultAudioConfig,
  extractNarrationSpeechIntervals,
  mergeSpeechIntervals,
  validateAudioBinarySignature,
  validateCustomAudioUpload,
} from '../src/utils/bgmMixer';
import {
  attachAutoAudioToProject,
  getVideoAudioCapabilities,
} from '../server/videoAudio';
import { ensureExternalBgmCached } from '../server/bgmStream';
import { registerVideoStudio } from '../server/videoStudio';
import {
  probeAndValidateMp4,
  transcodeFileToSocialMp4,
} from '../server/videoTranscoder';

const execFileAsync = promisify(execFile);

const REQUIRED_CATEGORY_IDS: BgmCategoryId[] = [
  'cinematic',
  'documentary',
  'emotional',
  'inspirational',
  'ambient',
  'electronic',
  'lofi-hiphop',
  'acoustic-uplifting',
  'dramatic-suspense',
  'corporate-modern',
];

function b64Url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

const rsaKeys = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_BGM_KID = 'test-firebase-bgm-kid';

function createTempFirebaseToken(uid: string): string {
  const header = b64Url(JSON.stringify({ alg: 'RS256', kid: TEST_BGM_KID, typ: 'JWT' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = b64Url(
    JSON.stringify({
      aud: 'smooth-triumph-59brs',
      iss: 'https://securetoken.google.com/smooth-triumph-59brs',
      sub: uid,
      exp: nowSec + 3600,
      iat: nowSec - 10,
      email: `${uid}@example.com`,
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
    id: `proj_bgm_${crypto.randomUUID().slice(0, 8)}`,
    workspaceId: 'ws-behind-the-release',
    title: 'Royalty Flows Explained',
    topic: 'How streaming royalties move from DSPs to independent artists',
    audience: 'Independent Recording Artists',
    destination: 'instagram-reels',
    primaryStyle: 'hybrid',
    targetDurationSeconds: 20,
    workflowStage: 'assets',
    approvedForRender: false,
    status: 'script-ready',
    script: {
      id: 'scr_1',
      hook: 'Where does your streaming payout actually go?',
      bodySummary: 'Follow the split between distributor, PRO, and master holder.',
      closingCta: 'Audit your catalog metadata before release.',
      fullNarration: 'Where does your streaming payout actually go? Follow the split cleanly.',
      estimatedDurationSeconds: 18,
      targetDurationSeconds: 20,
      educationalTakeaway: 'Clean splits prevent frozen payouts.',
      suggestedCaption: 'How streaming splits work.',
      hashtags: ['#musicbusiness'],
    },
    scenes: [
      {
        id: 'sc_1',
        orderIndex: 0,
        title: 'Hook',
        durationSeconds: 6,
        style: 'hybrid',
        narrationText: 'Where does your streaming payout actually go?',
        subtitleText: 'Where does your streaming payout actually go?',
        visualDirection: 'Bold hook card',
        stickman: {
          enabled: true,
          action: 'pointing',
          bodyColor: '#ffffff',
          outlineColor: '#18181b',
          headShape: 'circle',
          headScale: 1,
          limbThickness: 8,
          expression: 'focused',
          accessories: ['headphones'],
          positionX: 30,
          positionY: 60,
          scale: 1,
        },
        cartoon: {
          enabled: true,
          backgroundPreset: 'recording-studio',
          characterId: 'artist',
          characterColor: '#f59e0b',
          accentColor: '#38bdf8',
          props: ['studio-monitors'],
        },
        motion: {
          headline: 'Where Payouts Go',
          highlightWords: ['Payouts'],
          chartType: 'none',
          transition: 'cut',
          accentColor: '#f59e0b',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_2',
        orderIndex: 1,
        title: 'Breakdown',
        durationSeconds: 7,
        style: 'motion-graphics',
        narrationText: 'Distributors settle master share while PROs collect performance royalties.',
        subtitleText: 'Distributors settle master share while PROs collect performance royalties.',
        visualDirection: 'Chart split',
        stickman: {
          enabled: false,
          action: 'idle',
          bodyColor: '#ffffff',
          outlineColor: '#18181b',
          headShape: 'circle',
          headScale: 1,
          limbThickness: 8,
          expression: 'neutral',
          accessories: [],
          positionX: 50,
          positionY: 60,
          scale: 1,
        },
        cartoon: {
          enabled: false,
          backgroundPreset: 'minimal-dark',
          characterId: 'none',
          characterColor: '#f59e0b',
          accentColor: '#38bdf8',
          props: [],
        },
        motion: {
          headline: 'Master vs Publishing',
          highlightWords: ['Master', 'Publishing'],
          chartType: 'bar',
          transition: 'crossfade',
          transitionDurationSeconds: 0.7,
          accentColor: '#38bdf8',
          backgroundColor: '#09090b',
        },
      },
      {
        id: 'sc_3',
        orderIndex: 2,
        title: 'Closing',
        durationSeconds: 5,
        style: 'hybrid',
        narrationText: 'Audit your catalog metadata before release.',
        subtitleText: 'Audit your catalog metadata before release.',
        visualDirection: 'CTA card',
        stickman: {
          enabled: true,
          action: 'thumbs-up',
          bodyColor: '#ffffff',
          outlineColor: '#18181b',
          headShape: 'circle',
          headScale: 1,
          limbThickness: 8,
          expression: 'happy',
          accessories: [],
          positionX: 50,
          positionY: 60,
          scale: 1,
        },
        cartoon: {
          enabled: true,
          backgroundPreset: 'desk-setup',
          characterId: 'producer',
          characterColor: '#f59e0b',
          accentColor: '#10b981',
          props: ['laptop-daw'],
        },
        motion: {
          headline: 'Audit Metadata First',
          highlightWords: ['Audit'],
          chartType: 'none',
          transition: 'dissolve',
          transitionDurationSeconds: 0.7,
          accentColor: '#10b981',
          backgroundColor: '#09090b',
        },
      },
    ],
    audio: createDefaultAudioConfig(),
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

test('Preloaded Background Music Library', async (t) => {
  await t.test('1. All 10 categories exist, each has >= 3 unique verified CC0 external MP3 tracks, and zero static MP3s remain in public/', async () => {
    assert.equal(BGM_CATEGORIES.length, 10);
    assert.deepEqual(
      BGM_CATEGORIES.map((c) => c.id),
      REQUIRED_CATEGORY_IDS
    );

    // Ensure no bundled static audio files bloat the production build
    const staticAudioDir = path.join(process.cwd(), 'public', 'audio');
    assert.equal(fs.existsSync(staticAudioDir), false, 'public/audio must not exist in production bundle');

    const perCategoryCount = new Map<BgmCategoryId, number>();
    for (const id of REQUIRED_CATEGORY_IDS) perCategoryCount.set(id, 0);

    const uniquePlaybackUrls = new Set<string>();
    const uniqueRemoteUrls = new Set<string>();
    for (const track of BGM_LIBRARY_TRACKS) {
      perCategoryCount.set(track.category, (perCategoryCount.get(track.category) || 0) + 1);
      uniquePlaybackUrls.add(track.audioUrl);
      uniqueRemoteUrls.add(track.remoteAudioUrl);

      // Licensing provenance validation
      assert.equal(track.verified, true);
      assert.equal(track.license.licenseShort, 'CC0 1.0');
      assert.match(track.license.licenseUrl, /creativecommons\.org\/publicdomain\/zero\/1\.0/i);
      assert.equal(track.license.source, 'OpenGameArt.org');
      assert.match(track.license.sourceUrl, /^https:\/\/opengameart\.org\/content\//);
      assert.equal(track.license.attributionRequired, false);
      assert.match(track.license.permissionScope, /commercial/i);
      assert.match(track.license.permissionScope, /application/i);

      // External URL & playback stream validation
      assert.match(track.audioUrl, /^(\/api\/video-studio\/bgm-stream\/|https?:\/\/)/);
      assert.match(track.remoteAudioUrl, /^https:\/\/.*\.mp3(\?.*)?$/i);
      assert.ok(track.fileSizeBytes > 10_000, `Unexpected tiny remote audio file size for ${track.id}`);
      assert.ok(track.durationSeconds >= 10, `Unexpected short duration for ${track.id}`);
    }

    assert.equal(uniquePlaybackUrls.size, BGM_LIBRARY_TRACKS.length);
    assert.equal(uniqueRemoteUrls.size, BGM_LIBRARY_TRACKS.length);
    for (const catId of REQUIRED_CATEGORY_IDS) {
      const count = perCategoryCount.get(catId) || 0;
      assert.ok(count >= 3, `Category ${catId} expected >= 3 tracks, got ${count}`);
    }

    // Fetch a representative external CC0 track at runtime & probe with ffprobe to confirm valid MP3 stream
    const sample = BGM_LIBRARY_TRACKS[0];
    const cachedSamplePath = await ensureExternalBgmCached(sample);
    assert.equal(fs.existsSync(cachedSamplePath), true);
    const ffprobeBin = process.env.FFPROBE_PATH || '/usr/bin/ffprobe';
    if (fs.existsSync(ffprobeBin)) {
      const { stdout } = await execFileAsync(ffprobeBin, [
        '-v',
        'error',
        '-show_entries',
        'format=duration:stream=codec_name,sample_rate,channels',
        '-of',
        'json',
        cachedSamplePath,
      ]);
      const parsed = JSON.parse(stdout) as {
        format: { duration: string };
        streams: Array<{ codec_name: string; sample_rate: string; channels: number }>;
      };
      assert.equal(parsed.streams[0].codec_name, 'mp3');
      assert.ok(Number(parsed.streams[0].sample_rate) >= 22050);
      assert.ok(parsed.streams[0].channels >= 1);
      assert.ok(Number(parsed.format.duration) >= 10);
    }
  });

  await t.test('2. Category tabs, search query, favorites, and recent filters work cleanly', () => {
    const lofi = filterBgmTracks({ category: 'lofi-hiphop' });
    assert.ok(lofi.length >= 3);
    assert.ok(lofi.every((t) => t.category === 'lofi-hiphop'));

    const pianoSearch = filterBgmTracks({ category: 'all', query: 'piano' });
    assert.ok(pianoSearch.length >= 4);
    assert.ok(
      pianoSearch.every(
        (t) =>
          t.title.toLowerCase().includes('piano') ||
          t.moodTags.some((tag) => tag.toLowerCase().includes('piano'))
      )
    );

    const favIds = [BGM_LIBRARY_TRACKS[2].id, BGM_LIBRARY_TRACKS[10].id];
    const favList = filterBgmTracks({ category: 'favorites', favoriteIds: favIds });
    assert.equal(favList.length, 2);
    assert.deepEqual(
      favList.map((t) => t.id).sort(),
      [...favIds].sort()
    );

    const recentIds = [BGM_LIBRARY_TRACKS[9].id, BGM_LIBRARY_TRACKS[1].id];
    const recentList = filterBgmTracks({ category: 'recent', recentIds });
    assert.deepEqual(
      recentList.map((t) => t.id),
      recentIds
    );
  });

  await t.test('3. Selecting a library track binds cleanly with defaults & zero AI calls; auto-audio preserves built-in track', async () => {
    const defaults = createDefaultAudioConfig();
    assert.equal(defaults.bgmVolume, DEFAULT_BGM_VOLUME);
    assert.equal(defaults.narrationVolume, DEFAULT_NARRATION_VOLUME);
    assert.equal(defaults.bgmDuckingVolume, DEFAULT_BGM_DUCKING_VOLUME);
    assert.equal(defaults.fadeInSeconds, DEFAULT_BGM_FADE_IN_SECONDS);
    assert.equal(defaults.fadeOutSeconds, DEFAULT_BGM_FADE_OUT_SECONDS);
    assert.equal(defaults.bgmLoop, true);

    const chosen = getBgmTrackById('bgm_cinematic_after_the_storm');
    assert.ok(chosen);

    const project = makeSampleProject();
    project.audio = {
      ...project.audio,
      bgmTrackId: chosen.id,
      bgmCategory: chosen.category,
      bgmCreator: chosen.creator,
      bgmName: chosen.title,
      bgmDataUrl: chosen.audioUrl,
      bgmDurationSeconds: chosen.durationSeconds,
      bgmLicense: chosen.license,
      bgmSource: 'built-in-library',
      bgmStatus: 'ready',
      bgmStatusNote: `${chosen.title} selected`,
      bgmMuted: false,
    };

    delete process.env.GEMINI_API_KEY;
    const result = await attachAutoAudioToProject(project, { mode: 'sfx' });
    assert.equal(result.audioReport.bgmStatus, 'ready');
    assert.equal(result.project.audio.bgmSource, 'built-in-library');
    assert.equal(result.project.audio.bgmTrackId, chosen.id);
    assert.equal(result.project.audio.bgmDataUrl, chosen.audioUrl);
    assert.equal(result.audioReport.sfxStatus, 'ready');
  });

  await t.test('4. Custom MP3 & WAV upload validator accepts valid headers and rejects unsupported or oversized payloads', () => {
    assert.equal(
      validateCustomAudioUpload({ name: 'beat.mp3', type: 'audio/mpeg', size: 1024 * 500 }).valid,
      true
    );
    assert.equal(
      validateCustomAudioUpload({ name: 'master.wav', type: 'audio/wav', size: 1024 * 500 }).valid,
      true
    );
    assert.equal(
      validateCustomAudioUpload({ name: 'track.ogg', type: 'audio/ogg', size: 1024 * 500 }).valid,
      false
    );
    assert.equal(
      validateCustomAudioUpload({ name: 'script.txt', type: 'text/plain', size: 256 }).valid,
      false
    );
    assert.equal(
      validateCustomAudioUpload({ name: 'spoof.mp3', type: 'text/plain', size: 1024 }).valid,
      false
    );
    assert.equal(
      validateCustomAudioUpload({ name: 'huge.wav', type: 'audio/wav', size: 12 * 1024 * 1024 }).valid,
      false
    );

    const wavHead = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);
    const id3Head = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]);
    const mpegSyncHead = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0, 0, 0]);
    const bogusHead = new Uint8Array([0x7b, 0x22, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x22, 0, 0, 0, 0]);

    assert.equal(validateAudioBinarySignature(wavHead, 'wav'), true);
    assert.equal(validateAudioBinarySignature(id3Head, 'mp3'), true);
    assert.equal(validateAudioBinarySignature(mpegSyncHead, 'mp3'), true);
    assert.equal(validateAudioBinarySignature(bogusHead, 'mp3'), false);
    assert.equal(validateAudioBinarySignature(bogusHead, 'wav'), false);
  });

  await t.test('5. Track-to-video duration matching loops shorter tracks and trims longer tracks cleanly', () => {
    const shortLoopPlan = computeBgmPlan({
      totalVideoDurationSeconds: 65,
      trackDurationSeconds: 22.05,
      trimStartSeconds: 0,
      loop: true,
    });
    assert.equal(shortLoopPlan.requiresLoop, true);
    assert.equal(shortLoopPlan.loopCount, 3);
    assert.ok(Math.abs(shortLoopPlan.computeTrackCursorSeconds(25) - 2.95) < 0.01);

    const longTrimPlan = computeBgmPlan({
      totalVideoDurationSeconds: 45,
      trackDurationSeconds: 150.05,
      trimStartSeconds: 10,
      loop: true,
    });
    assert.equal(longTrimPlan.requiresLoop, false);
    assert.equal(longTrimPlan.loopCount, 1);
    assert.equal(longTrimPlan.trimmedEndOffsetSeconds, 55);
    assert.equal(longTrimPlan.computeTrackCursorSeconds(12), 22);
  });

  await t.test('6. Fade-in (1.5s) and fade-out (2.0s) envelopes ramp smoothly without clipping', () => {
    const total = 20;
    const gStart = computeBgmGainAtTime({
      timeSeconds: 0,
      totalDurationSeconds: total,
      bgmVolume: 0.18,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [],
    });
    const gHalfFadeIn = computeBgmGainAtTime({
      timeSeconds: 0.75,
      totalDurationSeconds: total,
      bgmVolume: 0.18,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [],
    });
    const gBody = computeBgmGainAtTime({
      timeSeconds: 5,
      totalDurationSeconds: total,
      bgmVolume: 0.18,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [],
    });
    const gHalfFadeOut = computeBgmGainAtTime({
      timeSeconds: 19,
      totalDurationSeconds: total,
      bgmVolume: 0.18,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [],
    });
    const gEnd = computeBgmGainAtTime({
      timeSeconds: 20,
      totalDurationSeconds: total,
      bgmVolume: 0.18,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [],
    });

    assert.equal(gStart, 0);
    assert.ok(Math.abs(gHalfFadeIn - 0.09) < 0.001);
    assert.ok(Math.abs(gBody - 0.18) < 0.001);
    assert.ok(Math.abs(gHalfFadeOut - 0.09) < 0.001);
    assert.equal(gEnd, 0);
  });

  await t.test('7. Dynamic narration ducking lowers during speech, bridges short breaths, and restores during pauses', () => {
    // Short breath (0.20s <= 0.35s) merges; real pause (1.6s > 0.35s) stays open
    const merged = mergeSpeechIntervals([
      { startSeconds: 2.0, endSeconds: 4.0 },
      { startSeconds: 4.2, endSeconds: 6.5 },
      { startSeconds: 8.5, endSeconds: 11.5 },
    ]);
    assert.equal(merged.length, 2);
    assert.deepEqual(merged[0], { startSeconds: 2.0, endSeconds: 6.5 });
    assert.deepEqual(merged[1], { startSeconds: 8.5, endSeconds: 11.5 });

    const project = makeSampleProject();
    project.audio.narrationMuted = false;
    project.audio.sceneNarrationClips = [
      {
        sceneId: 'sc_1',
        orderIndex: 0,
        startSeconds: 0,
        durationSeconds: 6,
        audioDurationSeconds: 3.5,
        mimeType: 'audio/mpeg',
        dataUrl: 'data:audio/mpeg;base64,SUQz',
        voiceName: 'Puck',
        captionSegments: [
          {
            id: 'seg_1',
            text: 'Where does your payout go?',
            startSeconds: 0.2,
            endSeconds: 3.4,
            wordStartIndex: 0,
            wordEndIndex: 4,
            words: [],
          },
        ],
      },
      {
        sceneId: 'sc_2',
        orderIndex: 1,
        startSeconds: 6,
        durationSeconds: 7,
        audioDurationSeconds: 4.0,
        mimeType: 'audio/mpeg',
        dataUrl: 'data:audio/mpeg;base64,SUQz',
        voiceName: 'Puck',
        captionSegments: [
          {
            id: 'seg_2',
            text: 'Distributors settle master share.',
            startSeconds: 0.5,
            endSeconds: 4.2,
            wordStartIndex: 0,
            wordEndIndex: 3,
            words: [],
          },
        ],
      },
    ];

    const intervals = extractNarrationSpeechIntervals(project);
    assert.equal(intervals.length, 2);

    // During speech at 2.0s => ducked to 10%
    const gSpeech = computeBgmGainAtTime({
      timeSeconds: 2.0,
      totalDurationSeconds: 18,
      bgmVolume: 0.18,
      bgmDuckingVolume: 0.1,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: intervals,
    });
    assert.ok(Math.abs(gSpeech - 0.1) < 0.002);

    // During pause between scene 1 speech end (3.4s) and scene 2 speech start (6.5s) at 5.0s => restored to 18%
    const gPause = computeBgmGainAtTime({
      timeSeconds: 5.0,
      totalDurationSeconds: 18,
      bgmVolume: 0.18,
      bgmDuckingVolume: 0.1,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: intervals,
    });
    assert.ok(Math.abs(gPause - 0.18) < 0.002);

    // When narration is muted, speech intervals empty and music remains at base 18%
    project.audio.narrationMuted = true;
    assert.equal(extractNarrationSpeechIntervals(project).length, 0);
  });

  await t.test('8. Continuous BGM gain curve across multi-scene transitions (no per-scene resets)', () => {
    const points = buildBgmGainAutomationPoints({
      totalDurationSeconds: 18,
      bgmVolume: 0.18,
      bgmDuckingVolume: 0.1,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [{ startSeconds: 2.0, endSeconds: 14.0 }],
    });

    assert.ok(points.length >= 6);
    assert.equal(points[0].timeSeconds, 0);
    assert.equal(points[0].gain, 0);
    assert.equal(points[points.length - 1].timeSeconds, 18);
    assert.equal(points[points.length - 1].gain, 0);

    // Across scene boundaries (6s, 13s), music stays continuously audible (never resets to 0 mid-timeline)
    const gAtBoundary1 = computeBgmGainAtTime({
      timeSeconds: 6.0,
      totalDurationSeconds: 18,
      bgmVolume: 0.18,
      bgmDuckingVolume: 0.1,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [{ startSeconds: 2.0, endSeconds: 14.0 }],
    });
    const gAtBoundary2 = computeBgmGainAtTime({
      timeSeconds: 13.0,
      totalDurationSeconds: 18,
      bgmVolume: 0.18,
      bgmDuckingVolume: 0.1,
      fadeInSeconds: 1.5,
      fadeOutSeconds: 2.0,
      speechIntervals: [{ startSeconds: 2.0, endSeconds: 14.0 }],
    });
    assert.equal(gAtBoundary1, 0.1);
    assert.equal(gAtBoundary2, 0.1);
  });

  await t.test('9. End-to-end FFmpeg AAC MP4 render parity with externally fetched CC0 MP3 + narration mix', async (t2) => {
    const ffmpegBin = process.env.FFMPEG_PATH || '/usr/bin/ffmpeg';
    const ffprobeBin = process.env.FFPROBE_PATH || '/usr/bin/ffprobe';
    if (!fs.existsSync(ffmpegBin) || !fs.existsSync(ffprobeBin)) {
      t2.skip('FFmpeg/FFprobe binary unavailable in this environment.');
      return;
    }

    const track = getBgmTrackById('bgm_inspirational_a_new_start');
    assert.ok(track);
    const bgmFile = await ensureExternalBgmCached(track);
    assert.equal(fs.existsSync(bgmFile), true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'btr-bgm-mp4-'));
    const rawWebm = path.join(tmpDir, 'mixed-raw.webm');

    try {
      // Mix real bundled CC0 MP3 with 1.5s fade-in, 2.0s fade-out, and dynamic speech-ducked volume over a 6s clip
      await execFileAsync(ffmpegBin, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=#09090b:s=540x960:d=6:r=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=6',
        '-stream_loop',
        '-1',
        '-i',
        bgmFile,
        '-filter_complex',
        '[1:a]volume=0.8[vox];[2:a]atrim=0:6,afade=t=in:st=0:d=1.5,afade=t=out:st=4.0:d=2.0,volume=0.18[bgm];[vox][bgm]amix=inputs=2:duration=first:normalize=0[aout]',
        '-map',
        '0:v',
        '-map',
        '[aout]',
        '-c:v',
        'libvpx',
        '-c:a',
        'libvorbis',
        '-t',
        '6',
        rawWebm,
      ]);

      const outMp4 = path.join(tmpDir, 'mixed-out.mp4');
      const transcode = await transcodeFileToSocialMp4({
        inputPath: rawWebm,
        outputPath: outMp4,
        width: 540,
        height: 960,
        fps: 30,
        maxDurationSeconds: 6,
      });

      assert.equal(fs.existsSync(transcode.outputPath), true);
      assert.ok(transcode.outputSize > 5000);
      assert.equal(transcode.inspection.videoCodec, 'h264');
      assert.equal(transcode.inspection.audioCodec, 'aac');
      assert.equal(transcode.inspection.sampleRate, 44100);
      assert.equal(transcode.inspection.channels, 2);
      assert.equal(transcode.inspection.faststart, true);

      const probe = await probeAndValidateMp4(transcode.outputPath, {
        width: 540,
        height: 960,
        fps: 30,
      });
      assert.equal(probe.valid, true, probe.valid ? undefined : probe.reason);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await t.test('10. Project save/reload persistence and audio-capabilities endpoint preserve full BGM configuration', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr === 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com') {
        return new Response(JSON.stringify({ [TEST_BGM_KID]: rsaKeys.publicKey }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=3600' },
        });
      }
      return originalFetch(input as RequestInfo | URL, init);
    }) as typeof fetch;

    const app = express();
    app.use(express.json({ limit: '5mb' }));
    registerVideoStudio(app);

    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = createTempFirebaseToken('uid_bgm_persistence_test');

    try {
      const capsRes = await fetch(`${baseUrl}/api/video-studio/audio-capabilities`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(capsRes.status, 200);
      const capsBody = (await capsRes.json()) as {
        capabilities: ReturnType<typeof getVideoAudioCapabilities>;
      };
      assert.equal(capsBody.capabilities.bgmLibrary?.available, true);
      assert.equal(capsBody.capabilities.bgmLibrary?.trackCount, BGM_LIBRARY_TRACKS.length);
      assert.equal(capsBody.capabilities.bgmLibrary?.categoryCount, 10);

      const chosen = getBgmTrackById('bgm_electronic_synth_wave')!;
      const project = makeSampleProject();
      project.audio = {
        ...project.audio,
        bgmTrackId: chosen.id,
        bgmCategory: chosen.category,
        bgmCreator: chosen.creator,
        bgmName: chosen.title,
        bgmDataUrl: chosen.audioUrl,
        bgmDurationSeconds: chosen.durationSeconds,
        bgmLicense: chosen.license,
        bgmSource: 'built-in-library',
        bgmStatus: 'ready',
        bgmVolume: 0.22,
        bgmDuckingVolume: 0.09,
        bgmLoop: true,
        fadeInSeconds: 1.5,
        fadeOutSeconds: 2.0,
        trimStartSeconds: 4,
      };

      const createRes = await fetch(`${baseUrl}/api/video-studio/projects`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ project }),
      });
      assert.equal(createRes.status, 200);

      const updateRes = await fetch(`${baseUrl}/api/video-studio/projects/${project.id}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ project }),
      });
      assert.equal(updateRes.status, 200);

      const listRes = await fetch(`${baseUrl}/api/video-studio/projects`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { projects: VideoProject[] };
      const reloaded = listJson.projects.find((p) => p.id === project.id);
      assert.ok(reloaded, 'Saved project should be returned by GET /api/video-studio/projects');

      assert.equal(reloaded.audio.bgmTrackId, chosen.id);
      assert.equal(reloaded.audio.bgmCategory, 'electronic');
      assert.equal(reloaded.audio.bgmCreator, chosen.creator);
      assert.equal(reloaded.audio.bgmDataUrl, chosen.audioUrl);
      assert.equal(reloaded.audio.bgmSource, 'built-in-library');
      assert.equal(reloaded.audio.bgmVolume, 0.22);
      assert.equal(reloaded.audio.bgmDuckingVolume, 0.09);
      assert.equal(reloaded.audio.bgmLoop, true);
      assert.equal(reloaded.audio.fadeInSeconds, 1.5);
      assert.equal(reloaded.audio.fadeOutSeconds, 2.0);
      assert.equal(reloaded.audio.trimStartSeconds, 4);
      assert.equal(reloaded.audio.bgmLicense?.licenseShort, 'CC0 1.0');

      // Verify runtime external audio streaming endpoint (full 200, byte-range 206, and legacy /audio/bgm compatibility)
      const streamRes = await fetch(`${baseUrl}/api/video-studio/bgm-stream/${chosen.id}`);
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers.get('content-type'), 'audio/mpeg');
      assert.equal(streamRes.headers.get('accept-ranges'), 'bytes');
      const streamBytes = Buffer.from(await streamRes.arrayBuffer());
      assert.ok(streamBytes.length > 10_000);

      const rangeRes = await fetch(`${baseUrl}/api/video-studio/bgm-stream/${chosen.id}`, {
        headers: { Range: 'bytes=0-2047' },
      });
      assert.equal(rangeRes.status, 206);
      assert.match(String(rangeRes.headers.get('content-range') || ''), /^bytes 0-2047\//);
      const rangeBytes = Buffer.from(await rangeRes.arrayBuffer());
      assert.equal(rangeBytes.length, 2048);

      const legacySlugRes = await fetch(`${baseUrl}/audio/bgm/electronic/synth-wave.mp3`);
      assert.equal(legacySlugRes.status, 200);
      assert.equal(legacySlugRes.headers.get('content-type'), 'audio/mpeg');

      const missingRes = await fetch(`${baseUrl}/api/video-studio/bgm-stream/does_not_exist`);
      assert.equal(missingRes.status, 404);
    } finally {
      globalThis.fetch = originalFetch;
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
