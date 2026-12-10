import type { FacetWeights } from './bench-types.ts';
import { isFiniteNumber, isRecord } from './bench-util.ts';
import type { RouterPolicy, Tier } from './types.ts';

/**
 * How much each benchmark facet counts in a tier (coding / agentic / general). Frontier and balanced lead
 * on agentic completion plus general intelligence (0.70 above coding alone): the smartest model that
 * finishes the task in fewer turns is the best price per completed task, and class economics already
 * decided what the tier may spend. Smart, between frontier and balanced, keeps balanced's weights:
 * strong-frontier classes, but a balanced tail rather than a second apex tier. Small is speed and
 * price with the benchmark only breaking ties; `free` keeps balanced's weights and its own value
 * preference (docs/design.md §10.1). Judgment, not measurement: policy.yml overrides them.
 */
export const DEFAULT_WEIGHTS: Record<Tier, FacetWeights> = {
  frontier: { coding: 0.30, agentic: 0.45, general: 0.25 },
  smart: { coding: 0.30, agentic: 0.40, general: 0.30 },
  balanced: { coding: 0.30, agentic: 0.40, general: 0.30 },
  small: { coding: 0.40, agentic: 0.20, general: 0.40 },
  free: { coding: 0.30, agentic: 0.40, general: 0.30 },
};

export const DEFAULT_POLICY: RouterPolicy = {
  tiers: {
    frontier: { classes: ['fable-sub', 'astra-sub', 'opus-sub', 'opus-ish-sub', 'strong-flash-sub', 'strong-chinese', 'mistral-strong', 'best-free'] },
    smart: { classes: ['opus-ish-sub', 'strong-flash-sub', 'sonnet-sub', 'luna-sub', 'strong-chinese', 'mistral-strong', 'best-available', 'healthy-free'] },
    balanced: { classes: ['sonnet-sub', 'luna-sub', 'chinese-flash-payg', 'free-chinese-flash', 'best-available', 'healthy-free'] },
    small: { classes: ['cheap-sub', 'cheap-flash', 'healthy-free-fast'] },
    // Free-only by contract: the selector promises no spend, so no paid rung here.
    free: { classes: ['best-free', 'free-chinese-flash', 'healthy-free-fast', 'healthy-free'] },
  },
  weights: DEFAULT_WEIGHTS,
};

export interface RouteEconomics {
  free: boolean;
  subscriptionLike: boolean;
}

/**
 * Free is decided by the selector, not by price (I6): a trailing `:free`, a `-free`
 * suffix (`opencode-go/muse-ember-1.1-free`), a `/free` segment, or an `auto-free`
 * alias. The match is segment-bounded — `free` must stand alone between segment
 * separators or at the end — so `vendor/freestyle-model` and `vendor/auto-freestyle`
 * are never free. Single source for `classifyModelId` and `buildRoutes` so the two
 * cannot drift.
 */
export function isFreeSelector(selector: string): boolean {
  const s = selector.toLowerCase();
  return /(?:^|[/_:-])free(?=$|\/)/.test(s);
}

