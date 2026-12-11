/**
 * KRTX-5564: in a thread with the `···` menu, the sub-agent count is that
 * menu's Subagents item, so the header holds no count chip and the title
 * keeps the width. The link up to the parent stays. A thread with no `···`
 * (a Bot chat) keeps the count chip: its sub-agent list stays reachable.
 * Real: the chip. Stubbed: its primitives.
 */
import { afterEach, expect, test } from 'bun:test';
import type { ProjectSession } from '@/lib/projects/projects-client';
import type { SubAgentRelation } from '@/lib/session/sub-agents';
import { mockGraph } from '@/lib/testing/mock-graph';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

const host =
  (name: string) =>
  ({ children, ...props }: { children?: React.ReactNode }) =>
    React.createElement(name, props, children);

await mockGraph(['components/session/SubAgentHeaderChip.tsx'], [], {
  'react-native': { View: host('view') },
  'components/kortix/pressable-surface': { PressableSurface: host('chip') },
  'components/ui/icon': { Icon: host('icon') },
  'components/ui/text': { Text: host('text') },
  'lib/icons': { ArrowElbowLeftUpIcon: 'up', TreeStructureIcon: 'tree' },
});
const { SubAgentHeaderChip } = await import('./SubAgentHeaderChip');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

const noop = () => {};
const parentOf3: SubAgentRelation = { type: 'parent', count: 3 };
const childOf: SubAgentRelation = {
  type: 'child',
  parent: { session_id: 's-0' } as ProjectSession,
  parentTitle: 'Plan',
};

function chipLabel(element: React.ReactElement): string | null {
  act(() => {
    tree = create(element);
  });
  const chips = tree?.root.findAll((node) => String(node.type) === 'chip') ?? [];
  return chips.length
    ? (chips[0].props as { accessibilityLabel: string }).accessibilityLabel
    : null;
}

test('with the ··· menu, a thread with sub-agents shows no count chip in the header', () => {
  expect(
    chipLabel(<SubAgentHeaderChip relation={parentOf3} countInMenu onPress={noop} />),
  ).toBeNull();
});

test('with the ··· menu, a sub-agent keeps its link up to the parent', () => {
  expect(chipLabel(<SubAgentHeaderChip relation={childOf} countInMenu onPress={noop} />)).toBe(
    'Sub-agent of Plan',
  );
});

test('with no ··· menu (a Bot chat), the count chip stays', () => {
  expect(chipLabel(<SubAgentHeaderChip relation={parentOf3} onPress={noop} />)).toBe(
    '3 sub-agents',
  );
});
