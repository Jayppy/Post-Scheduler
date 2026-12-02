import crypto from 'crypto';
import express, { type Express, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import type { LongFormDocumentManifest } from '../src/types/aiProviders';
import type {
  SalesActivityRecord,
  SalesChatMessage,
  SalesConversation,
  SalesKbCustomEntry,
  SalesKnowledgeBase,
  SalesLeadRecord,
  SalesOutputRecord,
  SalesStudioSettings,
} from '../src/types/sales';
import {
  type AuthenticatedRequest,
  isProductionRuntime,
  requireServerOperator,
} from './aiProviders/authMiddleware';
import {
  executeSectionManifestGeneration,
} from './aiProviders/longFormEngine';
import { executeAiTask } from './aiProviders/providerManager';
import { ProviderExecutionError } from './aiProviders/types';
import { aiGenerationLimiter } from './rateLimiters';
import { isSupabaseConfigured } from './supabase/client';
import {
  assertSyncOk,
  deleteRowFromSupabase,
  fetchRowsFromSupabase,
  SupabasePersistenceError,
  syncRowsToSupabase,
} from './supabase/syncHelper';

interface SalesTenantState {
  knowledgeBase: SalesKnowledgeBase;
  settings: SalesStudioSettings;
  conversations: SalesConversation[];
  // Archived legacy CRM stores preserved permanently (never deleted)
  leads: SalesLeadRecord[];
  outputs: SalesOutputRecord[];
  activities: SalesActivityRecord[];
}

interface SalesPersistedRoot {
  tenants: Record<string, SalesTenantState>;
}

const DATA_DIR = path.resolve(process.cwd(), '.data');
const STORE_PATH = path.join(DATA_DIR, 'sales-intelligence.json');

export function enforceStrictLowercaseReply(raw: string): string {
  // Strip accidental markdown formatting, bullets, headings, bold/italic wrappers, and force lowercase
  const stripped = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[\s]*[-*•]\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!+/g, '.')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .toLowerCase();
  return stripped;
}

