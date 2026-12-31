import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";

import { parseMarkdown, type Block } from "./markdown-parse";
import { fontSizes, lineHeightFor } from "./type-scale";
import { MONOSPACE } from "./ui";

type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; url: string };

const INLINE_PATTERN = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;

function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const start = match.index ?? 0;
    if (start > cursor) tokens.push({ kind: "text", text: text.slice(cursor, start) });
    const whole = match[0];
    if (whole.startsWith("`")) {
      tokens.push({ kind: "code", text: whole.slice(1, -1) });
    } else if (whole.startsWith("**")) {
      tokens.push({ kind: "bold", text: whole.slice(2, -2) });
    } else if (match[2] !== undefined && match[3] !== undefined) {
      tokens.push({ kind: "link", text: match[2], url: match[3] });
    } else {
      tokens.push({ kind: "text", text: whole });
    }
    cursor = start + whole.length;
  }
  if (cursor < text.length) tokens.push({ kind: "text", text: text.slice(cursor) });
  return tokens;
}

interface MarkdownStyles {
  paragraph: object;
  heading: object;
  headingLarge: object;
  listRow: object;
  listMarker: object;
  listText: object;
  codeBlock: object;
  codeText: object;
  quote: object;
  rule: object;
  bold: object;
  inlineCode: object;
  link: object;
  table: object;
  tableRow: object;
  tableCell: object;
  tableHeader: object;
}

function useMarkdownStyles(theme: PluginTheme, fontSize: number): MarkdownStyles {
  return useMemo(
    () => ({
      paragraph: { color: theme.colors.foreground, fontSize, lineHeight: lineHeightFor(fontSize) },
      heading: { color: theme.colors.foreground, fontSize: fontSize + 1, fontWeight: "600" as const, marginTop: 4 },
      headingLarge: { color: theme.colors.foreground, fontSize: fontSize + 3, fontWeight: "700" as const, marginTop: 6 },
      listRow: { flexDirection: "row" as const, gap: 6 },
      listMarker: { color: theme.colors.foregroundMuted, fontSize, lineHeight: lineHeightFor(fontSize) },
      listText: { flex: 1 },
      codeBlock: {
        backgroundColor: theme.colors.surface2,
        borderRadius: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
      },
      codeText: { color: theme.colors.foreground, fontFamily: MONOSPACE, fontSize: Math.max(11, fontSize - 1) },
      quote: { borderLeftWidth: 3, borderLeftColor: theme.colors.border, paddingLeft: 10, gap: 6 },
      rule: { height: 1, backgroundColor: theme.colors.border, marginVertical: 4 },
      bold: { fontWeight: "700" as const },
      inlineCode: {
        fontFamily: MONOSPACE,
        backgroundColor: theme.colors.surface2,
        color: theme.colors.foreground,
        fontSize: Math.max(11, fontSize - 1),
      },
      link: { color: theme.colors.accent, textDecorationLine: "underline" as const },
      table: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: 6 },
      tableRow: { flexDirection: "row" as const, borderBottomWidth: 1, borderBottomColor: theme.colors.border },
      tableCell: { flex: 1, paddingHorizontal: 8, paddingVertical: 4 },
      tableHeader: { fontWeight: "600" as const },
    }),
    [theme, fontSize],
  );
}

function renderInline(text: string, styles: MarkdownStyles, onOpenLink: (url: string) => void): ReactNode[] {
  return tokenizeInline(text).map((token, index) => {
    switch (token.kind) {
      case "text":
        return token.text;
      case "code":
        return (
          <Text key={index} style={styles.inlineCode}>
            {token.text}
          </Text>
        );
      case "bold":
        return (
          <Text key={index} style={styles.bold}>
            {token.text}
          </Text>
        );
      case "link":
        return (
          <Text key={index} accessibilityRole="link" style={styles.link} onPress={() => onOpenLink(token.url)}>
            {token.text}
          </Text>
        );
    }
  });
}

function renderBlocks(blocks: Block[], styles: MarkdownStyles, onOpenLink: (url: string) => void): ReactNode[] {
  return blocks.map((block, index) => {
    switch (block.kind) {
      case "heading":
        return (
          <Text key={index} accessibilityRole="header" style={block.level <= 2 ? styles.headingLarge : styles.heading}>
            {renderInline(block.text, styles, onOpenLink)}
          </Text>
        );
      case "list":
        return (
          <View key={index}>
            {block.items.map((item, itemIndex) => (
              <View key={itemIndex} style={[styles.listRow, { paddingLeft: item.depth * 14 }]}>
                <Text style={styles.listMarker}>{item.marker}</Text>
                <Text style={[styles.paragraph, styles.listText]}>{renderInline(item.text, styles, onOpenLink)}</Text>
              </View>
            ))}
          </View>
        );
      case "code":
        return (
          <View key={index} style={styles.codeBlock}>
            <Text selectable style={styles.codeText}>
              {block.text}
            </Text>
          </View>
        );
      case "quote":
        return (
          <View key={index} style={styles.quote}>
            {renderBlocks(block.blocks, styles, onOpenLink)}
          </View>
        );
      case "rule":
        return <View key={index} style={styles.rule} />;
      case "table":
        return (
          <View key={index} style={styles.table}>
            {[block.header, ...block.rows].map((cells, rowIndex) => (
              <View key={rowIndex} style={styles.tableRow}>
                {cells.map((cell, cellIndex) => (
                  <View key={cellIndex} style={styles.tableCell}>
                    <Text style={[styles.paragraph, rowIndex === 0 ? styles.tableHeader : null]}>
                      {renderInline(cell, styles, onOpenLink)}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        );
      case "paragraph":
        return (
          <Text key={index} selectable style={styles.paragraph}>
            {renderInline(block.text, styles, onOpenLink)}
          </Text>
        );
    }
  });
}

export function Markdown({
  source,
  theme,
  onOpenLink,
}: {
  source: string;
  theme: PluginTheme;
  onOpenLink: (url: string) => void;
}) {
  const fonts = fontSizes(theme);
  const styles = useMarkdownStyles(theme, fonts.content);
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <View style={{ gap: 6 }}>{renderBlocks(blocks, styles, onOpenLink)}</View>;
}
