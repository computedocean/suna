/**
 * Settings list — the one layout for every settings-style screen: the
 * (settings) stack, the Account page, an account's own page, Billing.
 *
 *   <SettingsHeader title="Account" right={<PlatformButton … />} />
 *   <SettingsPage>
 *     <SettingsGroup title="Preferences">
 *       <SettingsRow icon={User} label="General" onPress={…} />
 *       <AppearanceRow />
 *     </SettingsGroup>
 *   </SettingsPage>
 *
 * A group is a sentence-case title above one borderless card (24pt
 * continuous corners). A row is leading (icon, flag, avatar) · label ·
 * trailing (chevron, external arrow, value, check mark, or an inline
 * control). A pick-one setting is a `SettingsSelectRow`: its trailing value
 * opens the platform's own dropdown. Rows in one card are split by a
 * hairline that starts at the label's text edge; the group tells each row
 * whether it draws one, so callers never place dividers.
 * Rules and exact values: apps/mobile/design.md.
 */

import * as React from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type ScrollViewProps,
  type ViewStyle,
} from 'react-native';
import { GUTTER_CLASS, type Gutter } from '@/lib/ui/gutter';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRightIcon as ArrowUpRight,
  CheckIcon as Check,
  CaretRightIcon as ChevronRight,
  CaretUpDownIcon as CaretUpDown,
  MonitorIcon as Monitor,
  MoonIcon as Moon,
  PaletteIcon as Palette,
  SunIcon as Sun,
  type AppIcon,
} from '@/lib/icons';

import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { MenuButton } from '@/components/kortix/menu-button';
import { HEADER_BUTTON_PT } from '@/components/kortix/header-button';
import { BackButton, CloseButton } from '@/components/kortix/back-button';
import {
  NATIVE_SELECT_AVAILABLE,
  NativeSelect,
  VALUE_TRIGGER_HEIGHT,
  type NativeSelectOption,
} from '@/components/kortix/native-select';
import { haptics } from '@/lib/haptics';
import { cn } from '@/lib/utils/index';
import { SHEET_ROW_SURFACE, SurfaceContext, rowSurface } from '@/components/kortix/surface-context';
import { useThemeStore, type ThemePreference } from '@/stores/theme-store';

/**
 * Screen header: Go back (native SwiftUI button on iOS, secondary pill on
 * Android), the title, and an optional trailing action. A project page passes
 * `onOpenMenu`: the hamburger that opens the project drawer replaces Go back.
 * A page sheet's root page passes `onClose`: the × circle at the left, the
 * title centred (17pt semibold), and the same 44pt box on the right so the
 * title stays centred.
 */
