import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';

import {
  applyProductionStaticCacheHeaders,
  buildDigitalAssetLinksFromEnv,
  createProxySafeHttpsAndSecurityMiddleware,
  createSensitiveRoutesNoStoreMiddleware,
  isSpaFallbackExcludedPath,
  registerDigitalAssetLinksRoute,
} from '../server/pwaTwa';
import { buildCaptionWithHashtags } from '../src/utils/mobileShare';

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} must be a PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

async function withServer(
  configure: (app: express.Express) => void,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  configure(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

test('buildDigitalAssetLinksFromEnv validates package name and SHA-256 fingerprints', () => {
  assert.equal(buildDigitalAssetLinksFromEnv({}), null);
  assert.equal(
    buildDigitalAssetLinksFromEnv({
      ANDROID_TWA_PACKAGE_NAME: 'invalid',
      ANDROID_TWA_SHA256_FINGERPRINTS:
        'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
    }),
    null
  );
  assert.equal(
    buildDigitalAssetLinksFromEnv({
      ANDROID_TWA_PACKAGE_NAME: 'com.example.studio74',
      ANDROID_TWA_SHA256_FINGERPRINTS: 'NOT_A_VALID_SHA256',
    }),
    null
  );

  const syntheticFp1 =
    'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
  const syntheticFp2 =
    '11:22:33:44:55:66:77:88:99:00:aa:bb:cc:dd:ee:ff:11:22:33:44:55:66:77:88:99:00:aa:bb:cc:dd:ee:ff';

  const result = buildDigitalAssetLinksFromEnv({
    ANDROID_TWA_PACKAGE_NAME: 'com.studio74.socialhub',
    ANDROID_TWA_SHA256_FINGERPRINTS: `${syntheticFp1}, ${syntheticFp2}, ${syntheticFp1}`,
  });

  assert.deepEqual(result, [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.studio74.socialhub',
        sha256_cert_fingerprints: [syntheticFp1.toUpperCase(), syntheticFp2.toUpperCase()],
      },
    },
  ]);
});

test('isSpaFallbackExcludedPath protects API, auth, .well-known, and PWA SW/manifest files while preserving app deep links', () => {
  assert.equal(isSpaFallbackExcludedPath('/api/health'), true);
  assert.equal(isSpaFallbackExcludedPath('/auth/callback'), true);
  assert.equal(isSpaFallbackExcludedPath('/.well-known/assetlinks.json'), true);
  assert.equal(isSpaFallbackExcludedPath('/sw.js'), true);
  assert.equal(isSpaFallbackExcludedPath('/registerSW.js'), true);
  assert.equal(isSpaFallbackExcludedPath('/manifest.webmanifest'), true);
  assert.equal(isSpaFallbackExcludedPath('/workbox-43e44e5a.js'), true);

  assert.equal(isSpaFallbackExcludedPath('/'), false);
  assert.equal(isSpaFallbackExcludedPath('/behind-the-release/video-studio'), false);
  assert.equal(isSpaFallbackExcludedPath('/74-studio-sales/overview'), false);
  assert.equal(isSpaFallbackExcludedPath('/ai-providers'), false);
});

test('/.well-known/assetlinks.json returns unconfigured 404 JSON or configured 200 JSON without SPA interception', async () => {
  const nonexistentStatic = path.join(process.cwd(), 'nonexistent-static-assetlinks-for-test.json');

  await withServer(
    (app) => {
      registerDigitalAssetLinksRoute(app, {
        env: {},
        staticFilePath: nonexistentStatic,
      });
      app.get('*', (req, res, next) => {
        if (isSpaFallbackExcludedPath(req.path)) return next();
        res.status(200).type('html').send('<html><body>SPA</body></html>');
      });
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/.well-known/assetlinks.json`);
      assert.equal(res.status, 404);
      assert.match(res.headers.get('content-type') || '', /application\/json/i);
      assert.match(res.headers.get('cache-control') || '', /no-store/i);
      const body = (await res.json()) as { configured: boolean };
      assert.equal(body.configured, false);

      const spaRes = await fetch(`${baseUrl}/behind-the-release/video-studio`);
      assert.equal(spaRes.status, 200);
      assert.match(await spaRes.text(), /SPA/);
    }
  );

  const syntheticFp =
    '00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF';

  await withServer(
    (app) => {
      registerDigitalAssetLinksRoute(app, {
        env: {
          ANDROID_TWA_PACKAGE_NAME: 'com.studio74.socialhub',
          ANDROID_TWA_SHA256_FINGERPRINTS: syntheticFp,
        },
        staticFilePath: nonexistentStatic,
      });
      app.get('*', (req, res, next) => {
        if (isSpaFallbackExcludedPath(req.path)) return next();
        res.status(200).type('html').send('<html><body>SPA</body></html>');
      });
    },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/.well-known/assetlinks.json`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /application\/json/i);
      const body = (await res.json()) as Array<{
        relation: string[];
        target: { namespace: string; package_name: string; sha256_cert_fingerprints: string[] };
      }>;
      assert.equal(body.length, 1);
      assert.equal(body[0].target.package_name, 'com.studio74.socialhub');
      assert.deepEqual(body[0].target.sha256_cert_fingerprints, [syntheticFp]);
    }
  );
});

