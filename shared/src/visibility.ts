import type { VisibilityMode } from './types.js';

export type ViewerContext =
  | { kind: 'gm'; userId?: string }
  | { kind: 'player'; userId: string }
  | { kind: 'display'; campaignId?: string };

export interface VisibleItemLike {
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  ownerUserId?: string | null;
}

export interface CustomVisibilityRuleLike {
  canView: boolean;
}

/**
 * Pure visibility predicate used by both the server-side projection layer and
 * client-side defensive checks.
 *
 * - GM viewers see everything.
 * - Display viewers see only items explicitly published to the table display.
 * - Players see their own items, items shared with all players, and custom
 *   items for which they hold a `canView` rule.
 */
export function canViewerSeeItem(
  viewer: ViewerContext,
  item: VisibleItemLike,
  customRule?: CustomVisibilityRuleLike,
): boolean {
  if (viewer.kind === 'gm') {
    return true;
  }

  if (viewer.kind === 'display') {
    return item.visibleOnDisplay === true;
  }

  if (
    item.ownerUserId !== null &&
    item.ownerUserId !== undefined &&
    item.ownerUserId === viewer.userId
  ) {
    return true;
  }

  switch (item.visibilityMode) {
    case 'all_players':
      return true;
    case 'gm_only':
      return false;
    case 'custom':
      return customRule?.canView === true;
    default:
      return false;
  }
}