export function SettingsHeader({
  title,
  onOpenMenu,
  onClose,
  right,
}: {
  title: string;
  /**
   * Show the hamburger (the same secondary icon button as `PageHeader`) in
   * place of Go back. It opens the project drawer.
   */
  onOpenMenu?: () => void;
  /** Show the × close circle in place of Go back, and centre the title (a page sheet). */
  onClose?: () => void;
  /** Trailing action, e.g. a `PlatformButton` "New". */
  right?: React.ReactNode;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const topPadding = Math.max(insets.top, 10) + 6;

  const handleBack = () => {
    haptics.tap();
    // The screen can be first in history (deep link / cold start): go home.
    if (router.canGoBack()) router.back();
    else router.replace('/'); // the last project (app/index.tsx), never the list
  };

  if (onClose) {
    return (
      <View
        className="flex-row items-center gap-3 bg-background px-4 pb-3"
        style={{ paddingTop: topPadding, minHeight: 56, zIndex: 1 }}>
        <View style={{ width: HEADER_BUTTON_PT }}>
          <CloseButton onPress={onClose} />
        </View>
        <Text
          accessibilityRole="header"
          className="flex-1 text-center text-[17px] leading-[22px] font-roobert-semibold text-foreground"
          numberOfLines={1}>
          {title}
        </Text>
        <View className="items-end" style={{ width: HEADER_BUTTON_PT }}>
          {right ?? null}
        </View>
      </View>
    );
  }

  return (
    <View
      className={cn('flex-row items-center gap-3 pb-3 px-4 bg-background')}
      // Above the page below: a pressed glass button grows past the row (the
      // system press response), and the list would draw over it.
      style={{ paddingTop: topPadding, minHeight: 56, zIndex: 1 }}>
      {onOpenMenu ? <MenuButton onPress={onOpenMenu} /> : (
        <BackButton onPress={handleBack} />
      )}
      <Text
        className="flex-1 text-xl leading-6 font-roobert-medium text-foreground tracking-tight"
        numberOfLines={1}>
        {title}
      </Text>
      {right ?? null}
    </View>
  );
}

/** Scrollable screen body: 16pt side margins (`gutter="project"`, the default — every settings-style screen matches the project's Account page; Jay, 2026-09-22), 24pt between groups. */
export function SettingsPage({
  children,
  header,
  hero,
  paddingBottom,
  contentInsetAdjustmentBehavior,
  refreshControl,
  gutter = 'project',
}: {
  children: React.ReactNode;
  /** Side padding: `page` 20pt (`px-5`), `project` 12pt (`px-3`) on project pages. */
  gutter?: Gutter;
  /** Content above the first group (e.g. the profile avatar). */
  header?: React.ReactNode;
  /**
   * Full-bleed block that scrolls with the page, above the body (the Billing
   * balance). The body then sits on a `rounded-t-3xl` sheet that overlaps the
   * hero's bottom 24pt, so the hero needs at least that much bottom padding.
   */
  hero?: React.ReactNode;
  /** Defaults to the safe-area inset + 28pt. The Projects page passes its own. */
  paddingBottom?: number;
  contentInsetAdjustmentBehavior?: ScrollViewProps['contentInsetAdjustmentBehavior'];
  /** Pull-to-refresh for list screens (Members, Sessions, …). */
  refreshControl?: ScrollViewProps['refreshControl'];
}) {
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      className="flex-1 bg-background"
      showsVerticalScrollIndicator={false}
      refreshControl={refreshControl}
      contentInsetAdjustmentBehavior={contentInsetAdjustmentBehavior}
      contentContainerStyle={{
        flexGrow: hero ? 1 : undefined,
        paddingBottom: paddingBottom ?? insets.bottom + 28,
      }}>
      {hero}
      <View
        className={cn(
          'pb-2 pt-1',
          GUTTER_CLASS[gutter],
          hero && '-mt-6 flex-1 rounded-t-3xl bg-background pt-6'
        )}
        style={{ gap: GROUP_GAP }}>
        {header}
        {children}
      </View>
    </ScrollView>
  );
}

/** Space between two groups on a page. */
const GROUP_GAP = 24;
/** The card's corner radius (continuous curve on iOS). */
const CARD_RADIUS = 24;
/** Row insets inside the card: the leading edge, the trailing edge (the separator ends here too). */
const ROW_PAD_START = 22;
const ROW_PAD_END = 20;
/** Leading slot width and the gap after it: an icon row's label starts 61pt into the card. */
const LEADING_SLOT = 20;
const LEADING_GAP = 19;
const ROW_MIN_HEIGHT = 53;
/** A `dense` row (the transcript) keeps the tighter 16pt insets and 12pt leading gap. */
const DENSE_PAD = 16;
const DENSE_LEADING_GAP = 12;

/**
 * The row draws a hairline above itself (a row after the first in its card).
 * `SettingsGroup` and `SettingsGroupItem` set it; a `SettingsRow` reads it and
 * starts the line at its own label edge.
 */
const RowSeparatorContext = React.createContext(false);

/**
 * Components that render a `SettingsRow` (and so draw their own separator at
 * the label edge) carry a static `ownsRowSeparator = true`: `SettingsRow`,
 * `SettingsSelectRow`, `AppearanceRow`, and any wrapper that opts in. Any
 * other child gets a separator from the group, inset to the row padding.
 *
 * A static, not `type === SettingsRow`: a Fast Refresh update of this module
 * gives it a new `SettingsRow` while a screen that imported the old exports
 * keeps creating elements of the old function. An identity check then failed
 * for every row, and every hairline fell back to the group's 22pt line,
 * under the icon instead of at the label. Both functions carry the static.
 */
