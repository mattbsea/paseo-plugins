/**
 * Channel icon palette, Lucide name mapping, and theme-derived badge tints.
 * Pure — no React Native imports.
 */
import type { PluginTheme } from "@getpaseo/plugin";

export type ChannelTint = "green" | "blue" | "warn" | "danger" | "neutral";

export interface ChannelIconOption {
  /** Value saved in `channel.md` (lowercase kebab-case). */
  id: string;
  /** Lucide component name accepted by Paseo's `<Icon name={...} />`. */
  lucide: string;
  label: string;
  tint: ChannelTint;
}

export const CHANNEL_ICON_OPTIONS: readonly ChannelIconOption[] = [
  { id: "hash", lucide: "Hash", label: "Hash", tint: "neutral" },
  { id: "inbox", lucide: "Inbox", label: "Inbox", tint: "neutral" },
  { id: "sprout", lucide: "Sprout", label: "Sprout", tint: "green" },
  { id: "leaf", lucide: "Leaf", label: "Leaf", tint: "green" },
  { id: "shopping-cart", lucide: "ShoppingCart", label: "Shop", tint: "blue" },
  { id: "dollar-sign", lucide: "DollarSign", label: "Money", tint: "warn" },
  { id: "plane", lucide: "Plane", label: "Travel", tint: "danger" },
  { id: "home", lucide: "Home", label: "Home", tint: "warn" },
  { id: "code", lucide: "Code", label: "Code", tint: "blue" },
  { id: "terminal", lucide: "Terminal", label: "Terminal", tint: "blue" },
  { id: "wrench", lucide: "Wrench", label: "Tools", tint: "blue" },
  { id: "book", lucide: "Book", label: "Book", tint: "green" },
  { id: "briefcase", lucide: "Briefcase", label: "Work", tint: "warn" },
  { id: "globe", lucide: "Globe", label: "Web", tint: "blue" },
  { id: "heart", lucide: "Heart", label: "Personal", tint: "danger" },
  { id: "folder", lucide: "Folder", label: "Folder", tint: "neutral" },
  { id: "sparkles", lucide: "Sparkles", label: "Ideas", tint: "danger" },
];

const BY_ID = new Map<string, ChannelIconOption>(CHANNEL_ICON_OPTIONS.map((option) => [option.id, option]));

/** Converts `shopping-cart` or `DollarSign` into a PascalCase Lucide name. */
export function channelLucideName(icon: string): string {
  const trimmed = icon.trim();
  if (trimmed === "") return "Hash";
  const known = BY_ID.get(trimmed.toLowerCase());
  if (known !== undefined) return known.lucide;
  if (!/[-_\s]/.test(trimmed) && /^[A-Z]/.test(trimmed)) return trimmed;
  return trimmed
    .split(/[-_\s]+/)
    .filter((part) => part !== "")
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join("");
}

export function withAlpha(color: string, hexAlpha: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${hexAlpha}` : color;
}

export function channelBadgeColors(theme: PluginTheme, icon: string): { background: string; color: string } {
  const tint: ChannelTint = BY_ID.get(icon.trim().toLowerCase())?.tint ?? "neutral";
  const { colors } = theme;
  switch (tint) {
    case "green":
      return { background: withAlpha(colors.statusSuccess, "26"), color: colors.statusSuccess };
    case "blue":
      return { background: withAlpha(colors.accent, "26"), color: colors.accent };
    case "warn":
      return { background: withAlpha(colors.statusWarning, "26"), color: colors.statusWarning };
    case "danger":
      return { background: withAlpha(colors.statusDanger, "26"), color: colors.statusDanger };
    default:
      return { background: colors.surface2, color: colors.foregroundMuted };
  }
}
