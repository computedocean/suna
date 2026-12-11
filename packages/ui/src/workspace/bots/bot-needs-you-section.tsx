'use client';

import type { NeedsYouItem } from '@kortix/sdk';

import { uiRoutes } from '../../lib/routes';
import { needsYouPath } from './bot-nav-model';

/**
 * A link row of the Bots column and the Bot cards: the sidebar row's shape
 * (8px radius, `px-2`, the hover fill) without the sidebar context, so the
 * All bots page can draw the same rows.
 */
export const BOT_NAV_ROW =
  'hover:bg-hover focus-visible:ring-ring flex w-full min-w-0 items-center gap-2 rounded-lg px-2 text-sm outline-none focus-visible:ring-2 [&_svg]:size-4 [&_svg]:shrink-0';

/** The list around those rows. */
export const BOT_NAV_LIST = 'flex w-full min-w-0 flex-col gap-px';

/** The web path of an item, or null when its `href` is not an app path. */
export function needsYouHref(projectId: string, item: Pick<NeedsYouItem, 'href'>): string | null {
  return needsYouPath(uiRoutes().project(projectId), item.href);
}