function ownsSeparator(type: unknown): boolean {
  return typeof type === 'function' && (type as { ownsRowSeparator?: boolean }).ownsRowSeparator === true;
}

/** A hairline in the border colour, from `left` to the card's trailing padding. */
function RowSeparator({ left, right = ROW_PAD_END }: { left: number; right?: number }) {
  return (
    <View
      pointerEvents="none"
      className="bg-border"
      style={{ position: 'absolute', top: 0, left, right, height: StyleSheet.hairlineWidth }}
    />
  );
}

function cardStyle(parentClassName?: string): ViewStyle | undefined {
  // A caller's own `rounded-*` (a transcript card) keeps its radius.
  if (parentClassName && /\brounded/.test(parentClassName)) return undefined;
  return { borderRadius: CARD_RADIUS, borderCurve: 'continuous' };
}

/**
 * Sentence-case title above one card of rows; renders nothing when empty.
 *
 * The card is the surface colour for where it sits (`bg-card` on a page, the
 * sheet's row fill in a sheet), no border, no shadow, 24pt continuous
 * corners. Rows after the first get a hairline that starts at their label's
 * text edge and ends at the card's trailing padding; the last row has none.
 * `overflow-hidden` clips a pressed row's fill to the corners.
 */
export function SettingsGroup({
  title,
  className,
  children,
  parentClassName,
}: {
  title?: string;
  /**
   * Card surface override. Rarely needed: inside `KortixBottomSheetModal` the
   * card takes `SHEET_ROW_SURFACE` on its own (`GLASS_ROW_SURFACE` on the iOS 26 glass sheet), elsewhere `bg-card`.
   */
  className?: string;
  children: React.ReactNode;
  parentClassName?: string;
}) {
  // toArray drops null / false, so conditional rows (`{cond && <SettingsRow/>}`) just work.
  const rows = React.Children.toArray(children).filter(React.isValidElement);
  const surface = React.useContext(SurfaceContext);
  if (rows.length === 0) return null;

  return (
    <View>
      {title ? (
        <Text variant="muted" className="mb-2 px-4">
          {title}
        </Text>
      ) : null}
      <View
        className={cn('overflow-hidden', rowSurface(surface), className, parentClassName)}
        style={cardStyle(parentClassName)}>
        {rows.map((row, i) => {
          const own = ownsSeparator(row.type);
          return (
            <RowSeparatorContext.Provider key={row.key ?? i} value={own && i > 0}>
              {own || i === 0 ? (
                row
              ) : (
                <View>
                  {row}
                  <RowSeparator left={ROW_PAD_START} />
                </View>
              )}
            </RowSeparatorContext.Provider>
          );
        })}
      </View>
    </View>
  );
}

/**
 * One row of a `SettingsGroup`, drawn on its own — for a virtualised list
 * (`FlatList`, `PageList` `data`), where the rows cannot share one group
 * `View`. `index` / `count` place it in its card: the first row takes the
 * card's top corners, the last its bottom corners, and every row after the
 * first draws the inset hairline above it. It reads the same as the row
 * inside a `SettingsGroup` (COR-155).
 */
export function SettingsGroupItem({
  index,
  count,
  className,
  children,
}: {
  index: number;
  count: number;
  /** Row surface override, as `SettingsGroup`'s `className`. */
  className?: string;
  children: React.ReactNode;
}) {
  const surface = React.useContext(SurfaceContext);
  const first = index === 0;
  const last = index === count - 1;
  return (
    <View
      className={cn('overflow-hidden', rowSurface(surface), className)}
      style={{
        borderCurve: 'continuous',
        borderTopLeftRadius: first ? CARD_RADIUS : 0,
        borderTopRightRadius: first ? CARD_RADIUS : 0,
        borderBottomLeftRadius: last ? CARD_RADIUS : 0,
        borderBottomRightRadius: last ? CARD_RADIUS : 0,
      }}>
      <RowSeparatorContext.Provider value={!first}>{children}</RowSeparatorContext.Provider>
    </View>
  );
}

