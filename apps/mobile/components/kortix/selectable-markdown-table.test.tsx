import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { AstNode } from '../markdown/markdown-table';
import { hasReferenceDefinitionOutsideFences } from '@kortix/shared/markdown-math';

// Renders the real `MarkdownTable` from the library's real AST on the iOS path
// (`UITextView`). Every native module is a host stub. Run with `bun test --isolate`.
type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => function NativeHost({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
  return React.createElement(name, props, children);
};
const none = () => null;
const noop = () => {};
const flatten = (style: unknown): Record<string, unknown> =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : ((style ?? {}) as Record<string, unknown>);

mock.module('react-native', () => ({
  StyleSheet: { flatten, create: (s: unknown) => s },
  View: host('view'),
  Text: host('rntext'),
  Pressable: host('pressable'),
  LogBox: { ignoreLogs: noop },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
  UIManager: { hasViewManagerConfig: () => true },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale }),
}));
let fontScale = 1;
mock.module('react-native-uitextview', () => ({
  UITextView: host('uitextview'),
}));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('gh-scroll') }));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('linear-gradient') }));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { bezier: () => 0 },
  Keyframe: class {
    duration() {
      return this;
    }
  },
}));
mock.module('@gorhom/bottom-sheet', () => ({
  BottomSheetModal: none,
  BottomSheetView: none,
  TouchableOpacity: none,
}));
// Report the table surface, or exercise the real app's list item rule.
mock.module('react-native-markdown-display', () => ({
  default: function MarkdownHost({
    children,
    rules,
    style,
  }: {
    children: string;
    rules: { list_item: (node: unknown, children: unknown[], parent: unknown[], style: unknown) => React.ReactNode };
    style: unknown;
  }) {
    const surface = React.useContext(MarkdownSurfaceContext);
    if (children.startsWith('98. ')) {
      const node = { key: 'row', index: 0, markup: '.', children: [] };
      return rules.list_item(node, [], [{ type: 'ordered_list', attributes: { start: 98 }, children: Array(3) }], style);
    }
    return React.createElement('markdown', { surface, style });
  },
  MarkdownIt: () => ({ use: () => ({}) }),
}));
mock.module('@expensify/react-native-live-markdown/src/MarkdownTextInput', () => ({
  default: none,
}));
mock.module('expo-haptics', () => ({}));
mock.module('expo-clipboard', () => ({}));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
mock.module('@/lib/icons', () => ({ CopyIcon: none }));
mock.module('@/lib/utils/live-markdown-config', () => ({
  markdownParser: noop,
  lightMarkdownStyle: {},
  darkMarkdownStyle: {},
}));
// Any theme token path resolves; the table test reads no colour value.
const tokens = (): unknown =>
  new Proxy(() => '#000', {
    get: (_t, key) => (key === Symbol.toPrimitive ? () => '#000' : tokens()),
  });
mock.module('@/lib/utils/theme', () => ({
  MOTION: { easing: { out: [0, 0, 1, 1] }, duration: { moderate: 200 } },
  THEME: tokens(),
  withAlpha: (c: string) => c,
}));
mock.module('@/lib/utils/fonts', () => ({
  FONT_FAMILY: { regular: 'regular', medium: 'medium', semibold: 'semibold' },
}));
mock.module('@/lib/logger', () => ({ log: { error: noop, warn: noop, info: noop } }));
mock.module('@/components/kortix/sheet', () => ({ KortixBottomSheetModal: none }));
mock.module('@/components/ui/button', () => ({ Button: none }));
mock.module('@/components/ui/icon', () => ({ Icon: none }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@kortix/shared', () => ({
  hasReferenceDefinitionOutsideFences,
  isMathFenceLanguage: () => false,
  isMermaidCode: () => false,
  prepareMarkdownForMath: (s: string) => s,
}));
mock.module('@/components/markdown/code-block', () => ({
  CodeBlock: none,
  fenceCode: String,
  fenceLanguage: String,
}));
mock.module('@/components/markdown/inline-code', () => ({ InlineCode: host('inline-code') }));
mock.module('@/components/markdown/math', () => ({
  BlockMath: none,
  InlineMath: host('inline-math'),
}));
mock.module('@/components/markdown/mermaid/MermaidBlock', () => ({ MermaidBlock: none }));
mock.module('@/components/genui/genui-message-block', () => ({ GenuiMessageBlock: none }));
mock.module('@/components/markdown/markdown-image', () => ({
  MarkdownImage: none,
  MarkdownImageGallery: none,
  MarkdownImagesContext: React.createContext(null),
}));
mock.module('@/lib/markdown/markdown-image', () => ({
  groupImageBlocks: (blocks: string[]) =>
    blocks.map((text, index) => ({ kind: 'markdown', index, text })),
  imageSourceKey: String,
}));
mock.module('@/lib/utils/open-link', () => ({
  openLink: async () => {},
  openExternalLink: () => {},
}));

