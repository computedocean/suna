/**
 * DrawerBotsSection — the project drawer's "Bots" section, only while the
 * project's `kortix_bot` flag is on. Flag off: it renders nothing and loads
 * nothing (every Bot hook takes a null project id).
 *
 * One plain row per Bot, in the API's order (My Kortix first): its pixel mark,
 * its name, and one quiet status at the end, the count of items that wait on
 * the viewer (`CountBadge`, waiting tone), else a green dot while one of its
 * sessions runs (`botRowStatus`). A tap opens the viewer's chat with the Bot
 * in the thread screen (`onOpenBot`, ProjectScreen). Under a Bot, each
 * session that answers one of its asks, outside its chat, is a nested row that
 * opens that session (`botSessionAsks`, the item's `href`). They live here
 * because the drawer's Needs you group cannot hold them: the session lists
 * leave out Bot chats, and a Bot's task sessions are their children. The
 * section has no header while it has no row. Its header collapses it, like
 * Pinned and Needs you; it starts collapsed, and the choice lives in
 * `useSessionTreeStore` for the app's lifetime.
 */

import React from 'react';
import { Pressable, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useBots, useFeatureFlag, useNeedsYou, usePrefetchBot } from '@kortix/sdk/react';
import type { Bot } from '@kortix/sdk';

import { Text } from '@/components/ui/text';
import { Icon } from '@/components/ui/icon';
import { CountBadge } from '@/components/kortix/count-badge';
import { AgentPixelMark } from '@/components/session/tool/shared/agent-pixel-mark';
import { SessionStatusMark } from '@/components/session/SessionStatusMark';
import { NESTED_SESSION_INDENT } from '@/components/session/DrawerSessionRows';
import { botMarkSlug, botRowStatus, botSessionAsks, drawerBots, type BotRowStatus } from '@/lib/bots/bot-rows';
import { cn } from '@/lib/utils/index';
import { haptics } from '@/lib/haptics';
import { CaretDownIcon, CaretRightIcon } from '@/lib/icons';
import { useSessionTreeStore } from '@/stores/session-tree-store';

/** Every drawer row sits in a 4pt column; rows pad 16pt (ProjectLeftDrawer `ROW_COLUMN`). */
const ROW_COLUMN = 'px-1';
/** The trailing lane of the drawer's rows (DrawerNavRows `TRAILING_SLOT_CLASS`). */
const TRAILING_SLOT = 'min-w-7 shrink-0 items-center';
const EMPTY_IDS: ReadonlySet<string> = new Set();
/** The drawer's section headers grow their target 4pt up and down (ProjectLeftDrawer). */
const SECTION_HEADER_HIT_SLOP = { top: 4, bottom: 4 } as const;

export interface DrawerBotsSectionProps {
  projectId: string;
  /** The Bot whose chat is on screen: its row is highlighted. */
  activeBotId?: string | null;
  /** The project session on screen: its ask row is highlighted. */
  activeSessionId?: string | null;
  /** Sessions the drawer already lists under "Needs you": not repeated here. */
  hideSessionIds?: ReadonlySet<string>;
  onOpenBot: (bot: Bot) => void;
  onOpenSession: (sessionId: string) => void;
}

export const DrawerBotsSection = React.memo(function DrawerBotsSection({
  projectId,
  activeBotId = null,
  activeSessionId = null,
  hideSessionIds = EMPTY_IDS,
  onOpenBot,
  onOpenSession,
}: DrawerBotsSectionProps) {
  const { t } = useTranslation();
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const botsProject = flag.enabled ? projectId : null;
  const bots = useBots(botsProject);
  const feed = useNeedsYou(botsProject);
  const prefetchBot = usePrefetchBot(botsProject);
  const rows = drawerBots(bots.data);
  const openKey = `${projectId}:section:bots`;
  const open = useSessionTreeStore((state) => state.choices[openKey]) ?? false;
  const setChoice = useSessionTreeStore((state) => state.setChoice);
  const toggle = React.useCallback(() => {
    haptics.selection();
    setChoice(openKey, !open);
  }, [setChoice, openKey, open]);
  if (!flag.enabled || rows.length === 0) return null;
  const byBot = feed.data?.by_bot;

  return (
    <View className={ROW_COLUMN}>
      <Pressable
        onPress={toggle}
        accessibilityRole="button"
        accessibilityLabel={`${t('bots.section')}, ${open ? 'collapse' : 'expand'}`}
        accessibilityState={{ expanded: open }}
        hitSlop={SECTION_HEADER_HIT_SLOP}
        className="flex-row items-center gap-1 pb-1 pt-3">
        <Text variant="muted" className="pl-4">
          {t('bots.section')}
        </Text>
        <Icon as={open ? CaretDownIcon : CaretRightIcon} size={12} className="text-muted-foreground" />
      </Pressable>
      {(open ? rows : []).map((bot) => (
        <React.Fragment key={bot.bot_id}>
          <BotRow
            bot={bot}
            status={botRowStatus(bot, byBot)}
            active={bot.bot_id === activeBotId}
            onPressIn={() => prefetchBot(bot.bot_id)}
            onPress={() => onOpenBot(bot)}
          />
          {botSessionAsks(feed.data?.items, bot.bot_id, hideSessionIds).map((ask) => (
            <Pressable
              key={ask.sessionId}
              onPress={() => onOpenSession(ask.sessionId)}
              accessibilityRole="button"
              accessibilityLabel={t('bots.askLabel', { title: ask.title })}
              accessibilityState={{ selected: ask.sessionId === activeSessionId }}
              style={{ marginLeft: NESTED_SESSION_INDENT }}
              className={cn(
                'flex-row items-center gap-3 rounded-xl px-4 py-2 active:bg-foreground/5',
                ask.sessionId === activeSessionId && 'bg-accent'
              )}>
              <SessionStatusMark status="needs-you" waitingOn="answer" />
              <Text className="flex-1" numberOfLines={1}>
                {ask.title}
              </Text>
            </Pressable>
          ))}
        </React.Fragment>
      ))}
    </View>
  );
});

function BotRow({
  bot,
  status,
  active,
  onPress,
  onPressIn,
}: {
  bot: Bot;
  status: BotRowStatus;
  active: boolean;
  onPress: () => void;
  onPressIn: () => void;
}) {
  const { t } = useTranslation();
  const label =
    status?.kind === 'needs-you'
      ? t('bots.needsYouLabel', { name: bot.name, count: status.count })
      : status?.kind === 'working'
        ? t('bots.workingLabel', { name: bot.name })
        : bot.name;
  return (
    <Pressable
      onPress={onPress}
      onPressIn={onPressIn}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      className={cn('flex-row items-center gap-3 rounded-xl px-4 py-2 active:bg-foreground/5', active && 'bg-accent')}>
      <View className="w-5 shrink-0 items-center" pointerEvents="none">
        <AgentPixelMark slug={botMarkSlug(bot)} />
      </View>
      <Text className="flex-1" numberOfLines={1}>
        {bot.name}
      </Text>
      {status ? (
        <View className={TRAILING_SLOT} pointerEvents="none">
          {status.kind === 'needs-you' ? (
            <CountBadge count={status.count} tone="waiting" />
          ) : (
            <View className="h-1.5 w-1.5 rounded-full bg-kortix-green" />
          )}
        </View>
      ) : null}
    </Pressable>
  );
}