export interface SettingsRowProps {
  /** Icon (from `@/lib/icons`), 20pt, in the 20pt leading slot. */
  icon?: AppIcon;
  /** Custom leading content instead of `icon` (flag emoji, avatar). */
  leading?: React.ReactNode;
  label: string;
  /** Extra classes on the label `Text` (e.g. `font-semibold` for a name that
   *  should read heavier than the row's default weight). */
  labelClassName?: string;
  /**
   * One muted line under the label (an agent's mode and description, a
   * skill's description; Jay, 2026-09-22). List rows only: a settings row
   * stays icon · label · trailing.
   */
  description?: string;
  /** Read-only value shown on the right, e.g. the account email. */
  value?: string;
  /** Draws `value` in the destructive colour (a merge conflict). Default muted. */
  valueDestructive?: boolean;
  /** Shows a check mark — the selected option in a picker list. */
  checked?: boolean;
  /** One choice of a `radiogroup`: role `radio`, with `checked` as its state. */
  radio?: boolean;
  /** Omit for a row whose control lives in `right`. */
  onPress?: () => void;
  /** A second action on a long press (a session row's actions sheet). */
  onLongPress?: () => void;
  /** Spoken name of the long-press action. Needs `onLongPress`. */
  longPressLabel?: string;
  /**
   * More named screen-reader actions (VoiceOver's Actions rotor), verb-first
   * labels: what a context menu around the row offers by a long press, which
   * a screen reader cannot do (a session row's Rename, Share, Delete).
   * `onNamedAction` receives the `name`.
   */
  namedActions?: ReadonlyArray<{ name: string; label: string }>;
  onNamedAction?: (name: string) => void;
  /** Spoken label when the visible label alone is not enough ("{title}, {status}, {time}"). */
  accessibilityLabel?: string;
  accessibilityHint?: string;
  /**
   * Trailing content. Defaults to a chevron when the row has `onPress`
   * (an arrow when `external`). Pass a Switch / ToggleGroup to replace it,
   * or `null` for nothing (picker rows).
   */
  right?: React.ReactNode;
  /** Opens a page outside the app (browser, device settings): arrow instead of chevron. */
  external?: boolean;
  badge?: string;
  /**
   * A node right after the label, on its line (the Sessions page's
   * sub-session count). The label shrinks and truncates before it; `value`
   * and `right` keep the far right edge.
   */
  labelAccessory?: React.ReactNode;
  destructive?: boolean;
  /**
   * The action exists but cannot run now (a session with no changes, a busy
   * session): the row stays in place at half opacity and ignores taps. Its
   * `value` says why.
   */
  disabled?: boolean;
  /** Wraps a long label onto more lines instead of truncating it (plan feature lists). */
  multiline?: boolean;
  /**
   * Tighter row: `py-2` instead of `py-3`, and the description sits directly
   * under the label. For a row inside the TRANSCRIPT (a `show` output), where
   * a settings screen's breathing room reads as a gap in the conversation
   * (Jay, 2026-09-22). A settings screen never sets it.
   */
  dense?: boolean;
}

/** Label and value type in a settings row: 17pt on a 22pt line. */
const ROW_TEXT = 'text-[17px] leading-[22px]';
const TRAILING_ICON_SIZE = 16;
const ROW_ICON_SIZE = 22;

