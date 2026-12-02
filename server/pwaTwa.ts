import type { Express, NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';

export interface DigitalAssetLinkStatement {
  relation: string[];
  target: {
    namespace: 'android_app';
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}

const ANDROID_PACKAGE_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const SHA256_FINGERPRINT_REGEX = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0']);

export function parseForwardedProto(req: Pick<Request, 'headers'>): string {
  const raw = req.headers['x-forwarded-proto'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== 'string') {
    return '';
  }
  const first = value.split(',')[0]?.trim().toLowerCase() ?? '';
  return first;
}

export function extractHostname(rawHostHeader: string | undefined): string {
  if (!rawHostHeader) return '';
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (!trimmed) return '';
  // IPv6 host notation: [::1]:3000 or [::1]
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx !== -1) {
      return trimmed.slice(1, closeIdx);
    }
  }
  return trimmed.split(':')[0] ?? '';
}

export function isLocalHostname(rawHostHeader: string | undefined): boolean {
  const host = extractHostname(rawHostHeader);
  return LOCAL_HOSTNAMES.has(host);
}

export function isSpaFallbackExcludedPath(reqPath: string): boolean {
  if (!reqPath) return false;
  return (
    reqPath === '/api' ||
    reqPath.startsWith('/api/') ||
    reqPath === '/auth' ||
    reqPath.startsWith('/auth/') ||
    reqPath === '/.well-known' ||
    reqPath.startsWith('/.well-known/') ||
    reqPath === '/sw.js' ||
    reqPath === '/registerSW.js' ||
    reqPath === '/manifest.webmanifest' ||
    /^\/workbox-[^/]+\.js$/i.test(reqPath)
  );
}

/**
 * Proxy-safe HTTPS redirect & baseline security headers.
 * - Never triggers redirect loops behind TLS-terminating reverse proxies (Cloud Run / nginx),
 *   because it only redirects when `x-forwarded-proto` explicitly reports `"http"`.
 * - Never redirects localhost, loopback, internal health checks (`/api/health`), or non-GET/HEAD requests.
 * - Emits HSTS only in production when the external connection is HTTPS.
 */
export function createProxySafeHttpsAndSecurityMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    if (process.env.NODE_ENV !== 'production') {
      next();
      return;
    }

    const forwardedProto = parseForwardedProto(req);
    const effectiveProto = forwardedProto || (req.secure ? 'https' : '');
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : '';
    const isLocal = isLocalHostname(hostHeader);

    if (effectiveProto === 'https' && !isLocal) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    const disableRedirect = process.env.DISABLE_HTTPS_REDIRECT === 'true';
    const isSafeMethod = req.method === 'GET' || req.method === 'HEAD';
    const isHealthCheck = req.path === '/api/health';

    if (
      !disableRedirect &&
      isSafeMethod &&
      !isHealthCheck &&
      forwardedProto === 'http' &&
      hostHeader.length > 0 &&
      !isLocal
    ) {
      res.redirect(301, `https://${hostHeader}${req.originalUrl || req.url}`);
      return;
    }

    next();
  };
}

/**
 * Prevents HTTP/browser disk caching of authenticated API responses, OAuth callbacks,
 * token endpoints, webhooks, and dynamic user data.
 * Public static CC0 audio streaming (`/api/video-studio/bgm-stream/*`) manages its own headers.
 */
export function createSensitiveRoutesNoStoreMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const p = req.path;
    const isPublicBgmStream = p.startsWith('/api/video-studio/bgm-stream/');
    const isSensitivePath =
      p === '/api' || p.startsWith('/api/') || p === '/auth' || p.startsWith('/auth/');

    if (isSensitivePath && !isPublicBgmStream) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }

    next();
  };
}

/**
 * Builds Android Digital Asset Links JSON statements strictly from environment variables.
 * Never embeds or falls back to any hardcoded signing certificate fingerprint.
 */
export function buildDigitalAssetLinksFromEnv(
  env: NodeJS.ProcessEnv = process.env
): DigitalAssetLinkStatement[] | null {
  const packageName = env.ANDROID_TWA_PACKAGE_NAME?.trim() ?? '';
  const rawFingerprints = env.ANDROID_TWA_SHA256_FINGERPRINTS?.trim() ?? '';

  if (!packageName || !ANDROID_PACKAGE_NAME_REGEX.test(packageName) || !rawFingerprints) {
    return null;
  }

  const tokens = rawFingerprints
    .split(/[\s,]+/)
    .map((token) => token.trim().toUpperCase())
    .filter(Boolean);

  if (tokens.length === 0) {
    return null;
  }

  const validFingerprints: string[] = [];
  for (const fp of tokens) {
    if (!SHA256_FINGERPRINT_REGEX.test(fp)) {
      return null;
    }
    if (!validFingerprints.includes(fp)) {
      validFingerprints.push(fp);
    }
  }

  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: validFingerprints,
      },
    },
  ];
}

export interface ResolveAssetLinksOptions {
  env?: NodeJS.ProcessEnv;
  staticFilePath?: string;
}

export function resolveDigitalAssetLinksPayload(
  options: ResolveAssetLinksOptions = {}
): { configured: true; source: 'file' | 'env'; statements: DigitalAssetLinkStatement[] } | { configured: false } {
  const staticPath =
    options.staticFilePath ?? path.resolve(process.cwd(), 'public', '.well-known', 'assetlinks.json');

  if (fs.existsSync(staticPath)) {
    try {
      const raw = fs.readFileSync(staticPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return {
          configured: true,
          source: 'file',
          statements: parsed as DigitalAssetLinkStatement[],
        };
      }
    } catch {
      // Fall back to environment configuration if static file is malformed
    }
  }

  const fromEnv = buildDigitalAssetLinksFromEnv(options.env ?? process.env);
  if (fromEnv && fromEnv.length > 0) {
    return {
      configured: true,
      source: 'env',
      statements: fromEnv,
    };
  }

  return { configured: false };
}

export function registerDigitalAssetLinksRoute(
  app: Express,
  options: ResolveAssetLinksOptions = {}
): void {
  app.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
    const resolved = resolveDigitalAssetLinksPayload(options);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (!resolved.configured) {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.status(404).json({
        configured: false,
        error:
          'Android Digital Asset Links are not configured. Set ANDROID_TWA_PACKAGE_NAME and ANDROID_TWA_SHA256_FINGERPRINTS environment variables.',
      });
      return;
    }

    res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
    res.status(200).send(JSON.stringify(resolved.statements, null, 2));
  });
}

export function applyProductionStaticCacheHeaders(res: Response, filePath: string): void {
  const normalized = filePath.replace(/\\/g, '/');
  const baseName = path.posix.basename(normalized);

  if (baseName === 'manifest.webmanifest') {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    return;
  }

  if (baseName === 'sw.js' || baseName === 'registerSW.js') {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return;
  }

  if (/^workbox-[^/]+\.js$/i.test(baseName)) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return;
  }

  if (baseName === 'index.html') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return;
  }

  if (normalized.includes('/assets/')) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  }
}
