import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

process.env.TOKEN_ENCRYPTION_KEY = 'test-encryption-key-for-tags-and-visibility';

import {
  DEFAULT_TARGET_YOUTUBE_TAGS,
  MIN_YOUTUBE_TAGS,
  YOUTUBE_MAX_TAGS_CHARS,
  buildRichYouTubeTags,
  fitYouTubeApiTags,
  formatHashtagsForCaption,
  parseTagInput,
  toHashtag,
  toPlainYouTubeTag,
} from '../src/utils/youtubeTags';
import { buildDeterministicFallbackProject } from '../server/videoStudio';

test('parseTagInput handles comma phrases, hashtags, deduplication, and whitespace', () => {
  const parsed = parseTagInput(
    '#BehindTheRelease, music marketing, #IndependentArtist #mixingtips, MixingTips, a'
  );
  assert.deepEqual(parsed, [
    'BehindTheRelease',
    'music marketing',
    'IndependentArtist',
    'mixingtips',
  ]);
  assert.equal(toPlainYouTubeTag('##74Studio,'), '74Studio');
  assert.equal(toHashtag('music rollout tips'), '#musicRolloutTips');
});

test('buildRichYouTubeTags always exceeds 12 tags even from 0, 1, or 2 seed tags', () => {
  const zeroSeed = buildRichYouTubeTags({
    title: 'Studio Session Breakdown',
    topic: 'How to mix vocals clearly for Spotify rollout',
  });
  assert.ok(zeroSeed.length > 12, `Expected >12 tags from 0 seeds, got ${zeroSeed.length}`);
  assert.ok(zeroSeed.length >= MIN_YOUTUBE_TAGS);

  const twoSeed = buildRichYouTubeTags({
    title: 'Mastering Before Release',
    topic: 'LUFS loudness and mastering workflow for indie artists',
    existingTags: ['#BehindTheRelease', '#IndependentArtist'],
    platform: 'youtube-shorts',
  });
  assert.ok(twoSeed.length > 12, `Expected >12 tags from 2 seeds, got ${twoSeed.length}`);
  assert.equal(twoSeed[0], 'BehindTheRelease');
  assert.equal(twoSeed[1], 'IndependentArtist');
  assert.ok(
    twoSeed.some((t) => /master|lufs|audio|mix/i.test(t)),
    'Expected contextual domain tags from title/topic'
  );

  const hashtagVariant = buildRichYouTubeTags({
    title: 'Royalty Splits Checklist',
    topic: 'Publishing, splits, and distribution',
    existingTags: ['#SingleTag'],
    minCount: 15,
    targetCount: 18,
    asHashtags: true,
  });
  assert.ok(hashtagVariant.length >= 15, `Expected >=15 hashtags, got ${hashtagVariant.length}`);
  assert.ok(hashtagVariant.every((t) => t.startsWith('#')));
});

test('fitYouTubeApiTags respects YouTube 500-char encoded budget without truncating at 15', () => {
  const twentyFiveShortTags = Array.from({ length: 25 }, (_, i) => `IndieMusicTag${i + 1}`);
  const fitted = fitYouTubeApiTags(twentyFiveShortTags, YOUTUBE_MAX_TAGS_CHARS);
  assert.equal(fitted.length, 25, 'All 25 short tags should fit under 500 chars');

  const manyLongTags = Array.from({ length: 30 }, (_, i) => `long independent studio music tag ${i + 1}`);
  const capped = fitYouTubeApiTags(manyLongTags, YOUTUBE_MAX_TAGS_CHARS);
  assert.ok(capped.length > 12 && capped.length < 30);

  const encodedLen = capped.reduce((acc, t, idx) => {
    const unit = t.includes(' ') ? t.length + 2 : t.length;
    return acc + (idx > 0 ? 1 : 0) + unit;
  }, 0);
  assert.ok(encodedLen <= YOUTUBE_MAX_TAGS_CHARS, `Encoded length ${encodedLen} exceeded 500`);
});

