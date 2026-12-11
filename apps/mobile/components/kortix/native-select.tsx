/**
 * NativeSelect — a control that opens the platform's own dropdown to pick one
 * value (Jay, 2026-12-04: the Library's kind pill and its header ···).
 *
 * - iOS: a SwiftUI `Menu` through `@expo/ui` (Liquid Glass on iOS 26) around
 *   an inline `Picker`: the system checks the chosen row and VoiceOver reads
 *   it as selected. The trigger is SwiftUI too: `ios.label` draws a pill
 *   (glyph · title · chevron), `ios.icon` a 44pt header glyph, `ios.value` a
 *   settings row's trailing value, "Light ⌃⌄" (the chosen label in muted
 *   Roobert and `chevron.up.chevron.down`; the iOS Settings pattern,
 *   Jay, 2026-12-08). `SettingsSelectRow` in `settings-list` draws that row.
 *   `ios.field` draws a full-width form field.
 * - Android: a Material 3 dropdown (`DropdownMenuPopup` through `@expo/ui`),
 *   anchored to the React Native trigger the caller draws (`renderTrigger`),
 *   the chosen row selected.
 *
 * `@expo/ui` is required, not imported, and only where the binary has the
 * `ExpoUI` native module, so bun tests and an older binary never load it.
 * Without it the trigger steps to the next value on each press: still usable,
 * never a dead control. `SettingsSelectRow` never uses that fallback: it
 * lists the choices as checked rows instead (`NATIVE_SELECT_AVAILABLE`).
 */
import * as React from 'react';
import { Platform, View } from 'react-native';
import { useColorScheme } from 'nativewind';

import { HEADER_BUTTON_PT } from '@/components/kortix/header-button';

type SwiftUIModule = typeof import('@expo/ui/swift-ui');
type SwiftUIModifiers = typeof import('@expo/ui/swift-ui/modifiers');
type ComposeModule = typeof import('@expo/ui/jetpack-compose');
type SFSymbol = NonNullable<React.ComponentProps<SwiftUIModule['Image']>['systemName']>;

const native: { ios: { ui: SwiftUIModule; modifiers: SwiftUIModifiers } | null; android: ComposeModule | null } = (() => {
  const none = { ios: null, android: null };
  const os = Platform?.OS;
  if (os !== 'ios' && os !== 'android') return none;
  try {
    const { requireOptionalNativeModule } = require('expo') as typeof import('expo');
    if (requireOptionalNativeModule('ExpoUI') == null) return none;
    if (os === 'ios') {
      return {
        ios: {
          ui: require('@expo/ui/swift-ui') as SwiftUIModule,
          modifiers: require('@expo/ui/swift-ui/modifiers') as SwiftUIModifiers,
        },
        android: null,
      };
    }
    return { ios: null, android: require('@expo/ui/jetpack-compose') as ComposeModule };
  } catch {
    return none;
  }
})();

/** True where `NativeSelect` opens a platform dropdown (iOS or Android with `ExpoUI`), not the step-through fallback. */
export const NATIVE_SELECT_AVAILABLE = native.ios != null || native.android != null;
export const IOS_NATIVE_SELECT_AVAILABLE = native.ios != null;

/**
 * The trailing value's height on iOS: the 44pt HIG tap target. It is taller
 * than a row's text line, so `SettingsSelectRow` lets it overflow into the
 * row's vertical padding (`VALUE_TRIGGER_OVERFLOW`) instead of growing the row.
 */
export const VALUE_TRIGGER_HEIGHT = 44;

export interface NativeSelectOption<T extends string> {
  value: T;
  label: string;
  /** The row's glyph on iOS. */
  systemImage?: SFSymbol;
}