function httpRequest(
  baseUrl: string,
  reqPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(reqPath, baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('proxy-safe HTTPS & security headers avoid redirect loops and mark sensitive API/OAuth routes no-store', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDisableRedirect = process.env.DISABLE_HTTPS_REDIRECT;
  process.env.NODE_ENV = 'production';
  delete process.env.DISABLE_HTTPS_REDIRECT;

  try {
    await withServer(
      (app) => {
        app.use(createProxySafeHttpsAndSecurityMiddleware());
        app.use(createSensitiveRoutesNoStoreMiddleware());
        app.get('/api/health', (_req, res) => res.json({ ok: true }));
        app.get('/api/auth/youtube/callback', (_req, res) => res.json({ ok: true }));
        app.get('/api/video-studio/bgm-stream/track-1', (_req, res) => {
          res.setHeader('Cache-Control', 'public, max-age=604800');
          res.status(200).send('audio-bytes');
        });
        app.get('/behind-the-release/social-hub', (_req, res) => res.status(200).send('ok'));
      },
      async (baseUrl) => {
        // 1. Proxied HTTPS request: MUST NOT redirect, MUST emit HSTS & security headers
        const httpsRes = await httpRequest(baseUrl, '/behind-the-release/social-hub', {
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'https',
        });
        assert.equal(httpsRes.status, 200);
        assert.equal(httpsRes.headers['x-content-type-options'], 'nosniff');
        assert.equal(httpsRes.headers['referrer-policy'], 'strict-origin-when-cross-origin');
        assert.match(String(httpsRes.headers['strict-transport-security'] || ''), /max-age=31536000/);

        // 2. Proxied external HTTP GET on public host: redirects once to https://
        const httpRes = await httpRequest(baseUrl, '/behind-the-release/social-hub', {
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'http',
        });
        assert.equal(httpRes.status, 301);
        assert.equal(httpRes.headers['location'], 'https://app.example.com/behind-the-release/social-hub');

        // 3. Health check even with X-Forwarded-Proto: http NEVER redirects
        const healthRes = await httpRequest(baseUrl, '/api/health', {
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'http',
        });
        assert.equal(healthRes.status, 200);
        assert.match(String(healthRes.headers['cache-control'] || ''), /no-store/);

        // 4. Localhost requests NEVER redirect
        const localRes = await httpRequest(baseUrl, '/behind-the-release/social-hub', {
          Host: 'localhost:3000',
          'X-Forwarded-Proto': 'http',
        });
        assert.equal(localRes.status, 200);

        // 5. OAuth/API routes emit strict no-store headers; BGM stream retains public cache header
        const oauthRes = await httpRequest(baseUrl, '/api/auth/youtube/callback', {
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'https',
        });
        assert.equal(oauthRes.status, 200);
        assert.match(String(oauthRes.headers['cache-control'] || ''), /no-store/);
        assert.equal(oauthRes.headers['pragma'], 'no-cache');

        const bgmRes = await httpRequest(baseUrl, '/api/video-studio/bgm-stream/track-1', {
          Host: 'app.example.com',
          'X-Forwarded-Proto': 'https',
        });
        assert.equal(bgmRes.status, 200);
        assert.equal(bgmRes.headers['cache-control'], 'public, max-age=604800');
      }
    );
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDisableRedirect === undefined) delete process.env.DISABLE_HTTPS_REDIRECT;
    else process.env.DISABLE_HTTPS_REDIRECT = prevDisableRedirect;
  }
});