const appRequire = createRequire(import.meta.url);
const libraryRoot = realpathSync(
  join(appRequire.resolve('react-native-markdown-display/package.json'), '..')
);
const MarkdownIt = createRequire(join(libraryRoot, 'package.json'))('markdown-it') as (o: {
  typographer: boolean;
}) => unknown;

type Ast = AstNode;
let parser: (source: string, renderer: (nodes: Ast[]) => unknown, md: unknown) => Ast[];
let MarkdownTable: typeof import('../markdown/markdown-table').MarkdownTable;
let SelectableMarkdownText: typeof import('./selectable-markdown').SelectableMarkdownText;
let MarkdownSurfaceContext: typeof import('../markdown/markdown-table').MarkdownSurfaceContext;
let markdownPalette: typeof import('@/components/markdown/markdown-theme').markdownPalette;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  parser = (await import(join(libraryRoot, 'src/lib/parser.js'))).default;
  ({ MarkdownTable, MarkdownSurfaceContext } = await import('../markdown/markdown-table'));
  ({ SelectableMarkdownText } = await import('./selectable-markdown'));
  ({ markdownPalette } = await import('@/components/markdown/markdown-theme'));
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  fontScale = 1;
});

let palette: ReturnType<typeof markdownPalette>;

function renderTable(markdown: string, surface?: string) {
  const table = parser(markdown, (nodes) => nodes, MarkdownIt({ typographer: true })).find(
    (n) => n.type === 'table'
  );
  if (!table) throw new Error('no table in AST');
  palette = markdownPalette(false);
  act(() => {
    tree = create(
      <MarkdownSurfaceContext.Provider value={surface}>
        <MarkdownTable node={table} palette={palette} isDark={false} />
      </MarkdownSurfaceContext.Provider>
    );
  });
  if (!tree) throw new Error('table did not mount');
  return tree.root;
}

type Root = ReturnType<typeof renderTable>;
const hosts = (root: Root, id: string) =>
  root.findAll((n) => typeof n.type === 'string' && n.props.testID === id);
const fields = (root: Root) =>
  root.findAll((n) => String(n.type) === 'uitextview' && n.props.accessibilityLabel);
function layout(root: Root, width: number) {
  const frame = hosts(root, 'markdown-table')[0] ?? root.findAll((n) => String(n.type) === 'gh-scroll')[0];
  act(() => frame.props.onLayout({ nativeEvent: { layout: { width } } }));
}
/** Native layout is an adapter: inject measured widths, not a second text-width estimator. */
function measure(root: Root, widths: number[]) {
  const probes = root.findAll((n) => String(n.type) === 'uitextview' && n.props.onLayout);
  expect(probes).toHaveLength(widths.length);
  act(() =>
    probes.forEach((probe, i) =>
      probe.props.onLayout({ nativeEvent: { layout: { width: widths[i] } } })
    )
  );
}
function rows(root: Root) {
  return root.findAll((n) => n.type === 'view' && flatten(n.props.style).flexDirection === 'row');
}
const WIDE =
  '| Station | Dish | Target | Activity | Downlink | Band | Round trip |\n|---|---|---|---|---|---|---|\n| North | 12 m | Probe | Tracking a distant probe with a long activity description | 2 Mb/s | X | 12 min |\n| North | 34 m | Moon | | 4 kb/s | Ka | 2 s |';
const COMPACT = '| Target | Downlink |\n|---|---|\n| Probe | 2 Mb/s |\n| Moon | 4 kb/s |';

