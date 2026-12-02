import crypto from 'crypto';
import express, { type Express, type Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Type } from '@google/genai';
import type {
  CartoonBackgroundPreset,
  CartoonCharacterId,
  CartoonPropId,
  MotionChartType,
  NarrationVoiceName,
  SceneTransitionType,
  StickmanAction,
  VideoGenerationProviderStatus,
  VideoProject,
  VideoRenderRecord,
  VideoScene,
  VideoStyle,
} from '../src/types/videoStudio';
import {
  getCanonicalSceneTranscript,
  normalizeNarrationTranscript,
} from '../src/utils/captionTimeline';
import {
  DEFAULT_TRANSITION_DURATION_SECONDS,
  clampTransitionDurationSeconds,
  normalizeTransitionType,
} from '../src/utils/sceneTransitions';
import { createDefaultAudioConfig } from '../src/utils/bgmMixer';
import { buildRichYouTubeTags } from '../src/utils/youtubeTags';
import {
  type AuthenticatedRequest,
  isProductionRuntime,
  requireServerOperator,
} from './aiProviders/authMiddleware';
import { executeAiTask } from './aiProviders/providerManager';
import { getDataDirPath } from './tokenCrypto';
import {
  assertSyncOk,
  deleteRowFromSupabase,
  fetchRowsFromSupabase,
  SupabasePersistenceError,
  syncRowsToSupabase,
} from './supabase/syncHelper';
import {
  createSignedStorageUrl,
  downloadStorageObjectToFile,
  getConfiguredSupabaseUploadLimitBytes,
  getLegacySafeStorageOwnerPrefix,
  getSafeStorageOwnerPrefix,
  getSupabaseAdmin,
  getSupabaseConfigDiagnostics,
  inspectStorageObjectMetadata,
  isLosslessLegacyPrefixOwner,
  isSupabaseConfigured,
  removeStorageObjects,
  uploadToSupabaseBucket,
} from './supabase/client';
import { getFfmpegDiagnostics, probeAndValidateMp4 } from './videoTranscoder';
import {
  attachAutoAudioToProject,
  getVideoAudioCapabilities,
  realignAudioTimelineToScenes,
  sanitizeNarrationVoice,
} from './videoAudio';
import { handleBgmStreamRequest } from './bgmStream';
import { aiGenerationLimiter, videoUploadLimiter } from './rateLimiters';

function getScopeKey(req: AuthenticatedRequest): string {
  const uid = req.operatorContext?.ownerScopeKey?.trim();
  if (!uid) {
    throw Object.assign(new Error('Authenticated owner identity could not be resolved.'), {
      statusCode: 401,
    });
  }
  return uid;
}

const DATA_DIR = getDataDirPath();
const MAX_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MB max per chunk
const MAX_CONCURRENT_UPLOADS_PER_OWNER = 3;
const UPLOAD_SESSION_TTL_MS = 30 * 60 * 1000;

async function resolveEffectiveSupabaseRenderLimitBytes(): Promise<number> {
  const configuredLimit = getConfiguredSupabaseUploadLimitBytes();
  const client = getSupabaseAdmin();
  if (!client) {
    return configuredLimit;
  }
  try {
    const { data, error } = await client.storage.getBucket('video-studio');
    const bucketLimit = Number((data as { file_size_limit?: number | null } | null)?.file_size_limit);
    if (!error && Number.isFinite(bucketLimit) && bucketLimit > 0) {
      // Never assume a larger bucket limit overrides Supabase's global Storage limit
      return Math.min(configuredLimit, bucketLimit);
    }
  } catch {
    // Fall back to configured/default 50 MB safe limit
  }
  return configuredLimit;
}

interface DevChunkUploadSession {
  uploadId: string;
  ownerScopeKey: string;
  projectId: string;
  renderId: string;
  format: 'mp4' | 'webm';
  mimeType: string;
  totalChunks: number;
  totalBytes: number;
  expectedSha256?: string;
  workDir: string;
  receivedChunks: Map<number, { size: number; sha256: string }>;
  status: 'active' | 'completing' | 'completed';
  storagePath?: string;
  storageBucket?: string;
  bytesUploaded?: number;
  createdAt: number;
  updatedAt: number;
}

// Local dev fallback ONLY when Supabase is unconfigured in non-production runtime
const devChunkUploadSessions = new Map<string, DevChunkUploadSession>();
const DEV_UPLOAD_SESSIONS_ROOT = path.join(DATA_DIR, 'video-studio-uploads');

export function cleanupExpiredUploadSessions(nowMs: number = Date.now()): void {
  const cutoff = nowMs - UPLOAD_SESSION_TTL_MS;
  const protectedDirs = new Set<string>();
  for (const [id, sess] of devChunkUploadSessions.entries()) {
    if (sess.status === 'completing') {
      protectedDirs.add(path.resolve(sess.workDir));
      continue;
    }
    if (sess.updatedAt < cutoff) {
      fs.rmSync(sess.workDir, { recursive: true, force: true });
      devChunkUploadSessions.delete(id);
    } else {
      protectedDirs.add(path.resolve(sess.workDir));
    }
  }

  try {
    if (fs.existsSync(DEV_UPLOAD_SESSIONS_ROOT)) {
      for (const entry of fs.readdirSync(DEV_UPLOAD_SESSIONS_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const fullDir = path.resolve(DEV_UPLOAD_SESSIONS_ROOT, entry.name);
        if (protectedDirs.has(fullDir)) continue;
        const stat = fs.statSync(fullDir);
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(fullDir, { recursive: true, force: true });
        }
      }
    }
  } catch {
    // Best-effort dev cleanup
  }
}

function handleRouteError(res: Response, err: unknown, fallbackMsg: string) {
  if (err instanceof SupabasePersistenceError) {
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      retriable: err.retriable,
    });
  }
  const statusCode = Number((err as { statusCode?: number } | undefined)?.statusCode || 500);
  const msg = err instanceof Error ? err.message : fallbackMsg;
  return res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({ error: msg });
}

interface SupabaseVideoProjectRow {
  id: string;
  owner_uid: string;
  workspace_id: string;
  title: string;
  topic: string;
  audience: string;
  visual_style: VideoStyle;
  aspect_ratio?: string;
  target_duration_sec: number;
  fps?: number;
  status: VideoProject['status'];
  script_approved: boolean;
  storyboard_json?: VideoScene[] | null;
  audio_config_json?: VideoProject['audio'] | null;
  settings_json?: Record<string, any> | null;
  created_at: string;
  updated_at: string;
}

interface SupabaseVideoScriptRow {
  id: string;
  owner_uid: string;
  project_id: string;
  hook_line?: string | null;
  full_script?: string | null;
  closing_cta?: string | null;
  provider_id?: string | null;
  model?: string | null;
  was_fallback?: boolean | null;
  approved?: boolean | null;
  created_at?: string;
  updated_at?: string;
}

interface SupabaseVideoSceneRow {
  id: string;
  owner_uid: string;
  project_id: string;
  scene_order: number;
  visual_style: VideoStyle;
  duration_sec: number;
  narration_text: string;
  on_screen_text?: string;
  stickman_config_json?: VideoScene['stickman'];
  cartoon_config_json?: VideoScene['cartoon'];
  motion_config_json?: VideoScene['motion'];
  subtitle_words_json?: string[];
  transition_type?: SceneTransitionType;
  background_preset?: CartoonBackgroundPreset;
}

interface SupabaseVideoRenderRow {
  id: string;
  owner_uid: string;
  project_id: string;
  format: 'mp4' | 'webm';
  width: number;
  height: number;
  fps: number;
  duration_sec: number;
  status: VideoRenderRecord['status'];
  progress_pct: number;
  checkpoint_json?: {
    engine?: VideoRenderRecord['engine'];
    lastCheckpointFrame?: number;
    sha256?: string | null;
    storageBucket?: string | null;
  } | null;
  storage_path?: string | null;
  output_url?: string | null;
  file_size_bytes?: number | null;
  error_message?: string | null;
  created_at: string;
  completed_at?: string | null;
}

function hydrateRenderRow(r: SupabaseVideoRenderRow): VideoRenderRecord {
  const resStr = `${Number(r.width) || 1080}x${Number(r.height) || 1920}`;
  const validResolution: VideoRenderRecord['resolution'] =
    resStr === '540x960' || resStr === '1920x1080' ? resStr : '1080x1920';
  return {
    id: r.id,
    projectId: r.project_id,
    status: r.status || 'completed',
    format: r.format === 'webm' ? 'webm' : 'mp4',
    resolution: validResolution,
    fps: Number(r.fps) || 30,
    durationSeconds: Number(r.duration_sec) || 75,
    engine: r.checkpoint_json?.engine || 'remotion-web',
    storagePath: r.storage_path || undefined,
    storageBucket: r.storage_path ? r.checkpoint_json?.storageBucket || 'video-studio' : undefined,
    progress: Number(r.progress_pct ?? 100),
    lastCheckpointFrame: r.checkpoint_json?.lastCheckpointFrame,
    error: r.error_message || undefined,
    createdAt: r.created_at,
  };
}

