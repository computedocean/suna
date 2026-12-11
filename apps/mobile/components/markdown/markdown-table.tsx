import React, { createContext, useContext, useMemo, useState } from 'react';
import { View, useWindowDimensions } from 'react-native';
import { ScrollView as GHScrollView } from 'react-native-gesture-handler';

import { InlineCode } from '@/components/markdown/inline-code';
import { InlineMath } from '@/components/markdown/math';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { openExternalLink } from '@/lib/utils/open-link';
import type { MarkdownPalette } from '@/components/markdown/markdown-theme';
import { FONT_FAMILY } from '@/lib/utils/fonts';
import { MARKDOWN_BORDER_WIDTH, RADIUS, TYPE } from '@/lib/markdown/markdown-layout';
import {
  nodeText,
  TABLE_CELL_PADDING_X,
  TABLE_CELL_PADDING_Y,
  fitColumnWidths,
  tableSections,
  type TableSection,
} from '@/lib/markdown/table-layout';

export type AstNode = {
  key: string;
  type: string;
  content?: string;
  sourceInfo?: string;
  markup?: string;
  index: number;
  attributes?: Record<string, unknown>;
  children: AstNode[];
};

/** `SelectableMarkdownTextProps.surface`, for the tables below. */
export const MarkdownSurfaceContext = createContext<string | undefined>(undefined);

