import { canonicalModelSlug } from './openrouter-intel.ts';

const VERSION_SEPARATOR = /(?<=\d)[.-](?=\d)/g;

export function modelEligibilityKey(provider: string, modelId: string): string {
  let id = modelId.toLowerCase().replace(/^~/, '').replace(/:(?:off|auto|low|medium|high|max|xhigh)$/i, '');
  let variant = '';
  const economic = id.match(/:(?:free|discounted|batch|extended)$/i);
  if (economic) {
    variant = economic[0].toLowerCase();
    id = id.slice(0, -economic[0].length);
  } else if (/-free$/i.test(id)) {
    variant = ':free';
    id = id.replace(/-free$/i, '');
  }
  const canonical = canonicalModelSlug(provider, id).replace(/-\d{8}$/, '');
  return `${provider.toLowerCase()}:${canonical.replace(VERSION_SEPARATOR, '-')}${variant}`;
}