export function SettingsRow({
  icon,
  leading,
  label,
  labelClassName,
  description,
  value,
  checked = false,
  radio = false,
  onPress,
  onLongPress,
  longPressLabel,
  namedActions,
  onNamedAction,
  accessibilityLabel,
  accessibilityHint,
  right,
  external = false,
  badge,
  labelAccessory,
  destructive = false,
  valueDestructive = false,
  disabled = false,
  multiline = false,
  dense = false,
}: SettingsRowProps) {
  const trailing =
    right !== undefined ? (
      right
    ) : onPress && !destructive ? (
      <Icon
        as={external ? ArrowUpRight : ChevronRight}
        className="text-muted-foreground/70"
        size={TRAILING_ICON_SIZE}
      />
    ) : null;

  const leadingContent =
    leading ??
    (icon ? (
      <Icon
        as={icon}
        size={ROW_ICON_SIZE}
        className={destructive ? 'text-destructive' : 'text-foreground'}
      />
    ) : null);

  // The hairline above the row starts at the label's text edge. An icon row
  // (or a row with no leading) knows that edge: the 20pt slot and its gap.
  // A custom `leading` (a 28pt avatar) can be wider, so its row measures it.
  const separated = React.useContext(RowSeparatorContext);
  const [labelX, setLabelX] = React.useState<number | null>(null);
  const onLabelLayout = React.useCallback((e: LayoutChangeEvent) => setLabelX(e.nativeEvent.layout.x), []);
  const padStart = dense ? DENSE_PAD : ROW_PAD_START;
  const padEnd = dense ? DENSE_PAD : ROW_PAD_END;
  const leadingGap = dense ? DENSE_LEADING_GAP : LEADING_GAP;
  const measuresLabel = leading != null;
  const separatorLeft = leadingContent
    ? (measuresLabel ? labelX : null) ?? padStart + LEADING_SLOT + leadingGap
    : padStart;

  // Rows inside a card highlight on press (iOS list behaviour) instead of
  // scaling, which would pull them away from the card edges.
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      disabled={disabled || !onPress}
      // A row with no action of its own but an interactive `right` (a select
      // or a switch) must not group its children: VoiceOver would focus the
      // row and skip the control.
      accessible={onPress || onLongPress || namedActions?.length || !right ? undefined : false}
      accessibilityRole={radio ? 'radio' : onPress ? 'button' : undefined}
      accessibilityState={
        radio ? { disabled, checked } : disabled || checked ? { disabled, selected: checked } : undefined
      }
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      // A screen reader cannot long-press: the second action is a named one.
      accessibilityActions={
        onLongPress || namedActions?.length
          ? [
              { name: 'activate' },
              ...(onLongPress ? [{ name: 'longpress', label: longPressLabel }] : []),
              ...(namedActions ?? []),
            ]
          : undefined
      }
      onAccessibilityAction={
        onLongPress || namedActions?.length
          ? (event) => {
              const name = event.nativeEvent.actionName;
              if (name === 'activate') onPress?.();
              else if (name === 'longpress' && onLongPress) onLongPress();
              else onNamedAction?.(name);
            }
          : undefined
      }
      className="active:bg-accent">
      {separated ? <RowSeparator left={separatorLeft} right={padEnd} /> : null}
      <View
        className={cn('flex-row items-center', dense ? 'py-2' : 'py-3', disabled && 'opacity-50')}
        style={{ paddingLeft: padStart, paddingRight: padEnd, minHeight: dense ? undefined : ROW_MIN_HEIGHT }}>
        {/* Keep the label edge fixed for registry icons; custom leading content can be wider. */}
        {leadingContent ? (
          <View className="items-center" style={{ width: measuresLabel ? undefined : LEADING_SLOT, minWidth: LEADING_SLOT, marginRight: leadingGap }}>
            {leadingContent}
          </View>
        ) : null}

        <View className="flex-1" onLayout={separated && measuresLabel ? onLabelLayout : undefined}>
          <View className="flex-row items-center">
            <Text
              className={cn(
                destructive ? 'text-destructive' : 'text-foreground',
                !dense && ROW_TEXT,
                multiline && 'flex-1',
                labelAccessory != null && 'shrink',
                labelClassName,
              )}
              numberOfLines={multiline ? undefined : 1}>
              {label}
            </Text>
            {labelAccessory != null ? <View className="ml-2 shrink-0">{labelAccessory}</View> : null}
            {badge ? (
              <View className="ml-2 rounded-full bg-destructive/15 px-2 py-0.5">
                <Text className="font-roobert-medium text-[10px] text-destructive">{badge}</Text>
              </View>
            ) : null}
          </View>
          {description ? (
            <Text variant="muted" className={dense ? undefined : 'mt-0.5'} numberOfLines={1}>
              {description}
            </Text>
          ) : null}
        </View>

        {value ? (
          <Text
            variant="muted"
            className={cn('ml-3 max-w-[60%]', !dense && ROW_TEXT, valueDestructive && 'text-destructive')}
            numberOfLines={1}>
            {value}
          </Text>
        ) : null}
        {checked ? (
          <View className="ml-3">
            <Icon as={Check} className="text-primary" size={TRAILING_ICON_SIZE} />
          </View>
        ) : null}
        {trailing ? <View className="ml-2.5">{trailing}</View> : null}
      </View>
    </Pressable>
  );
}