test('formatHashtagsForCaption caps at 15 and avoids duplicating tags already in caption', () => {
  const tags = Array.from({ length: 22 }, (_, i) => `StudioTip${i + 1}`);
  const caption = 'Check your vocal bus headroom before export. #StudioTip1 #StudioTip2';
  const footer = formatHashtagsForCaption(tags, 15, caption);
  const renderedTags = footer.split(/\s+/).filter(Boolean);
  assert.equal(renderedTags.length, 15);
  assert.ok(!renderedTags.includes('#StudioTip1'));
  assert.ok(!renderedTags.includes('#StudioTip2'));
});

test('buildDeterministicFallbackProject generates >12 hashtags and non-empty scene text', () => {
  const project = buildDeterministicFallbackProject({
    topic: 'Arrange songs before vocal mixing and mastering',
    audience: 'Independent artists',
    style: 'hybrid',
    targetDurationSeconds: 60,
    destination: 'youtube-shorts',
  });

  assert.ok(
    project.script.hashtags.length >= 15,
    `Expected >=15 fallback hashtags, got ${project.script.hashtags.length}`
  );
  assert.ok(project.script.hashtags.length > 12);
  assert.ok(project.scenes.length > 0);
  for (const scene of project.scenes) {
    assert.ok(scene.motion.headline.trim().length > 0, `Scene ${scene.id} missing headline`);
    assert.ok(scene.subtitleText.trim().length > 0, `Scene ${scene.id} missing subtitleText`);
  }
});

test('Video visibility invariants: Remotion <Img>, un-occluded added assets, safe zones, and text wrapping', () => {
  const root = process.cwd();
  const remotionComp = fs.readFileSync(
    path.join(root, 'src/components/videoStudio/RemotionComposition.tsx'),
    'utf8'
  );
  const motionLayer = fs.readFileSync(
    path.join(root, 'src/components/videoStudio/MotionGraphicsLayer.tsx'),
    'utf8'
  );
  const renderer = fs.readFileSync(
    path.join(root, 'src/components/videoStudio/videoRenderer.ts'),
    'utf8'
  );
  const videoEngine = fs.readFileSync(
    path.join(root, 'src/services/videoEngine.ts'),
    'utf8'
  );

  // Remotion composition must use Remotion <Img> (delayRender-aware) and useVideoConfig()
  assert.ok(remotionComp.includes("Img,") || remotionComp.includes('Img\n'));
  assert.ok(!remotionComp.includes('<img '), 'RemotionComposition must not use raw <img> tags');
  assert.ok(remotionComp.includes('useVideoConfig()'));
  // Portrait subtitle safe zone must clear bottom 24% chrome
  assert.ok(remotionComp.includes('height * 0.245'));
  // Scrim must appear before the framed added asset card
  const scrimIdx = remotionComp.indexOf('Balanced Contrast Scrim');
  const assetCardIdx = remotionComp.indexOf('Crisp Framed Added Scene Image Card ABOVE the scrim');
  assert.ok(scrimIdx !== -1 && assetCardIdx > scrimIdx, 'Added asset card must render above contrast scrim');

  // MotionGraphicsLayer must dynamically scale via useVideoConfig instead of hardcoded 1080px clipping
  assert.ok(motionLayer.includes('useVideoConfig()'));

  // Canvas fallback renderer must wrap text cleanly and never drop duplicate customOverlayAssetUrl
  assert.ok(renderer.includes('function wrapCanvasLines'));
  assert.ok(
    !renderer.includes('customOverlayAssetUrl !== scene.cartoon.customImageUrl'),
    'Must not skip drawing added asset card when backdrop uses the same uploaded image URL'
  );
  assert.ok(renderer.includes('fontsApi.ready'));

  // Reels engine must wait for fonts, decode images, and pre-seek video clips
  assert.ok(videoEngine.includes('fontsApi?.ready') || videoEngine.includes('fontsApi.ready'));
  assert.ok(videoEngine.includes('decode()'));
  assert.ok(videoEngine.includes('seekVideoClip'));
});
