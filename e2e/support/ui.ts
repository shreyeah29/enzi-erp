import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { fx } from './fixture.js';

/** Staff sign-in (Back Office, Store, Field share the same form): email and password, no MFA for seeded users. */
export async function signIn(page: Page, email: string) {
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(fx().password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A form control by its visible label; Mantine appends " *" to required labels. */
export const field = (scope: Page | Locator, label: string) =>
  scope.getByLabel(new RegExp(`^${escape(label)}( \\*)?$`)).first();

/**
 * Pick an option in a Mantine Select (searchable or not) by its label. Searchable selects are typed into first:
 * option lists can be long on a shared test database.
 */
export async function choose(
  page: Page,
  label: string | Locator,
  search: string,
  option: string | RegExp = search,
) {
  const input = typeof label === 'string' ? field(page, label) : label;
  await input.click();
  if ((await input.getAttribute('readonly')) === null) await input.fill(search);
  await page.getByRole('option', { name: option }).first().click();
}

/** ₹ amounts as the apps print them (en-IN grouping, optional paise). */
export const inr = (n: number) => new RegExp(`₹\\s?${n.toLocaleString('en-IN')}(\\.00)?(?!\\d)`);

/**
 * WCAG 2.1 A/AA automated check (spec §15 "Accessibility"). Fails on serious and critical violations; moderate and
 * minor ones are attached to the report for the manual pass.
 */
export async function expectAccessible(page: Page, name: string, opts: { exclude?: string[] } = {}) {
  // Scan the settled screen, not a loading placeholder: transient states make results flaky.
  await expect(page.locator('.loading, .mantine-Loader-root')).toHaveCount(0);
  // ...not in a hover state left by the last click (results must not depend on where the pointer rests)...
  await page.mouse.move(0, 0);
  // ...and not mid-transition (a toast fading in measures as near-invisible text).
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity),
  );
  let builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
  for (const sel of opts.exclude ?? []) builder = builder.exclude(sel);
  const result = await builder.analyze();
  const blocking = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const others = result.violations.filter((v) => !blocking.includes(v));
  if (others.length && process.env.E2E_AXE_LOG)
    process.stdout.write(`[axe] ${name}\n  ${others.map(summary).join('\n  ')}\n`);
  if (others.length)
    await test.info().attach(`${name}: other axe findings`, {
      body: others.map(summary).join('\n'),
      contentType: 'text/plain',
    });
  expect(blocking.map(summary), `serious / critical axe violations on ${name}`).toEqual([]);
}

const summary = (v: {
  id: string;
  impact?: string | null;
  help: string;
  nodes: { target: unknown; failureSummary?: string }[];
}) =>
  `${v.impact} ${v.id}: ${v.help} (${v.nodes
    .slice(0, 5)
    .map(
      (n) =>
        `${JSON.stringify(n.target)}${n.failureSummary ? ` - ${n.failureSummary.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
    )
    .join(', ')}${v.nodes.length > 5 ? `, … ${v.nodes.length} nodes` : ''})`;