function hydrateProjectFromSupabaseRows(
  p: SupabaseVideoProjectRow,
  scriptRow: SupabaseVideoScriptRow | undefined,
  sceneRows: SupabaseVideoSceneRow[],
  renderRows: SupabaseVideoRenderRow[]
): VideoProject {
  const scenesFromJson = Array.isArray(p.storyboard_json) && p.storyboard_json.length > 0 ? p.storyboard_json : null;
  const scenes: VideoScene[] = scenesFromJson
    ? scenesFromJson.map((sc, idx) => {
        const canonical = getCanonicalSceneTranscript(sc);
        return {
          ...sc,
          orderIndex: sc.orderIndex ?? idx,
          narrationText: canonical,
          subtitleText: canonical,
        };
      })
    : [...sceneRows]
        .sort((a, b) => (a.scene_order ?? 0) - (b.scene_order ?? 0))
        .map((sc, idx) => {
          const canonical = normalizeNarrationTranscript(
            sc.narration_text ||
              (Array.isArray(sc.subtitle_words_json) ? sc.subtitle_words_json.join(' ') : '')
          );
          return {
            id: sc.id,
            orderIndex: sc.scene_order ?? idx,
            title: sc.on_screen_text || `Scene ${idx + 1}`,
            durationSeconds: Number(sc.duration_sec) || 7,
            style: sc.visual_style || p.visual_style || 'hybrid',
            narrationText: canonical,
            subtitleText: canonical,
            visualDirection: '',
          stickman: sc.stickman_config_json || {
            enabled: true,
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
          },
          cartoon: sc.cartoon_config_json || {
            enabled: false,
            backgroundPreset: sc.background_preset || 'recording-studio',
            characterId: 'artist',
            characterColor: '#e4e4e7',
            accentColor: '#f59e0b',
            props: ['condenser-mic'],
          },
          motion: sc.motion_config_json || {
            headline: sc.on_screen_text || `Scene ${idx + 1}`,
            highlightWords: [],
            chartType: 'none',
            transition: sc.transition_type || 'crossfade',
            accentColor: '#f59e0b',
            backgroundColor: '#09090b',
          },
        };
      });

  const fullNarration =
    scriptRow?.full_script || scenes.map((s) => s.narrationText).filter(Boolean).join(' ');
  const settings = p.settings_json && typeof p.settings_json === 'object' ? (p.settings_json as any) : {};
  const targetDur = Number(p.target_duration_sec) || 75;

  const inferredStage: VideoProject['workflowStage'] =
    settings.workflowStage ||
    (p.status === 'rendered' ? 'export' : p.script_approved ? 'storyboard' : 'script');

  return {
    id: p.id,
    workspaceId: 'ws-behind-the-release',
    title: p.title,
    topic: p.topic || p.title,
    audience: p.audience || 'Independent recording artists and producers',
    destination: settings.destination || 'both',
    primaryStyle: p.visual_style || 'hybrid',
    targetDurationSeconds: targetDur,
    workflowStage: inferredStage,
    approvedForRender: Boolean(p.script_approved),
    status: p.status || 'script-ready',
    script: {
      id: scriptRow?.id || `scr_${p.id}`,
      hook: scriptRow?.hook_line || scenes[0]?.narrationText || '',
      bodySummary: typeof settings.bodySummary === 'string' ? settings.bodySummary : '',
      closingCta: scriptRow?.closing_cta || scenes[scenes.length - 1]?.narrationText || '',
      fullNarration,
      estimatedDurationSeconds: targetDur,
      targetDurationSeconds: targetDur,
      educationalTakeaway:
        typeof settings.educationalTakeaway === 'string' && settings.educationalTakeaway
          ? settings.educationalTakeaway
          : p.topic || '',
      suggestedCaption:
        typeof settings.suggestedCaption === 'string' && settings.suggestedCaption
          ? settings.suggestedCaption
          : `${p.title} — Behind The Release`,
      hashtags: buildRichYouTubeTags({
        title: p.title,
        topic: p.topic || p.title,
        caption: typeof settings.suggestedCaption === 'string' ? settings.suggestedCaption : undefined,
        existingTags: Array.isArray(settings.hashtags) ? settings.hashtags : undefined,
        platform: settings.destination === 'youtube-shorts' ? 'youtube-shorts' : 'instagram-reel',
        minCount: 15,
        targetCount: 16,
        asHashtags: true,
      }),
      providerId: (scriptRow?.provider_id as VideoProject['script']['providerId']) || 'fallback',
      model: scriptRow?.model || undefined,
      wasFallback: Boolean(scriptRow?.was_fallback),
    },
    scenes,
    audio: p.audio_config_json
      ? {
          ...createDefaultAudioConfig(),
          ...p.audio_config_json,
        }
      : createDefaultAudioConfig(),
    captionStyle: settings.captionStyle || (settings.position ? settings : {
      position: 'bottom',
      highlightColor: '#f59e0b',
      fontSize: 44,
      showProgressBar: true,
      showBrandWatermark: true,
    }),
    renders: [...renderRows]
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .map(hydrateRenderRow),
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

async function listProjectsAuthoritative(scopeKey: string): Promise<VideoProject[]> {
  if (isSupabaseConfigured()) {
    const [projRows, scriptRows, sceneRows, renderRows] = await Promise.all([
      fetchRowsFromSupabase<SupabaseVideoProjectRow>(
        'video_projects',
        scopeKey,
        { column: 'updated_at', ascending: false },
        { workspace_id: 'ws-behind-the-release' }
      ).then((r) => assertSyncOk(r) || []),
      fetchRowsFromSupabase<SupabaseVideoScriptRow>('video_scripts', scopeKey).then(
        (r) => assertSyncOk(r) || []
      ),
      fetchRowsFromSupabase<SupabaseVideoSceneRow>('video_scenes', scopeKey).then(
        (r) => assertSyncOk(r) || []
      ),
      fetchRowsFromSupabase<SupabaseVideoRenderRow>('video_renders', scopeKey).then(
        (r) => assertSyncOk(r) || []
      ),
    ]);

    const scriptsByProject = new Map<string, SupabaseVideoScriptRow>();
    for (const sr of scriptRows) scriptsByProject.set(sr.project_id, sr);

    const scenesByProject = new Map<string, SupabaseVideoSceneRow[]>();
    for (const sc of sceneRows) {
      const list = scenesByProject.get(sc.project_id) || [];
      list.push(sc);
      scenesByProject.set(sc.project_id, list);
    }

    const rendersByProject = new Map<string, SupabaseVideoRenderRow[]>();
    for (const rn of renderRows) {
      const list = rendersByProject.get(rn.project_id) || [];
      list.push(rn);
      rendersByProject.set(rn.project_id, list);
    }

    return projRows.map((p) =>
      hydrateProjectFromSupabaseRows(
        p,
        scriptsByProject.get(p.id),
        scenesByProject.get(p.id) || [],
        rendersByProject.get(p.id) || []
      )
    );
  }

  if (isProductionRuntime()) {
    throw new SupabasePersistenceError({
      ok: false,
      code: 'SUPABASE_NOT_CONFIGURED',
      message: 'Supabase must be configured in production for Video Studio persistence.',
      retriable: false,
      statusCode: 503,
    });
  }

  const store = loadStore(scopeKey);
  return [...store.projects].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function getProjectAuthoritative(scopeKey: string, projectId: string): Promise<VideoProject | null> {
  if (isSupabaseConfigured()) {
    const [projRows, scriptRows, sceneRows, renderRows] = await Promise.all([
      fetchRowsFromSupabase<SupabaseVideoProjectRow>('video_projects', scopeKey, undefined, {
        id: projectId,
        workspace_id: 'ws-behind-the-release',
      }).then((r) => assertSyncOk(r) || []),
      fetchRowsFromSupabase<SupabaseVideoScriptRow>('video_scripts', scopeKey, undefined, {
        project_id: projectId,
      }).then((r) => assertSyncOk(r) || []),
      fetchRowsFromSupabase<SupabaseVideoSceneRow>('video_scenes', scopeKey, undefined, {
        project_id: projectId,
      }).then((r) => assertSyncOk(r) || []),
      fetchRowsFromSupabase<SupabaseVideoRenderRow>('video_renders', scopeKey, undefined, {
        project_id: projectId,
      }).then((r) => assertSyncOk(r) || []),
    ]);

    const p = projRows[0];
    if (!p) return null;
    return hydrateProjectFromSupabaseRows(p, scriptRows[0], sceneRows, renderRows);
  }

  if (isProductionRuntime()) {
    throw new SupabasePersistenceError({
      ok: false,
      code: 'SUPABASE_NOT_CONFIGURED',
      message: 'Supabase must be configured in production for Video Studio persistence.',
      retriable: false,
      statusCode: 503,
    });
  }

  const store = loadStore(scopeKey);
  return (
    store.projects.find((p) => p.id === projectId && p.workspaceId === 'ws-behind-the-release') || null
  );
}

async function verifyVideoProjectOwnership(
  scopeKey: string,
  projectId: string
): Promise<{ project: VideoProject | null; owned: boolean }> {
  const project = await getProjectAuthoritative(scopeKey, projectId);
  return { project, owned: Boolean(project) };
}

async function findExistingStorageRenderObject(
  ownerUid: string,
  projectId: string,
  renderId: string,
  format: 'mp4' | 'webm',
  expectedBytes?: number,
  knownStoragePath?: string
): Promise<{ exists: boolean; objectPath: string; size?: number; signedUrl?: string }> {
  const client = getSupabaseAdmin();
  const safeOwner = getSafeStorageOwnerPrefix(ownerUid);
  const fileName = `${renderId}.${format}`;
  const canonicalObjectPath = `${safeOwner}/${projectId}/${fileName}`;
  if (!client) {
    return { exists: false, objectPath: canonicalObjectPath };
  }

  const candidates: string[] = [];
  if (knownStoragePath && !candidates.includes(knownStoragePath)) {
    candidates.push(knownStoragePath);
  }

  // DB-record-first resolution for any pre-Phase-1.5 object path belonging strictly to this ownerUid
  const { data: renderRow } = await client
    .from('video_renders')
    .select('storage_path')
    .eq('owner_uid', ownerUid)
    .eq('project_id', projectId)
    .eq('id', renderId)
    .maybeSingle();
  const dbPath = (renderRow as { storage_path?: string | null } | null)?.storage_path;
  if (dbPath && !candidates.includes(dbPath)) {
    candidates.push(dbPath);
  }

  if (!candidates.includes(canonicalObjectPath)) {
    candidates.push(canonicalObjectPath);
  }

  // Read-only legacy prefix check ONLY when ownerUid maps losslessly without collision risk
  if (isLosslessLegacyPrefixOwner(ownerUid)) {
    const legacyPath = `${getLegacySafeStorageOwnerPrefix(ownerUid)}/${projectId}/${fileName}`;
    if (!candidates.includes(legacyPath)) {
      candidates.push(legacyPath);
    }
  }

  for (const candidatePath of candidates) {
    const meta = await inspectStorageObjectMetadata('video-studio', candidatePath);
    if (!meta.exists) continue;
    if (
      typeof expectedBytes === 'number' &&
      expectedBytes > 0 &&
      typeof meta.size === 'number' &&
      meta.size > 0 &&
      meta.size !== expectedBytes
    ) {
      continue;
    }
    const signed = await createSignedStorageUrl('video-studio', candidatePath, 3600);
    return {
      exists: true,
      objectPath: candidatePath,
      size: meta.size || expectedBytes,
      signedUrl: signed.ok ? signed.signedUrl : undefined,
    };
  }

  return { exists: false, objectPath: canonicalObjectPath };
}

const STICKMAN_ACTIONS: StickmanAction[] = [
  'idle',
  'walking',
  'pointing',
  'thinking',
  'celebrating',
  'explaining',
  'typing',
  'presenting',
  'head-shake',
  'nodding',
  'holding-mic',
  'working-at-desk',
  'looking-at-phone',
  'showing-chart',
  'reacting-surprised',
  'crossed-arms',
  'thumbs-up',
  'waving',
];

const CARTOON_BACKGROUNDS: CartoonBackgroundPreset[] = [
  'recording-studio',
  'vocal-booth',
  'desk-setup',
  'stage-spotlight',
  'mobile-analytics',
  'minimal-dark',
];

const CARTOON_CHARACTERS: CartoonCharacterId[] = [
  'artist',
  'producer',
  'engineer',
  'creator',
  'none',
];

const CARTOON_PROPS: CartoonPropId[] = [
  'condenser-mic',
  'studio-monitors',
  'laptop-daw',
  'vinyl-record',
  'waveform',
  'stream-counter',
  'phone-ui',
  'cash-stack',
];

const TRANSITIONS: SceneTransitionType[] = [
  'cut',
  'fade',
  'crossfade',
  'dissolve',
  'slide',
];

interface VideoStudioStore {
  projects: VideoProject[];
  updatedAt: string;
}

function getStorePath(scopeKey: string): string {
  const safe = scopeKey.replace(/[^a-zA-Z0-9_-]/g, '_');
  const suffix = safe === 'local-preview' ? '' : `-${safe}`;
  return path.join(DATA_DIR, `video-studio${suffix}.json`);
}

function loadStore(scopeKey: string): VideoStudioStore {
  const filePath = getStorePath(scopeKey);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<VideoStudioStore>;
      if (Array.isArray(parsed.projects)) {
        return {
          projects: parsed.projects,
          updatedAt: parsed.updatedAt || new Date().toISOString(),
        };
      }
    }
  } catch (err) {
    console.warn('Could not read video studio store:', err);
  }
  return { projects: [], updatedAt: new Date().toISOString() };
}

function saveStore(scopeKey: string, store: VideoStudioStore): void {
  store.updatedAt = new Date().toISOString();
  const filePath = getStorePath(scopeKey);
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, filePath);
}