export function createDefaultSalesSettings(): SalesStudioSettings {
  return {
    promoEnabled: true,
    promoPercentage: 10,
    promoLabel: '10% off all orders',
    promoScope: 'applies to all project quotations including custom requests (no promo code needed, confirmed when you book — ends jan 10, 2027)',
    enforceLowercase: true,
    defaultLengthGuidance: '1 to 3 short casual sentences (around 15-55 words unless more breakdown is requested)',
    extraToneNotes: 'discord-style relaxed human reply, light punctuation, zero sales fluff or fake urgency',
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultSalesKnowledgeBase(): SalesKnowledgeBase {
  const nowIso = new Date().toISOString();
  return {
    id: 'kb-74-studio-sales',
    workspaceId: 'ws-74-studio-sales',
    businessName: '74 studio',
    websiteUrl: 'https://74-studio.com',
    contactPageUrl: 'https://74-studio.com/contact',
    brandVoice:
      'strictly lowercase, relaxed, friendly, music-scene natural (like texting or replying on discord). 1-3 short sentences, zero corporate jargon, zero bullet lists, zero fake hype.',
    positioning:
      '74 studio produces visuals for recording artists, producers, songwriters, labels, and music brands: ai music videos, 2d animated music videos, 3d music videos, music visualizers, music video editing & footage enhancement, non-ai human-designed album cover art, short-form promotional content, complete single release promotion packages, lyric videos, and ugc/product ads.',
    pricingPolicy:
      'all services on https://74-studio.com/pricing are quoted on request based on project scope, selected production stages, runtime/unit quantities, complexity tier (standard, advanced, or premium), custom asset add-ons, and final deliverables. never state flat legacy dollar tiers. artists can untick stages they already have (like storyboards or character designs) and explore local currency estimates on https://74-studio.com/pricing, with final scope, currency, revisions, and quotation confirmed personally via https://74-studio.com/contact.',
    contactSummary:
      'explore stages & scope at https://74-studio.com/pricing or send project details for a personal quotation via https://74-studio.com/contact',
    knownUrls: [
      { label: '74 studio pricing', url: 'https://74-studio.com/pricing' },
      { label: '74 studio contact', url: 'https://74-studio.com/contact' },
      { label: '74 studio home', url: 'https://74-studio.com' },
    ],
    services: [
      {
        id: 'svc-ai-music-videos',
        name: 'ai music videos',
        summary: 'quoted on request — ai-assisted imagery shaped by real direction, story and editing.',
        deliverables: [
          '10 selectable production stages (creative discovery, direction/treatment, storyboarding, character & environment dev, ai visual production, motion/animation, editing, colour grading, qc & final delivery)',
          'scoped by runtime (minutes), scene/character/environment count, visual & motion complexity (standard/advanced/premium), custom assets & additional formats',
        ],
        idealFor: ['Independent recording artist', 'Songwriter', 'Music producer'],
        differentiator: 'ai-assisted imagery shaped by real direction, story, and editing — skip stages you already have.',
        tiers: [
          { id: 'ai-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '10 production stages · runtime (min) · scenes/characters/environments' },
          { id: 'ai-complexity', tierName: 'complexity & add-ons', priceLabel: 'standard / advanced / premium', durationOrScope: 'visual & motion complexity · custom assets · extra formats' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-2d-animation',
        name: '2d animated music videos',
        summary: 'quoted on request — custom illustration and hand-crafted 2d animation timed to your music.',
        deliverables: [
          '10 selectable production stages (discovery, direction/concept, script/story, character design, environment design, storyboarding/animatic, 2d animation, editing, colour/fx/sync, qc & delivery)',
          'scoped by characters & environments designed, character complexity, animation style & complexity (standard/advanced/premium), runtime (minutes), extra scenes & revision rounds',
        ],
        idealFor: ['Independent recording artist', 'Established recording artist', 'Record label'],
        differentiator: 'hand-crafted 2d illustration & animation timed to your music, with stage-by-stage scoping.',
        tiers: [
          { id: '2d-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '10 production stages · runtime (min) · characters & environments' },
          { id: '2d-complexity', tierName: 'complexity & add-ons', priceLabel: 'standard / advanced / premium', durationOrScope: 'character & animation complexity · animation style · extra scenes & revisions' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-3d-music-videos',
        name: '3d music videos',
        summary: 'quoted on request — cinematic 3d worlds, characters and camera work built around your track.',
        deliverables: [
          '12 selectable production stages (discovery, direction/concept, story/pre-vis, 3d character/asset modelling, environment modelling, texturing/materials, lighting/scene setup, character animation, camera cinematography, rendering/compositing, post-production, qc & delivery)',
          'scoped by characters, modelling/environment/animation complexity, rendering requirements, final runtime (minutes), extra assets & scenes',
        ],
        idealFor: ['Established recording artist', 'Independent recording artist', 'Record label'],
        differentiator: 'full 3d character, environment, lighting, and camera choreography scoped to project needs.',
        tiers: [
          { id: '3d-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '12 production stages · runtime (min) · characters, assets & scenes' },
          { id: '3d-complexity', tierName: 'complexity & render', priceLabel: 'standard / advanced / premium', durationOrScope: 'modelling, environment & animation complexity · rendering specs' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-music-visualizers',
        name: 'music visualizers',
        summary: 'quoted on request — looping or full-length motion visuals that move with your audio.',
        deliverables: [
          '7 selectable production stages (creative direction, visual concept development, asset dev/sourcing, motion graphics & animation, audio synchronisation, editing & enhancement, qc & delivery)',
          'scoped by runtime (minutes), visual & motion complexity, custom artwork/assets add-on, audio-reactive elements & extra versions',
        ],
        idealFor: ['Independent recording artist', 'Music producer', 'Beatmaker', 'Record label'],
        differentiator: 'looping or full-track audio-synced motion visuals tailored beyond static cover uploads.',
        tiers: [
          { id: 'vis-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '7 production stages · runtime (min) · extra versions' },
          { id: 'vis-complexity', tierName: 'complexity & add-ons', priceLabel: 'standard / advanced / premium', durationOrScope: 'visual & motion complexity · custom artwork · audio-reactive elements' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-video-editing',
        name: 'music video editing and footage enhancement',
        summary: 'quoted on request — for artists who already have footage and want a professional edit and visual treatment.',
        deliverables: [
          '10 selectable production stages (footage assessment, editing direction, footage org, assembly edit, fine editing, transitions & vfx, motion graphics, colour correction & grading, audio sync, qc & export)',
          'scoped by supplied footage hours, final runtime (minutes), editing complexity, colour grading tier, extra camera angles, motion graphics/vfx & extra deliverables',
        ],
        idealFor: ['Independent recording artist', 'Established recording artist', 'Music manager'],
        differentiator: 'built for artists with shot/raw footage needing editorial pacing, colour grading, and vfx.',
        tiers: [
          { id: 'edit-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '10 production stages · supplied hours · runtime (min) · angles' },
          { id: 'edit-complexity', tierName: 'complexity & add-ons', priceLabel: 'standard / advanced / premium', durationOrScope: 'editing & colour grading complexity · motion graphics & vfx packages' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-cover-artwork',
        name: 'album cover art (non-ai / human-designed)',
        summary: 'quoted on request — original, human-designed artwork. no ai-generated imagery.',
        deliverables: [
          '8 selectable production stages (creative brief/discovery, art direction, concept dev, visual creation/composition, image editing, typography/layout, refinement, final artwork delivery)',
          'scoped by design complexity (standard/advanced/premium), custom illustration or image manipulation add-ons, plus additional concepts, versions & deliverable formats',
        ],
        idealFor: ['Independent recording artist', 'Established recording artist', 'Music producer'],
        differentiator: 'strictly 100% human-designed artwork with zero ai imagery.',
        tiers: [
          { id: 'cover-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '8 production stages · extra concepts, versions & formats' },
          { id: 'cover-complexity', tierName: 'complexity & add-ons', priceLabel: 'standard / advanced / premium', durationOrScope: 'design complexity · custom illustration · image manipulation' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-short-form-editing',
        name: 'short-form promotional content',
        summary: 'quoted on request — vertical and short edits built for reels, tiktok and shorts.',
        deliverables: [
          '7 selectable production stages (content objective & direction, footage/asset prep, editing, motion graphics & fx, captions & typography, platform optimisation, qc & delivery)',
          'scoped by number of videos, runtime per video (15s units), hours of raw footage, editing complexity, graphics/fx add-on & additional platform versions',
        ],
        idealFor: ['Independent recording artist', 'Music manager', 'Music producer'],
        differentiator: 'vertical social edits paced for reels, tiktok, and shorts retention.',
        tiers: [
          { id: 'sf-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '7 production stages · video count · 15s runtime units · raw hours' },
          { id: 'sf-complexity', tierName: 'complexity & add-ons', priceLabel: 'standard / advanced / premium', durationOrScope: 'editing complexity · graphics & effects · extra platform versions' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-complete-release-promo',
        name: 'complete single release promotion',
        summary: 'quoted on request — cover art, a music video and a short promo visualizer, commissioned together.',
        deliverables: [
          'bundled scope combining album cover art (non-ai human-designed), ai music video, music visualizer, and short-form promotional content',
          'only recommend when an artist needs the full single release visual pack commissioned together',
        ],
        idealFor: ['Independent recording artist', 'Music manager', 'Record label'],
        differentiator: 'unified release package combining artwork, video, visualizer, and short-form promo.',
        tiers: [
          { id: 'bundle-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: 'album cover + ai music video + visualizer + short-form promo' },
        ],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-lyric-videos',
        name: 'lyric videos',
        summary: 'quoted on request — typography-driven lyric videos and animated lyrics styled to match your artwork and release.',
        deliverables: ['kinetic typography & synced lyric timing in horizontal (16:9) & vertical formats'],
        idealFor: ['Independent recording artist', 'Songwriter', 'Music manager'],
        differentiator: 'expressive kinetic typography matched to release artwork and track pacing.',
        tiers: [{ id: 'lyric-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: '30s teaser or full-track kinetic typography' }],
        verifiedFromWebsite: true,
      },
      {
        id: 'svc-ugc-ads',
        name: 'ugc / product ads',
        summary: 'quoted on request — strictly for businesses & brands only.',
        deliverables: ['direct-response ugc, product demos, app/saas walkthroughs & ad creatives'],
        idealFor: ['Music business'],
        differentiator: 'for brands and businesses, not standalone recording artists.',
        tiers: [{ id: 'ugc-quote', tierName: 'quote basis', priceLabel: 'quoted on request', durationOrScope: 'businesses & brands only' }],
        verifiedFromWebsite: true,
      },
    ],
    customEntries: [
      {
        id: 'kb-entry-pricing-model',
        title: 'quote-on-request & stage-based pricing',
        category: 'pricing',
        content: '74-studio.com/pricing uses stage-by-stage scope quoting instead of fixed public rates. every service is quoted on request depending on selected stages, runtime/unit quantities, complexity level (standard, advanced, or premium), custom asset add-ons, and deliverables.',
        updatedAt: nowIso,
      },
      {
        id: 'kb-entry-stage-flexibility',
        title: 'skipping stages / existing assets',
        category: 'faq',
        content: 'artists can untick stages they do not need on 74-studio.com/pricing. if they already have a storyboard, character designs, or raw footage, they can remove those stages and mention what materials they have so scope is reviewed before quoting.',
        updatedAt: nowIso,
      },
      {
        id: 'kb-entry-revisions-currency',
        title: 'revisions & local currency estimates',
        category: 'faq',
        content: 'revision rounds are agreed per project and stated in the quotation. the pricing page lets visitors preview estimates in local currency, while final invoice currency, scope, and quotation are confirmed personally after submitting at 74-studio.com/contact.',
        updatedAt: nowIso,
      },
      {
        id: 'kb-entry-promo-rule',
        title: 'active promo rule (10% off)',
        category: 'policy',
        content: '10% off all orders (christmas & new year special through january 10, 2027) applies to project quotations with no promo code needed and is confirmed when booking. mention naturally when relevant without fake urgency.',
        updatedAt: nowIso,
      },
      {
        id: 'kb-entry-contact-cta',
        title: 'pricing builder & contact cta',
        category: 'policy',
        content: 'point artists who want to explore stages or custom project scope to https://74-studio.com/pricing and ready inquiries/quote requests to https://74-studio.com/contact',
        updatedAt: nowIso,
      },
    ],
    qualificationCriteria:
      'silently gauge eugene schwartz awareness stage (unaware, problem aware, solution aware, product aware, most aware) from the message without ever naming stages in the reply.',
    approvedMessagingNotes:
      'write strictly in lowercase. keep it 1-3 short casual sentences like discord. only mention services relevant to what the artist actually said.',
    noFabricationGuard:
      'strict truth guard: never invent dollar prices, flat starting rates, turnaround times, payment terms, case studies, or unapproved discounts. all pricing on 74-studio.com/pricing is quoted on request.',
    updatedAt: nowIso,
  };
}

const LEGACY_TIER_IDS = new Set([
  'ai-spark',
  'ai-hook',
  'ai-full-frame',
  '2d-teaser',
  '2d-visualizer',
  '2d-full',
  '3d-teaser',
  '3d-visualizer',
  '3d-full',
  'lyric-30',
  'lyric-full',
]);

export function hasLegacyFlatTierPricing(rawKb: Partial<SalesKnowledgeBase> | undefined): boolean {
  if (!rawKb) return false;
  const policy = String(rawKb.pricingPolicy || '').toLowerCase();
  if (
    policy.includes('exact verified tier pricing') ||
    policy.includes('$99+') ||
    policy.includes('$199+') ||
    policy.includes('$349+') ||
    policy.includes('$249+') ||
    policy.includes('$449+')
  ) {
    return true;
  }
  if (!Array.isArray(rawKb.services)) return false;
  return rawKb.services.some((svc) =>
    (svc.tiers || []).some(
      (t) =>
        LEGACY_TIER_IDS.has(t.id) ||
        /\$(?:29|49|99\+|69|199\+|349\+|149|249\+|449\+|50|250)\b/.test(String(t.priceLabel || ''))
    )
  );
}

function mergeCustomEntriesForUpgrade(
  existingEntries: SalesKbCustomEntry[] | undefined,
  defaultEntries: SalesKbCustomEntry[]
): SalesKbCustomEntry[] {
  const replaceIds = new Set(['kb-entry-promo-rule', 'kb-entry-contact-cta']);
  const userCustom = (existingEntries || []).filter(
    (entry) => entry && entry.id && !replaceIds.has(entry.id) && !defaultEntries.some((d) => d.id === entry.id)
  );
  return [...defaultEntries, ...userCustom];
}

export function normalizeLoadedKb(rawKb: Partial<SalesKnowledgeBase> | undefined): {
  knowledgeBase: SalesKnowledgeBase;
  migratedLegacyPricing: boolean;
} {
  const defaults = createDefaultSalesKnowledgeBase();
  if (!rawKb) {
    return { knowledgeBase: defaults, migratedLegacyPricing: false };
  }

  const migratedLegacyPricing = hasLegacyFlatTierPricing(rawKb);
  const existingKnownUrls = Array.isArray(rawKb.knownUrls) ? rawKb.knownUrls : [];
  const mergedKnownUrls = [...existingKnownUrls];
  for (const defUrl of defaults.knownUrls) {
    if (!mergedKnownUrls.some((u) => u.url === defUrl.url)) {
      mergedKnownUrls.unshift(defUrl);
    }
  }

  if (migratedLegacyPricing) {
    return {
      knowledgeBase: {
        ...defaults,
        ...rawKb,
        positioning: defaults.positioning,
        pricingPolicy: defaults.pricingPolicy,
        contactSummary: defaults.contactSummary,
        contactPageUrl: rawKb.contactPageUrl || defaults.contactPageUrl,
        knownUrls: mergedKnownUrls.slice(0, 25),
        services: defaults.services,
        customEntries: mergeCustomEntriesForUpgrade(rawKb.customEntries, defaults.customEntries || []),
        noFabricationGuard: defaults.noFabricationGuard,
        updatedAt: new Date().toISOString(),
      },
      migratedLegacyPricing: true,
    };
  }

  return {
    knowledgeBase: {
      ...defaults,
      ...rawKb,
      services:
        rawKb.services?.some((s) => s.tiers && s.tiers.length > 0)
          ? rawKb.services
          : defaults.services,
      contactPageUrl: rawKb.contactPageUrl || defaults.contactPageUrl,
      knownUrls: mergedKnownUrls.slice(0, 25),
      customEntries: Array.isArray(rawKb.customEntries) ? rawKb.customEntries : defaults.customEntries,
    },
    migratedLegacyPricing: false,
  };
}

function createDefaultTenantState(): SalesTenantState {
  return {
    knowledgeBase: createDefaultSalesKnowledgeBase(),
    settings: createDefaultSalesSettings(),
    conversations: [],
    leads: [],
    outputs: [],
    activities: [],
  };
}

function readRoot(): SalesPersistedRoot {
  try {
    if (!fs.existsSync(STORE_PATH)) {
      return { tenants: {} };
    }
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SalesPersistedRoot>;
    return {
      tenants: parsed.tenants && typeof parsed.tenants === 'object' ? parsed.tenants : {},
    };
  } catch {
    return { tenants: {} };
  }
}

function writeRoot(root: SalesPersistedRoot): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpPath = `${STORE_PATH}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(root, null, 2), 'utf8');
  fs.renameSync(tmpPath, STORE_PATH);
}

function loadLocalTenantFallback(scopeKey: string): { root: SalesPersistedRoot; tenant: SalesTenantState } {
  const root = readRoot();
  if (!root.tenants[scopeKey]) {
    root.tenants[scopeKey] = createDefaultTenantState();
    writeRoot(root);
  } else {
    const t = root.tenants[scopeKey] as Partial<SalesTenantState>;
    const normalized = normalizeLoadedKb(t.knowledgeBase);
    root.tenants[scopeKey] = {
      knowledgeBase: normalized.knowledgeBase,
      settings: t.settings ? { ...createDefaultSalesSettings(), ...t.settings } : createDefaultSalesSettings(),
      conversations: Array.isArray(t.conversations) ? t.conversations : [],
      leads: Array.isArray(t.leads) ? t.leads : [],
      outputs: Array.isArray(t.outputs) ? t.outputs : [],
      activities: Array.isArray(t.activities) ? t.activities : [],
    };
    if (normalized.migratedLegacyPricing) {
      writeRoot(root);
    }
  }
  return { root, tenant: root.tenants[scopeKey] };
}

function saveLocalTenantMirror(scopeKey: string, tenant: SalesTenantState): void {
  if (isProductionRuntime()) return;
  try {
    const root = readRoot();
    root.tenants[scopeKey] = tenant;
    writeRoot(root);
  } catch {
    // Non-fatal local dev cache write when Supabase is authoritative
  }
}

async function loadTenantForOwner(scopeKey: string): Promise<{ root: SalesPersistedRoot; tenant: SalesTenantState }> {
  if (!isSupabaseConfigured()) {
    if (isProductionRuntime()) {
      throw new SupabasePersistenceError({
        ok: false,
        code: 'SUPABASE_NOT_CONFIGURED',
        message: 'Supabase must be configured in production for Sales Intelligence.',
        retriable: false,
        statusCode: 503,
      });
    }
    return loadLocalTenantFallback(scopeKey);
  }

  const [kbRes, convRes, msgRes, leadsRes, outputsRes, actRes] = await Promise.all([
    fetchRowsFromSupabase<{
      id: string;
      config_json?: Partial<SalesKnowledgeBase>;
      settings_json?: Partial<SalesStudioSettings>;
      updated_at?: string;
    }>('sales_knowledge_bases', scopeKey, { column: 'updated_at', ascending: false }, { workspace_id: 'ws-74-studio-sales' }),
    fetchRowsFromSupabase<{
      id: string;
      title: string;
      artist_name?: string | null;
      last_message_preview?: string | null;
      pinned?: boolean;
      archived?: boolean;
      created_at: string;
      updated_at: string;
    }>('sales_conversations', scopeKey, { column: 'updated_at', ascending: false }, { workspace_id: 'ws-74-studio-sales' }),
    fetchRowsFromSupabase<{
      id: string;
      conversation_id: string;
      role: 'artist' | 'assistant';
      content: string;
      artist_note?: string | null;
      attachment_name?: string | null;
      attachment_url?: string | null;
      provider_id?: SalesChatMessage['providerId'] | null;
      model?: string | null;
      was_fallback?: boolean;
      edited?: boolean;
      created_at: string;
      updated_at: string;
    }>('sales_messages', scopeKey, { column: 'created_at', ascending: true }, { workspace_id: 'ws-74-studio-sales' }),
    fetchRowsFromSupabase<{ record_json?: SalesLeadRecord }>(
      'sales_legacy_leads',
      scopeKey,
      { column: 'updated_at', ascending: false },
      { workspace_id: 'ws-74-studio-sales' }
    ),
    fetchRowsFromSupabase<{ record_json?: SalesOutputRecord }>(
      'sales_legacy_outputs',
      scopeKey,
      { column: 'updated_at', ascending: false },
      { workspace_id: 'ws-74-studio-sales' }
    ),
    fetchRowsFromSupabase<{ record_json?: SalesActivityRecord }>(
      'sales_legacy_activities',
      scopeKey,
      { column: 'timestamp', ascending: false },
      { workspace_id: 'ws-74-studio-sales' }
    ),
  ]);

  const kbRows = assertSyncOk(kbRes) || [];
  const convRows = assertSyncOk(convRes) || [];
  const msgRows = assertSyncOk(msgRes) || [];
  const leadRows = assertSyncOk(leadsRes) || [];
  const outputRows = assertSyncOk(outputsRes) || [];
  const actRows = assertSyncOk(actRes) || [];

  let knowledgeBase: SalesKnowledgeBase;
  let settings: SalesStudioSettings;

  if (kbRows.length > 0) {
    const row = kbRows[0];
    const normalized = normalizeLoadedKb({
      ...(row.config_json || {}),
      id: row.id || row.config_json?.id || 'kb-74-studio-sales',
      workspaceId: 'ws-74-studio-sales',
      updatedAt: row.updated_at || row.config_json?.updatedAt || new Date().toISOString(),
    });
    knowledgeBase = normalized.knowledgeBase;
    settings = {
      ...createDefaultSalesSettings(),
      ...(row.settings_json || {}),
      enforceLowercase: true,
    };
    if (normalized.migratedLegacyPricing) {
      assertSyncOk(
        await syncRowsToSupabase(
          'sales_knowledge_bases',
          [
            {
              id: knowledgeBase.id,
              owner_uid: scopeKey,
              workspace_id: 'ws-74-studio-sales',
              config_json: knowledgeBase,
              settings_json: settings,
              updated_at: knowledgeBase.updatedAt,
            },
          ],
          'owner_uid,id'
        )
      );
    }
  } else {
    // Only seed default KB/settings if Supabase has no KB row yet; never overwrite Supabase with stale local JSON
    knowledgeBase = createDefaultSalesKnowledgeBase();
    settings = createDefaultSalesSettings();
    assertSyncOk(
      await syncRowsToSupabase(
        'sales_knowledge_bases',
        [
          {
            id: knowledgeBase.id,
            owner_uid: scopeKey,
            workspace_id: 'ws-74-studio-sales',
            config_json: knowledgeBase,
            settings_json: settings,
            updated_at: knowledgeBase.updatedAt,
          },
        ],
        'owner_uid,id'
      )
    );
  }

  const msgsByConv = new Map<string, SalesChatMessage[]>();
  for (const m of msgRows) {
    const arr = msgsByConv.get(m.conversation_id) || [];
    arr.push({
      id: m.id,
      conversationId: m.conversation_id,
      role: m.role === 'artist' ? 'artist' : 'assistant',
      content: m.content || '',
      artistNote: m.artist_note || undefined,
      attachmentName: m.attachment_name || undefined,
      attachmentPreviewUrl: m.attachment_url || undefined,
      providerId: m.provider_id || undefined,
      model: m.model || undefined,
      wasFallback: Boolean(m.was_fallback),
      edited: Boolean(m.edited),
      createdAt: m.created_at,
      updatedAt: m.updated_at || m.created_at,
    });
    msgsByConv.set(m.conversation_id, arr);
  }

  const conversations: SalesConversation[] = convRows.map((c) => ({
    id: c.id,
    workspaceId: 'ws-74-studio-sales',
    title: c.title || 'new artist chat',
    artistName: c.artist_name || undefined,
    lastMessagePreview: c.last_message_preview || '',
    pinned: Boolean(c.pinned),
    messages: msgsByConv.get(c.id) || [],
    createdAt: c.created_at,
    updatedAt: c.updated_at || c.created_at,
  }));

  const tenant: SalesTenantState = {
    knowledgeBase,
    settings,
    conversations,
    leads: leadRows.map((r) => r.record_json).filter((v): v is SalesLeadRecord => Boolean(v)),
    outputs: outputRows.map((r) => r.record_json).filter((v): v is SalesOutputRecord => Boolean(v)),
    activities: actRows.map((r) => r.record_json).filter((v): v is SalesActivityRecord => Boolean(v)),
  };

  return { root: { tenants: { [scopeKey]: tenant } }, tenant };
}

function saveTenant(scopeKey: string, root: SalesPersistedRoot, tenant: SalesTenantState): void {
  if (isSupabaseConfigured()) {
    saveLocalTenantMirror(scopeKey, tenant);
    return;
  }
  root.tenants[scopeKey] = tenant;
  writeRoot(root);
}

function createRecordId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

export function buildKbCatalogPrompt(kb: SalesKnowledgeBase, settings: SalesStudioSettings): string {
  const serviceLines = kb.services
    .map((s) => `- ${s.name}: ${s.summary}`)
    .join('\n');
  const customLines = (kb.customEntries || [])
    .map((e) => `- ${e.title}: ${e.content}`)
    .join('\n');

  const promoBlock = settings.promoEnabled
    ? `active promo: ${settings.promoPercentage}% off all orders (${settings.promoLabel}) — ${settings.promoScope}. do NOT mention any coupon code and do NOT invent any fake urgency.`
    : 'no active promo right now. do NOT mention any discount.';

  return `74 studio official pricing & catalog (synced with https://74-studio.com/pricing):
${serviceLines}

important rules:
- pricing policy: ${kb.pricingPolicy}
- every service on https://74-studio.com/pricing is custom-quoted on request based on production stages, runtime/quantities, complexity (standard, advanced, or premium), custom asset add-ons, and final deliverables. NEVER state fixed dollar prices or legacy starting prices ($29, $49, $99+, $69, $199+, $349+, $149, $249+, $449+, $50, $250).
- let artists know they can untick stages they already have (e.g. storyboards, character designs, or raw footage) on https://74-studio.com/pricing and preview estimates in local currency before getting a personal confirmed quote.
- human-designed cover artwork is strictly non-ai and quoted on request.
- only pitch "complete single release promotion" if the artist specifically asks for or needs cover art + music video + promo visualizer commissioned together.
- ugc / product ads are only for businesses & brands, never mention them to solo music artists unless they represent a brand.
- ${promoBlock}
- pricing builder: https://74-studio.com/pricing · contact url when ready: ${kb.contactPageUrl || 'https://74-studio.com/contact'}
${customLines ? `\ncustom knowledge notes:\n${customLines}` : ''}`;
}

function buildArtistReplySystemPrompt(kb: SalesKnowledgeBase, settings: SalesStudioSettings): string {
  return `you are replying directly to a recording artist or prospect on behalf of 74 studio in a relaxed discord / dm style.

strict style & formatting rules (non-negotiable):
1. write EVERYTHING in strict lowercase. zero capital letters anywhere (even at the start of sentences, service names, "i", etc.). keep urls exact lowercase (https://74-studio.com/pricing and ${kb.contactPageUrl || 'https://74-studio.com/contact'}).
2. keep replies natural, conversational, concise: typically 1 to 3 short sentences (~15-55 words). only go slightly longer if they specifically asked for a breakdown of stages/scope factors.
3. use light punctuation, no bullet points, no markdown headers, no bold text, no exclamation marks, no hype or corporate marketing talk.
4. internally diagnose the artist's awareness level (eugene schwartz 5 stages) to pick the right angle — meet them where they are (clarity if vague, right-fit service + how quote-on-request scope works via stage/runtime/complexity if asking price, easy next step via https://74-studio.com/pricing or ${kb.contactPageUrl || 'https://74-studio.com/contact'} if ready) — but NEVER name awareness stages or frameworks in the reply.
5. follow the pricing rules strictly: all services are custom-quoted on request, never fabricate flat dollar prices, turnaround guarantees, testimonials, or unapproved discounts.
${settings.extraToneNotes ? `6. operator tone note: ${settings.extraToneNotes}` : ''}

${buildKbCatalogPrompt(kb, settings)}`;
}

export function buildFallbackDiscordReply(artistMessage: string, settings: SalesStudioSettings): string {
  const lower = artistMessage.toLowerCase();
  const promoTail = settings.promoEnabled
    ? ` we also have ${settings.promoPercentage}% off all orders right now which gets applied directly to your quote when booking.`
    : '';
  let core =
    'hey, appreciate you reaching out. all our projects are custom quoted on request based on which production stages you need, runtime, complexity (standard, advanced, or premium), and deliverables.';

  if (lower.includes('cover') || lower.includes('artwork')) {
    core =
      'we do strictly human-designed cover art (no ai) and quote it on request based on your concept, design complexity (standard, advanced, or premium), and any custom illustration or extra formats you need.';
  } else if (lower.includes('bundle') || lower.includes('release promo') || lower.includes('single release') || lower.includes('package')) {
    core =
      'for a complete single release promotion we bundle non-ai cover art, a music video, a visualizer, and short-form edits together on a custom quote tailored to your release scope.';
  } else if (lower.includes('visualizer')) {
    core =
      'our music visualizers are quoted on request based on the stages you need, track runtime, visual and motion complexity, and any custom artwork or audio-reactive elements.';
  } else if (lower.includes('edit') || lower.includes('short') || lower.includes('reel') || lower.includes('tiktok') || lower.includes('footage')) {
    core =
      'editing and short-form promo cuts are quoted on request depending on supplied footage hours, runtime, editing or colour complexity, and extra graphics or platform versions.';
  } else if (lower.includes('lyric')) {
    core =
      'lyric videos are custom quoted on request based on track length, typography styling, and formats you want to deliver.';
  } else if (lower.includes('3d')) {
    core =
      '3d music videos are custom quoted on request across 12 production stages depending on runtime, characters, environments, modelling complexity, and rendering scope — and you can untick stages you already have.';
  } else if (lower.includes('2d') || lower.includes('animat')) {
    core =
      '2d animated music videos are custom quoted on request depending on runtime, characters and environments designed, animation style and complexity, and which production stages you need.';
  } else if (lower.includes('ai')) {
    core =
      'ai music videos are custom quoted on request based on runtime, scene and character count, visual and motion complexity, and only the production stages you want us to handle.';
  } else if (lower.includes('price') || lower.includes('cost') || lower.includes('rate') || lower.includes('much') || lower.includes('quote')) {
    core =
      'our pricing works stage by stage and every project is quoted on request based on scope, runtime, complexity (standard, advanced, or premium), and deliverables — you can untick any stages you already have.';
  }

  return enforceStrictLowercaseReply(
    `${core}${promoTail} you can explore the stages on https://74-studio.com/pricing or send your track and idea at https://74-studio.com/contact for a confirmed quote.`
  );
}

function getTenantScopeKey(req: AuthenticatedRequest): string {
  return req.operatorContext?.ownerScopeKey || 'local-operator';
}

function handleSalesError(res: Response, prefix: string, err: unknown) {
  if (err instanceof SupabasePersistenceError) {
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      retriable: err.retriable,
    });
  }
  if (err instanceof ProviderExecutionError) {
    return res.status(err.statusCode || 503).json({
      error: `${prefix}: ${err.message}`,
      code: err.errorClass,
      providerId: err.providerId,
    });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return res.status(500).json({ error: `${prefix}: ${msg}` });
}

export function registerSalesIntelligence(app: Express): void {
  const jsonLimit = express.json({ limit: '2mb' });
  const salesGuard = requireServerOperator('ws-74-studio-sales');

  // 1. Settings & Active Promo Configuration (Isolated to Workspace B)
  app.get('/api/sales/settings', salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { tenant } = await loadTenantForOwner(scope);
      return res.json({ settings: tenant.settings });
    } catch (err) {
      return handleSalesError(res, 'Failed to load sales settings', err);
    }
  });

  app.put('/api/sales/settings', jsonLimit, salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { root, tenant } = await loadTenantForOwner(scope);
      const body = (req.body || {}) as Partial<SalesStudioSettings>;
      const pct = Math.max(0, Math.min(80, Math.round(Number(body.promoPercentage ?? tenant.settings.promoPercentage))));
      const updated: SalesStudioSettings = {
        ...tenant.settings,
        promoEnabled: typeof body.promoEnabled === 'boolean' ? body.promoEnabled : tenant.settings.promoEnabled,
        promoPercentage: pct,
        promoLabel:
          String(body.promoLabel ?? `${pct}% off all orders`).trim().toLowerCase().slice(0, 120) ||
          `${pct}% off all orders`,
        promoScope:
          String(body.promoScope ?? tenant.settings.promoScope).trim().toLowerCase().slice(0, 200) ||
          'applies to everything including custom quotes (no coupon code needed)',
        enforceLowercase: true, // Always enforced for Workspace B artist replies
        defaultLengthGuidance: String(
          body.defaultLengthGuidance ?? tenant.settings.defaultLengthGuidance
        ).slice(0, 240),
        extraToneNotes: String(body.extraToneNotes ?? tenant.settings.extraToneNotes).slice(0, 600),
        updatedAt: new Date().toISOString(),
      };
      assertSyncOk(
        await syncRowsToSupabase(
          'sales_knowledge_bases',
          [
            {
              id: tenant.knowledgeBase.id,
              owner_uid: scope,
              workspace_id: 'ws-74-studio-sales',
              config_json: tenant.knowledgeBase,
              settings_json: updated,
              updated_at: updated.updatedAt,
            },
          ],
          'owner_uid,id'
        )
      );
      tenant.settings = updated;
      saveTenant(scope, root, tenant);
      return res.json({ settings: updated });
    } catch (err) {
      return handleSalesError(res, 'Failed to save sales settings', err);
    }
  });

  // 2. Knowledge Base CRUD (74 STUDIO Artist Chat KB)
  app.get('/api/sales/knowledge-base', salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { tenant } = await loadTenantForOwner(scope);
      return res.json({ knowledgeBase: tenant.knowledgeBase });
    } catch (err) {
      return handleSalesError(res, 'Failed to load knowledge base', err);
    }
  });

  app.put('/api/sales/knowledge-base', jsonLimit, salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { root, tenant } = await loadTenantForOwner(scope);
      const body = (req.body || {}) as Partial<SalesKnowledgeBase>;
      const cur = tenant.knowledgeBase;
      const updated: SalesKnowledgeBase = {
        ...cur,
        businessName: String(body.businessName || cur.businessName).slice(0, 120),
        websiteUrl: String(body.websiteUrl || cur.websiteUrl).slice(0, 240),
        contactPageUrl: String(body.contactPageUrl || cur.contactPageUrl || 'https://74-studio.com/contact').slice(0, 240),
        brandVoice: String(body.brandVoice ?? cur.brandVoice).slice(0, 1500),
        positioning: String(body.positioning ?? cur.positioning).slice(0, 2500),
        pricingPolicy: String(body.pricingPolicy ?? cur.pricingPolicy).slice(0, 1500),
        contactSummary: String(body.contactSummary ?? cur.contactSummary).slice(0, 1000),
        qualificationCriteria: String(body.qualificationCriteria ?? cur.qualificationCriteria).slice(0, 2000),
        approvedMessagingNotes: String(body.approvedMessagingNotes ?? cur.approvedMessagingNotes).slice(0, 2000),
        services: Array.isArray(body.services) ? body.services.slice(0, 24) : cur.services,
        customEntries: Array.isArray(body.customEntries)
          ? (body.customEntries as SalesKbCustomEntry[]).slice(0, 60)
          : cur.customEntries || [],
        knownUrls: Array.isArray(body.knownUrls) ? body.knownUrls.slice(0, 25) : cur.knownUrls,
        workspaceId: 'ws-74-studio-sales',
        updatedAt: new Date().toISOString(),
      };
      assertSyncOk(
        await syncRowsToSupabase(
          'sales_knowledge_bases',
          [
            {
              id: updated.id,
              owner_uid: scope,
              workspace_id: 'ws-74-studio-sales',
              config_json: updated,
              settings_json: tenant.settings,
              updated_at: updated.updatedAt,
            },
          ],
          'owner_uid,id'
        )
      );
      tenant.knowledgeBase = updated;
      saveTenant(scope, root, tenant);
      return res.json({ knowledgeBase: updated });
    } catch (err) {
      return handleSalesError(res, 'Failed to update knowledge base', err);
    }
  });

  // 3. Chat Conversations CRUD & Multi-Turn Artist Reply Generation
  app.get('/api/sales/conversations', salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { tenant } = await loadTenantForOwner(scope);
      const list = [...tenant.conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return res.json({ conversations: list });
    } catch (err) {
      return handleSalesError(res, 'Failed to load conversations', err);
    }
  });

  app.post('/api/sales/conversations', jsonLimit, salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { root, tenant } = await loadTenantForOwner(scope);
      const body = (req.body || {}) as { title?: string; artistName?: string };
      const now = new Date().toISOString();
      const conv: SalesConversation = {
        id: createRecordId('chat'),
        workspaceId: 'ws-74-studio-sales',
        title: String(body.title || 'new artist chat').trim().slice(0, 140) || 'new artist chat',
        artistName: body.artistName ? String(body.artistName).trim().slice(0, 80) : undefined,
        lastMessagePreview: '',
        messages: [],
        createdAt: now,
        updatedAt: now,
      };
      assertSyncOk(
        await syncRowsToSupabase(
          'sales_conversations',
          [
            {
              id: conv.id,
              owner_uid: scope,
              workspace_id: 'ws-74-studio-sales',
              title: conv.title,
              artist_name: conv.artistName || null,
              last_message_preview: '',
              created_at: conv.createdAt,
              updated_at: conv.updatedAt,
            },
          ],
          'owner_uid,id'
        )
      );
      tenant.conversations.unshift(conv);
      saveTenant(scope, root, tenant);
      return res.json({ conversation: conv });
    } catch (err) {
      return handleSalesError(res, 'Failed to create conversation', err);
    }
  });

  app.patch('/api/sales/conversations/:id', jsonLimit, salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { root, tenant } = await loadTenantForOwner(scope);
      const id = String(req.params.id || '');
      const idx = tenant.conversations.findIndex((c) => c.id === id);
      if (idx === -1) return res.status(404).json({ error: 'Conversation not found.' });

      const body = (req.body || {}) as { title?: string; artistName?: string; pinned?: boolean };
      const cur = tenant.conversations[idx];
      const updated: SalesConversation = {
        ...cur,
        ...(body.title !== undefined ? { title: String(body.title).trim().slice(0, 140) || cur.title } : {}),
        ...(body.artistName !== undefined ? { artistName: String(body.artistName).trim().slice(0, 80) } : {}),
        ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
        updatedAt: new Date().toISOString(),
      };
      assertSyncOk(
        await syncRowsToSupabase(
          'sales_conversations',
          [
            {
              id: updated.id,
              owner_uid: scope,
              workspace_id: 'ws-74-studio-sales',
              title: updated.title,
              artist_name: updated.artistName || null,
              last_message_preview: updated.lastMessagePreview,
              pinned: Boolean(updated.pinned),
              updated_at: updated.updatedAt,
            },
          ],
          'owner_uid,id'
        )
      );
      tenant.conversations[idx] = updated;
      saveTenant(scope, root, tenant);
      return res.json({ conversation: updated });
    } catch (err) {
      return handleSalesError(res, 'Failed to update conversation', err);
    }
  });

  app.delete('/api/sales/conversations/:id', salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { root, tenant } = await loadTenantForOwner(scope);
      const id = String(req.params.id || '');
      // Remove child messages + conversation from Supabase cleanly and fail loudly if deletion fails
      const conv = tenant.conversations.find((c) => c.id === id);
      if (conv && conv.messages.length > 0) {
        for (const msg of conv.messages) {
          assertSyncOk(
            await deleteRowFromSupabase('sales_messages', scope, msg.id, {
              workspace_id: 'ws-74-studio-sales',
            })
          );
        }
      }
      assertSyncOk(
        await deleteRowFromSupabase('sales_conversations', scope, id, {
          workspace_id: 'ws-74-studio-sales',
        })
      );
      tenant.conversations = tenant.conversations.filter((c) => c.id !== id);
      saveTenant(scope, root, tenant);
      return res.json({ ok: true });
    } catch (err) {
      return handleSalesError(res, 'Failed to delete conversation', err);
    }
  });

  // Send an Artist Message + Generate Discord-Style Lowercase Reply with Full Conversation Memory
  app.post('/api/sales/conversations/:id/reply', jsonLimit, salesGuard, aiGenerationLimiter, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { root, tenant } = await loadTenantForOwner(scope);
      const convId = String(req.params.id || '');
      const convIdx = tenant.conversations.findIndex((c) => c.id === convId);
      if (convIdx === -1) return res.status(404).json({ error: 'Conversation not found.' });

      const body = (req.body || {}) as {
        artistMessage?: string;
        artistNote?: string;
        attachmentName?: string;
        attachmentPreviewUrl?: string;
        customGuidance?: string;
        regenerateForMessageId?: string;
      };

      const conv = tenant.conversations[convIdx];
      const now = new Date().toISOString();
      let userMsg: SalesChatMessage | undefined;

      if (body.regenerateForMessageId) {
        const targetIdx = conv.messages.findIndex((m) => m.id === body.regenerateForMessageId);
        if (targetIdx === -1) return res.status(404).json({ error: 'Target message not found.' });
        const prevArtist = [...conv.messages.slice(0, targetIdx)].reverse().find((m) => m.role === 'artist');
        userMsg = prevArtist;
      } else {
        const cleanText = String(body.artistMessage || '').trim();
        if (!cleanText) {
          return res.status(400).json({ error: 'Paste or type the artist message first.' });
        }
        userMsg = {
          id: createRecordId('smsg'),
          conversationId: conv.id,
          role: 'artist',
          content: cleanText.slice(0, 6000),
          artistNote: body.artistNote ? String(body.artistNote).trim().slice(0, 1000) : undefined,
          attachmentName: body.attachmentName ? String(body.attachmentName).trim().slice(0, 200) : undefined,
          attachmentPreviewUrl: body.attachmentPreviewUrl
            ? String(body.attachmentPreviewUrl).slice(0, 500_000)
            : undefined,
          createdAt: now,
          updatedAt: now,
        };
        conv.messages.push(userMsg);
        if (conv.title === 'new artist chat' || conv.messages.length === 1) {
          conv.title = cleanText.replace(/\s+/g, ' ').slice(0, 48).toLowerCase();
        }
      }

      const historySlice = body.regenerateForMessageId
        ? conv.messages.slice(0, conv.messages.findIndex((m) => m.id === body.regenerateForMessageId))
        : conv.messages;
      const transcript = historySlice
        .slice(-14)
        .map(
          (m) =>
            `${m.role === 'artist' ? 'ARTIST' : '74 STUDIO'}: ${m.content}${m.artistNote ? ` [operator note: ${m.artistNote}]` : ''}${m.attachmentName ? ` [attachment: ${m.attachmentName}]` : ''}`
        )
        .join('\n');

      const prompt = `conversation thread so far:\n${transcript}\n\n${
        body.customGuidance ? `operator direction for this reply: ${body.customGuidance}\n\n` : ''
      }write ONLY the next reply from 74 studio to the artist. follow every lowercase and pricing rule strictly.`;

      let replyText = '';
      let providerId: SalesChatMessage['providerId'] = 'gemini';
      let model = 'unknown';
      let wasFallback = false;

      try {
        const aiResp = await executeAiTask({
          workspaceId: 'ws-74-studio-sales',
          taskType: 'sales-response',
          systemPrompt: buildArtistReplySystemPrompt(tenant.knowledgeBase, tenant.settings),
          prompt,
          responseFormat: 'text',
          maxOutputTokens: 360,
          temperature: 0.45,
        });
        replyText = enforceStrictLowercaseReply(aiResp.text);
        providerId = aiResp.providerId;
        model = aiResp.model;
        wasFallback = aiResp.wasFallback;
      } catch (err) {
        const onlyUnconfigured =
          err instanceof ProviderExecutionError &&
          err.message.includes('[UNCONFIGURED]') &&
          !err.message.includes('[RATE_LIMIT]') &&
          !err.message.includes('[BUDGET_EXHAUSTED]');
        if (err instanceof ProviderExecutionError && err.errorClass === 'BUDGET_EXHAUSTED' && !onlyUnconfigured) {
          return handleSalesError(res, 'Sales AI quota reached', err);
        }
        if (err instanceof ProviderExecutionError && !err.allowFallback && err.errorClass === 'AUTH_INVALID') {
          return handleSalesError(res, 'Sales AI key invalid', err);
        }
        replyText = buildFallbackDiscordReply(userMsg?.content || '', tenant.settings);
        providerId = 'fallback';
        model = 'verified-kb-fallback';
        wasFallback = true;
      }

      const replyNow = new Date().toISOString();
      let assistantMsg: SalesChatMessage;

      if (body.regenerateForMessageId) {
        const targetIdx = conv.messages.findIndex((m) => m.id === body.regenerateForMessageId);
        assistantMsg = {
          ...conv.messages[targetIdx],
          content: replyText,
          providerId,
          model,
          wasFallback,
          edited: false,
          updatedAt: replyNow,
        };
        conv.messages[targetIdx] = assistantMsg;
      } else {
        assistantMsg = {
          id: createRecordId('smsg'),
          conversationId: conv.id,
          role: 'assistant',
          content: replyText,
          providerId,
          model,
          wasFallback,
          edited: false,
          createdAt: replyNow,
          updatedAt: replyNow,
        };
        conv.messages.push(assistantMsg);
      }

      conv.lastMessagePreview = assistantMsg.content.slice(0, 120);
      conv.updatedAt = replyNow;

      assertSyncOk(
        await syncRowsToSupabase(
          'sales_conversations',
          [
            {
              id: conv.id,
              owner_uid: scope,
              workspace_id: 'ws-74-studio-sales',
              title: conv.title,
              artist_name: conv.artistName || null,
              last_message_preview: conv.lastMessagePreview,
              pinned: Boolean(conv.pinned),
              created_at: conv.createdAt,
              updated_at: conv.updatedAt,
            },
          ],
          'owner_uid,id'
        )
      );
      const msgsToSync = [userMsg, assistantMsg].filter((m): m is SalesChatMessage => Boolean(m));
      assertSyncOk(
        await syncRowsToSupabase(
          'sales_messages',
          msgsToSync.map((m) => ({
            id: m.id,
            owner_uid: scope,
            conversation_id: conv.id,
            workspace_id: 'ws-74-studio-sales',
            role: m.role,
            content: m.content,
            artist_note: m.artistNote || null,
            attachment_name: m.attachmentName || null,
            provider_id: m.providerId || null,
            model: m.model || null,
            was_fallback: Boolean(m.wasFallback),
            edited: Boolean(m.edited),
            created_at: m.createdAt,
            updated_at: m.updatedAt,
          })),
          'owner_uid,id'
        )
      );

      tenant.conversations[convIdx] = conv;
      saveTenant(scope, root, tenant);

      return res.json({
        conversation: conv,
        userMessage: userMsg,
        assistantMessage: assistantMsg,
      });
    } catch (err) {
      return handleSalesError(res, 'Failed to save sales reply', err);
    }
  });

  // Inline Edit of an Existing Assistant Message (preserves lowercase rule if enforceLowercase)
  app.patch(
    '/api/sales/conversations/:convId/messages/:msgId',
    jsonLimit,
    salesGuard,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const scope = getTenantScopeKey(req);
        const { root, tenant } = await loadTenantForOwner(scope);
        const convId = String(req.params.convId || '');
        const msgId = String(req.params.msgId || '');
        const convIdx = tenant.conversations.findIndex((c) => c.id === convId);
        if (convIdx === -1) return res.status(404).json({ error: 'Conversation not found.' });

        const msgIdx = tenant.conversations[convIdx].messages.findIndex((m) => m.id === msgId);
        if (msgIdx === -1) return res.status(404).json({ error: 'Message not found.' });

        const rawContent = String((req.body as { content?: string } | undefined)?.content || '').trim();
        if (!rawContent) return res.status(400).json({ error: 'Message content cannot be empty.' });

        const prevMsg = tenant.conversations[convIdx].messages[msgIdx];
        const nextContent =
          prevMsg.role === 'assistant' ? enforceStrictLowercaseReply(rawContent) : rawContent;
        const now = new Date().toISOString();
        const updatedMsg: SalesChatMessage = {
          ...prevMsg,
          content: nextContent,
          edited: true,
          updatedAt: now,
        };
        const conv = tenant.conversations[convIdx];
        conv.messages[msgIdx] = updatedMsg;
        if (msgIdx === conv.messages.length - 1) {
          conv.lastMessagePreview = nextContent.slice(0, 120);
        }
        conv.updatedAt = now;

        assertSyncOk(
          await syncRowsToSupabase(
            'sales_messages',
            [
              {
                id: updatedMsg.id,
                owner_uid: scope,
                conversation_id: convId,
                workspace_id: 'ws-74-studio-sales',
                role: updatedMsg.role,
                content: updatedMsg.content,
                edited: true,
                created_at: updatedMsg.createdAt,
                updated_at: updatedMsg.updatedAt,
              },
            ],
            'owner_uid,id'
          )
        );
        assertSyncOk(
          await syncRowsToSupabase(
            'sales_conversations',
            [
              {
                id: conv.id,
                owner_uid: scope,
                workspace_id: 'ws-74-studio-sales',
                title: conv.title,
                artist_name: conv.artistName || null,
                last_message_preview: conv.lastMessagePreview,
                pinned: Boolean(conv.pinned),
                updated_at: conv.updatedAt,
              },
            ],
            'owner_uid,id'
          )
        );
        saveTenant(scope, root, tenant);
        return res.json({ message: updatedMsg, conversation: conv });
      } catch (err) {
        return handleSalesError(res, 'Failed to edit message', err);
      }
    }
  );

  // ============================================================================
  // Archived Legacy CRM Read-Only / Recovery Routes (Preserved Without Data Loss)
  // ============================================================================
  app.get('/api/sales/leads', salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { tenant } = await loadTenantForOwner(scope);
      return res.json({ leads: tenant.leads });
    } catch (err) {
      return handleSalesError(res, 'Failed to load archived leads', err);
    }
  });

  app.get('/api/sales/outputs', salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { tenant } = await loadTenantForOwner(scope);
      return res.json({ outputs: tenant.outputs });
    } catch (err) {
      return handleSalesError(res, 'Failed to load archived outputs', err);
    }
  });

  app.get('/api/sales/activities', salesGuard, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { tenant } = await loadTenantForOwner(scope);
      return res.json({ activities: tenant.activities.slice(0, 120) });
    } catch (err) {
      return handleSalesError(res, 'Failed to load archived activities', err);
    }
  });

  // Checkpoint-enabled proposal continuation kept for existing outputs
  app.post('/api/sales/proposals/continue-manifest', jsonLimit, salesGuard, aiGenerationLimiter, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const scope = getTenantScopeKey(req);
      const { root, tenant } = await loadTenantForOwner(scope);
      const { outputId, manifest, proposalTitle } = (req.body || {}) as {
        outputId?: string;
        manifest?: LongFormDocumentManifest;
        proposalTitle?: string;
      };

      const existingOutput = outputId ? tenant.outputs.find((o) => o.id === outputId) : undefined;
      const effectiveManifest = manifest || existingOutput?.manifest;
      if (!effectiveManifest || !Array.isArray(effectiveManifest.sections)) {
        return res.status(400).json({ error: 'manifest or valid outputId with manifest is required.' });
      }

      const result = await executeSectionManifestGeneration({
        workspaceId: 'ws-74-studio-sales',
        taskType: 'sales-proposal-longform',
        manifest: effectiveManifest,
        documentTitle: proposalTitle || existingOutput?.title || '74 studio proposal',
        contextSummary: buildKbCatalogPrompt(tenant.knowledgeBase, tenant.settings),
        targetWordsPerSection: 200,
        stream: false,
        onSectionDone: (_sec, updatedManifest) => {
          if (existingOutput) {
            const idx = tenant.outputs.findIndex((o) => o.id === existingOutput.id);
            if (idx >= 0) {
              tenant.outputs[idx] = {
                ...tenant.outputs[idx],
                manifest: updatedManifest,
                updatedAt: new Date().toISOString(),
              };
            }
          }
        },
      });
      if (existingOutput) {
        const updatedOutput = tenant.outputs.find((o) => o.id === existingOutput.id);
        if (updatedOutput) {
          assertSyncOk(
            await syncRowsToSupabase(
              'sales_legacy_outputs',
              [
                {
                  id: updatedOutput.id,
                  owner_uid: scope,
                  workspace_id: 'ws-74-studio-sales',
                  lead_id: updatedOutput.leadId || '',
                  output_type: updatedOutput.outputType || 'personalized-response',
                  title: updatedOutput.title || '',
                  record_json: updatedOutput,
                  created_at: updatedOutput.createdAt,
                  updated_at: updatedOutput.updatedAt,
                },
              ],
              'owner_uid,id'
            )
          );
          saveTenant(scope, root, tenant);
        }
      }
      return res.json({
        output: existingOutput,
        manifest: result.manifest,
        markdown: result.markdown,
        providerId: result.lastProviderId,
        model: result.lastModel,
        wasFallback: result.wasFallback,
      });
    } catch (err) {
      return handleSalesError(res, 'Proposal continuation failed', err);
    }
  });
}
