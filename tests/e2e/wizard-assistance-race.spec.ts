import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// Monte le vrai wizard avec React dans Chrome ; seules ses actions serveur
// sont remplacées par des promesses contrôlées. Aucune base ni réseau utilisés.
const localRequire = createRequire(resolve('package.json'));
const requireFromTsx = createRequire(localRequire.resolve('tsx/package.json'));
const build = requireFromTsx('esbuild').build as (options: Record<string, unknown>) => Promise<{ outputFiles: { text: string }[] }>;

interface BrowserAssistanceFixture {
  pending: { payload: { startDate: string }; resolve: (result: unknown) => void; reject: (error: Error) => void }[];
}

declare global {
  interface Window { tempoAssistanceFixture: BrowserAssistanceFixture }
}

let bundle: string;
test.beforeAll(async () => {
  const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { LeaveWizard } from ${JSON.stringify(resolve('src/app/(app)/poser/wizard.tsx'))};
    window.tempoAssistanceFixture = { pending: [] };
    createRoot(document.getElementById('app')).render(React.createElement(LeaveWizard, {
      today: '2026-09-05', firstName: 'Test', colleagues: [],
      initial: { leaveTypeId: 'test-type', startDate: '2026-09-07', endDate: '2026-09-07' },
      leaveTypes: [{ id: 'test-type', code: 'CP', label: 'Congé synthétique', description: null,
        color: '#123456', requiresBalance: false, available: null, privacyLevel: 'PUBLIC', hints: [] }]
    }));
  `;
  const output = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: 'js' },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'synthetic-server-actions',
      setup(plugin: {
        onResolve: (options: { filter: RegExp }, callback: (args: { path: string; importer: string }) => unknown) => void;
        onLoad: (options: { filter: RegExp; namespace: string }, callback: (args: { path: string }) => unknown) => void;
      }) {
        plugin.onResolve({ filter: /^next\/link$/ }, () => ({ path: 'link', namespace: 'synthetic' }));
        plugin.onResolve({ filter: /^\.\/actions$/ }, (args) => args.importer.endsWith('/poser/wizard.tsx')
          ? { path: 'actions', namespace: 'synthetic' } : undefined);
        plugin.onLoad({ filter: /.*/, namespace: 'synthetic' }, ({ path }) => ({
          loader: 'js',
          contents: path === 'link' ? 'export default function Link(props) { return props.children; }' : `
            export async function simulateAction() { return { ok: true, result: {
              duration: { chargedDays: 1, calendarDays: 1, holidaysSkipped: [], nonWorkingSkipped: 0 },
              perYear: [{ year: 2026, quantity: 1 }], balance: null, policyNotices: [],
              coverage: { blocked: false, alerts: [], worst: null }
            } }; }
            export function backupSuggestionsAction(payload) {
              return new Promise((resolve, reject) => window.tempoAssistanceFixture.pending.push({ payload, resolve, reject }));
            }
            export async function leaveAlternativesAction() { return { ok: true, result: [] }; }
            export async function submitLeaveAction() { throw new Error('Soumission interdite dans cette fixture'); }
          `,
        }));
      },
    }],
  });
  bundle = output.outputFiles[0].text;
});

for (const staleOutcome of ['success', 'error'] as const) {
  test(`une réponse relais ancienne (${staleOutcome}) n’efface pas le résultat de la recherche la plus récente`, async ({ page }) => {
    await page.setContent('<html lang="fr"><body><div id="app"></div></body></html>');
    await page.addScriptTag({ content: bundle });
    const next = page.getByRole('button', { name: 'Continuer', exact: true });
    await next.click();
    await next.click();
    await next.click();
    await expect.poll(() => page.evaluate(() => window.tempoAssistanceFixture.pending.length)).toBe(1);

    // Retour dans l'étape précédente puis nouvelle consultation : même plage,
    // nouvelle lecture du serveur, alors que la première est encore en vol.
    await page.getByRole('button', { name: 'Équipe', exact: true }).click();
    await next.click();
    await expect.poll(() => page.evaluate(() => window.tempoAssistanceFixture.pending.length)).toBe(2);
    await page.evaluate(() => {
      const pending = window.tempoAssistanceFixture.pending;
      if (pending[1].payload.startDate !== '2026-09-07') throw new Error('Deuxième recherche mal datée');
      pending[1].resolve({ ok: true, result: { canView: true, truncated: false, colleagues: [{
        id: 'current-backup', name: 'Relais actuel', availabilityKnown: true,
        total: 2, available: 2, tentative: 0, unavailable: 0, conflicts: [],
      }] } });
    });
    await page.getByLabel('Personne de relais', { exact: false }).selectOption('current-backup');
    await expect(page.getByText('Ce relais est disponible sur les demi-journées de votre absence.')).toBeVisible();

    await page.evaluate((outcome) => {
      const stale = window.tempoAssistanceFixture.pending[0];
      if (outcome === 'error') stale.reject(new Error('Ancienne requête en échec'));
      else stale.resolve({ ok: true, result: { canView: true, truncated: false, colleagues: [] } });
    }, staleOutcome);
    await expect(page.getByText('Vérification des disponibilités…')).toBeHidden();
    await expect(page.getByText('Ce relais est disponible sur les demi-journées de votre absence.')).toBeVisible();
    await expect(page.getByLabel('Personne de relais', { exact: false })).toHaveValue('current-backup');
  });
}