function clampDuration60To90(raw: number | undefined): number {
  const num = Number(raw) || 75;
  return Math.max(60, Math.min(90, Math.round(num)));
}

function sanitizeAction(raw: string | undefined, fallback: StickmanAction = 'explaining'): StickmanAction {
  if (raw && STICKMAN_ACTIONS.includes(raw as StickmanAction)) {
    return raw as StickmanAction;
  }
  return fallback;
}

function sanitizeBackground(raw: string | undefined): CartoonBackgroundPreset {
  if (raw && CARTOON_BACKGROUNDS.includes(raw as CartoonBackgroundPreset)) {
    return raw as CartoonBackgroundPreset;
  }
  return 'recording-studio';
}

function sanitizeCharacter(raw: string | undefined): CartoonCharacterId {
  if (raw && CARTOON_CHARACTERS.includes(raw as CartoonCharacterId)) {
    return raw as CartoonCharacterId;
  }
  return 'artist';
}

function sanitizeProps(raw: unknown): CartoonPropId[] {
  if (!Array.isArray(raw)) return ['condenser-mic', 'waveform'];
  const valid = raw.filter((p): p is CartoonPropId =>
    typeof p === 'string' && CARTOON_PROPS.includes(p as CartoonPropId)
  );
  return valid.length > 0 ? valid.slice(0, 4) : ['condenser-mic'];
}

function sanitizeStyle(raw: string | undefined, primary: VideoStyle): VideoStyle {
  if (raw === 'stickman' || raw === 'cartoon-2d' || raw === 'motion-graphics' || raw === 'hybrid') {
    return raw;
  }
  return primary;
}

function normalizeSceneDurations(scenes: VideoScene[], targetDurationSeconds: number): VideoScene[] {
  if (scenes.length === 0) return scenes;
  const target = clampDuration60To90(targetDurationSeconds);
  const rawTotal = scenes.reduce((acc, s) => acc + Math.max(4, Number(s.durationSeconds) || 7), 0);
  const factor = target / rawTotal;
  const scaled = scenes.map((s) => ({
    ...s,
    durationSeconds: Math.max(4, Math.min(18, Math.round((Math.max(4, Number(s.durationSeconds) || 7) * factor) * 2) / 2)),
  }));
  const currentTotal = scaled.reduce((acc, s) => acc + s.durationSeconds, 0);
  const diff = Number((target - currentTotal).toFixed(1));
  if (Math.abs(diff) >= 0.5 && scaled.length > 0) {
    const lastIdx = scaled.length - 1;
    scaled[lastIdx].durationSeconds = Math.max(4, Number((scaled[lastIdx].durationSeconds + diff).toFixed(1)));
  }
  return scaled.map((s, idx) => ({ ...s, orderIndex: idx }));
}

