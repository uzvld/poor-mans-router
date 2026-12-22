import { modelEligibilityKey } from './model-identity.ts';
import { selectForTier, type RoutePreference, type SelectionResult } from './ranking.ts';
import type { NormalizedRoute } from './types.ts';

export interface FailoverRanking {
  candidates: NormalizedRoute[];
  selection?: SelectionResult;
}

export function failoverRouteIdentity(provider: string, modelId: string): string {
  return modelEligibilityKey(provider, modelId);
}

function identityForRoute(route: NormalizedRoute): string {
  return failoverRouteIdentity(route.provider, route.modelId);
}

function identityForSelector(selector: string): string {
  const separator = selector.indexOf('/');
  if (separator < 0) return selector;
  return failoverRouteIdentity(selector.slice(0, separator), selector.slice(separator + 1));
}

export function rankFailoverRoutes(
  routes: NormalizedRoute[],
  classOrder: string[],
  options: { allowDraining?: boolean; preference?: RoutePreference },
  failedSelector: string,
): FailoverRanking {
  const failedIdentity = identityForSelector(failedSelector);
  const seen = new Set([failedIdentity]);
  const remaining = routes.filter((route) => route.key !== failedSelector && identityForRoute(route) !== failedIdentity);
  const candidates: NormalizedRoute[] = [];
  let selection: SelectionResult | undefined;

  while (remaining.length > 0) {
    const next = selectForTier(remaining, classOrder, options);
    if (!next) break;
    selection ??= next;
    const identity = identityForRoute(next.route);
    if (!seen.has(identity)) candidates.push(next.route);
    seen.add(identity);
    for (let index = remaining.length - 1; index >= 0; index--) {
      if (identityForRoute(remaining[index]) === identity) remaining.splice(index, 1);
    }
  }

  return { candidates, selection };
}
