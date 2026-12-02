import type { Request, Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { resolveBgmTrackByIdOrSlug } from '../src/data/bgmLibrary';
import type { BgmTrackMetadata } from '../src/types/videoStudio';
import {
  downloadStorageObjectToFile,
  getSafeStorageOwnerPrefix,
  isSupabaseConfigured,
  uploadToSupabaseBucket,
} from './supabase/client';

const BGM_CACHE_DIR = path.join(os.tmpdir(), 'btr-bgm-cache');
const BGM_SUPABASE_OWNER_NAMESPACE = 'shared-bgm-library';
const inFlightDownloads = new Map<string, Promise<string>>();

function ensureCacheDir(): void {
  if (!fs.existsSync(BGM_CACHE_DIR)) {
    fs.mkdirSync(BGM_CACHE_DIR, { recursive: true });
  }
}

function getCacheFilePath(track: BgmTrackMetadata): string {
  return path.join(BGM_CACHE_DIR, `${track.id}.mp3`);
}

function getSupabaseObjectRelativePath(track: BgmTrackMetadata): string {
  return `bgm-library/${track.category}/${track.slug}.mp3`;
}

function isValidMp3File(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 4096) {
      return false;
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(12);
      const bytesRead = fs.readSync(fd, head, 0, 12, 0);
      if (bytesRead < 4) return false;
      // ID3 tag ("ID3") or MPEG ADTS sync frame (0xFF 0xE0..0xFF)
      const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
      const isMpegSync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
      return isId3 || isMpegSync;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

async function downloadUrlToFile(url: string, destinationPath: string): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'BehindTheRelease-VideoStudio/1.0',
        Accept: 'audio/mpeg, audio/*;q=0.9, */*;q=0.1',
      },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`External audio fetch failed (${response.status}) for ${url}`);
    }
    const tmpPath = `${destinationPath}.${process.pid}.${Date.now()}.part`;
    try {
      await pipeline(
        Readable.fromWeb(response.body as unknown as import('stream/web').ReadableStream<Uint8Array>),
        fs.createWriteStream(tmpPath)
      );
      if (!isValidMp3File(tmpPath)) {
        throw new Error(`Downloaded external asset is not a valid MP3 stream: ${url}`);
      }
      fs.renameSync(tmpPath, destinationPath);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }
  } finally {
    clearTimeout(timeout);
  }
}

function mirrorToSupabaseAsync(track: BgmTrackMetadata, cachedPath: string): void {
  if (!isSupabaseConfigured()) return;
  const relPath = getSupabaseObjectRelativePath(track);
  void uploadToSupabaseBucket({
    bucket: 'video-studio',
    ownerUid: BGM_SUPABASE_OWNER_NAMESPACE,
    relativePath: relPath,
    filePath: cachedPath,
    contentType: 'audio/mpeg',
    upsert: true,
  }).catch(() => {
    // Non-fatal background cache population
  });
}

export async function ensureExternalBgmCached(track: BgmTrackMetadata): Promise<string> {
  ensureCacheDir();
  const targetPath = getCacheFilePath(track);
  if (isValidMp3File(targetPath)) {
    return targetPath;
  }

  const existing = inFlightDownloads.get(track.id);
  if (existing) {
    return existing;
  }

  const work = (async () => {
    const errors: string[] = [];

    // 1. Optional configured external object-storage / CDN mirror base URL
    const externalBase = process.env.BGM_EXTERNAL_BASE_URL?.trim().replace(/\/+$/, '');
    if (externalBase && /^https?:\/\//i.test(externalBase)) {
      const customUrl = `${externalBase}/${track.category}/${track.slug}.mp3`;
      try {
        await downloadUrlToFile(customUrl, targetPath);
        return targetPath;
      } catch (err) {
        errors.push(`BGM_EXTERNAL_BASE_URL: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. Optional Supabase Storage mirror (if configured)
    if (isSupabaseConfigured()) {
      const exactObjPath = `${getSafeStorageOwnerPrefix(BGM_SUPABASE_OWNER_NAMESPACE)}/${getSupabaseObjectRelativePath(track)}`;
      const tmpSupa = `${targetPath}.supa.${Date.now()}.part`;
      const downloaded = await downloadStorageObjectToFile({
        bucket: 'video-studio',
        objectPath: exactObjPath,
        destinationPath: tmpSupa,
      }).catch((e) => ({ ok: false as const, error: String(e) }));

      if (downloaded.ok && isValidMp3File(tmpSupa)) {
        fs.renameSync(tmpSupa, targetPath);
        return targetPath;
      }
      fs.rmSync(tmpSupa, { force: true });
    }

    // 3. Verified external CC0 origin URL
    try {
      await downloadUrlToFile(track.remoteAudioUrl, targetPath);
      mirrorToSupabaseAsync(track, targetPath);
      return targetPath;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      throw new Error(`Unable to fetch external BGM track "${track.id}": ${errors.join(' | ')}`);
    }
  })().finally(() => {
    inFlightDownloads.delete(track.id);
  });

  inFlightDownloads.set(track.id, work);
  return work;
}

export async function handleBgmStreamRequest(
  trackIdentifier: string,
  req: Request,
  res: Response
): Promise<void> {
  const track = resolveBgmTrackByIdOrSlug(trackIdentifier);
  if (!track) {
    res.status(404).json({ error: `Unknown background music track "${trackIdentifier}".` });
    return;
  }

  try {
    const filePath = await ensureExternalBgmCached(track);
    const stat = fs.statSync(filePath);
    const totalSize = stat.size;

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Bgm-Track-Id', track.id);
    res.setHeader('X-Bgm-Source', 'external-runtime-stream');

    if (req.method === 'HEAD') {
      res.setHeader('Content-Length', String(totalSize));
      res.status(200).end();
      return;
    }

    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const [rawStart, rawEnd] = rangeHeader.replace(/^bytes=/, '').split('-');
      const start = rawStart ? Number.parseInt(rawStart, 10) : 0;
      const end = rawEnd ? Math.min(totalSize - 1, Number.parseInt(rawEnd, 10)) : totalSize - 1;

      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || end >= totalSize) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.status(416).end();
        return;
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', String(chunkSize));
      const stream = fs.createReadStream(filePath, { start, end });
      stream.pipe(res);
      return;
    }

    res.status(200);
    res.setHeader('Content-Length', String(totalSize));
    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  } catch (err) {
    console.error('[bgmStream] Failed streaming external track:', track.id, err);
    if (!res.headersSent) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed to load external background audio.',
      });
    }
  }
}
