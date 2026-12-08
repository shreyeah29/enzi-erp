import type { CSSVariablesResolver, MantineColorsTuple } from '@mantine/core';

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const darken = (hex: string, by: number) =>
  `#${[1, 3, 5]
    .map((i) =>
      Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - by))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;

/**
 * Text colour for a "light" variant (alerts, badges, active nav links) that keeps WCAG AA (4.5:1) on the tinted
 * background. Starts from shade 9 and darkens it until it passes against shade 1, which is darker than the tint.
 */
export function readableOnTint(colors: MantineColorsTuple): string {
  let color = colors[9];
  for (let step = 0; step < 20 && contrastRatio(color, colors[1]) < 4.6; step++) color = darken(color, 0.06);
  return color;
}

/**
 * Light-scheme overrides that bring Mantine's defaults up to WCAG AA:
 * - "dimmed" text is gray.6 (about 3.3:1 on white); gray.7 is about 7:1;
 * - light-variant and coloured text is shade 8 or 9, under 4.5:1 for yellow, orange, lime, green and teal.
 */
export const cssVariablesResolver: CSSVariablesResolver = (theme) => ({
  variables: {},
  light: {
    '--mantine-color-dimmed': 'var(--mantine-color-gray-7)',
    ...Object.fromEntries(
      Object.entries(theme.colors).flatMap(([name, tuple]) => {
        const readable = readableOnTint(tuple);
        // `-text` is what <Text c="green"> and anchors use; the tinted-background colour also passes on white.
        return [
          [`--mantine-color-${name}-light-color`, readable],
          [`--mantine-color-${name}-text`, readable],
        ];
      }),
    ),
  },
  dark: {},
});
