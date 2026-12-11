import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { AstNode } from './markdown-table';
import type { MarkdownPalette } from './markdown-theme';

// The Android adapter uses RN Text, not UITextView. Only native hosts are stubbed.
const host = (name: string) => function NativeHost({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
  return React.createElement(name, props, children);
};
let fontScale = 1;
mock.module('react-native', () => ({
  View: host('view'),
  Text: host('text'),
  Platform: { OS: 'android' },
  UIManager: { hasViewManagerConfig: () => false },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale }),
}));
mock.module('react-native-uitextview', () => ({
  UITextView: () => {
    throw new Error('Android must not use UITextView');
  },
}));
mock.module('react-native-gesture-handler', () => ({ ScrollView: host('scroll') }));
mock.module('@/components/markdown/inline-code', () => ({ InlineCode: host('code') }));
mock.module('@/components/markdown/math', () => ({ InlineMath: host('math') }));
mock.module('@/lib/utils/open-link', () => ({ openExternalLink: () => {} }));
mock.module('@/lib/utils/fonts', () => ({
  FONT_FAMILY: { regular: 'regular', medium: 'medium', semibold: 'semibold' },
}));
let MarkdownTable: typeof import('./markdown-table').MarkdownTable;
let tree: ReactTestRenderer | undefined;
beforeAll(async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  ({ MarkdownTable } = await import('./markdown-table'));
});
afterEach(() => act(() => tree?.unmount()));
const cell = (content: string, key: string): AstNode => ({
  key,
  type: 'td',
  index: 0,
  content,
  children: [],
});
const node: AstNode = {
  key: 'table',
  type: 'table',
  index: 0,
  children: [
    {
      key: 'head',
      type: 'thead',
      index: 0,
      children: [
        {
          key: 'hrow',
          type: 'tr',
          index: 0,
          children: [cell('Target', 'h0'), cell('Downlink', 'h1')],
        },
      ],
    },
    {
      key: 'body',
      type: 'tbody',
      index: 0,
      children: [
        { key: 'row', type: 'tr', index: 0, children: [cell('Probe', 'b0'), cell('', 'b1')] },
      ],
    },
  ],
};
const palette: MarkdownPalette = {
  text: 'ink',
  strong: 'hsl(0 0% 12.2%)',
  em: 'ink',
  muted: 'hsl(0 0% 40%)',
  mutedDecoration: 'muted',
  border: 'hsl(0 0% 86.4%)',
  link: 'hsl(208.9 82.5% 50.1%)',
  linkDecoration: 'link',
  bulletMarker: 'ink',
  orderedMarker: 'ink',
  tableHeader: 'hsl(0 0% 92.9%)',
  tableBody: 'hsl(0 0% 100%)',
  codeFrame: 'hsl(0 0% 95.7%)',
  codeBody: 'hsl(0 0% 100%)',
  inlineCodeBg: 'hsl(0 0% 95.7%)',
  inlineCodeBorder: 'edge',
  swatchChecker: 'body',
  swatchRing: 'edge',
  imageOutline: 'edge',
};

test('Android shares compact column widths, stacks on overflow and remeasures after text scaling', () => {
  let current = node;
  const element = () => <MarkdownTable node={current} palette={palette} isDark={false} />;
  act(() => {
    tree = create(element());
  });
  if (!tree) throw new Error('table did not mount');
  const mounted = tree;
  const root = mounted.root;
  const frame = () =>
    root.find((n) => typeof n.type === 'string' && n.props.testID === 'markdown-table');
  const layout = (width: number) =>
    act(() => frame().props.onLayout({ nativeEvent: { layout: { width } } }));
  const measure = (widths: number[]) => {
    const probes = root
      .findAll((n) => String(n.type) === 'scroll')[0]
      .findAll((n) => String(n.type) === 'text' && n.props.onLayout);
    expect(probes).toHaveLength(4);
    act(() =>
      probes.forEach((probe, i) =>
        probe.props.onLayout({ nativeEvent: { layout: { width: widths[i] } } })
      )
    );
  };
  const rows = () =>
    root.findAll((n) => String(n.type) === 'view' && n.props.style.flexDirection === 'row');
  layout(320);
  measure([40, 60, 35, 0]);
  expect(rows()).toHaveLength(2);
  expect(root.findAll((n) => String(n.type) === 'scroll')).toHaveLength(0);
  layout(130);
  expect(rows()).toHaveLength(0);
  expect(
    root
      .findAll((n) => String(n.type) === 'text' && n.props.accessibilityLabel)
      .map((n) => n.props.accessibilityLabel)
  ).toEqual(['Target: Probe', 'Downlink: —']);
  current = structuredClone(node);
  current.children[1].children[0].children[0].content = 'A distant probe with a long target description';
  act(() => mounted.update(element()));
  layout(320);
  measure([40, 60, 420, 0]);
  expect(rows()).toHaveLength(0);
  current = node;
  act(() => mounted.update(element()));
  layout(320);
  measure([40, 60, 35, 0]);
  expect(rows()).toHaveLength(2);
  fontScale = 2;
  act(() => mounted.update(element()));
  layout(230);
  measure([80, 120, 70, 0]);
  expect(rows()).toHaveLength(0);
  expect(root.findAll((n) => String(n.type) === 'scroll')).toHaveLength(0);
});
