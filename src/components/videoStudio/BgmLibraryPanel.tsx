import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Clock,
  Heart,
  Info,
  Pause,
  Play,
  Repeat,
  Search,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  BGM_CATEGORIES,
  BGM_LIBRARY_TRACKS,
  filterBgmTracks,
  type BgmCategoryOption,
} from '../../data/bgmLibrary';
import type {
  BgmCategoryId,
  BgmTrackMetadata,
  VideoAudioTrackConfig,
} from '../../types/videoStudio';
import {
  DEFAULT_BGM_DUCKING_VOLUME,
  DEFAULT_BGM_FADE_IN_SECONDS,
  DEFAULT_BGM_FADE_OUT_SECONDS,
  DEFAULT_BGM_VOLUME,
  computeBgmPlan,
  validateAudioBinarySignature,
  validateCustomAudioUpload,
} from '../../utils/bgmMixer';

const FAVORITES_STORAGE_KEY = 'btr_bgm_favorites_v1';
const RECENT_STORAGE_KEY = 'btr_bgm_recent_v1';

type CategoryFilterValue = 'all' | 'favorites' | 'recent' | BgmCategoryId;

function formatDurationClock(sec?: number): string {
  const safe = Math.max(0, Math.round(Number(sec) || 0));
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

function readStoredIds(key: string): string[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeStoredIds(key: string, ids: string[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // Ignore storage quota warnings
  }
}

export interface BgmLibraryPanelProps {
  audio: VideoAudioTrackConfig;
  totalVideoDurationSeconds: number;
  onUpdateAudio: (updater: (prev: VideoAudioTrackConfig) => VideoAudioTrackConfig) => void;
  onNotify: (type: 'success' | 'info' | 'warning' | 'error', title: string, detail?: string) => void;
}

export const BgmLibraryPanel: React.FC<BgmLibraryPanelProps> = ({
  audio,
  totalVideoDurationSeconds,
  onUpdateAudio,
  onNotify,
}) => {
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilterValue>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [favoriteIds, setFavoriteIds] = useState<string[]>(() => readStoredIds(FAVORITES_STORAGE_KEY));
  const [recentIds, setRecentIds] = useState<string[]>(() => readStoredIds(RECENT_STORAGE_KEY));
  const [expandedLicenseTrackId, setExpandedLicenseTrackId] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Single shared HTMLAudio preview controller
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [previewTrackId, setPreviewTrackId] = useState<string | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewTimeSec, setPreviewTimeSec] = useState(0);
  const [previewDurationSec, setPreviewDurationSec] = useState(0);
  const [previewError, setPreviewError] = useState<string | null>(null);

  useEffect(() => {
    const el = new Audio();
    el.preload = 'metadata';
    previewAudioRef.current = el;

    const handleTime = () => setPreviewTimeSec(el.currentTime || 0);
    const handleMeta = () =>
      setPreviewDurationSec(
        Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0
      );
    const handleEnded = () => {
      setPreviewPlaying(false);
      setPreviewTimeSec(0);
    };
    const handleError = () => {
      setPreviewPlaying(false);
      setPreviewError('Could not play audio preview in this browser.');
    };

    el.addEventListener('timeupdate', handleTime);
    el.addEventListener('loadedmetadata', handleMeta);
    el.addEventListener('ended', handleEnded);
    el.addEventListener('error', handleError);

    return () => {
      el.pause();
      el.src = '';
      el.removeEventListener('timeupdate', handleTime);
      el.removeEventListener('loadedmetadata', handleMeta);
      el.removeEventListener('ended', handleEnded);
      el.removeEventListener('error', handleError);
    };
  }, []);

  const toggleFavorite = (trackId: string) => {
    setFavoriteIds((prev) => {
      const exists = prev.includes(trackId);
      const next = exists ? prev.filter((id) => id !== trackId) : [trackId, ...prev];
      writeStoredIds(FAVORITES_STORAGE_KEY, next);
      return next;
    });
  };

  const recordRecent = (trackId: string) => {
    setRecentIds((prev) => {
      const next = [trackId, ...prev.filter((id) => id !== trackId)].slice(0, 12);
      writeStoredIds(RECENT_STORAGE_KEY, next);
      return next;
    });
  };

  const togglePreviewTrack = async (track: { id: string; url: string; durationSeconds?: number }) => {
    const el = previewAudioRef.current;
    if (!el) return;
    setPreviewError(null);

    if (previewTrackId === track.id) {
      if (previewPlaying) {
        el.pause();
        setPreviewPlaying(false);
      } else {
        try {
          await el.play();
          setPreviewPlaying(true);
        } catch {
          setPreviewError('Playback blocked by browser autoplay policy—tap Play again.');
        }
      }
      return;
    }

    el.pause();
    el.src = track.url;
    el.currentTime = 0;
    setPreviewTrackId(track.id);
    setPreviewTimeSec(0);
    setPreviewDurationSec(track.durationSeconds || 0);
    try {
      await el.play();
      setPreviewPlaying(true);
    } catch {
      setPreviewPlaying(false);
      setPreviewError('Tap Play again to start audio preview.');
    }
  };

  const seekPreview = (newTimeSec: number) => {
    const el = previewAudioRef.current;
    if (!el) return;
    el.currentTime = Math.max(0, newTimeSec);
    setPreviewTimeSec(el.currentTime);
  };

  const handleSelectBuiltInTrack = (track: BgmTrackMetadata) => {
    recordRecent(track.id);
    onUpdateAudio((prev) => ({
      ...prev,
      bgmTrackId: track.id,
      bgmCategory: track.category,
      bgmCreator: track.creator,
      bgmName: track.title,
      bgmDataUrl: track.audioUrl,
      bgmDurationSeconds: track.durationSeconds,
      bgmLicense: track.license,
      bgmSource: 'built-in-library',
      bgmStatus: 'ready',
      bgmStatusNote: `${track.title} by ${track.creator} (${track.categoryLabel} · ${track.license.licenseShort})`,
      bgmMuted: false,
      bgmVolume: prev.bgmVolume ?? DEFAULT_BGM_VOLUME,
      bgmDuckingVolume: prev.bgmDuckingVolume ?? DEFAULT_BGM_DUCKING_VOLUME,
      bgmLoop: prev.bgmLoop ?? true,
      fadeInSeconds: prev.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS,
      fadeOutSeconds: prev.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS,
      trimStartSeconds: 0,
    }));
    onNotify('success', 'Background track selected', `${track.title} (${track.categoryLabel})`);
  };

  const measureUploadedAudioDuration = (dataUrl: string): Promise<number | undefined> =>
    new Promise((resolve) => {
      const el = new Audio();
      let doneCalled = false;
      const done = (val?: number) => {
        if (doneCalled) return;
        doneCalled = true;
        el.src = '';
        resolve(val && Number.isFinite(val) && val > 0 ? Number(val.toFixed(2)) : undefined);
      };
      const timer = setTimeout(() => done(undefined), 2500);
      el.onloadedmetadata = () => {
        clearTimeout(timer);
        done(el.duration);
      };
      el.onerror = () => {
        clearTimeout(timer);
        done(undefined);
      };
      el.src = dataUrl;
    });

  const handleCustomBgmFile = async (file?: File | null) => {
    setUploadError(null);
    if (!file) return;

    const check = validateCustomAudioUpload({
      name: file.name,
      type: file.type,
      size: file.size,
    });
    if (!check.valid || !check.format) {
      const msg = check.error || 'Invalid audio file. Only MP3 or WAV files up to 10 MB are accepted.';
      setUploadError(msg);
      onNotify('warning', 'Invalid background music file', msg);
      return;
    }

    try {
      const buf = await file.arrayBuffer();
      const head = new Uint8Array(buf.slice(0, 16));
      if (!validateAudioBinarySignature(head, check.format)) {
        const msg = `The selected file does not contain valid ${check.format.toUpperCase()} audio headers.`;
        setUploadError(msg);
        onNotify('warning', 'Invalid audio file header', msg);
        return;
      }

      const reader = new FileReader();
      reader.onload = async () => {
        if (typeof reader.result !== 'string') return;
        const dataUrl = reader.result;
        const measuredDuration = await measureUploadedAudioDuration(dataUrl);
        onUpdateAudio((prev) => ({
          ...prev,
          bgmTrackId: `custom_${Date.now().toString(36)}`,
          bgmCategory: 'custom-upload',
          bgmCreator: 'Custom Upload',
          bgmName: file.name,
          bgmDataUrl: dataUrl,
          bgmDurationSeconds: measuredDuration,
          bgmLicense: {
            license: 'User-Supplied Audio File',
            licenseShort: 'User Upload',
            licenseUrl: '',
            source: 'Local Upload',
            sourceUrl: '',
            permissionScope: 'User-supplied recording; user retains responsibility for export rights.',
            attributionRequired: false,
          },
          bgmSource: 'manual-upload',
          bgmStatus: 'ready',
          bgmStatusNote: `Custom upload attached (${file.name}${measuredDuration ? ` · ${formatDurationClock(measuredDuration)}` : ''}).`,
          bgmMuted: false,
          bgmVolume: prev.bgmVolume ?? DEFAULT_BGM_VOLUME,
          bgmDuckingVolume: prev.bgmDuckingVolume ?? DEFAULT_BGM_DUCKING_VOLUME,
          bgmLoop: prev.bgmLoop ?? true,
          fadeInSeconds: prev.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS,
          fadeOutSeconds: prev.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS,
          trimStartSeconds: 0,
        }));
        onNotify('success', 'Custom music uploaded', file.name);
      };
      reader.readAsDataURL(file);
    } catch {
      const msg = 'Could not read the uploaded audio file.';
      setUploadError(msg);
      onNotify('error', 'Upload failed', msg);
    }
  };

  const visibleTracks = useMemo(
    () =>
      filterBgmTracks({
        category: categoryFilter,
        query: searchQuery,
        favoriteIds,
        recentIds,
      }),
    [categoryFilter, searchQuery, favoriteIds, recentIds]
  );

  const categoryCounts = useMemo(() => {
    const map = new Map<BgmCategoryId, number>();
    for (const cat of BGM_CATEGORIES) map.set(cat.id, 0);
    for (const tr of BGM_LIBRARY_TRACKS) {
      map.set(tr.category, (map.get(tr.category) || 0) + 1);
    }
    return map;
  }, []);

  const bgmVolume = audio.bgmVolume ?? DEFAULT_BGM_VOLUME;
  const bgmDuckingVolume = audio.bgmDuckingVolume ?? DEFAULT_BGM_DUCKING_VOLUME;
  const fadeInSeconds = audio.fadeInSeconds ?? DEFAULT_BGM_FADE_IN_SECONDS;
  const fadeOutSeconds = audio.fadeOutSeconds ?? DEFAULT_BGM_FADE_OUT_SECONDS;
  const trimStartSeconds = audio.trimStartSeconds ?? 0;
  const loopEnabled = audio.bgmLoop !== false;

  const activeBgmPlan = useMemo(
    () =>
      computeBgmPlan({
        totalVideoDurationSeconds: Math.max(1, totalVideoDurationSeconds),
        trackDurationSeconds: audio.bgmDurationSeconds,
        trimStartSeconds,
        loop: loopEnabled,
      }),
    [totalVideoDurationSeconds, audio.bgmDurationSeconds, trimStartSeconds, loopEnabled]
  );

  const hasSelectedBgm = Boolean(audio.bgmDataUrl);

  return (
    <div className="p-3 sm:p-4 rounded-lg bg-[#09090b] border border-zinc-800 space-y-3.5">
      {/* Header & Active Selection Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-zinc-100">
            Background Music Library
          </div>
          <div className="text-[11px] text-zinc-400">
            {BGM_LIBRARY_TRACKS.length} verified CC0 tracks across {BGM_CATEGORIES.length} genres · Commercial &amp; in-app cleared
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() =>
              onUpdateAudio((p) => ({ ...p, bgmMuted: !p.bgmMuted }))
            }
            className={`min-h-[34px] px-2.5 rounded border text-[11px] inline-flex items-center gap-1 whitespace-nowrap ${
              audio.bgmMuted
                ? 'border-red-500/40 text-red-300 bg-red-500/10'
                : 'border-zinc-700 text-zinc-200 hover:border-zinc-500'
            }`}
            title={audio.bgmMuted ? 'Unmute Background Music' : 'Mute Background Music'}
          >
            {audio.bgmMuted ? (
              <VolumeX className="w-3.5 h-3.5" />
            ) : (
              <Volume2 className="w-3.5 h-3.5" />
            )}
            <span>{audio.bgmMuted ? 'Muted' : 'Active'}</span>
          </button>
          {hasSelectedBgm && (
            <button
              type="button"
              onClick={() => {
                if (previewAudioRef.current && previewTrackId === (audio.bgmTrackId || 'active-custom')) {
                  previewAudioRef.current.pause();
                  setPreviewPlaying(false);
                }
                onUpdateAudio((p) => ({
                  ...p,
                  bgmTrackId: undefined,
                  bgmCategory: undefined,
                  bgmCreator: undefined,
                  bgmName: undefined,
                  bgmDataUrl: undefined,
                  bgmDurationSeconds: undefined,
                  bgmLicense: undefined,
                  bgmSource: 'unavailable',
                  bgmStatus: 'unavailable',
                  bgmStatusNote: 'Background music removed. Select a library track or upload MP3/WAV.',
                }));
              }}
              className="min-h-[34px] px-2 rounded border border-zinc-800 text-zinc-400 hover:text-red-400 hover:border-red-500/40"
              title="Remove selected music"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Currently Selected Track Banner + Loop/Trim Match */}
      {hasSelectedBgm ? (
        <div className="p-2.5 rounded-md bg-[#121216] border border-amber-500/35 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[10px] font-mono uppercase tracking-wider text-amber-400">
                Selected Track · {audio.bgmSource === 'manual-upload' ? 'Custom Upload' : 'Preloaded Library'}
              </div>
              <div className="text-xs font-semibold text-zinc-100 truncate">
                {audio.bgmName || 'Selected Background Music'}
              </div>
              <div className="text-[11px] text-zinc-400 truncate">
                {audio.bgmCreator || 'Creator'} · {audio.bgmLicense?.licenseShort || 'CC0 1.0'}
                {audio.bgmDurationSeconds ? ` · ${formatDurationClock(audio.bgmDurationSeconds)}` : ''}
              </div>
            </div>
            <button
              type="button"
              onClick={() =>
                togglePreviewTrack({
                  id: audio.bgmTrackId || 'active-custom',
                  url: audio.bgmDataUrl!,
                  durationSeconds: audio.bgmDurationSeconds,
                })
              }
              className="min-h-[36px] px-3 rounded-md bg-zinc-100 text-zinc-950 text-[11px] font-semibold inline-flex items-center gap-1.5 hover:bg-white whitespace-nowrap"
            >
              {previewTrackId === (audio.bgmTrackId || 'active-custom') && previewPlaying ? (
                <>
                  <Pause className="w-3.5 h-3.5" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" />
                  <span>Preview</span>
                </>
              )}
            </button>
          </div>
          <div className="text-[11px] font-mono tabular-nums text-zinc-400 flex flex-wrap items-center justify-between gap-2">
            <span>
              Timeline fit ({formatDurationClock(totalVideoDurationSeconds)} video):{' '}
              {activeBgmPlan.requiresLoop
                ? `Loops ${activeBgmPlan.loopCount}× seamlessly`
                : audio.bgmDurationSeconds
                  ? `Trims cleanly at ${formatDurationClock(activeBgmPlan.trimmedEndOffsetSeconds)}`
                  : loopEnabled
                    ? 'Auto-loops & trims to fit'
                    : 'Trims to video duration'}
            </span>
            <span>Duck {Math.round(bgmDuckingVolume * 100)}% → Restore {Math.round(bgmVolume * 100)}%</span>
          </div>
        </div>
      ) : (
        <div className="p-2.5 rounded-md bg-[#121216] border border-zinc-800 text-[11px] text-zinc-400">
          No background track selected yet. Preview and select any preloaded track below, or upload your own MP3 / WAV file.
        </div>
      )}

      {/* Volume, Dynamic Ducking, Fades & Trim Controls */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-2.5 rounded-md bg-[#121216] border border-zinc-800">
        <div>
          <div className="flex items-center justify-between text-[11px] text-zinc-300 mb-1">
            <span>Music Volume</span>
            <span className="font-mono tabular-nums text-zinc-400">{Math.round(bgmVolume * 100)}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={1}
            step={0.02}
            value={bgmVolume}
            onChange={(e) =>
              onUpdateAudio((p) => ({ ...p, bgmVolume: Number(e.target.value) }))
            }
            className="w-full"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-[11px] text-zinc-300 mb-1">
            <span>Voice Ducking Floor</span>
            <span className="font-mono tabular-nums text-zinc-400">{Math.round(bgmDuckingVolume * 100)}%</span>
          </div>
          <input
            type="range"
            min={0.04}
            max={0.25}
            step={0.01}
            value={bgmDuckingVolume}
            onChange={(e) =>
              onUpdateAudio((p) => ({ ...p, bgmDuckingVolume: Number(e.target.value) }))
            }
            className="w-full"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-[11px] text-zinc-300 mb-1">
            <span>Fade-In</span>
            <span className="font-mono tabular-nums text-zinc-400">{fadeInSeconds.toFixed(1)}s</span>
          </div>
          <input
            type="range"
            min={0}
            max={4}
            step={0.5}
            value={fadeInSeconds}
            onChange={(e) =>
              onUpdateAudio((p) => ({ ...p, fadeInSeconds: Number(e.target.value) }))
            }
            className="w-full"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-[11px] text-zinc-300 mb-1">
            <span>Fade-Out</span>
            <span className="font-mono tabular-nums text-zinc-400">{fadeOutSeconds.toFixed(1)}s</span>
          </div>
          <input
            type="range"
            min={0}
            max={5}
            step={0.5}
            value={fadeOutSeconds}
            onChange={(e) =>
              onUpdateAudio((p) => ({ ...p, fadeOutSeconds: Number(e.target.value) }))
            }
            className="w-full"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-[11px] text-zinc-300 mb-1">
            <span>Trim Start Offset</span>
            <span className="font-mono tabular-nums text-zinc-400">{trimStartSeconds.toFixed(1)}s</span>
          </div>
          <input
            type="range"
            min={0}
            max={Math.max(30, Math.floor((audio.bgmDurationSeconds || 60) - 2))}
            step={1}
            value={trimStartSeconds}
            onChange={(e) =>
              onUpdateAudio((p) => ({ ...p, trimStartSeconds: Number(e.target.value) }))
            }
            className="w-full"
          />
        </div>

        <div className="flex items-center justify-between text-[11px] text-zinc-300 pt-1">
          <span className="inline-flex items-center gap-1.5">
            <Repeat className="w-3.5 h-3.5 text-zinc-400" />
            <span>Seamless Loop if Shorter</span>
          </span>
          <input
            type="checkbox"
            checked={loopEnabled}
            onChange={(e) =>
              onUpdateAudio((p) => ({ ...p, bgmLoop: e.target.checked }))
            }
          />
        </div>
      </div>

      {/* Search + Upload Your Own Music */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search tracks, mood, or creator…"
            className="w-full min-h-[38px] pl-8 pr-8 py-1.5 rounded-md bg-[#121216] border border-zinc-800 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
              aria-label="Clear music search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <label className="min-h-[38px] px-3 py-1.5 rounded-md border border-zinc-700 bg-[#121216] text-xs text-zinc-200 hover:border-zinc-500 cursor-pointer inline-flex items-center justify-center gap-1.5 whitespace-nowrap">
          <Upload className="w-3.5 h-3.5 text-amber-400" />
          <span>Upload MP3 / WAV</span>
          <input
            type="file"
            accept=".mp3,.wav,audio/mpeg,audio/wav,audio/x-wav"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              void handleCustomBgmFile(f);
            }}
          />
        </label>
      </div>

      {uploadError && (
        <div className="p-2 rounded border border-red-500/40 bg-red-500/10 text-[11px] text-red-300">
          {uploadError}
        </div>
      )}

      {previewError && (
        <div className="p-2 rounded border border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-200">
          {previewError}
        </div>
      )}

      {/* Category Filter Strip (Mobile horizontal scroll + desktop wrap) */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:flex-wrap">
        <button
          type="button"
          onClick={() => setCategoryFilter('all')}
          className={`min-h-[34px] px-2.5 rounded-md text-[11px] border whitespace-nowrap transition-colors ${
            categoryFilter === 'all'
              ? 'bg-zinc-100 text-zinc-950 border-zinc-100 font-semibold'
              : 'bg-[#121216] text-zinc-300 border-zinc-800 hover:border-zinc-600'
          }`}
        >
          All ({BGM_LIBRARY_TRACKS.length})
        </button>

        <button
          type="button"
          onClick={() => setCategoryFilter('favorites')}
          className={`min-h-[34px] px-2.5 rounded-md text-[11px] border inline-flex items-center gap-1 whitespace-nowrap transition-colors ${
            categoryFilter === 'favorites'
              ? 'bg-zinc-100 text-zinc-950 border-zinc-100 font-semibold'
              : 'bg-[#121216] text-zinc-300 border-zinc-800 hover:border-zinc-600'
          }`}
        >
          <Heart className="w-3 h-3" />
          <span>Favorites ({favoriteIds.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setCategoryFilter('recent')}
          className={`min-h-[34px] px-2.5 rounded-md text-[11px] border inline-flex items-center gap-1 whitespace-nowrap transition-colors ${
            categoryFilter === 'recent'
              ? 'bg-zinc-100 text-zinc-950 border-zinc-100 font-semibold'
              : 'bg-[#121216] text-zinc-300 border-zinc-800 hover:border-zinc-600'
          }`}
        >
          <Clock className="w-3 h-3" />
          <span>Recent ({recentIds.length})</span>
        </button>

        {BGM_CATEGORIES.map((cat: BgmCategoryOption) => (
          <button
            key={cat.id}
            type="button"
            onClick={() => setCategoryFilter(cat.id)}
            className={`min-h-[34px] px-2.5 rounded-md text-[11px] border whitespace-nowrap transition-colors ${
              categoryFilter === cat.id
                ? 'bg-amber-500 text-zinc-950 border-amber-400 font-semibold'
                : 'bg-[#121216] text-zinc-300 border-zinc-800 hover:border-zinc-600'
            }`}
          >
            {cat.label} ({categoryCounts.get(cat.id) || 0})
          </button>
        ))}
      </div>

      {/* Scrollable Track List */}
      <div className="max-h-[360px] overflow-y-auto space-y-2 pr-0.5">
        {visibleTracks.length === 0 ? (
          <div className="p-6 text-center rounded-md border border-zinc-800 bg-[#121216] text-xs text-zinc-400 space-y-2">
            <div>
              {categoryFilter === 'favorites'
                ? 'No favorite tracks saved yet. Tap the heart icon on any track to save it.'
                : categoryFilter === 'recent'
                  ? 'No recently used tracks yet. Select a track below to use it in your project.'
                  : 'No tracks matched your search filter.'}
            </div>
            <button
              type="button"
              onClick={() => {
                setCategoryFilter('all');
                setSearchQuery('');
              }}
              className="px-3 py-1.5 rounded border border-zinc-700 text-[11px] text-zinc-200 hover:border-zinc-500"
            >
              Show All Tracks
            </button>
          </div>
        ) : (
          visibleTracks.map((track) => {
            const isSelected = audio.bgmTrackId === track.id;
            const isPreviewing = previewTrackId === track.id;
            const isPlayingThis = isPreviewing && previewPlaying;
            const isFav = favoriteIds.includes(track.id);
            const showLicense = expandedLicenseTrackId === track.id;
            const effectiveDuration =
              isPreviewing && previewDurationSec > 0 ? previewDurationSec : track.durationSeconds;

            return (
              <div
                key={track.id}
                className={`p-2.5 rounded-md border transition-colors space-y-2 ${
                  isSelected
                    ? 'bg-amber-500/10 border-amber-500/50'
                    : 'bg-[#121216] border-zinc-800 hover:border-zinc-700'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  {/* Play / Pause Preview Button (>=40px touch target) */}
                  <button
                    type="button"
                    onClick={() =>
                      togglePreviewTrack({
                        id: track.id,
                        url: track.audioUrl,
                        durationSeconds: track.durationSeconds,
                      })
                    }
                    className={`w-10 h-10 shrink-0 rounded-md border flex items-center justify-center transition-colors ${
                      isPlayingThis
                        ? 'bg-amber-500 text-zinc-950 border-amber-400'
                        : 'bg-[#09090b] text-zinc-100 border-zinc-700 hover:border-zinc-500'
                    }`}
                    aria-label={isPlayingThis ? `Pause ${track.title}` : `Preview ${track.title}`}
                  >
                    {isPlayingThis ? (
                      <Pause className="w-4 h-4" />
                    ) : (
                      <Play className="w-4 h-4 ml-0.5" />
                    )}
                  </button>

                  {/* Track Info */}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-zinc-100 truncate">
                        {track.title}
                      </span>
                      <span className="text-[11px] font-mono tabular-nums text-zinc-400 shrink-0">
                        {formatDurationClock(track.durationSeconds)}
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-400 truncate mt-0.5">
                      {track.creator} · {track.categoryLabel} · {track.license.licenseShort}
                    </div>
                    <div className="text-[10px] text-zinc-500 truncate mt-0.5">
                      {track.moodTags.slice(0, 3).join(' · ')}
                    </div>
                  </div>
                </div>

                {/* Interactive Preview Seek Bar when active */}
                {isPreviewing && (
                  <div className="flex items-center gap-2 pt-0.5">
                    <span className="text-[10px] font-mono tabular-nums text-zinc-400 w-9">
                      {formatDurationClock(previewTimeSec)}
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(1, effectiveDuration)}
                      step={0.5}
                      value={Math.min(previewTimeSec, Math.max(1, effectiveDuration))}
                      onChange={(e) => seekPreview(Number(e.target.value))}
                      className="flex-1 h-1.5"
                      aria-label={`Seek ${track.title}`}
                    />
                    <span className="text-[10px] font-mono tabular-nums text-zinc-500 w-9 text-right">
                      {formatDurationClock(effectiveDuration)}
                    </span>
                  </div>
                )}

                {/* Actions Row */}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => toggleFavorite(track.id)}
                      className={`min-h-[34px] px-2 rounded border text-[11px] inline-flex items-center gap-1 ${
                        isFav
                          ? 'border-rose-500/40 text-rose-300 bg-rose-500/10'
                          : 'border-zinc-800 text-zinc-400 hover:text-zinc-200'
                      }`}
                      aria-label={isFav ? `Remove ${track.title} from favorites` : `Favorite ${track.title}`}
                    >
                      <Heart className={`w-3.5 h-3.5 ${isFav ? 'fill-current' : ''}`} />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedLicenseTrackId((cur) => (cur === track.id ? null : track.id))
                      }
                      className="min-h-[34px] px-2 rounded border border-zinc-800 text-[11px] text-zinc-400 hover:text-zinc-200 inline-flex items-center gap-1"
                    >
                      <Info className="w-3 h-3" />
                      <span>License</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleSelectBuiltInTrack(track)}
                    className={`min-h-[36px] px-3 rounded-md text-[11px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap ${
                      isSelected
                        ? 'bg-emerald-500 text-zinc-950'
                        : 'bg-zinc-100 text-zinc-950 hover:bg-white'
                    }`}
                  >
                    {isSelected ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>Selected</span>
                      </>
                    ) : (
                      <span>Select Track</span>
                    )}
                  </button>
                </div>

                {/* Expandable Verified License & Provenance Details */}
                {showLicense && (
                  <div className="p-2 rounded bg-[#09090b] border border-zinc-800 text-[10px] text-zinc-400 space-y-1">
                    <div>
                      <strong className="text-zinc-200">License:</strong> {track.license.license}
                    </div>
                    <div>
                      <strong className="text-zinc-200">Source:</strong> {track.license.source} ({track.license.sourceUrl})
                    </div>
                    <div>
                      <strong className="text-zinc-200">Commercial &amp; App Rights:</strong>{' '}
                      {track.license.permissionScope}
                    </div>
                    <div>
                      <strong className="text-zinc-200">Attribution:</strong>{' '}
                      {track.license.attributionRequired
                        ? track.license.attributionText || 'Credit required'
                        : 'Not required (CC0 1.0 Public Domain Dedication)'}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