/**
 * The text line a row's trailing content sits on (`ROW_TEXT`). The select's
 * 44pt trigger overflows it by half the difference on each side, into the
 * row's `py-3` padding, so a select row is as tall as any other row.
 */
const ROW_LINE_HEIGHT = 22;
const VALUE_TRIGGER_OVERFLOW = (VALUE_TRIGGER_HEIGHT - ROW_LINE_HEIGHT) / 2;

/**
 * A pick-one setting: icon · label · the chosen value with an up/down caret
 * ("Theme  Light ⌃⌄", the iOS Settings pattern; Jay, 2026-12-08). A tap on
 * the value opens the platform's own dropdown anchored on it, the current
 * choice checked: the iOS system pull-down menu (SwiftUI `Menu`), a Material 3
 * dropdown on Android (`NativeSelect`). Never a bottom sheet or a dialog for a
 * short, fixed list. A long or searchable list keeps its sheet or page.
 *
 * `disabled` shows the value as plain text, with no caret and no menu.
 *
 * A binary without `ExpoUI` (`NATIVE_SELECT_AVAILABLE` false) has no dropdown:
 * the row lists every choice as its own row, the chosen one checked. Never
 * a trigger that steps to the next value: one tap on a role must not grant
 * Manager.
 */
/** `SettingsSelectRow` lists its choices as rows: no native dropdown, and not disabled. */
function listsChoices({ disabled }: { disabled?: boolean }): boolean {
  return !NATIVE_SELECT_AVAILABLE && !disabled;
}

