export const YOUTUBE_MAX_TAGS_CHARS = 500;
export const MIN_YOUTUBE_TAGS = 13;
export const DEFAULT_TARGET_YOUTUBE_TAGS = 16;

const STOPWORDS = new Set([
  'about',
  'after',
  'again',
  'against',
  'almost',
  'alone',
  'along',
  'already',
  'also',
  'always',
  'among',
  'another',
  'around',
  'because',
  'before',
  'being',
  'below',
  'between',
  'both',
  'could',
  'does',
  'doing',
  'during',
  'each',
  'either',
  'every',
  'first',
  'from',
  'further',
  'great',
  'having',
  'here',
  'into',
  'just',
  'keep',
  'know',
  'like',
  'make',
  'many',
  'more',
  'most',
  'much',
  'must',
  'never',
  'next',
  'only',
  'other',
  'over',
  'same',
  'should',
  'since',
  'some',
  'still',
  'such',
  'than',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'under',
  'until',
  'very',
  'want',
  'what',
  'when',
  'where',
  'which',
  'while',
  'will',
  'with',
  'without',
  'would',
  'your',
  'youtube',
  'shorts',
  'reels',
  'video',
]);

const MUSIC_CREATOR_TAG_POOL = [
  'BehindTheRelease',
  '74Studio',
  'IndependentArtist',
  'MusicMarketing',
  'MusicProduction',
  'MusicIndustry',
  'MusicPromotion',
  'ReleaseStrategy',
  'IndieMusic',
  'SongwritingTips',
  'MusicProducer',
  'StudioSession',
  'AudioEngineering',
  'MixingAndMastering',
  'ArtistDevelopment',
  'MusicBusiness',
  'NewMusicAlert',
  'RecordingStudio',
  'IndieArtistTips',
  'Shorts',
  'MusicShorts',
  'SongRelease',
];

const KEYWORD_EXPANSION_MAP: Array<[RegExp, string[]]> = [
  [/mix|master|eq|compress|lufs|audio|stem/i, ['MixingTips', 'Mastering', 'AudioEngineering', 'VocalChain']],
  [/vocal|sing|mic|booth|track|record/i, ['VocalRecording', 'VocalProduction', 'RecordingSession']],
  [/beat|drum|808|synth|chord|melody|daw|flstudio|ableton|logic/i, ['BeatMaking', 'MusicProducerLife', 'DAWTips']],
  [/release|drop|launch|rollout|single|ep|album|spotify|playlist/i, ['MusicRollout', 'SpotifyPromotion', 'SingleRelease']],
  [/royalt|publish|split|copyright|distribut|sync|label|deal/i, ['MusicPublishing', 'MusicRoyalties', 'IndependentLabel']],
  [/fan|audience|market|content|hook|short|reel|viral|tiktok|instagram/i, ['ContentCreation', 'ArtistBranding', 'MusicDiscovery']],
  [/tour|live|stage|gig|perform/i, ['LivePerformance', 'IndieTouring', 'StageReady']],
];