test('applyProductionStaticCacheHeaders assigns exact manifest, SW, and hashed asset headers', () => {
  const makeMockRes = () => {
    const headers = new Map<string, string>();
    return {
      headers,
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value);
      },
    } as unknown as express.Response & { headers: Map<string, string> };
  };

  const manifestRes = makeMockRes();
  applyProductionStaticCacheHeaders(manifestRes, '/app/dist/manifest.webmanifest');
  assert.equal(manifestRes.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
  assert.match(manifestRes.headers.get('cache-control') || '', /no-cache/);

  const swRes = makeMockRes();
  applyProductionStaticCacheHeaders(swRes, '/app/dist/sw.js');
  assert.equal(swRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.match(swRes.headers.get('cache-control') || '', /no-store/);

  const registerSwRes = makeMockRes();
  applyProductionStaticCacheHeaders(registerSwRes, '/app/dist/registerSW.js');
  assert.equal(registerSwRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.match(registerSwRes.headers.get('cache-control') || '', /no-store/);

  const workboxRes = makeMockRes();
  applyProductionStaticCacheHeaders(workboxRes, '/app/dist/workbox-43e44e5a.js');
  assert.equal(workboxRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.match(workboxRes.headers.get('cache-control') || '', /immutable/);

  const jsRes = makeMockRes();
  applyProductionStaticCacheHeaders(jsRes, '/app/dist/assets/index-1234abcd.js');
  assert.match(jsRes.headers.get('cache-control') || '', /immutable/);
});

test('PWA PNG icons match required 192x192, 512x512, and 180x180 dimensions', () => {
  assert.deepEqual(readPngDimensions(path.resolve(process.cwd(), 'public/pwa-192x192.png')), {
    width: 192,
    height: 192,
  });
  assert.deepEqual(readPngDimensions(path.resolve(process.cwd(), 'public/pwa-512x512.png')), {
    width: 512,
    height: 512,
  });
  assert.deepEqual(readPngDimensions(path.resolve(process.cwd(), 'public/pwa-maskable-512x512.png')), {
    width: 512,
    height: 512,
  });
  assert.deepEqual(readPngDimensions(path.resolve(process.cwd(), 'public/apple-touch-icon.png')), {
    width: 180,
    height: 180,
  });
});

test('built dist/manifest.webmanifest and dist/sw.js meet Android TWA & NetworkOnly requirements (when built)', (t) => {
  const manifestPath = path.resolve(process.cwd(), 'dist/manifest.webmanifest');
  const swPath = path.resolve(process.cwd(), 'dist/sw.js');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(swPath)) {
    t.skip('dist build output not present before npm run build');
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    id: string;
    name: string;
    short_name: string;
    lang?: string;
    dir?: string;
    orientation?: string;
    prefer_related_applications?: boolean;
    launch_handler?: { client_mode?: string };
    shortcuts?: Array<{ name: string; url: string }>;
    display: string;
    start_url: string;
    scope: string;
    theme_color: string;
    background_color: string;
    icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
  };

  assert.equal(manifest.name, '74 Studio Social Hub');
  assert.equal(manifest.short_name, '74 Studio');
  assert.equal(manifest.lang, 'en');
  assert.equal(manifest.dir, 'ltr');
  assert.equal(manifest.orientation, 'any');
  assert.equal(manifest.prefer_related_applications, false);
  assert.equal(manifest.launch_handler?.client_mode, 'focus-existing');
  assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 4);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.theme_color, '#09090b');
  assert.equal(manifest.background_color, '#09090b');

  assert.ok(manifest.icons.some((i) => i.src === '/pwa-192x192.png' && i.sizes === '192x192' && i.purpose === 'any'));
  assert.ok(manifest.icons.some((i) => i.src === '/pwa-512x512.png' && i.sizes === '512x512' && i.purpose === 'any'));
  assert.ok(
    manifest.icons.some((i) => i.src === '/pwa-maskable-512x512.png' && i.sizes === '512x512' && i.purpose === 'maskable')
  );

  const swCode = fs.readFileSync(swPath, 'utf8');
  assert.match(swCode, /\\\.well-known/);
  assert.match(swCode, /sw\\\.js/);
  assert.match(swCode, /registerSW\\\.js/);
  assert.match(swCode, /manifest\\\.webmanifest/);
  assert.match(swCode, /workbox-/);
  assert.match(swCode, /NetworkOnly/);
  assert.match(swCode, /identitytoolkit/);
  assert.match(swCode, /supabase/);
});

test('buildCaptionWithHashtags formats deduplicated hashtags for Android Share & clipboard copy', () => {
  const result = buildCaptionWithHashtags('New studio drop tonight!', [
    'BehindTheRelease',
    '#MusicProducer',
    '#BehindTheRelease',
    '  StudioSession  ',
  ]);
  assert.equal(
    result,
    'New studio drop tonight!\n\n#BehindTheRelease #MusicProducer #StudioSession'
  );
  assert.equal(buildCaptionWithHashtags('Just caption', []), 'Just caption');
});