export function SettingsSelectRow<T extends string>({
  icon,
  leading,
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  icon?: AppIcon;
  leading?: React.ReactNode;
  label: string;
  value: T;
  options: readonly NativeSelectOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const chosen = options.find((option) => option.value === value)?.label ?? '';
  if (disabled) {
    return <SettingsRow icon={icon} leading={leading} label={label} value={chosen} />;
  }
  if (listsChoices({ disabled })) {
    // The label row, then one row per choice, in the group's card: each
    // choice draws the inset hairline above it.
    return (
      <View accessibilityRole="radiogroup" accessibilityLabel={label}>
        <SettingsRow icon={icon} leading={leading} label={label} />
        {options.map((option) => (
          <RowSeparatorContext.Provider key={option.value} value>
            <SettingsRow
              label={option.label}
              radio
              checked={option.value === value}
              right={null}
              onPress={() => {
                if (option.value === value) return;
                haptics.selection();
                onChange(option.value);
              }}
            />
          </RowSeparatorContext.Provider>
        ))}
      </View>
    );
  }
  return (
    <SettingsRow
      icon={icon}
      leading={leading}
      label={label}
      right={
        <View style={{ marginVertical: -VALUE_TRIGGER_OVERFLOW }}>
          <NativeSelect
            value={value}
            options={options}
            accessibilityLabel={label}
            ios={{ kind: 'value' }}
            onChange={(next) => {
              if (next === value) return;
              haptics.selection();
              onChange(next);
            }}
            renderTrigger={(open) => (
              <Pressable
                onPress={() => {
                  haptics.tap();
                  open();
                }}
                accessibilityRole="button"
                accessibilityLabel={`${label}, ${chosen}`}
                className="flex-row items-center gap-1 active:opacity-70"
                style={{ minHeight: VALUE_TRIGGER_HEIGHT }}>
                <Text variant="muted" className={ROW_TEXT} numberOfLines={1}>
                  {chosen}
                </Text>
                <Icon as={CaretUpDown} size={TRAILING_ICON_SIZE} className="text-muted-foreground/70" />
              </Pressable>
            )}
          />
        </View>
      }
    />
  );
}

const APPEARANCE_OPTIONS: {
  value: ThemePreference;
  icon: AppIcon;
  systemImage: NonNullable<NativeSelectOption<ThemePreference>['systemImage']>;
  labelKey: string;
  fallback: string;
}[] = [
  { value: 'system', icon: Monitor, systemImage: 'iphone', labelKey: 'theme.system', fallback: 'System' },
  { value: 'light', icon: Sun, systemImage: 'sun.max', labelKey: 'theme.light', fallback: 'Light' },
  { value: 'dark', icon: Moon, systemImage: 'moon', labelKey: 'theme.dark', fallback: 'Dark' },
];

/**
 * The Appearance row: System, Light, Dark. Where the binary has `ExpoUI` it is
 * a `SettingsSelectRow` (the native dropdown on the value). Without it the row
 * shows the current mode as its value and opens a dialog listing the three
 * modes (icon · label · check on the active one). Choosing applies at once.
 */
export function AppearanceRow() {
  const { t } = useTranslation();
  const preference = useThemeStore((s) => s.preference);
  const setPreference = useThemeStore((s) => s.setPreference);
  const title = t('theme.title', 'Appearance');

  if (NATIVE_SELECT_AVAILABLE) {
    return (
      <SettingsSelectRow
        icon={Palette}
        label={title}
        value={preference}
        options={APPEARANCE_OPTIONS.map((option) => ({
          value: option.value,
          label: t(option.labelKey, option.fallback),
          systemImage: option.systemImage,
        }))}
        onChange={(next) => void setPreference(next)}
      />
    );
  }
  return <AppearanceDialogRow title={title} preference={preference} setPreference={setPreference} />;
}

/** The Appearance row on a binary without `ExpoUI`: a dialog of the three modes. */
function AppearanceDialogRow({
  title,
  preference,
  setPreference,
}: {
  title: string;
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => unknown;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = React.useState(false);
  // DialogContent's `w-full` resolves against the overlay's shrink-wrapped
  // animated wrappers on native, so the dialog collapsed to its content.
  // An explicit width: screen minus 16pt each side, capped at 420pt.
  const { width: windowWidth } = useWindowDimensions();
  const dialogWidth = Math.min(windowWidth - 32, 420);

  const current = APPEARANCE_OPTIONS.find((o) => o.value === preference) ?? APPEARANCE_OPTIONS[0];

  return (
    <>
      <SettingsRow
        icon={Palette}
        label={title}
        value={t(current.labelKey, current.fallback)}
        onPress={() => {
          haptics.tap();
          setOpen(true);
        }}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="rounded-3xl" style={{ width: dialogWidth }}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          {/* The dialog is `bg-popover`, the sheet colour. */}
          <SettingsGroup className={SHEET_ROW_SURFACE}>
            {APPEARANCE_OPTIONS.map((option) => (
              <SettingsRow
                key={option.value}
                icon={option.icon}
                label={t(option.labelKey, option.fallback)}
                checked={option.value === preference}
                right={null}
                onPress={() => {
                  haptics.selection();
                  void setPreference(option.value);
                  setOpen(false);
                }}
              />
            ))}
          </SettingsGroup>
        </DialogContent>
      </Dialog>
    </>
  );
}

// The rows that draw their own hairline at the label edge (`ownsSeparator`).
SettingsRow.ownsRowSeparator = true;
SettingsSelectRow.ownsRowSeparator = true;
AppearanceRow.ownsRowSeparator = true;