export function classifyModelId(selector: string): string[] {
  const s = selector.toLowerCase().replace(/^~/, '');
  const out = new Set<string>();

  if (s.includes('fable')) out.add('fable');
  if (s.includes('astra')) out.add('astra');
  if (s.includes('opus')) out.add('opus');
  if (s.includes('mythos')) out.add('opus-ish');
  // `sol` / `terra` (OpenAI code names) are word-bounded: the catalog really contains
  // `upstage/solar-pro-*` and `alfredpros/codellama-7b-instruct-solidity`, which a bare
  // `includes('sol')` would drag into a frontier rung.
  if (/(?:^|[-_/])(?:sol|terra)(?![a-z0-9])/.test(s)) out.add('opus-ish');
  // Gemini pro-class text models are frontier peers of opus/astra by AA intelligence:
  // the existing `opus-ish` tag puts a subscription route at `opus-ish-sub` (frontier/smart).
  // Owner boundary (2026-12-10): pro-class only. Flash variants stay in the flash classes;
  // image, nano-banana, embedding, tts and live variants are not text-agent models and
  // never carry `opus-ish`, and a non-pro gemini (e.g. `gemini-4-argon`) does not either.
  if (
    s.includes('gemini') &&
    !s.includes('flash') &&
    /(?:^|[-_/:])pro(?=$|[-_/:])/.test(s) &&
    !/(image|nano-banana|embedding|tts|live)/.test(s)
  ) {
    out.add('opus-ish');
  }
  if (s.includes('sonnet')) out.add('sonnet');
  if (s.includes('haiku') || s.includes('spark')) out.add('cheap');
  if (s.includes('luna')) {
    out.add('luna');
    out.add('cheap');
  }

  const chinese = ['deepseek', 'glm', 'qwen', 'kimi', 'minimax'].some((name) => s.includes(name));
  if (chinese) out.add('chinese');

  if (s.includes('flash')) {
    out.add('flash');
    if (chinese) out.add('chinese-flash');
  }

  if (
    s.includes('deepseek-v4-pro') ||
    s.includes('deepseek/deepseek-v4-pro') ||
    /glm[-_/]?5(?:\.\d)?(?!.*flash)/.test(s) ||
    s.includes('qwen3-max') ||
    s.includes('qwen-max')
  ) {
    out.add('strong-chinese');
  }
  // Mistral strong class: mistral-large/medium, devstral and magistral only. Small, ministral
  // and flash variants stay out — `devstral-small` exists in the catalog, so a bare `devstral`
  // token needs the small guard. Like `strong-chinese` this is not a *-sub class, so a PAYG
  // seller reaches the frontier/smart rung; free routes lose it in decorateClasses.
  if (
    !s.includes('flash') &&
    !s.includes('small') &&
    !s.includes('ministral') &&
    (s.includes('mistral-large') ||
      s.includes('mistral-medium') ||
      s.includes('devstral') ||
      s.includes('magistral'))
  ) {
    out.add('mistral-strong');
  }

  if (isFreeSelector(s)) out.add('free');
  return [...out];
}

export function decorateClasses(base: string[], economics: RouteEconomics): string[] {
  const tags = new Set(base);

  if (economics.free) {
    // Strong free models belong in the explicit free tail, not the paid/subscription strong-model class.
    tags.delete('strong-chinese');
    tags.delete('mistral-strong');
    tags.add('best-free');
    tags.add('healthy-free');
    tags.add('healthy-free-fast');
    if (tags.has('chinese-flash')) tags.add('free-chinese-flash');
    return [...tags];
  }

  tags.add('best-available');

  if (economics.subscriptionLike) {
    if (tags.has('fable')) tags.add('fable-sub');
    if (tags.has('astra')) tags.add('astra-sub');
    if (tags.has('opus')) tags.add('opus-sub');
    if (tags.has('opus-ish')) tags.add('opus-ish-sub');
    if (tags.has('sonnet')) tags.add('sonnet-sub');
    if (tags.has('luna')) tags.add('luna-sub');
    if (tags.has('flash')) {
      tags.add('strong-flash-sub');
      tags.add('cheap-sub');
    }
    if (tags.has('cheap')) tags.add('cheap-sub');
  } else {
    if (tags.has('chinese-flash')) tags.add('chinese-flash-payg');
    if (tags.has('flash')) tags.add('cheap-flash');
  }

  if (tags.has('strong-chinese')) tags.add('strong-chinese');
  return [...tags];
}

/** Three finite, non-negative weights that sum to something; anything else is not a weight set. */
function weightsOf(value: unknown): FacetWeights | undefined {
  if (!isRecord(value)) return undefined;
  const { coding, agentic, general } = value;
  if (!isFiniteNumber(coding) || !isFiniteNumber(agentic) || !isFiniteNumber(general)) return undefined;
  if (coding < 0 || agentic < 0 || general < 0 || coding + agentic + general <= 0) return undefined;
  return { coding, agentic, general };
}

export function normalizePolicy(raw: unknown): RouterPolicy {
  const tiers = isRecord(raw) && isRecord(raw.tiers) ? raw.tiers : {};
  const weights = isRecord(raw) && isRecord(raw.weights) ? raw.weights : {};
  const classesOf = (tier: Tier): string[] => {
    const entry = tiers[tier];
    return isRecord(entry) && Array.isArray(entry.classes) ? entry.classes.map(String) : [...DEFAULT_POLICY.tiers[tier].classes];
  };
  const weightsFor = (tier: Tier): FacetWeights => weightsOf(weights[tier]) ?? { ...DEFAULT_WEIGHTS[tier] };
  return {
    tiers: {
      frontier: { classes: classesOf('frontier') },
      smart: { classes: classesOf('smart') },
      balanced: { classes: classesOf('balanced') },
      small: { classes: classesOf('small') },
      free: { classes: classesOf('free') },
    },
    weights: { frontier: weightsFor('frontier'), smart: weightsFor('smart'), balanced: weightsFor('balanced'), small: weightsFor('small'), free: weightsFor('free') },
  };
}