export function buildDeterministicFallbackProject(input: {
  topic: string;
  audience: string;
  style: VideoStyle;
  targetDurationSeconds: number;
  destination: VideoProject['destination'];
}): VideoProject {
  const target = clampDuration60To90(input.targetDurationSeconds);
  const id = `vid_${crypto.randomBytes(5).toString('hex')}`;
  const now = new Date().toISOString();
  const baseTopic = input.topic.trim() || 'How Independent Artists Structure a 4-Week Release Rollout';

  const templateBeats: Array<{
    title: string;
    action: StickmanAction;
    bg: CartoonBackgroundPreset;
    chart: MotionChartType;
    headline: string;
    subheadline: string;
    narration: string;
    kpiValue?: string;
    kpiLabel?: string;
    highlightWords: string[];
  }> = [
    {
      title: 'Hook — The Drop Mistake',
      action: 'reacting-surprised',
      bg: 'recording-studio',
      chart: 'none',
      headline: 'Stop Dropping Singles Cold',
      subheadline: baseTopic,
      narration: 'Most independent artists spend months perfecting every vocal and mix detail, then upload the finished song on Friday with zero pre-release runway.',
      kpiValue: '0 Runway',
      kpiLabel: 'Why cold drops stall early',
      highlightWords: ['Stop', 'Friday', 'zero'],
    },
    {
      title: 'Problem Breakdown',
      action: 'head-shake',
      bg: 'mobile-analytics',
      chart: 'bar',
      headline: 'Day-One Spike vs Flatline',
      subheadline: 'Why algorithmic momentum stalls without pre-release signals',
      narration: 'When listeners discover a record for the very first time on release day, saves and repeat streams lag far behind key platform triggers.',
      kpiValue: '-68%',
      kpiLabel: 'Week-2 retention drop',
      highlightWords: ['release day', 'saves', 'platform'],
    },
    {
      title: 'The 4-Week Framework',
      action: 'presenting',
      bg: 'desk-setup',
      chart: 'timeline',
      headline: 'Four Intentional Checkpoints',
      subheadline: 'Turn one master track into 14 pieces of native storytelling',
      narration: 'Instead, map every launch across four focused checkpoints: master prep, sonic story teasers, pre-save social proof, and post-drop momentum.',
      highlightWords: ['four', 'master', 'momentum'],
    },
    {
      title: 'Step 1 — Mix & Sonic Identity',
      action: 'holding-mic',
      bg: 'vocal-booth',
      chart: 'none',
      headline: 'Lock Mastering & Stem Snippets',
      subheadline: 'Export clean 15s hook cuts alongside final 24-bit masters',
      narration: 'Week one starts inside the studio: export clean acapella hooks, instrumental stem breakdowns, and quick voice-memo stories while the session feels fresh.',
      kpiValue: '15s Hooks',
      kpiLabel: 'Cut straight from final stems',
      highlightWords: ['Week one', 'hooks', 'fresh'],
    },
    {
      title: 'Step 2 — Visual World',
      action: 'explaining',
      bg: 'recording-studio',
      chart: 'comparison',
      headline: 'Template Promo vs Story Narrative',
      subheadline: 'Give listeners a reason to care before the link drops',
      narration: 'Skip generic static cover-art slideshows. Show viewers the chord progression, the lyric tension, and the creative risk that almost stayed off the record.',
      highlightWords: ['generic', 'tension', 'record'],
    },
    {
      title: 'Step 3 — Short-Form Engine',
      action: 'showing-chart',
      bg: 'mobile-analytics',
      chart: 'line',
      headline: 'Compound Watch-Time Signals',
      subheadline: 'Consistent hooks train discovery feeds before release Friday',
      narration: 'Publish three focused educational or behind-the-scenes clips ahead of drop week so warm fans recognize your chorus the moment streaming opens.',
      kpiValue: '3.2x',
      kpiLabel: 'Pre-save conversion lift',
      highlightWords: ['three', 'chorus', 'warm'],
    },
    {
      title: 'Step 4 — Release Week Focus',
      action: 'working-at-desk',
      bg: 'desk-setup',
      chart: 'flowchart',
      headline: 'Route Attention To One Action',
      subheadline: 'Every caption & comment points to one listening link',
      narration: 'On launch week, simplify your ask across every post. Route viewers to one primary streaming link or full mix breakdown without any extra clutter.',
      highlightWords: ['simplify', 'one', 'link'],
    },
    {
      title: 'Week 2+ Sustain',
      action: 'celebrating',
      bg: 'stage-spotlight',
      chart: 'bar',
      headline: 'Extend The Release Shelf Life',
      subheadline: 'Acoustic cuts, lyric annotations & studio commentary',
      narration: 'Your release campaign does not end on Sunday night. Repurpose live acoustic takes, lyric annotations, and studio sessions through weeks two and three.',
      kpiValue: '3x Reach',
      kpiLabel: 'Post-release catalog tail',
      highlightWords: ['Sunday', 'Repurpose', 'three'],
    },
    {
      title: 'Takeaway & Call to Action',
      action: 'pointing',
      bg: 'minimal-dark',
      chart: 'timeline',
      headline: 'Save This Release Blueprint',
      subheadline: 'Behind The Release — Artist Education Series',
      narration: 'Save this four-week release breakdown before your next single drops, and follow Behind The Release for complete studio production playbooks.',
      highlightWords: ['Save', 'Behind The Release'],
    },
  ];

  const perScene = Number((target / templateBeats.length).toFixed(1));
  const propSets: CartoonPropId[][] = [
    ['condenser-mic', 'waveform'],
    ['phone-ui', 'stream-counter'],
    ['laptop-daw', 'studio-monitors'],
    ['condenser-mic', 'vinyl-record'],
    ['studio-monitors', 'waveform'],
    ['stream-counter', 'phone-ui'],
    ['laptop-daw', 'waveform'],
    ['vinyl-record', 'condenser-mic'],
    ['waveform', 'stream-counter'],
  ];

  const rawScenes: VideoScene[] = templateBeats.map((b, idx) => {
    const resolvedStyle: VideoStyle =
      input.style === 'hybrid'
        ? idx % 3 === 0
          ? 'stickman'
          : idx % 3 === 1
            ? 'cartoon-2d'
            : 'motion-graphics'
        : input.style;

    return {
      id: `sc_${crypto.randomBytes(4).toString('hex')}`,
      orderIndex: idx,
      title: b.title,
      durationSeconds: perScene,
      style: resolvedStyle,
      narrationText: b.narration,
      subtitleText: b.narration,
      visualDirection: `${b.title}: ${b.subheadline}`,
      stickman: {
        enabled: resolvedStyle === 'stickman' || input.style === 'hybrid' || b.chart === 'none',
        action: b.action,
        bodyColor: '#f4f4f5',
        outlineColor: '#18181b',
        headShape: 'circle',
        headScale: 1,
        limbThickness: 8,
        expression: idx === 0 ? 'surprised' : idx === 7 ? 'happy' : 'focused',
        accessories: idx % 2 === 0 ? ['headphones'] : ['cap'],
        positionX: input.style === 'hybrid' ? 28 : 50,
        positionY: 62,
        scale: 1,
        flipped: idx % 2 === 1,
      },
      cartoon: {
        enabled: resolvedStyle === 'cartoon-2d' || input.style === 'hybrid' || b.chart === 'none',
        backgroundPreset: b.bg,
        characterId: idx % 2 === 0 ? 'artist' : 'producer',
        characterColor: '#e4e4e7',
        accentColor: '#f59e0b',
        props: propSets[idx % propSets.length],
      },
      motion: {
        headline: b.headline,
        subheadline: b.subheadline,
        kicker: `Step 0${idx + 1}`,
        highlightWords: b.highlightWords,
        kpiValue: b.kpiValue,
        kpiLabel: b.kpiLabel,
        chartType: b.chart,
        chartData:
          b.chart === 'bar' || b.chart === 'line'
            ? [
                { label: 'Wk 1', value: 42 },
                { label: 'Wk 2', value: 68 },
                { label: 'Wk 3', value: 84 },
                { label: 'Drop', value: 96 },
              ]
            : undefined,
        comparisonLeft:
          b.chart === 'comparison'
            ? { label: 'Cold Drop', points: ['Zero context', 'Generic cover video', 'Fast drop-off'] }
            : undefined,
        comparisonRight:
          b.chart === 'comparison'
            ? { label: 'Story Rollout', points: ['Studio hook demos', 'Clear lyric thesis', '3x saves'] }
            : undefined,
        timelineSteps:
          b.chart === 'timeline' || b.chart === 'flowchart'
            ? [
                { step: 'Week 1', detail: 'Masters + hook cuts' },
                { step: 'Week 2', detail: 'Story clips' },
                { step: 'Launch', detail: 'Single clear link' },
              ]
            : undefined,
        calloutBadge: b.kpiValue ? `${b.kpiValue} ${b.kpiLabel || ''}`.trim() : undefined,
        transition: 'cut',
        transitionDurationSeconds: DEFAULT_TRANSITION_DURATION_SECONDS,
        accentColor: '#f59e0b',
        backgroundColor: '#09090b',
      },
    };
  });

  const normalizedScenes = normalizeSceneDurations(rawScenes, target);
  const fullNarration = normalizedScenes.map((s) => s.narrationText).join(' ');

  return {
    id,
    workspaceId: 'ws-behind-the-release',
    title: baseTopic.slice(0, 80),
    topic: baseTopic,
    audience: input.audience || 'Independent recording artists and producers',
    destination: input.destination || 'both',
    primaryStyle: input.style,
    targetDurationSeconds: target,
    workflowStage: 'script',
    approvedForRender: false,
    status: 'script-ready',
    script: {
      id: `scr_${crypto.randomBytes(4).toString('hex')}`,
      hook: normalizedScenes[0]?.narrationText || '',
      bodySummary: normalizedScenes.slice(1, -1).map((s) => s.title).join(' -> '),
      closingCta: normalizedScenes[normalizedScenes.length - 1]?.narrationText || '',
      fullNarration,
      estimatedDurationSeconds: target,
      targetDurationSeconds: target,
      educationalTakeaway: 'Structure release storytelling over four checkpoints before drop day.',
      suggestedCaption: `${baseTopic} — save this playbook for your next release.`,
      hashtags: buildRichYouTubeTags({
        title: baseTopic,
        topic: baseTopic,
        existingTags: ['#behindtherelease', '#independentartist', '#musicmarketing', '#musicianlife'],
        platform: input.destination === 'youtube-shorts' ? 'youtube-shorts' : 'instagram-reel',
        minCount: 15,
        targetCount: 16,
        asHashtags: true,
      }),
      providerId: 'fallback',
      model: 'local-template',
      wasFallback: true,
    },
    scenes: normalizedScenes,
    audio: createDefaultAudioConfig(),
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

function getVideoGenerationProviders(): VideoGenerationProviderStatus[] {
  const hfConfigured = Boolean(process.env.HUGGINGFACE_TOKEN?.trim());
  const repConfigured = Boolean(process.env.REPLICATE_API_TOKEN?.trim());
  return [
    {
      id: 'remotion-local',
      label: 'Remotion Studio Renderer (Free License)',
      kind: 'built-in-renderer',
      enabled: true,
      configured: true,
      freeTier: true,
      requiresPaidBilling: false,
      note: 'Client/local deterministic 1080x1920 @ 30fps rendering via Remotion Web Renderer + FFmpeg fallback.',
    },
    {
      id: 'huggingface',
      label: 'HuggingFace Inference Video Adapter (Optional)',
      kind: 'optional-video-adapter',
      enabled: false,
      configured: hfConfigured,
      freeTier: true,
      requiresPaidBilling: false,
      note: 'Disabled by default. Configure HUGGINGFACE_TOKEN to enable optional experimental clip generation.',
    },
    {
      id: 'replicate',
      label: 'Replicate Video Adapter (Optional)',
      kind: 'optional-video-adapter',
      enabled: false,
      configured: repConfigured,
      freeTier: false,
      requiresPaidBilling: false,
      note: 'Disabled by default and never auto-selected to protect against paid billing.',
    },
  ];
}

async function persistVideoProjectAuthoritative(project: VideoProject, ownerUid: string): Promise<void> {
  if (!isSupabaseConfigured()) {
    if (isProductionRuntime()) {
      throw new SupabasePersistenceError({
        ok: false,
        code: 'SUPABASE_NOT_CONFIGURED',
        message: 'Supabase must be configured in production before saving Video Studio projects.',
        retriable: false,
        statusCode: 503,
      });
    }
    const store = loadStore(ownerUid);
    const idx = store.projects.findIndex((p) => p.id === project.id);
    if (idx >= 0) store.projects[idx] = project;
    else store.projects.unshift(project);
    saveStore(ownerUid, store);
    return;
  }

  assertSyncOk(
    await syncRowsToSupabase(
      'video_projects',
      [
        {
          id: project.id,
          owner_uid: ownerUid,
          workspace_id: project.workspaceId,
          title: project.title,
          topic: project.topic,
          audience: project.audience,
          visual_style: project.primaryStyle,
          aspect_ratio: '9:16',
          target_duration_sec: project.targetDurationSeconds,
          fps: 30,
          status: project.status,
          script_approved: project.approvedForRender,
          storyboard_json: project.scenes,
          audio_config_json: project.audio,
          settings_json: {
            captionStyle: project.captionStyle,
            destination: project.destination || 'both',
            workflowStage: project.workflowStage || 'script',
            hashtags: project.script.hashtags || [],
            suggestedCaption: project.script.suggestedCaption || '',
            bodySummary: project.script.bodySummary || '',
            educationalTakeaway: project.script.educationalTakeaway || '',
          },
          created_at: project.createdAt,
          updated_at: project.updatedAt,
        },
      ],
      'owner_uid,id'
    )
  );

  assertSyncOk(
    await syncRowsToSupabase(
      'video_scripts',
      [
        {
          id: project.script.id,
          owner_uid: ownerUid,
          project_id: project.id,
          hook_line: project.script.hook,
          full_script: project.script.fullNarration,
          closing_cta: project.script.closingCta,
          provider_id: project.script.providerId || 'fallback',
          model: project.script.model || 'local-template',
          was_fallback: Boolean(project.script.wasFallback),
          approved: project.approvedForRender,
          created_at: project.createdAt,
          updated_at: project.updatedAt,
        },
      ],
      'owner_uid,id'
    )
  );

  if (project.scenes.length > 0) {
    assertSyncOk(
      await syncRowsToSupabase(
        'video_scenes',
        project.scenes.map((sc) => ({
          id: sc.id,
          owner_uid: ownerUid,
          project_id: project.id,
          scene_order: sc.orderIndex,
          visual_style: sc.style,
          duration_sec: sc.durationSeconds,
          narration_text: sc.narrationText,
          on_screen_text: sc.motion.headline,
          stickman_config_json: sc.stickman,
          cartoon_config_json: sc.cartoon,
          motion_config_json: sc.motion,
          subtitle_words_json: sc.subtitleText.split(/\s+/).filter(Boolean),
          transition_type: sc.motion.transition,
          background_preset: sc.cartoon.backgroundPreset,
          created_at: project.createdAt,
          updated_at: project.updatedAt,
        })),
        'owner_uid,id'
      )
    );
  }
}

export function registerVideoStudio(app: Express): void {
  const jsonParser = express.json({ limit: '16mb' });
  const authGuard = requireServerOperator('ws-behind-the-release');

  app.get('/api/video-studio/providers', authGuard, async (_req: AuthenticatedRequest, res: Response) => {
    const mediaProcessing = await getFfmpegDiagnostics().catch(() => null);
    return res.json({
      providers: getVideoGenerationProviders(),
      audioCapabilities: getVideoAudioCapabilities(),
      mediaProcessing: mediaProcessing
        ? {
            ready: mediaProcessing.ready,
            ffmpegAvailable: mediaProcessing.ffmpegAvailable,
            ffmpegSource: mediaProcessing.ffmpegSource,
            ffprobeAvailable: mediaProcessing.ffprobeAvailable,
            ffprobeSource: mediaProcessing.ffprobeSource,
            diagnostic: mediaProcessing.diagnostic,
          }
        : undefined,
    });
  });

  app.get('/api/video-studio/audio-capabilities', authGuard, (_req: AuthenticatedRequest, res: Response) => {
    return res.json({ capabilities: getVideoAudioCapabilities() });
  });

  app.get('/api/video-studio/bgm-stream/:trackId', (req, res) => {
    void handleBgmStreamRequest(String(req.params.trackId || ''), req, res);
  });

  app.get('/audio/bgm/:category/:filename', (req, res) => {
    void handleBgmStreamRequest(String(req.params.filename || ''), req, res);
  });

  app.get('/api/video-studio/projects', authGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scopeKey = getScopeKey(req);
      const projects = await listProjectsAuthoritative(scopeKey);
      return res.json({ projects });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to load video projects.');
    }
  });

  app.post('/api/video-studio/projects', jsonParser, authGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scopeKey = getScopeKey(req);
      const body = req.body as { project?: VideoProject };
      if (!body.project || !body.project.title) {
        return res.status(400).json({ error: 'Valid project payload is required.' });
      }
      const now = new Date().toISOString();
      const incomingScenes = Array.isArray(body.project.scenes) ? body.project.scenes : [];
      const hasTimedScenes =
        incomingScenes.length > 0 &&
        incomingScenes.every((sc) => typeof sc.durationSeconds === 'number' && sc.durationSeconds >= 1);
      const project: VideoProject = {
        ...body.project,
        id: body.project.id || `vid_${crypto.randomBytes(5).toString('hex')}`,
        workspaceId: 'ws-behind-the-release',
        targetDurationSeconds: clampDuration60To90(body.project.targetDurationSeconds),
        scenes: hasTimedScenes
          ? incomingScenes.map((sc, idx) => ({ ...sc, orderIndex: idx }))
          : normalizeSceneDurations(incomingScenes, body.project.targetDurationSeconds || 75),
        createdAt: body.project.createdAt || now,
        updatedAt: now,
      };

      await persistVideoProjectAuthoritative(project, scopeKey);
      return res.json({ project });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to save video project.');
    }
  });

  app.put('/api/video-studio/projects/:id', jsonParser, authGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scopeKey = getScopeKey(req);
      const id = String(req.params.id || '');
      const existing = await getProjectAuthoritative(scopeKey, id);
      if (!existing) {
        return res.status(404).json({ error: 'Video project not found.' });
      }
      const incoming = req.body as Partial<VideoProject>;
      const targetDur = clampDuration60To90(incoming.targetDurationSeconds ?? existing.targetDurationSeconds);
      const nextScenes = (incoming.scenes ? incoming.scenes : existing.scenes).map((s, i) => {
        const canonical = getCanonicalSceneTranscript(s);
        return {
          ...s,
          orderIndex: i,
          narrationText: canonical,
          subtitleText: canonical,
        };
      });
      const mergedAudio = realignAudioTimelineToScenes(nextScenes, {
        ...existing.audio,
        ...(incoming.audio || {}),
      });
      const updated: VideoProject = {
        ...existing,
        ...incoming,
        id: existing.id,
        workspaceId: 'ws-behind-the-release',
        targetDurationSeconds: targetDur,
        scenes: nextScenes,
        audio: mergedAudio,
        updatedAt: new Date().toISOString(),
      };
      await persistVideoProjectAuthoritative(updated, scopeKey);
      return res.json({ project: updated });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to update video project.');
    }
  });

  app.delete('/api/video-studio/projects/:id', authGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scopeKey = getScopeKey(req);
      const id = String(req.params.id || '');
      if (isSupabaseConfigured()) {
        assertSyncOk(
          await deleteRowFromSupabase('video_projects', scopeKey, id, {
            workspace_id: 'ws-behind-the-release',
          })
        );
      } else if (isProductionRuntime()) {
        return res.status(503).json({
          error: 'Supabase must be configured in production to delete Video Studio projects.',
          code: 'SUPABASE_NOT_CONFIGURED',
        });
      } else {
        const store = loadStore(scopeKey);
        store.projects = store.projects.filter((p) => p.id !== id);
        saveStore(scopeKey, store);
      }
      return res.json({ ok: true });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to delete video project.');
    }
  });

  app.post('/api/video-studio/generate-script', jsonParser, authGuard, aiGenerationLimiter, async (req: AuthenticatedRequest, res: Response) => {
    let scopeKey: string;
    try {
      scopeKey = getScopeKey(req);
    } catch (err) {
      return handleRouteError(res, err, 'Authentication required.');
    }

    const body = req.body as {
      topic?: string;
      audience?: string;
      style?: VideoStyle;
      targetDurationSeconds?: number;
      destination?: VideoProject['destination'];
      notes?: string;
      saveProject?: boolean;
      autoGenerateAudio?: boolean;
      voiceName?: NarrationVoiceName;
    };

    const topic = (body.topic || '').trim();
    if (!topic) {
      return res.status(400).json({ error: 'Topic is required to generate an educational video script.' });
    }

    const style: VideoStyle = sanitizeStyle(body.style, 'hybrid');
    const targetDuration = clampDuration60To90(body.targetDurationSeconds);
    const audience = (body.audience || 'Independent recording artists, producers, and songwriters').trim();
    const destination = body.destination || 'both';

    let projectToReturn: VideoProject;
    let usedFallbackTemplate = false;

    try {
      const aiResp = await executeAiTask({
        workspaceId: 'ws-behind-the-release',
        taskType: 'video-script',
        responseFormat: 'json',
        maxOutputTokens: 3200,
        prompt: `You are the Creative Director for "Behind The Release", creating an educational 9:16 vertical video for Instagram Reels and YouTube Shorts.

BRIEF:
- Topic: ${topic}
- Audience: ${audience}
- Visual Style Mode: ${style} (available engines: stickman animation, 2d cartoon studio characters/props, motion graphics & kinetic typography, or hybrid mix)
- Exact Target Duration: ${targetDuration} seconds (MUST be 60 to 90 seconds total)
- Destination: ${destination}
${body.notes ? `- Creator Notes: ${body.notes}` : ''}

SCENE COUNT & STRUCTURE:
Generate 8 to 11 concise scenes whose durationSeconds sum cleanly to ~${targetDuration} seconds.
For EACH scene, assign:
- stickmanAction from ONLY: ${STICKMAN_ACTIONS.join(', ')}
- cartoonBackground from ONLY: ${CARTOON_BACKGROUNDS.join(', ')}
- cartoonCharacter from ONLY: ${CARTOON_CHARACTERS.join(', ')}
- chartType from ONLY: bar, line, timeline, comparison, flowchart, none (prefer visual charts/timelines/comparisons on at least 70% of scenes so the screen is constantly rich and entertaining)
- transition from ONLY: ${TRANSITIONS.join(', ')} (prefer 'cut' for instant crisp screen switches unless a quick 0.2s 'slide' or 'crossfade' improves clarity)
- headline (<= 7 words), subheadline (<= 14 words), narrationText (natural spoken educational lines of ~20-28 words per scene, matching durationSeconds so voiceover covers the entire scene without long silence), highlightWords (1-3 impactful words from narration/headline).

- hashtags: array of 15 to 20 high-discovery hashtags/keywords relevant to the topic, music release strategy, and short-form video SEO (minimum 14 tags).

Return strict JSON: { title, hook, bodySummary, closingCta, educationalTakeaway, suggestedCaption, hashtags (array of 15-20 strings), scenes: [{ title, durationSeconds, style, narrationText, visualDirection, stickmanAction, stickmanExpression, cartoonBackground, cartoonCharacter, props, headline, subheadline, kicker, highlightWords, kpiValue, kpiLabel, chartType, transition }] }.`,
        geminiJsonSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            hook: { type: Type.STRING },
            bodySummary: { type: Type.STRING },
            closingCta: { type: Type.STRING },
            educationalTakeaway: { type: Type.STRING },
            suggestedCaption: { type: Type.STRING },
            hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
            scenes: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  durationSeconds: { type: Type.NUMBER },
                  style: { type: Type.STRING },
                  narrationText: { type: Type.STRING },
                  visualDirection: { type: Type.STRING },
                  stickmanAction: { type: Type.STRING },
                  stickmanExpression: { type: Type.STRING },
                  cartoonBackground: { type: Type.STRING },
                  cartoonCharacter: { type: Type.STRING },
                  props: { type: Type.ARRAY, items: { type: Type.STRING } },
                  headline: { type: Type.STRING },
                  subheadline: { type: Type.STRING },
                  kicker: { type: Type.STRING },
                  highlightWords: { type: Type.ARRAY, items: { type: Type.STRING } },
                  kpiValue: { type: Type.STRING },
                  kpiLabel: { type: Type.STRING },
                  chartType: { type: Type.STRING },
                  transition: { type: Type.STRING },
                },
                required: ['title', 'durationSeconds', 'narrationText', 'headline'],
              },
            },
          },
          required: ['title', 'hook', 'closingCta', 'scenes'],
        },
      });

      const cleaned = (aiResp.text || '{}')
        .replace(/^```json\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      const parsed = JSON.parse(cleaned) as {
        title?: string;
        hook?: string;
        bodySummary?: string;
        closingCta?: string;
        educationalTakeaway?: string;
        suggestedCaption?: string;
        hashtags?: string[];
        scenes?: Array<Record<string, unknown>>;
      };

      const rawScenes = Array.isArray(parsed.scenes) && parsed.scenes.length >= 4
        ? parsed.scenes
        : null;

      if (!rawScenes) {
        projectToReturn = buildDeterministicFallbackProject({
          topic,
          audience,
          style,
          targetDurationSeconds: targetDuration,
          destination,
        });
        usedFallbackTemplate = true;
      } else {
        const now = new Date().toISOString();
        const fallbackCharts: MotionChartType[] = ['bar', 'timeline', 'line', 'comparison', 'flowchart'];
        const mappedScenes: VideoScene[] = rawScenes.map((raw, idx) => {
          const sceneStyle = sanitizeStyle(String(raw.style || ''), style);
          const chartTypeRaw = String(raw.chartType || 'none') as MotionChartType;
          let chartType: MotionChartType = ['none', 'bar', 'line', 'timeline', 'comparison', 'flowchart'].includes(chartTypeRaw)
            ? chartTypeRaw
            : 'none';
          if (sceneStyle === 'motion-graphics' && chartType === 'none' && !raw.kpiValue) {
            chartType = fallbackCharts[idx % fallbackCharts.length];
          }
          const transition = normalizeTransitionType(String(raw.transition || 'cut'));
          const narrationText = String(raw.narrationText || '');
          const highlightWords = Array.isArray(raw.highlightWords)
            ? raw.highlightWords.filter((w): w is string => typeof w === 'string').slice(0, 4)
            : [];
          const hasVisualEngine =
            sceneStyle === 'stickman' ||
            sceneStyle === 'cartoon-2d' ||
            sceneStyle === 'hybrid' ||
            chartType !== 'none';

          return {
            id: `sc_${crypto.randomBytes(4).toString('hex')}`,
            orderIndex: idx,
            title: String(raw.title || `Scene ${idx + 1}`),
            durationSeconds: Math.max(4, Math.min(18, Number(raw.durationSeconds) || 8)),
            style: sceneStyle,
            narrationText,
            subtitleText: narrationText,
            visualDirection: String(raw.visualDirection || raw.subheadline || ''),
            stickman: {
              enabled: sceneStyle === 'stickman' || sceneStyle === 'hybrid' || !hasVisualEngine,
              action: sanitizeAction(String(raw.stickmanAction || ''), 'explaining'),
              bodyColor: '#f4f4f5',
              outlineColor: '#18181b',
              headShape: 'circle',
              headScale: 1,
              limbThickness: 8,
              expression:
                raw.stickmanExpression === 'happy' ||
                raw.stickmanExpression === 'surprised' ||
                raw.stickmanExpression === 'skeptical' ||
                raw.stickmanExpression === 'focused'
                  ? raw.stickmanExpression
                  : 'focused',
              accessories: idx % 2 === 0 ? ['headphones'] : [],
              positionX: sceneStyle === 'hybrid' ? 28 : 50,
              positionY: 62,
              scale: 1,
              flipped: idx % 2 === 1,
            },
            cartoon: {
              enabled: sceneStyle === 'cartoon-2d' || sceneStyle === 'hybrid' || chartType === 'none',
              backgroundPreset: sanitizeBackground(String(raw.cartoonBackground || '')),
              characterId: sanitizeCharacter(String(raw.cartoonCharacter || '')),
              characterColor: '#e4e4e7',
              accentColor: '#f59e0b',
              props: sanitizeProps(raw.props),
            },
            motion: {
              headline: String(raw.headline || `Point ${idx + 1}`),
              subheadline: raw.subheadline ? String(raw.subheadline) : undefined,
              kicker: raw.kicker ? String(raw.kicker) : `Step ${String(idx + 1).padStart(2, '0')}`,
              highlightWords,
              kpiValue: raw.kpiValue ? String(raw.kpiValue) : undefined,
              kpiLabel: raw.kpiLabel ? String(raw.kpiLabel) : undefined,
              chartType,
              chartData:
                chartType === 'bar' || chartType === 'line'
                  ? [
                      { label: 'P1', value: 35 },
                      { label: 'P2', value: 62 },
                      { label: 'P3', value: 80 },
                      { label: 'Peak', value: 94 },
                    ]
                  : undefined,
              comparisonLeft:
                chartType === 'comparison'
                  ? { label: 'Common Mistake', points: ['Skipped prep', 'Weak hook', 'No CTA'] }
                  : undefined,
              comparisonRight:
                chartType === 'comparison'
                  ? { label: 'Behind The Release', points: ['Clear thesis', 'Visual proof', 'Next action'] }
                  : undefined,
              timelineSteps:
                chartType === 'timeline' || chartType === 'flowchart'
                  ? [
                      { step: '01', detail: 'Hook tension' },
                      { step: '02', detail: 'Visual breakdown' },
                      { step: '03', detail: 'Clear takeaway' },
                    ]
                  : undefined,
              transition,
              transitionDurationSeconds: clampTransitionDurationSeconds(
                typeof raw.transitionDurationSeconds === 'number'
                  ? raw.transitionDurationSeconds
                  : DEFAULT_TRANSITION_DURATION_SECONDS
              ),
              accentColor: '#f59e0b',
              backgroundColor: '#09090b',
            },
          };
        });

        const normalizedScenes = normalizeSceneDurations(mappedScenes, targetDuration);
        const totalEstimated = Number(
          normalizedScenes.reduce((acc, s) => acc + s.durationSeconds, 0).toFixed(1)
        );

        projectToReturn = {
          id: `vid_${crypto.randomBytes(5).toString('hex')}`,
          workspaceId: 'ws-behind-the-release',
          title: String(parsed.title || topic).slice(0, 90),
          topic,
          audience,
          destination,
          primaryStyle: style,
          targetDurationSeconds: targetDuration,
          workflowStage: 'script',
          approvedForRender: false,
          status: 'script-ready',
          script: {
            id: `scr_${crypto.randomBytes(4).toString('hex')}`,
            hook: String(parsed.hook || normalizedScenes[0]?.narrationText || ''),
            bodySummary: String(parsed.bodySummary || ''),
            closingCta: String(parsed.closingCta || normalizedScenes[normalizedScenes.length - 1]?.narrationText || ''),
            fullNarration: normalizedScenes.map((s) => s.narrationText).join(' '),
            estimatedDurationSeconds: totalEstimated,
            targetDurationSeconds: targetDuration,
            educationalTakeaway: String(parsed.educationalTakeaway || topic),
            suggestedCaption: String(parsed.suggestedCaption || `${topic} — Behind The Release`),
            hashtags: buildRichYouTubeTags({
              title: String(parsed.title || topic),
              topic,
              caption: parsed.suggestedCaption ? String(parsed.suggestedCaption) : undefined,
              existingTags: Array.isArray(parsed.hashtags) ? parsed.hashtags.map((h) => String(h)) : undefined,
              platform: destination === 'youtube-shorts' ? 'youtube-shorts' : 'instagram-reel',
              minCount: 15,
              targetCount: 18,
              asHashtags: true,
            }),
            providerId: aiResp.providerId,
            model: aiResp.model,
            wasFallback: aiResp.wasFallback,
          },
          scenes: normalizedScenes,
          audio: createDefaultAudioConfig(),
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
    } catch {
      projectToReturn = buildDeterministicFallbackProject({
        topic,
        audience,
        style,
        targetDurationSeconds: targetDuration,
        destination,
      });
      usedFallbackTemplate = true;
    }

    let audioReport:
      | {
          narrationStatus: 'ready' | 'unavailable' | 'error' | 'none';
          narrationNote: string;
          bgmStatus: 'ready' | 'unavailable' | 'none';
          bgmNote: string;
          sfxStatus: 'ready' | 'unavailable' | 'none';
          sfxNote: string;
        }
      | undefined;

    if (body.autoGenerateAudio !== false) {
      try {
        const audioRes = await attachAutoAudioToProject(projectToReturn, {
          mode: 'all',
          voiceName: sanitizeNarrationVoice(body.voiceName),
        });
        projectToReturn = audioRes.project;
        audioReport = audioRes.audioReport;
      } catch (audioErr) {
        console.warn('Automatic audio attachment skipped with diagnostic:', audioErr);
      }
    }

    if (body.saveProject !== false) {
      try {
        await persistVideoProjectAuthoritative(projectToReturn, scopeKey);
      } catch (persistErr) {
        return handleRouteError(res, persistErr, 'Failed to save generated video project.');
      }
    }

    return res.json({ project: projectToReturn, usedFallbackTemplate, audioReport });
  });

  app.post(
    '/api/video-studio/projects/:id/generate-audio',
    jsonParser,
    authGuard,
    aiGenerationLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const scopeKey = getScopeKey(req);
        const id = String(req.params.id || '').trim();
        const ownership = await verifyVideoProjectOwnership(scopeKey, id);
        if (!ownership.owned || !ownership.project) {
          return res.status(404).json({ error: 'Video project not found.' });
        }

        const body = (req.body || {}) as {
          mode?: 'all' | 'narration' | 'sfx';
          sceneId?: string;
          voiceName?: NarrationVoiceName;
        };
        const mode =
          body.mode === 'narration' || body.mode === 'sfx' ? body.mode : 'all';

        const result = await attachAutoAudioToProject(ownership.project, {
          mode,
          sceneId: body.sceneId ? String(body.sceneId).trim() : undefined,
          voiceName: sanitizeNarrationVoice(body.voiceName),
        });

        await persistVideoProjectAuthoritative(result.project, scopeKey);
        return res.json({
          project: result.project,
          audioReport: result.audioReport,
          capabilities: getVideoAudioCapabilities(),
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to generate audio tracks for project.');
      }
    }
  );

  app.post('/api/video-studio/regenerate-scene', jsonParser, authGuard, aiGenerationLimiter, async (req: AuthenticatedRequest, res: Response) => {
    const body = req.body as {
      topic?: string;
      scene?: VideoScene;
      instruction?: string;
    };

    if (!body.scene) {
      return res.status(400).json({ error: 'Scene payload is required.' });
    }

    const scene = body.scene;
    try {
      const aiResp = await executeAiTask({
        workspaceId: 'ws-behind-the-release',
        taskType: 'video-scene-regen',
        responseFormat: 'json',
        maxOutputTokens: 900,
        prompt: `Refine ONE educational short-form video scene for "Behind The Release" (${body.topic || scene.title}).
Current Scene:
- Title: ${scene.title}
- Style: ${scene.style}
- Duration: ${scene.durationSeconds}s
- Current Narration: ${scene.narrationText}
- Current Headline: ${scene.motion.headline}
- Instruction: ${body.instruction || 'Sharpen educational clarity, visual action, and spoken pacing.'}

Available stickmanAction values: ${STICKMAN_ACTIONS.join(', ')}
Return strict JSON { title, narrationText, visualDirection, headline, subheadline, stickmanAction, highlightWords (array) }.`,
        geminiJsonSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING },
            narrationText: { type: Type.STRING },
            visualDirection: { type: Type.STRING },
            headline: { type: Type.STRING },
            subheadline: { type: Type.STRING },
            stickmanAction: { type: Type.STRING },
            highlightWords: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['title', 'narrationText', 'headline'],
        },
      });

      const cleaned = (aiResp.text || '{}').replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
      const parsed = JSON.parse(cleaned) as {
        title?: string;
        narrationText?: string;
        visualDirection?: string;
        headline?: string;
        subheadline?: string;
        stickmanAction?: string;
        highlightWords?: string[];
      };

      const nextNarration = String(parsed.narrationText || scene.narrationText);
      const updatedScene: VideoScene = {
        ...scene,
        title: String(parsed.title || scene.title),
        narrationText: nextNarration,
        subtitleText: nextNarration,
        visualDirection: String(parsed.visualDirection || scene.visualDirection),
        stickman: {
          ...scene.stickman,
          action: sanitizeAction(parsed.stickmanAction, scene.stickman.action),
        },
        motion: {
          ...scene.motion,
          headline: String(parsed.headline || scene.motion.headline),
          subheadline: parsed.subheadline ?? scene.motion.subheadline,
          highlightWords: Array.isArray(parsed.highlightWords)
            ? parsed.highlightWords.slice(0, 4)
            : scene.motion.highlightWords,
        },
      };

      return res.json({
        scene: updatedScene,
        providerId: aiResp.providerId,
        model: aiResp.model,
      });
    } catch {
      return res.json({
        scene: {
          ...scene,
          motion: {
            ...scene.motion,
            headline: scene.motion.headline.trim(),
          },
        },
        usedFallbackTemplate: true,
      });
    }
  });

  // Durable Cross-Instance Chunked Cloud Storage Upload (Supabase DB + Supabase Storage)
  app.post(
    '/api/video-studio/projects/:id/upload-render/init',
    jsonParser,
    authGuard,
    videoUploadLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        cleanupExpiredUploadSessions();
        const scopeKey = getScopeKey(req);
        const id = String(req.params.id || '').trim();
        const ownership = await verifyVideoProjectOwnership(scopeKey, id);
        if (!ownership.owned) {
          return res.status(404).json({ error: 'Video project not found.' });
        }

        const body = (req.body || {}) as {
          renderId?: string;
          format?: 'mp4' | 'webm';
          mimeType?: string;
          totalBytes?: number;
          totalChunks?: number;
          expectedSha256?: string;
        };
        const cleanRenderId = String(body.renderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const totalBytes = Number(body.totalBytes || 0);
        const rawTotalChunks = Number(body.totalChunks || 1);
        const expectedSha256 =
          typeof body.expectedSha256 === 'string' && body.expectedSha256.trim()
            ? body.expectedSha256.trim().toLowerCase()
            : undefined;

        if (expectedSha256 && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
          return res.status(400).json({ error: 'expectedSha256 must be a valid 64-character hex SHA-256 digest.' });
        }
        if (
          !cleanRenderId ||
          !Number.isFinite(totalBytes) ||
          totalBytes <= 0 ||
          !Number.isInteger(rawTotalChunks) ||
          rawTotalChunks < 1 ||
          rawTotalChunks > 256
        ) {
          return res.status(400).json({ error: 'Valid renderId, totalBytes, and totalChunks (1-256) are required.' });
        }
        const effectiveMaxUploadBytes = await resolveEffectiveSupabaseRenderLimitBytes();
        if (totalBytes > effectiveMaxUploadBytes) {
          return res.status(413).json({
            error: `Rendered video (${(totalBytes / (1024 * 1024)).toFixed(1)} MB) exceeds the configured Supabase storage upload limit (${Math.round(effectiveMaxUploadBytes / (1024 * 1024))} MB). Local browser backup and download remain intact.`,
            code: 'FILE_TOO_LARGE_FOR_BUCKET',
            maxBytes: effectiveMaxUploadBytes,
          });
        }
        if (totalBytes > rawTotalChunks * MAX_CHUNK_BYTES) {
          return res.status(400).json({
            error: `Declared totalBytes (${totalBytes}) exceeds totalChunks * 5MB limit.`,
            code: 'INVALID_CHUNK_GEOMETRY',
          });
        }

        const format: 'mp4' | 'webm' = body.format === 'webm' ? 'webm' : 'mp4';
        const mimeType = body.mimeType || (format === 'webm' ? 'video/webm' : 'video/mp4');
        const uploadId = `upl_${crypto.randomBytes(12).toString('hex')}`;

        let activeForOwner = 0;
        for (const s of devChunkUploadSessions.values()) {
          if (s.ownerScopeKey === scopeKey && (s.status === 'active' || s.status === 'completing')) {
            activeForOwner += 1;
          }
        }
        if (activeForOwner >= MAX_CONCURRENT_UPLOADS_PER_OWNER) {
          return res.status(429).json({
            error: `Too many concurrent video uploads (${activeForOwner}/${MAX_CONCURRENT_UPLOADS_PER_OWNER}). Wait for existing uploads to finish or expire.`,
            code: 'UPLOAD_CONCURRENCY_LIMIT',
          });
        }

        fs.mkdirSync(DEV_UPLOAD_SESSIONS_ROOT, { recursive: true, mode: 0o700 });
        const workDir = fs.mkdtempSync(path.join(DEV_UPLOAD_SESSIONS_ROOT, `${uploadId}-`));
        const nowMs = Date.now();
        devChunkUploadSessions.set(uploadId, {
          uploadId,
          ownerScopeKey: scopeKey,
          projectId: id,
          renderId: cleanRenderId,
          format,
          mimeType,
          totalChunks: rawTotalChunks,
          totalBytes,
          expectedSha256,
          workDir,
          receivedChunks: new Map(),
          status: 'active',
          createdAt: nowMs,
          updatedAt: nowMs,
        });

        return res.json({
          uploadId,
          maxBytes: effectiveMaxUploadBytes,
          maxChunkBytes: MAX_CHUNK_BYTES,
          expiresAt: new Date(nowMs + UPLOAD_SESSION_TTL_MS).toISOString(),
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to initialize upload session.');
      }
    }
  );

  app.put(
    '/api/video-studio/projects/:id/upload-render/:uploadId/chunk',
    authGuard,
    videoUploadLimiter,
    express.raw({ type: ['application/octet-stream', 'video/*'], limit: '5mb' }),
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        cleanupExpiredUploadSessions();
        const scopeKey = getScopeKey(req);
        const id = String(req.params.id || '');
        const uploadId = String(req.params.uploadId || '');
        const chunkIndex = Number(req.query.index);

        if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
          return res.status(400).json({ error: 'Invalid chunk index.' });
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          return res.status(400).json({ error: 'Empty upload chunk.' });
        }
        if (req.body.length > MAX_CHUNK_BYTES) {
          return res.status(413).json({ error: `Chunk exceeds ${MAX_CHUNK_BYTES} byte limit.` });
        }

        const chunkSha256 = crypto.createHash('sha256').update(req.body).digest('hex');
        const clientShaHeader = req.get('x-chunk-sha256')?.trim().toLowerCase();
        if (clientShaHeader) {
          if (!/^[a-f0-9]{64}$/.test(clientShaHeader) || clientShaHeader !== chunkSha256) {
            return res.status(400).json({
              error: 'Chunk SHA-256 verification failed against X-Chunk-Sha256 header.',
              code: 'CHUNK_DIGEST_MISMATCH',
            });
          }
        }

        const sess = devChunkUploadSessions.get(uploadId);
        if (!sess || sess.ownerScopeKey !== scopeKey || sess.projectId !== id) {
          return res.status(404).json({ error: 'Upload session not found or unauthorized.' });
        }
        if (sess.status === 'completing' || sess.status === 'completed') {
          return res.status(409).json({
            error: `Upload session is already ${sess.status} and can no longer accept chunks.`,
            code: 'UPLOAD_LOCKED',
          });
        }
        if (Date.now() - sess.createdAt > UPLOAD_SESSION_TTL_MS) {
          sess.status = 'completed';
          return res.status(400).json({ error: 'Upload session has expired.', code: 'SESSION_EXPIRED' });
        }
        if (chunkIndex >= sess.totalChunks) {
          return res.status(400).json({ error: 'Invalid chunk index.' });
        }

        const existingMeta = sess.receivedChunks.get(chunkIndex);
        if (existingMeta) {
          if (existingMeta.size === req.body.length && existingMeta.sha256 === chunkSha256) {
            return res.json({
              ok: true,
              idempotent: true,
              chunkIndex,
              receivedCount: sess.receivedChunks.size,
              totalChunks: sess.totalChunks,
              sha256: chunkSha256,
            });
          }
          return res.status(409).json({
            error: 'Conflicting chunk payload supplied for already-recorded chunk index.',
            code: 'CHUNK_CONFLICT',
          });
        }

        let existingBytesWithoutThis = 0;
        for (const [idx, meta] of sess.receivedChunks.entries()) {
          if (idx !== chunkIndex) existingBytesWithoutThis += meta.size;
        }
        if (existingBytesWithoutThis + req.body.length > sess.totalBytes) {
          return res.status(413).json({
            error: `Cumulative chunk bytes (${existingBytesWithoutThis + req.body.length}) exceed declared totalBytes (${sess.totalBytes}).`,
            code: 'CHUNK_OVERFLOW',
          });
        }

        const chunkPath = path.resolve(sess.workDir, `chunk-${String(chunkIndex).padStart(5, '0')}.bin`);
        if (!chunkPath.startsWith(sess.workDir + path.sep)) {
          return res.status(400).json({ error: 'Invalid chunk target path.' });
        }
        fs.writeFileSync(chunkPath, req.body);
        sess.receivedChunks.set(chunkIndex, { size: req.body.length, sha256: chunkSha256 });
        sess.updatedAt = Date.now();
        return res.json({
          ok: true,
          chunkIndex,
          receivedCount: sess.receivedChunks.size,
          totalChunks: sess.totalChunks,
          sha256: chunkSha256,
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to process upload chunk.');
      }
    }
  );

  app.post(
    '/api/video-studio/projects/:id/upload-render/:uploadId/complete',
    jsonParser,
    authGuard,
    videoUploadLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      cleanupExpiredUploadSessions();
      let scopeKey: string;
      try {
        scopeKey = getScopeKey(req);
      } catch (authErr) {
        return handleRouteError(res, authErr, 'Authentication required.');
      }

      const id = String(req.params.id || '');
      const uploadId = String(req.params.uploadId || '');
      const sess = devChunkUploadSessions.get(uploadId);
      if (!sess || sess.ownerScopeKey !== scopeKey || sess.projectId !== id) {
        return res.status(404).json({ error: 'Upload session not found or unauthorized.' });
      }
      if (sess.status === 'completed' && sess.storagePath) {
        return res.json({
          uploaded: true,
          recovered: true,
          storageBucket: sess.storageBucket || 'video-studio',
          storagePath: sess.storagePath,
          bytesUploaded: sess.bytesUploaded || sess.totalBytes,
          sha256: sess.expectedSha256,
        });
      }
      if (sess.status === 'completing') {
        return res.status(409).json({
          error: 'Upload completion is already in progress. Please wait before retrying.',
          code: 'UPLOAD_COMPLETING',
        });
      }

      sess.status = 'completing';
      try {
        const missingChunks: number[] = [];
        for (let i = 0; i < sess.totalChunks; i += 1) {
          if (!sess.receivedChunks.has(i)) {
            missingChunks.push(i);
          }
        }
        if (missingChunks.length > 0) {
          sess.status = 'active';
          return res.status(400).json({
            error: `Incomplete chunk upload (${sess.totalChunks - missingChunks.length}/${sess.totalChunks} chunks received).`,
            receivedChunks: Array.from(sess.receivedChunks.keys()).sort((a, b) => a - b),
          });
        }

        const assembledPath = path.join(sess.workDir, `assembled.${sess.format}`);
        const assembledHasher = crypto.createHash('sha256');
        let assembledBytes = 0;

        const outStream = fs.createWriteStream(assembledPath);
        const streamFinishPromise = new Promise<void>((resolve, reject) => {
          outStream.once('finish', resolve);
          outStream.once('error', reject);
        });

        for (let i = 0; i < sess.totalChunks; i += 1) {
          const tempChunkPath = path.join(sess.workDir, `chunk-${String(i).padStart(5, '0')}.bin`);
          if (!fs.existsSync(tempChunkPath)) {
            outStream.destroy();
            sess.status = 'active';
            return res.status(400).json({ error: `Missing chunk file on disk: ${i}` });
          }
          const buf = fs.readFileSync(tempChunkPath);
          assembledBytes += buf.length;
          assembledHasher.update(buf);
          outStream.write(buf);
        }
        outStream.end();
        await streamFinishPromise;

        if (assembledBytes !== sess.totalBytes) {
          sess.status = 'active';
          return res.status(400).json({
            error: `Assembled byte count (${assembledBytes}) does not match declared totalBytes (${sess.totalBytes}).`,
            code: 'SIZE_MISMATCH',
          });
        }

        const assembledSha256 = assembledHasher.digest('hex');
        if (sess.expectedSha256 && assembledSha256 !== sess.expectedSha256.toLowerCase()) {
          sess.status = 'active';
          return res.status(400).json({
            error: 'Assembled video SHA-256 digest mismatch.',
            code: 'FILE_DIGEST_MISMATCH',
          });
        }

        if (sess.format === 'mp4') {
          const mp4Check = await probeAndValidateMp4(assembledPath);
          if (!mp4Check.valid) {
            sess.status = 'active';
            return res.status(422).json({
              uploaded: false,
              error: mp4Check.reason || 'Uploaded MP4 failed container validation.',
              code: 'INVALID_MP4_CONTAINER',
            });
          }
        }

        let storagePath: string | undefined;
        let storageBucket = 'video-studio';
        let signedUrl: string | undefined;

        if (isSupabaseConfigured()) {
          const uploaded = await uploadToSupabaseBucket({
            bucket: 'video-studio',
            ownerUid: scopeKey,
            relativePath: `${sess.projectId}/${sess.renderId}.${sess.format}`,
            filePath: assembledPath,
            contentType: sess.mimeType,
            upsert: true,
          });

          if (!uploaded.ok) {
            sess.status = 'active';
            const lowerErr = uploaded.error.toLowerCase();
            const isSizeLimit =
              lowerErr.includes('size') ||
              lowerErr.includes('too large') ||
              lowerErr.includes('payload') ||
              lowerErr.includes('exceeded') ||
              lowerErr.includes('413');
            return res.status(isSizeLimit ? 413 : 502).json({
              uploaded: false,
              error: isSizeLimit
                ? `Supabase Storage rejected upload due to plan/global/bucket size limit (${uploaded.error}).`
                : `Supabase Storage upload failed: ${uploaded.error}.`,
              code: isSizeLimit ? 'SUPABASE_SIZE_LIMIT' : 'SUPABASE_UPLOAD_FAILED',
            });
          }
          storagePath = uploaded.path;
          signedUrl = uploaded.signedUrl;

          // Verify final Storage object exists
          const verifiedFinal = await inspectStorageObjectMetadata('video-studio', uploaded.path);
          if (!verifiedFinal.exists) {
            sess.status = 'active';
            return res.status(502).json({
              uploaded: false,
              error: 'Final Supabase Storage object verification failed.',
              code: 'STORAGE_VERIFICATION_FAILED',
            });
          }

          // Persist video_renders record into Migration 001 table
          const existingProj = await getProjectAuthoritative(scopeKey, sess.projectId);
          const existingRender = existingProj?.renders.find((r) => r.id === sess.renderId);
          const nowIso = new Date().toISOString();

          assertSyncOk(
            await syncRowsToSupabase(
              'video_renders',
              [
                {
                  id: sess.renderId,
                  owner_uid: scopeKey,
                  project_id: sess.projectId,
                  format: sess.format,
                  width: existingRender?.resolution === '540x960' ? 540 : existingRender?.resolution === '1920x1080' ? 1920 : 1080,
                  height: existingRender?.resolution === '540x960' ? 960 : existingRender?.resolution === '1920x1080' ? 1080 : 1920,
                  fps: existingRender?.fps || 30,
                  duration_sec: existingRender?.durationSeconds || existingProj?.targetDurationSeconds || 75,
                  status: 'completed',
                  progress_pct: 100,
                  checkpoint_json: {
                    engine: existingRender?.engine || 'remotion-web',
                    lastCheckpointFrame: existingRender?.lastCheckpointFrame,
                    sha256: assembledSha256,
                    storageBucket: 'video-studio',
                  },
                  storage_path: uploaded.path,
                  output_url: uploaded.signedUrl || null,
                  file_size_bytes: assembledBytes,
                  error_message: null,
                  created_at: existingRender?.createdAt || nowIso,
                  completed_at: nowIso,
                },
              ],
              'owner_uid,id'
            )
          );
        } else {
          storagePath = assembledPath;
          storageBucket = 'local';
        }

        sess.status = 'completed';
        sess.storagePath = storagePath;
        sess.storageBucket = storageBucket;
        sess.bytesUploaded = assembledBytes;

        // Cleanup temp assembled file if uploaded to cloud
        if (isSupabaseConfigured() && fs.existsSync(assembledPath)) {
          fs.rmSync(sess.workDir, { recursive: true, force: true });
        }

        return res.json({
          uploaded: true,
          storageBucket,
          storagePath,
          signedUrl,
          bytesUploaded: assembledBytes,
          sha256: assembledSha256,
        });
      } catch (err) {
        sess.status = 'active';
        return handleRouteError(res, err, 'Unexpected upload completion error.');
      }
    }
  );

  app.get(
    '/api/video-studio/projects/:id/renders/:renderId/url',
    authGuard,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const scopeKey = getScopeKey(req);
        const id = String(req.params.id || '').trim();
        const renderId = String(req.params.renderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const ownership = await verifyVideoProjectOwnership(scopeKey, id);
        if (!ownership.owned || !ownership.project) {
          return res.status(404).json({ error: 'Video project not found.' });
        }

        const client = getSupabaseAdmin();
        if (!client) {
          return res.status(503).json({ error: 'Supabase Storage is not configured.' });
        }

        const knownRender = ownership.project.renders.find((r) => r.id === renderId);
        const verified = await findExistingStorageRenderObject(
          scopeKey,
          id,
          renderId,
          knownRender?.format === 'webm' ? 'webm' : 'mp4',
          undefined,
          knownRender?.storagePath
        );

        if (!verified.exists || !verified.signedUrl) {
          return res.status(404).json({ error: 'Rendered video file not found in Supabase Storage.' });
        }

        return res.json({
          ok: true,
          storageBucket: 'video-studio',
          storagePath: verified.objectPath,
          signedUrl: verified.signedUrl,
        });
      } catch (err) {
        return handleRouteError(res, err, 'Failed to resolve render download URL.');
      }
    }
  );

  app.post('/api/video-studio/projects/:id/render-checkpoint', jsonParser, authGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scopeKey = getScopeKey(req);
      const id = String(req.params.id || '');
      const ownership = await verifyVideoProjectOwnership(scopeKey, id);
      if (!ownership.owned || !ownership.project) {
        return res.status(404).json({ error: 'Video project not found.' });
      }
      const project = ownership.project;

      const body = req.body as {
        render?: VideoRenderRecord;
        base64Video?: string;
        mimeType?: string;
      };
      if (!body.render) {
        return res.status(400).json({ error: 'Render record is required.' });
      }

      const existingRender = project.renders.find((r) => r.id === body.render!.id);
      let storagePath = body.render.storagePath || existingRender?.storagePath;
      let storageBucket = body.render.storageBucket || existingRender?.storageBucket;
      let uploadError: string | undefined;
      let fileSha256: string | undefined;
      const ext = body.render.format === 'webm' ? 'webm' : 'mp4';

      if (!storagePath && body.render.status === 'completed') {
        const existingObj = await findExistingStorageRenderObject(
          scopeKey,
          id,
          body.render.id,
          ext
        );
        if (existingObj.exists) {
          storagePath = existingObj.objectPath;
          storageBucket = 'video-studio';
        } else if (body.base64Video) {
          const buf = Buffer.from(body.base64Video, 'base64');
          fileSha256 = crypto.createHash('sha256').update(buf).digest('hex');
          const uploaded = await uploadToSupabaseBucket({
            bucket: 'video-studio',
            ownerUid: scopeKey,
            relativePath: `${id}/${body.render.id}.${ext}`,
            buffer: buf,
            contentType: body.mimeType || (ext === 'webm' ? 'video/webm' : 'video/mp4'),
          });
          if (uploaded.ok) {
            storagePath = uploaded.path;
            storageBucket = 'video-studio';
          } else {
            uploadError = uploaded.error;
          }
        }
      }

      const record: VideoRenderRecord = {
        ...body.render,
        projectId: id,
        storagePath,
        storageBucket: storagePath ? storageBucket || 'video-studio' : undefined,
      };

      const existingIdx = project.renders.findIndex((r) => r.id === record.id);
      if (existingIdx >= 0) project.renders[existingIdx] = record;
      else project.renders.unshift(record);
      if (record.status === 'completed') {
        project.status = 'rendered';
        project.workflowStage = 'export';
      }
      project.updatedAt = new Date().toISOString();

      if (isSupabaseConfigured()) {
        const [parsedW, parsedH] = String(record.resolution || '1080x1920')
          .split('x')
          .map((n) => Number(n));
        const width = Number.isFinite(parsedW) && parsedW > 0 ? parsedW : 1080;
        const height = Number.isFinite(parsedH) && parsedH > 0 ? parsedH : 1920;

        // Preserve any already-persisted sha256 if already written during upload-render/complete
        const supaClient = getSupabaseAdmin();
        if (!fileSha256 && supaClient) {
          const { data: prevRow } = await supaClient
            .from('video_renders')
            .select('checkpoint_json')
            .eq('owner_uid', scopeKey)
            .eq('id', record.id)
            .maybeSingle();
          const prevSha = (prevRow as { checkpoint_json?: { sha256?: string } } | null)?.checkpoint_json?.sha256;
          if (prevSha) fileSha256 = prevSha;
        }

        assertSyncOk(
          await syncRowsToSupabase(
            'video_renders',
            [
              {
                id: record.id,
                owner_uid: scopeKey,
                project_id: id,
                format: record.format,
                width,
                height,
                fps: record.fps,
                duration_sec: record.durationSeconds,
                status: record.status,
                progress_pct: record.progress,
                checkpoint_json: {
                  engine: record.engine,
                  lastCheckpointFrame: record.lastCheckpointFrame,
                  sha256: fileSha256 || undefined,
                  storageBucket: record.storagePath ? record.storageBucket || 'video-studio' : undefined,
                },
                storage_path: record.storagePath || null,
                error_message: record.error || uploadError || null,
                created_at: record.createdAt,
                completed_at: record.status === 'completed' ? new Date().toISOString() : null,
              },
            ],
            'owner_uid,id'
          )
        );

        await persistVideoProjectAuthoritative(project, scopeKey);
      } else if (isProductionRuntime()) {
        return res.status(503).json({
          error: 'Supabase must be configured in production to persist render checkpoints.',
          code: 'SUPABASE_NOT_CONFIGURED',
        });
      } else {
        const store = loadStore(scopeKey);
        const sIdx = store.projects.findIndex((p) => p.id === project.id);
        if (sIdx >= 0) store.projects[sIdx] = project;
        else store.projects.unshift(project);
        saveStore(scopeKey, store);
      }

      return res.json({ render: record, project, uploadError });
    } catch (err) {
      return handleRouteError(res, err, 'Failed to save render checkpoint.');
    }
  });
}
