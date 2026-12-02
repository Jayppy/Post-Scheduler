import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFallbackDiscordReply,
  buildKbCatalogPrompt,
  createDefaultSalesKnowledgeBase,
  createDefaultSalesSettings,
  hasLegacyFlatTierPricing,
  normalizeLoadedKb,
} from '../server/salesIntelligence';
import type { SalesKnowledgeBase } from '../src/types/sales';

const LEGACY_PRICE_REGEX = /\$(?:29|49|99\+|69|199\+|349\+|149|249\+|449\+|50|250)\b/;

test('default 74 STUDIO KB matches https://74-studio.com/pricing quote-on-request model', () => {
  const kb = createDefaultSalesKnowledgeBase();

  assert.ok(kb.knownUrls.some((u) => u.url === 'https://74-studio.com/pricing'));
  assert.ok(kb.knownUrls.some((u) => u.url === 'https://74-studio.com/contact'));

  const expectedServices = [
    'ai music videos',
    '2d animated music videos',
    '3d music videos',
    'music visualizers',
    'music video editing and footage enhancement',
    'album cover art (non-ai / human-designed)',
    'short-form promotional content',
    'complete single release promotion',
  ];
  for (const name of expectedServices) {
    assert.ok(
      kb.services.some((s) => s.name === name),
      `Missing service from 74-studio.com/pricing: ${name}`
    );
  }

  assert.equal(LEGACY_PRICE_REGEX.test(kb.pricingPolicy), false);
  assert.equal(LEGACY_PRICE_REGEX.test(kb.noFabricationGuard), false);
  for (const svc of kb.services) {
    assert.equal(LEGACY_PRICE_REGEX.test(svc.summary), false, `Legacy dollar price found in ${svc.name}`);
    for (const tier of svc.tiers || []) {
      assert.equal(LEGACY_PRICE_REGEX.test(tier.priceLabel), false, `Legacy price in tier ${tier.id}`);
    }
  }
});

test('normalizeLoadedKb migrates legacy fixed-tier KBs while preserving custom user entries', () => {
  const legacyKb: Partial<SalesKnowledgeBase> = {
    id: 'kb-74-studio-sales',
    workspaceId: 'ws-74-studio-sales',
    pricingPolicy:
      'always state exact verified tier pricing accurately. keep the + sign on starting prices ($99+, $199+, $349+, $249+, $449+).',
    services: [
      {
        id: 'svc-ai-music-videos',
        name: 'ai music videos',
        summary: 'spark $29 (up to 10s), hook $49 (up to 20s), full frame $99+ (up to 45s)',
        deliverables: ['spark: $29'],
        idealFor: ['Independent recording artist'],
        differentiator: 'fast ai visuals',
        tiers: [{ id: 'ai-spark', tierName: 'spark', priceLabel: '$29', durationOrScope: 'up to 10s' }],
        verifiedFromWebsite: true,
      },
    ],
    customEntries: [
      {
        id: 'kb-entry-promo-rule',
        title: 'active promo rule (10% off)',
        category: 'policy',
        content: 'old promo note',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'kb-custom-user-note',
        title: 'custom artist turnaround note',
        category: 'faq',
        content: 'keep bespoke turnaround note intact',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };

  assert.equal(hasLegacyFlatTierPricing(legacyKb), true);
  const { knowledgeBase, migratedLegacyPricing } = normalizeLoadedKb(legacyKb);
  assert.equal(migratedLegacyPricing, true);
  assert.equal(hasLegacyFlatTierPricing(knowledgeBase), false);
  assert.ok(knowledgeBase.services.some((s) => s.id === 'svc-video-editing'));
  assert.ok(knowledgeBase.knownUrls.some((u) => u.url === 'https://74-studio.com/pricing'));
  assert.ok(
    (knowledgeBase.customEntries || []).some((e) => e.id === 'kb-custom-user-note'),
    'User custom entry must be preserved during pricing migration'
  );
});

test('fallback replies and prompt catalog enforce lowercase quote-on-request pricing with zero legacy rates', () => {
  const kb = createDefaultSalesKnowledgeBase();
  const settings = createDefaultSalesSettings();
  const prompt = buildKbCatalogPrompt(kb, settings);

  assert.ok(prompt.includes('https://74-studio.com/pricing'));
  assert.ok(prompt.includes('quoted on request'));

  const prompts = [
    'how much for an ai music video?',
    'what do 2d animated videos cost?',
    'prices for 3d music video?',
    'do you do cover artwork without ai?',
    'can you edit my raw footage into short reels?',
    'how much for a music visualizer?',
    'do you do a complete single release bundle?',
    'how much for a lyric video?',
    'what are your rates?',
  ];

  for (const msg of prompts) {
    const reply = buildFallbackDiscordReply(msg, settings);
    assert.equal(reply, reply.toLowerCase(), `Reply must remain strict lowercase for: ${msg}`);
    assert.equal(LEGACY_PRICE_REGEX.test(reply), false, `Stale dollar amount leaked in reply: ${reply}`);
    assert.ok(reply.includes('https://74-studio.com/pricing'), `Missing pricing link in reply: ${reply}`);
    assert.ok(reply.includes('https://74-studio.com/contact'), `Missing contact link in reply: ${reply}`);
  }
});