export function toPlainYouTubeTag(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^[#]+/, '')
    .replace(/[,;|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toHashtag(raw: string): string {
  const plain = toPlainYouTubeTag(raw);
  if (!plain) return '';
  const compact = plain
    .replace(/[^a-zA-Z0-9_\s-]+/g, '')
    .trim()
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((part, idx) =>
      idx === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)
    )
    .join('');
  return compact ? `#${compact}` : '';
}

export function parseTagInput(raw: string | string[]): string[] {
  const pieces = Array.isArray(raw)
    ? raw.flatMap((entry) => splitTagText(String(entry || '')))
    : splitTagText(String(raw || ''));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of pieces) {
    const plain = toPlainYouTubeTag(piece);
    if (!plain || plain.length < 2) continue;
    const key = plain.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(plain);
  }
  return out;
}

function splitTagText(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  // If user entered comma-separated tags (e.g., "music marketing, indie artist, studio tips"), preserve phrases cleanly
  if (trimmed.includes(',') || trimmed.includes('\n')) {
    return trimmed
      .split(/[,\n]+/)
      .flatMap((chunk) => {
        const cleanChunk = chunk.trim();
        if (!cleanChunk) return [];
        // If someone wrote `#tag1 #tag2, #tag3`, still split multiple hashtags cleanly
        if ((cleanChunk.match(/#/g) || []).length > 1) {
          return cleanChunk.split(/\s+/);
        }
        return [cleanChunk];
      });
  }
  return trimmed.split(/\s+/);
}

/**
 * YouTube Data API v3 enforces a ~500 character limit across all snippet.tags entries
 * (tags containing spaces count with surrounding quotes/commas).
 */
export function fitYouTubeApiTags(
  tags: string[],
  maxChars: number = YOUTUBE_MAX_TAGS_CHARS
): string[] {
  const seen = new Set<string>();
  const fitted: string[] = [];
  let usedChars = 0;

  for (const raw of tags) {
    const plain = toPlainYouTubeTag(raw).replace(/[<>]/g, '').slice(0, 60).trim();
    if (!plain || plain.length < 2) continue;
    const key = plain.toLowerCase();
    if (seen.has(key)) continue;

    const encodedLen = plain.includes(' ') ? plain.length + 2 : plain.length;
    const sepLen = fitted.length > 0 ? 1 : 0;
    if (usedChars + sepLen + encodedLen > maxChars) {
      continue;
    }

    seen.add(key);
    fitted.push(plain);
    usedChars += sepLen + encodedLen;
  }

  return fitted;
}

export function extractTopicTags(text: string): string[] {
  const words = String(text || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w.toLowerCase()) && !/^\d+$/.test(w));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words) {
    const clean = w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
    if (out.length >= 8) break;
  }
  return out;
}

export function buildRichYouTubeTags(opts: {
  title?: string;
  topic?: string;
  caption?: string;
  existingTags?: Array<string> | string;
  platform?: string;
  minCount?: number;
  targetCount?: number;
  asHashtags?: boolean;
}): string[] {
  const minCount = Math.max(MIN_YOUTUBE_TAGS, opts.minCount ?? MIN_YOUTUBE_TAGS);
  const targetCount = Math.max(minCount, opts.targetCount ?? DEFAULT_TARGET_YOUTUBE_TAGS);
  const contextText = [opts.title, opts.topic, opts.caption].filter(Boolean).join(' ');

  const seedTags = opts.existingTags ? parseTagInput(opts.existingTags) : [];
  const topicKeywords = extractTopicTags(contextText);

  const contextualPool: string[] = [];
  for (const [pattern, matchedTags] of KEYWORD_EXPANSION_MAP) {
    if (pattern.test(contextText)) {
      contextualPool.push(...matchedTags);
    }
  }

  const platformTags =
    opts.platform === 'instagram-reel' || opts.platform === 'instagram-carousel' || opts.platform === 'instagram-feed'
      ? ['Reels', 'InstagramReels', 'MusicReels']
      : ['YouTubeShorts', 'Shorts', 'MusicShorts'];

  const candidates = [
    ...seedTags,
    ...topicKeywords,
    ...contextualPool,
    ...platformTags,
    ...MUSIC_CREATOR_TAG_POOL,
  ];

  const seen = new Set<string>();
  const combined: string[] = [];

  for (const candidate of candidates) {
    const plain = toPlainYouTubeTag(candidate);
    if (!plain || plain.length < 2) continue;
    const key = plain.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(plain);
    if (combined.length >= targetCount && seedTags.length <= targetCount) {
      // Preserve all seed tags first; once past seed tags and >= targetCount, stop adding filler
      if (combined.length >= Math.max(targetCount, seedTags.length)) {
        break;
      }
    }
  }

  const apiFitted = fitYouTubeApiTags(combined, YOUTUBE_MAX_TAGS_CHARS);
  if (opts.asHashtags) {
    return apiFitted.map((t) => toHashtag(t)).filter(Boolean);
  }
  return apiFitted;
}

export function formatHashtagsForCaption(
  tags: string[],
  maxHashtags: number = 15,
  existingCaption: string = ''
): string {
  const existingSet = new Set(
    (existingCaption.match(/#[a-zA-Z0-9_]+/g) || []).map((t) => t.toLowerCase())
  );
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of parseTagInput(tags)) {
    const hash = toHashtag(raw);
    if (!hash) continue;
    const key = hash.toLowerCase();
    if (seen.has(key) || existingSet.has(key)) continue;
    seen.add(key);
    out.push(hash);
    if (out.length >= maxHashtags) break;
  }

  return out.join(' ');
}