test('overflowing rows expose every labeled value without horizontal scrolling', () => {
  const root = renderTable(WIDE);
  layout(root, 320);
  const probes = root.findAll((n) => String(n.type) === 'uitextview' && n.props.onLayout);
  if (probes.length > 0) {
    measure(root, [44, 30, 40, 45, 50, 25, 55, 40, 30, 35, 560, 40, 10, 40, 40, 30, 35, 0, 40, 12, 20]);
  }
  expect(root.findAll((n) => String(n.type) === 'gh-scroll')).toHaveLength(0);
  expect(rows(root)).toHaveLength(0);
  const labels = fields(root).map((field) => field.props.accessibilityLabel);
  expect(labels).toEqual([
    'Station: North',
    'Dish: 12 m',
    'Target: Probe',
    'Activity: Tracking a distant probe with a long activity description',
    'Downlink: 2 Mb/s',
    'Band: X',
    'Round trip: 12 min',
    'Station: North',
    'Dish: 34 m',
    'Target: Moon',
    'Activity: —',
    'Downlink: 4 kb/s',
    'Band: Ka',
    'Round trip: 2 s',
  ]);
  expect(fields(root).filter((field) => field.props.accessibilityRole === 'header')).toHaveLength(
    2
  );
  for (const field of fields(root)) expect(field.props.numberOfLines).toBeUndefined();
});

test('compact cells share aligned columns, including empty cells and GFM alignment markers', () => {
  const root = renderTable('| Target | Downlink |\n|:---:|---:|\n| Probe | |\n| Moon | 4 kb/s |');
  layout(root, 320);
  measure(root, [40, 60, 35, 0, 35, 45]);
  expect(root.findAll((n) => String(n.type) === 'gh-scroll')).toHaveLength(0);
  const grid = rows(root);
  expect(grid).toHaveLength(3);
  const widths = grid.map((row) =>
    row.children.map((cell) =>
      typeof cell === 'string' ? 0 : Number(flatten(cell.props.style).width)
    )
  );
  expect(widths[0]).toEqual(widths[1]);
  expect(widths[1]).toEqual(widths[2]);
  expect(widths[0].reduce<number>((sum, width) => sum + Number(width), 0)).toBe(319);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toEqual([
    'Target',
    'Downlink',
    'Target: Probe',
    'Downlink: —',
    'Target: Moon',
    'Downlink: 4 kb/s',
  ]);
  for (const field of fields(root)) {
    expect(flatten(field.props.style).textAlign).toBe('left');
    expect(field.props.numberOfLines).toBeUndefined();
  }
});

test('two columns with long content stack and become a table again when the container grows', () => {
  const root = renderTable(COMPACT);
  layout(root, 320);
  measure(root, [40, 60, 280, 100, 35, 45]);
  expect(rows(root)).toHaveLength(0);
  layout(root, 600);
  expect(rows(root)).toHaveLength(3);
  layout(root, 300);
  expect(rows(root)).toHaveLength(0);
});

test('streamed cell changes with stable AST keys remeasure in both directions', () => {
  const root = renderTable(COMPACT);
  layout(root, 320);
  measure(root, [40, 60, 35, 45, 35, 45]);
  expect(rows(root)).toHaveLength(3);
  if (!tree) throw new Error('table did not mount');
  const mounted = tree;
  const original: AstNode = root.findByType(MarkdownTable).props.node;
  // The shipped parser keys nodes by structural path, not their content.
  // Preserve those keys even when running against an unpatched dependency install.
  const changed = parser(
    COMPACT.replace('Probe', 'A distant probe with a long target description'),
    (nodes) => nodes,
    MarkdownIt({ typographer: true })
  ).find((node) => node.type === 'table');
  if (!changed) throw new Error('no updated table in AST');
  const preserveKeys = (node: AstNode, previous: AstNode) => {
    node.key = previous.key;
    node.children.forEach((child, index) => preserveKeys(child, previous.children[index]));
  };
  preserveKeys(changed, original);
  const update = (node: AstNode) => act(() => mounted.update(
    <MarkdownSurfaceContext.Provider value={undefined}>
      <MarkdownTable node={node} palette={palette} isDark={false} />
    </MarkdownSurfaceContext.Provider>
  ));

  update(changed);
  layout(root, 320);
  measure(root, [40, 60, 420, 45, 35, 45]);
  expect(rows(root)).toHaveLength(0);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toContain(
    'Target: A distant probe with a long target description'
  );
  update(original);
  layout(root, 320);
  measure(root, [40, 60, 35, 45, 35, 45]);
  expect(rows(root)).toHaveLength(3);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toContain('Target: Probe');
  update(structuredClone(original));
  expect(rows(root)).toHaveLength(3);
  expect(root.findAll((node) => String(node.type) === 'gh-scroll')).toHaveLength(0);
  const emphasized = structuredClone(original);
  const emphasize = (node: AstNode) => {
    if (node.type === 'text' && node.content === 'Probe') node.type = 'strong';
    node.children.forEach(emphasize);
  };
  emphasize(emphasized);
  update(emphasized);
  layout(root, 320);
  measure(root, [40, 60, 38, 45, 35, 45]);
  expect(rows(root)).toHaveLength(3);
});

