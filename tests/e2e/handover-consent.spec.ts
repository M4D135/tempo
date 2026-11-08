import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// Vrais composants React, actions remplacées par des promesses contrôlées.
// Aucune donnée d’équipe, base ou invitation réelle n’est utilisée.
const requireLocal = createRequire(resolve('package.json'));
const requireTsx = createRequire(requireLocal.resolve('tsx/package.json'));
const build = requireTsx('esbuild').build as (options: Record<string, unknown>) => Promise<{ outputFiles: { text: string }[] }>;
declare global {
  interface Window {
    handoverConsentFixture: { calls: Array<{ name: string; input: Record<string, unknown>; resolve: (result: unknown) => void }> };
  }
}
let bundle: string;

test.beforeAll(async () => {
  const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { HandoverPanel } from ${JSON.stringify(resolve('src/components/handover-panel.tsx'))};
    import { HandoverInboxCard } from ${JSON.stringify(resolve('src/app/(app)/relais/handover-inbox.tsx'))};
    window.handoverConsentFixture = { calls: [] };
    const panel = {
      requestId: 'synthetic-request', requestVersion: 7, status: 'NOT_REQUESTED',
      backupUserId: 'synthetic-backup', backupName: 'Lou', handoverNote: 'Suivre le dossier partagé.',
      requestedAt: null, respondedAt: null, canManage: true, canSolicit: true,
      options: [{ id: 'synthetic-backup', name: 'Lou' }],
    };
    const item = {
      id: 'synthetic-handover', version: 3, colleagueName: 'Camille',
      startDate: '2030-06-03', endDate: '2030-06-07', startPart: 'AFTERNOON', endPart: 'MORNING',
      handoverNote: 'Suivre le dossier partagé.', status: 'REQUESTED',
      requestedAt: '2030-05-01T09:00:00.000Z', respondedAt: null, canRespond: true, isPast: false,
    };
    createRoot(document.getElementById('app')).render(React.createElement('main', null,
      React.createElement(HandoverPanel, { data: panel }), React.createElement(HandoverInboxCard, { item })
    ));
  `;
  const output = await build({
    stdin: { contents: entry, resolveDir: process.cwd(), loader: 'js' }, bundle: true, write: false,
    format: 'iife', platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'synthetic-handover-actions', setup(plugin: {
      onResolve: (options: { filter: RegExp }, callback: (args: { path: string; importer: string }) => unknown) => void;
      onLoad: (options: { filter: RegExp; namespace: string }, callback: (args: { path: string }) => unknown) => void;
    }) {
      plugin.onResolve({ filter: /^next\/link$/ }, () => ({ path: 'link', namespace: 'synthetic' }));
      plugin.onResolve({ filter: /actions$/ }, (args) => args.importer.endsWith('/handover-panel.tsx') || args.importer.endsWith('/handover-inbox.tsx')
        ? { path: 'actions', namespace: 'synthetic' } : undefined);
      plugin.onLoad({ filter: /.*/, namespace: 'synthetic' }, ({ path }) => ({ loader: 'js', contents: path === 'link'
        ? 'export default function Link(props) { return props.children; }'
        : `
          function call(name, input) { return new Promise(resolve => window.handoverConsentFixture.calls.push({ name, input, resolve })); }
          export const requestHandoverAction = input => call('request', input);
          export const respondHandoverAction = input => call('respond', input);
          export const updateRequestHandoverAction = input => call('update', input);
        ` }));
    } }],
  });
  bundle = output.outputFiles[0].text;
});

test('la confirmation est un geste explicite ; une réponse en cours bloque les deux décisions @mobile', async ({ page }) => {
  await page.setContent('<html lang="fr"><body><div id="app"></div></body></html>');
  await page.addScriptTag({ content: bundle });
  await expect(page.getByText('Confirmation non demandée', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.handoverConsentFixture.calls.length)).toBe(0);
  await page.getByRole('button', { name: 'Je confirme le relais', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Je confirme le relais', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Je ne peux pas assurer ce relais', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => window.handoverConsentFixture.calls.map(({ name, input }) => ({ name, input })))).toEqual([
    { name: 'respond', input: { id: 'synthetic-handover', version: 3, response: 'ACCEPTED' } },
  ]);
  await page.evaluate(() => window.handoverConsentFixture.calls[0].resolve({ ok: false, error: 'Cette passation a changé. Actualisez la page.' }));
  await expect(page.getByText('Cette passation a changé. Actualisez la page.')).toBeVisible();
  await expect(page.getByText('En attente de réponse', { exact: true })).toBeVisible();
  await expect(page.getByText('Relais confirmé', { exact: true })).toBeHidden();
});

test('préparer la note enregistre la passation sans envoyer de sollicitation @mobile', async ({ page }) => {
  await page.setContent('<html lang="fr"><body><div id="app"></div></body></html>');
  await page.addScriptTag({ content: bundle });
  await page.getByRole('button', { name: 'Préparer la passation', exact: true }).click();
  await page.getByRole('textbox', { name: /Note de passation partagée avec le relais/ }).fill('Les contacts utiles sont dans le dossier partagé.');
  await page.getByRole('button', { name: 'Enregistrer la passation', exact: true }).click();
  expect(await page.evaluate(() => window.handoverConsentFixture.calls.map(({ name, input }) => ({ name, input })))).toEqual([
    { name: 'update', input: { id: 'synthetic-request', version: 7, backupUserId: 'synthetic-backup', handoverNote: 'Les contacts utiles sont dans le dossier partagé.' } },
  ]);
  await page.evaluate(() => window.handoverConsentFixture.calls[0].resolve({ ok: false, error: 'La demande a changé. Actualisez la page.' }));
  await expect(page.getByRole('textbox', { name: /Note de passation partagée avec le relais/ })).toHaveValue('Les contacts utiles sont dans le dossier partagé.');
  await expect(page.getByText('La demande a changé. Actualisez la page.')).toBeVisible();
});