interface NativeSelectProps<T extends string> {
  value: T;
  options: readonly NativeSelectOption<T>[];
  onChange: (value: T) => void;
  accessibilityLabel: string;
  /** The Android (and fallback) trigger: a React Native control that calls `open` on press. */
  renderTrigger: (open: () => void) => React.ReactElement;
  /** The iOS trigger: a pill, header glyph, settings value, or full-width field. */
  ios:
    | { kind: 'label'; title: string; systemImage?: SFSymbol }
    | { kind: 'icon'; systemImage: SFSymbol }
    | { kind: 'value' }
    | { kind: 'field'; text: string };
}

export function NativeSelect<T extends string>(props: NativeSelectProps<T>) {
  if (native.ios) return <IosSelect {...props} />;
  if (native.android) return <AndroidSelect {...props} />;
  return <FallbackSelect {...props} />;
}

/** A SwiftUI-only select for callers that supply their own fallback. */
export function IosNativeSelect<T extends string>(props: Omit<NativeSelectProps<T>, 'renderTrigger'>) {
  return native.ios ? <IosSelect {...props} /> : null;
}

function IosSelect<T extends string>({ value, options, onChange, accessibilityLabel, ios }: Omit<NativeSelectProps<T>, 'renderTrigger'>) {
  const { colorScheme } = useColorScheme();
  // The Picker keeps its own selection; a pick the caller refuses (a failed
  // role change) would leave it checked. A new key per pick remounts it on
  // the caller's `value`.
  const [pickKey, setPickKey] = React.useState(0);
  const { Host, Menu, Picker, Label, Image, HStack, Spacer, Text } = native.ios!.ui;
  const m = native.ios!.modifiers;
  const ink = colorScheme === 'dark' ? 'white' : 'black';
  const glass = Number.parseInt(String(Platform.Version), 10) >= 26;

  // Required here, not imported: the theme module loads expo-router, which a
  // bun test that renders a screen with this control never mocks.
  const { THEME, toHexColor } = require('@/lib/utils/theme') as typeof import('@/lib/utils/theme');
  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  const theme = THEME[scheme];
  const muted = toHexColor(theme.mutedForeground);
  const chosen = options.find((option) => option.value === value)?.label ?? '';

  const label =
    ios.kind === 'field' ? (
      <HStack
        spacing={8}
        modifiers={[
          m.padding({ horizontal: 16 }),
          m.frame({ maxWidth: Infinity, alignment: 'leading' }),
          m.frame({ height: VALUE_TRIGGER_HEIGHT }),
          m.contentShape(m.shapes.rectangle()),
          m.foregroundStyle(toHexColor(theme.foreground)),
        ]}>
        <Text modifiers={[m.font({ family: 'Roobert-Regular', size: 16 }), m.lineLimit(1)]}>{ios.text}</Text>
        <Spacer />
        <Image systemName="chevron.up.chevron.down" size={12} modifiers={[m.foregroundStyle(muted)]} />
      </HStack>
    ) : ios.kind === 'value' ? (
      <HStack
        spacing={5}
        modifiers={[
          m.frame({ height: VALUE_TRIGGER_HEIGHT }),
          // The whole value takes the tap, not only the glyphs.
          m.contentShape(m.shapes.rectangle()),
          m.foregroundStyle(muted),
          m.accessibilityLabel(`${accessibilityLabel}, ${chosen}`),
        ]}>
        <Text modifiers={[m.font({ family: 'Roobert-Regular', size: 16 }), m.lineLimit(1)]}>{chosen}</Text>
        <Image systemName="chevron.up.chevron.down" size={12} />
      </HStack>
    ) : ios.kind === 'icon' ? (
      <Image
        systemName={ios.systemImage}
        size={19}
        modifiers={[
          m.frame({ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }),
          m.contentShape(m.shapes.rectangle()),
          m.foregroundStyle(ink),
          m.accessibilityLabel(accessibilityLabel),
        ]}
      />
    ) : (
      <HStack spacing={6} modifiers={[m.foregroundStyle(ink), m.accessibilityLabel(accessibilityLabel)]}>
        {ios.systemImage ? <Image systemName={ios.systemImage} size={15} /> : null}
        <Text>{ios.title}</Text>
        <Image systemName="chevron.down" size={11} />
      </HStack>
    );

  const menu = (
    <Menu
      label={label}
      modifiers={
        ios.kind === 'label'
          ? [m.buttonStyle(glass ? 'glass' : 'bordered'), m.controlSize('large')]
          : ios.kind === 'value'
            ? // A choice list keeps its order when the menu opens upward (a row low on the page).
              [m.menuOrder('fixed')]
            : ios.kind === 'field'
              ? [
                  m.menuStyle('button'),
                  m.buttonStyle('plain'),
                  m.menuIndicator('hidden'),
                  m.menuOrder('fixed'),
                  m.accessibilityLabel(`${accessibilityLabel}, ${ios.text}`),
                ]
              : undefined
      }>
      {/* An inline Picker: iOS draws the checkmark on the chosen row and
          VoiceOver reads it as selected. */}
      <Picker
        key={pickKey}
        label={accessibilityLabel}
        selection={value}
        onSelectionChange={(next) => {
          setPickKey((k) => k + 1);
          if (typeof next === 'string') onChange(next as T);
        }}
        modifiers={[m.pickerStyle('inline'), m.labelsHidden()]}>
        {options.map((option) => (
          <Label key={option.value} title={option.label} systemImage={option.systemImage} modifiers={[m.tag(option.value)]} />
        ))}
      </Picker>
    </Menu>
  );

  if (ios.kind === 'field') {
    // Yoga owns the field dimensions, so the menu does not reflow the form
    // when a longer value is picked or while the native sheet presents.
    return (
      <View className="overflow-hidden rounded-xl bg-secondary" style={{ height: VALUE_TRIGGER_HEIGHT }}>
        <Host style={{ flex: 1 }} colorScheme={scheme}>
          {menu}
        </Host>
      </View>
    );
  }
  if (ios.kind === 'icon') {
    return (
      <View style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }}>
        <Host style={{ width: HEADER_BUTTON_PT, height: HEADER_BUTTON_PT }} colorScheme={scheme}>
          {menu}
        </Host>
      </View>
    );
  }
  return (
    <Host matchContents colorScheme={scheme}>
      {menu}
    </Host>
  );
}