test('the same compact content stacks when larger text no longer fits', () => {
  fontScale = 2;
  const root = renderTable(COMPACT);
  layout(root, 220);
  measure(root, [80, 120, 70, 90, 70, 90]);
  expect(rows(root)).toHaveLength(0);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toContain('Downlink: 4 kb/s');
});

test('measurement is hidden and non-interactive; repeated native callbacks do not duplicate fields', () => {
  const root = renderTable(COMPACT, 'table-surface');
  layout(root, 320);
  const probe = root.findAll((n) => String(n.type) === 'gh-scroll')[0];
  expect(probe.props.scrollEnabled).toBe(false);
  expect(probe.props.pointerEvents).toBe('none');
  expect(probe.props.accessibilityElementsHidden).toBe(true);
  expect(probe.props.importantForAccessibility).toBe('no-hide-descendants');
  expect(flatten(hosts(root, 'markdown-table')[0].props.style).backgroundColor).toBe(
    'table-surface'
  );
  measure(root, [40, 60, 35, 45, 35, 45]);
  expect(fields(root)).toHaveLength(6);
});

test('stacked cells keep inline code, links and emphasis, with a fallback for an unlabeled column', () => {
  const root = renderTable(
    '| | Value |\n|---|---|\n| `code` | [link](https://example.com) **bold** |\n| | |'
  );
  layout(root, 200);
  measure(root, [0, 40, 60, 200, 0, 0]);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toEqual([
    '1: code',
    'Value: link bold',
    '1: —',
    'Value: —',
  ]);
  expect(root.findAll((n) => String(n.type) === 'inline-code')).toHaveLength(1);
  expect(
    root.findAll((n) => String(n.type) === 'uitextview' && n.props.accessibilityRole === 'link')
  ).toHaveLength(1);
});

test('header-only tables and empty row headings keep their fields', () => {
  const root = renderTable('| First | Second |\n|---|---|\n| | 42 |');
  layout(root, 100);
  measure(root, [40, 50, 0, 20]);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toEqual(['First: —', 'Second: 42']);
  expect(fields(root).some((field) => field.props.accessibilityRole === 'header')).toBe(false);
});

test('a table with no body keeps its headers readable before and after measurement', () => {
  const root = renderTable('| First | Second |\n|---|---|');
  layout(root, 100);
  expect(fields(root)).toHaveLength(2);
  measure(root, [40, 50]);
  expect(fields(root).map((field) => field.props.accessibilityLabel)).toEqual(['First: First', 'Second: Second']);
});

test('SelectableMarkdownText hands its surface to the tables inside it, and none by default', () => {
  act(() => {
    tree = create(
      <SelectableMarkdownText isDark={false} surface="hsl(0 0% 7.8%)">
        {'| a |\n|---|\n| b |'}
      </SelectableMarkdownText>
    );
  });
  if (!tree) throw new Error('markdown did not mount');
  const mounted = tree;
  const markdown = () => mounted.root.findAll((n) => String(n.type) === 'markdown')[0];
  expect(markdown().props.surface).toBe('hsl(0 0% 7.8%)');
  expect(markdown().props.style.body).toMatchObject({ fontSize: 16, lineHeight: 24 });
  act(() => mounted.update(
    <SelectableMarkdownText isDark={false}>{'| a |\n|---|\n| b |'}</SelectableMarkdownText>
  ));
  expect(markdown().props.surface).toBeUndefined();
});

test('a list that reaches three digits gives its marker room at larger system text sizes', () => {
  fontScale = 2;
  act(() => {
    tree = create(<SelectableMarkdownText isDark>{'98. One\n99. Two\n100. Three'}</SelectableMarkdownText>);
  });
  const { props } = tree!.root.findByType('rntext' as never);
  expect(props.children).toBe('98.');
  expect(props.allowFontScaling).not.toBe(false);
  expect(flatten(props.style)).toMatchObject({ fontSize: 16, lineHeight: 24, width: 81 });
});
