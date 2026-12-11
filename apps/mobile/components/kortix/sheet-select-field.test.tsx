import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create, type ReactTestRenderer, type ReactTestInstance } from 'react-test-renderer';

const host = (tag: string) => (props: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(tag, props, props.children);
const platform = { OS: 'ios', Version: '26.0' };
const haptic = mock(() => {});
const change = mock((_value: string) => {});
const modifier = (value: unknown) => ({ value });

mock.module('react-native', () => ({ Platform: platform, View: host('view'), ScrollView: host('scroll') }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 50, bottom: 34 }) }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'dark' }) }));
mock.module('expo', () => ({ requireOptionalNativeModule: () => ({}) }));
mock.module('@expo/ui/swift-ui', () => ({
  Host: host('host'), Menu: host('menu'), Picker: host('picker'), Label: host('label'),
  Image: host('image'), HStack: host('stack'), Spacer: host('spacer'), Text: host('text'),
}));
mock.module('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityLabel: modifier, buttonStyle: modifier, contentShape: modifier, font: modifier,
  foregroundStyle: modifier, frame: modifier, labelsHidden: modifier, lineLimit: modifier,
  menuIndicator: modifier, menuOrder: modifier, menuStyle: modifier, padding: modifier,
  pickerStyle: modifier, shapes: { rectangle: () => 'rectangle' }, tag: modifier,
}));
mock.module('@/lib/utils/theme', () => ({
  THEME: { dark: { foreground: 'ink', mutedForeground: 'muted' } }, toHexColor: (value: string) => value,
}));
mock.module('@/lib/haptics', () => ({ haptics: { selection: haptic } }));
mock.module('@/components/ui/select', () => ({
  Select: host('fallback'), SelectContent: host('content'), SelectItem: host('option'),
  SelectTrigger: host('trigger'), SelectValue: host('value'),
}));

const { SheetSelectField } = await import('./sheet-select-field');
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  change.mockClear();
  haptic.mockClear();
});

const rootOf = (): ReactTestInstance => {
  if (!tree) throw new Error('Render the picker first');
  return tree.root;
};

const options = [{ value: 'default', label: 'Default model' }, { value: 'model-a', label: 'Model A' }];
const render = (overrides: Partial<React.ComponentProps<typeof SheetSelectField>> = {}) => {
  act(() => {
    tree = create(<SheetSelectField label="Model" selected={options[0]} options={options}
      placeholder="Default model" onChange={change} {...overrides} />);
  });
};

test('iOS uses an inline native Picker with a checked selection, a full-width host, and no JS dropdown', () => {
  render();
  const root = rootOf();
  expect(root.findAllByType('fallback' as never)).toHaveLength(0);
  expect(root.findByType('host' as never).props).toMatchObject({ style: { flex: 1 }, colorScheme: 'dark' });
  const picker = () => root.findByType('picker' as never);
  expect(picker().props.selection).toBe('default');
  expect(picker().findAllByType('label' as never).map((row: ReactTestInstance) => row.props.title)).toEqual(['Default model', 'Model A']);
  for (const value of ['not-an-option', 'default', 'model-a']) {
    act(() => picker().props.onSelectionChange(value));
  }
  expect(haptic).toHaveBeenCalledTimes(1);
  expect(change.mock.calls).toEqual([['model-a']]);
  // When the server refuses an update, the native checkmark returns to the persisted value.
  expect(picker().props.selection).toBe('default');
});

test('disabled and empty fields cannot open a native menu', () => {
  render({ disabled: true });
  expect(rootOf().findAllByType('menu' as never)).toHaveLength(0);
  expect(rootOf().findByType('trigger' as never).props.disabled).toBe(true);
  act(() => tree?.unmount());
  render({ selected: undefined, options: [], emptyLabel: 'No options' });
  expect(rootOf().findAllByType('menu' as never)).toHaveLength(0);
  expect(rootOf().findByType('trigger' as never).props.disabled).toBe(true);
  expect(rootOf().findByType('value' as never).props.placeholder).toBe('No options');
});