function AndroidSelect<T extends string>({ value, options, onChange, renderTrigger }: NativeSelectProps<T>) {
  const { colorScheme } = useColorScheme();
  const [open, setOpen] = React.useState(false);
  const { Host, Box, RNHostView, DropdownMenuPopup, DropdownMenuGroup, SelectableDropdownMenuItem, Text } = native.android!;
  const count = options.length;

  return (
    <Host matchContents colorScheme={colorScheme === 'dark' ? 'dark' : 'light'}>
      {/* The popup anchors to its parent: the Box around the trigger. */}
      <Box>
        <RNHostView matchContents>{renderTrigger(() => setOpen(true))}</RNHostView>
        <DropdownMenuPopup expanded={open} onDismissRequest={() => setOpen(false)}>
          <DropdownMenuGroup shapes={{ index: 0, count: 1 }}>
            {options.map((option, index) => (
              <SelectableDropdownMenuItem
                key={option.value}
                selected={option.value === value}
                shapes={{ index, count }}
                onClick={() => {
                  setOpen(false);
                  onChange(option.value);
                }}>
                <SelectableDropdownMenuItem.Text>
                  <Text>{option.label}</Text>
                </SelectableDropdownMenuItem.Text>
              </SelectableDropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuPopup>
      </Box>
    </Host>
  );
}

/** No `ExpoUI` in this binary: each press steps to the next value. */
function FallbackSelect<T extends string>({ value, options, onChange, renderTrigger }: NativeSelectProps<T>) {
  const next = () => {
    const index = options.findIndex((option) => option.value === value);
    onChange(options[(index + 1) % options.length].value);
  };
  return renderTrigger(next);
}