/** Inline content of a table cell: bold, italic, strike, code, links. */
function renderCellContent(cell: AstNode, isDark: boolean, palette: MarkdownPalette): React.ReactNode {
  const inline = cell.children ?? [];
  // Cells usually hold one wrapper node around the actual inline content.
  const nodes = inline.length === 1 && inline[0].children?.length ? inline[0].children : inline;
  if (nodes.length === 0) return nodeText(cell);

  return nodes.map((n, i) => {
    switch (n.type) {
      case 'text':
        return n.content ?? '';
      case 'softbreak':
      case 'hardbreak':
        return '\n';
      case 'strong':
        return (
          <MarkdownText key={i} style={{ fontFamily: FONT_FAMILY.semibold, fontWeight: '600', color: palette.strong }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 'em':
        return (
          <MarkdownText key={i} style={{ fontStyle: 'italic', color: palette.em }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 's':
        return (
          <MarkdownText key={i} style={{ textDecorationLine: 'line-through', color: palette.muted }}>
            {nodeText(n)}
          </MarkdownText>
        );
      case 'code_inline':
        return <InlineCode key={i} code={n.content ?? ''} isDark={isDark} line={TYPE.sm} />;
      case 'math_inline':
        return (
          <InlineMath key={i} tex={n.content ?? ''} isDark={isDark} fontSize={TYPE.sm.fontSize} color={palette.strong} />
        );
      case 'link':
        return (
          <MarkdownText
            key={i}
            accessibilityRole="link"
            style={{
              color: palette.link,
              fontFamily: FONT_FAMILY.medium,
              fontWeight: '500',
              textDecorationLine: 'underline',
              textDecorationColor: palette.linkDecoration,
            }}
            onPress={() => openExternalLink(n.attributes?.href)}
          >
            {nodeText(n)}
          </MarkdownText>
        );
      default:
        return nodeText(n);
    }
  });
}

/** Native text measurement decides the mode; the estimate used by GenUI stays separate. */
export function MarkdownTable({
  node,
  palette,
  isDark,
}: {
  node: AstNode;
  palette: MarkdownPalette;
  isDark: boolean;
}) {
  const { fontScale } = useWindowDimensions();
  // Parser keys follow structural paths, so text and inline formatting must also invalidate widths.
  return (
    <MeasuredTable key={`${fontScale}:${JSON.stringify(node)}`} node={node} palette={palette} isDark={isDark} />
  );
}

function MeasuredTable({
  node,
  palette,
  isDark,
}: {
  node: AstNode;
  palette: MarkdownPalette;
  isDark: boolean;
}) {
  const fill = useContext(MarkdownSurfaceContext) ?? palette.tableBody;
  const [viewport, setViewport] = useState(0);
  const [measured, setMeasured] = useState<Record<string, number>>({});
  const sections = useMemo(() => tableSections(node), [node]);
  const colCount = Math.max(0, ...sections.flatMap((s) => s.rows.map((r) => r.length)));
  const cells = sections.flatMap((s) => s.rows.flat());
  const ready = cells.every((cell) => measured[cell.key] !== undefined);
  const widths = Array.from({ length: colCount }, (_, col) =>
    Math.ceil(
      Math.max(0, ...sections.flatMap((s) => s.rows.map((row) => measured[row[col]?.key] ?? 0))) +
        2 * TABLE_CELL_PADDING_X +
        MARKDOWN_BORDER_WIDTH
    )
  );
  const fits = ready && viewport > 0 && widths.reduce((sum, width) => sum + width, 0) <= viewport;
  const colWidths = fitColumnWidths(widths, viewport);
  const body = sections.filter((section) => !section.isHeader);
  const headers = sections.find((s) => s.isHeader)?.rows[0] ?? [];
  const label = (col: number) => nodeText(headers[col]).trim() || String(col + 1);
  const textStyle = { ...TYPE.sm, fontFamily: FONT_FAMILY.regular, color: palette.strong };
  if (colCount === 0) return <View />;

  return (
    <View
      testID="markdown-table"
      onLayout={(e) => setViewport(e.nativeEvent.layout.width - 2 * MARKDOWN_BORDER_WIDTH)}
      style={{
        borderWidth: MARKDOWN_BORDER_WIDTH,
        borderColor: palette.border,
        borderRadius: RADIUS.sm,
        backgroundColor: fill,
      }}>
      {!ready && viewport > 0 ? (
        // A horizontal content box gives text its intrinsic width on both native engines.
        // It is invisible, non-interactive and absent from the accessibility tree.
        <GHScrollView
          horizontal
          scrollEnabled={false}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{ position: 'absolute', height: 1, width: '100%', opacity: 0 }}>
          {sections.flatMap((section) =>
            section.rows.flatMap((row) =>
              row.map((cell) => (
                <MarkdownText
                  key={cell.key}
                  style={{
                    ...textStyle,
                    fontFamily: section.isHeader ? FONT_FAMILY.semibold : FONT_FAMILY.regular,
                    fontWeight: section.isHeader ? '600' : '400',
                  }}
                  onLayout={(e) => {
                    const width = e.nativeEvent.layout.width;
                    setMeasured((previous) =>
                      previous[cell.key] === width ? previous : { ...previous, [cell.key]: width }
                    );
                  }}>
                  {renderCellContent(cell, isDark, palette)}
                </MarkdownText>
              ))
            )
          )}
        </GHScrollView>
      ) : null}
      {fits
        ? sections.flatMap((section, sIdx) =>
            section.rows.map((row, rIdx) => (
              <View
                key={`${sIdx}-${rIdx}`}
                style={{
                  flexDirection: 'row',
                  borderTopWidth: sIdx + rIdx > 0 ? MARKDOWN_BORDER_WIDTH : 0,
                  borderTopColor: palette.border,
                  backgroundColor: section.isHeader ? palette.tableHeader : undefined,
                }}>
                {Array.from({ length: colCount }, (_, col) => (
                  <View
                    key={col}
                    style={{
                      width: colWidths[col],
                      alignItems: 'flex-start',
                      borderLeftWidth: col > 0 ? MARKDOWN_BORDER_WIDTH : 0,
                      borderLeftColor: palette.border,
                      paddingHorizontal: TABLE_CELL_PADDING_X,
                      paddingVertical: TABLE_CELL_PADDING_Y,
                    }}>
                    <MarkdownText
                      selectable
                      accessibilityRole={section.isHeader ? 'header' : undefined}
                      accessibilityLabel={
                        section.isHeader
                          ? label(col)
                          : `${label(col)}: ${nodeText(row[col]) || '—'}`
                      }
                      style={{
                        ...textStyle,
                        fontFamily: section.isHeader ? FONT_FAMILY.semibold : FONT_FAMILY.regular,
                        fontWeight: section.isHeader ? '600' : '400',
                        textAlign: 'left',
                        maxWidth: '100%',
                      }}>
                      {row[col] && nodeText(row[col]) ? renderCellContent(row[col], isDark, palette) : '—'}
                    </MarkdownText>
                  </View>
                ))}
              </View>
            ))
          )
        : (body.length ? body : sections)
            .flatMap((section, sIdx) =>
              section.rows.map((row, rIdx) => (
                <View
                  key={`${sIdx}-${rIdx}`}
                  style={{
                    padding: TABLE_CELL_PADDING_X,
                    gap: TABLE_CELL_PADDING_Y,
                    borderTopWidth: sIdx + rIdx > 0 ? MARKDOWN_BORDER_WIDTH : 0,
                    borderTopColor: palette.border,
                  }}>
                  {Array.from({ length: colCount }, (_, col) => (
                    <MarkdownText
                      key={col}
                      selectable
                      accessibilityRole={
                        col === 0 && nodeText(row[0]).trim() ? 'header' : undefined
                      }
                      accessibilityLabel={`${label(col)}: ${nodeText(row[col]) || '—'}`}
                      style={{
                        ...textStyle,
                        maxWidth: '100%',
                        fontFamily:
                          col === 0 && nodeText(row[0]).trim()
                            ? FONT_FAMILY.semibold
                            : FONT_FAMILY.regular,
                      }}>
                      <MarkdownText
                        style={{
                          fontFamily: FONT_FAMILY.medium,
                          fontWeight: '500',
                          color: palette.muted,
                        }}>
                        {label(col)}:{' '}
                      </MarkdownText>
                      {row[col] && nodeText(row[col])
                        ? renderCellContent(row[col], isDark, palette)
                        : '—'}
                    </MarkdownText>
                  ))}
                </View>
              ))
            )}
    </View>
  );
}
