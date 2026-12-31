/**
 * Reads scaled typography from `theme.fontSize` when the Paseo host provides
 * it (0.22.4+), falling back to Paseo's default numeric sizes on older types
 * (`@getpaseo/plugin@0.21.1` does not declare `fontSize` on `PluginTheme`).
 */
import type { PluginTheme } from "@getpaseo/plugin";

export interface ThemeFontSizes {
  readonly sm?: number;
  readonly base?: number;
  readonly lg?: number;
  readonly xl?: number;
  readonly "2xl"?: number;
  readonly "3xl"?: number;
  readonly "4xl"?: number;
  readonly content?: number;
  readonly code?: number;
}

export interface FontScale {
  readonly micro: number;
  readonly caption: number;
  readonly small: number;
  readonly body: number;
  readonly content: number;
  readonly subtitle: number;
  readonly heading: number;
  readonly display: number;
  readonly code: number;
}

export function fontSizes(theme: PluginTheme): FontScale {
  const fs = (theme as PluginTheme & { readonly fontSize?: ThemeFontSizes }).fontSize;
  const sm = fs?.sm ?? 12;
  const base = fs?.base ?? 14;
  return {
    micro: Math.max(10, sm - 1),
    caption: sm,
    small: Math.max(11, base - 1),
    body: base,
    content: fs?.content ?? 15,
    subtitle: fs?.lg ?? 16,
    heading: fs?.xl ?? 18,
    display: fs?.["3xl"] ?? 22,
    code: fs?.code ?? 13,
  };
}

export function lineHeightFor(size: number): number {
  return Math.round(size * 1.42);
}
