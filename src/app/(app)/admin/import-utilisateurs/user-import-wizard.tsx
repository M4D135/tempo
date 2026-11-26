'use client';

import { useActionState, useRef, useState } from 'react';
import { Alert, Button, Card, Pill } from '@/components/ui';
import {
  applyUserImportAction,
  previewUserImportAction,
  type UserImportActionResult,
} from './import-actions';
import type { ImportRole, UserImportApplyResult, UserImportPreview } from '@/server/services/user-import';

type Step = 'upload' | 'preview' | 'done';

/** Noms des rôles système, tels que l'administration les affiche. */
const ROLE_NAMES: Record<ImportRole, string> = {
  EMPLOYEE: 'Employé',
  MANAGER: 'Manager',
  ADMIN: 'Administration',
  AUDITOR: 'Auditeur',
};

function emptyState(): UserImportActionResult {
  return { ok: false, error: '' };
}

export function UserImportWizard() {
  const [step, setStep] = useState<Step>('upload');
  const [preview, setPreview] = useState<UserImportPreview | null>(null);
  const [applied, setApplied] = useState<UserImportApplyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Le fichier sélectionné est conservé en mémoire : l'étape d'application
  // soumet le même contenu que l'étape d'analyse (aucun re-choix).
  const fileRef = useRef<File | null>(null);

  const [, previewAction, previewPending] = useActionState<UserImportActionResult, FormData>(
    async (_prev, formData) => {
      const res = await previewUserImportAction(formData);
      if (res.ok && res.kind === 'preview') {
        setPreview(res.preview);
        setStep('preview');
        setError(null);
      } else {
        setError(res.ok ? null : res.error);
      }
      return res;
    },
    emptyState(),
  );

  const [, applyAction, applyPending] = useActionState<UserImportActionResult, FormData>(
    async (_prev, formData) => {
      const res = await applyUserImportAction(formData);
      if (res.ok && res.kind === 'apply') {
        setApplied(res.result);
        setStep('done');
        setError(null);
      } else {
        setError(res.ok ? null : res.error);
      }
      return res;
    },
    emptyState(),
  );

  function submitPreview() {
    if (!fileRef.current) return;
    setError(null);
    const data = new FormData();
    data.append('file', fileRef.current);
    previewAction(data);
  }

  function submitApply() {
    if (!fileRef.current) return;
    setError(null);
    const data = new FormData();
    data.append('file', fileRef.current);
    applyAction(data);
  }

  function reset() {
    setStep('upload');
    setPreview(null);
    setApplied(null);
    setError(null);
    fileRef.current = null;
  }

  const hasErrors = preview?.issues.some((i) => i.severity === 'error') ?? false;

  return (
    <div className="space-y-4">
      {error && <Alert level="danger">{error}</Alert>}

      {step === 'upload' && (
        <Card className="space-y-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold">Importer des utilisateurs</h2>
            <p className="text-sm text-muted">
              Classeur Excel dont une feuille porte les colonnes <strong>email</strong>, <strong>prénom</strong>, <strong>nom</strong>
              (et éventuellement <strong>équipe</strong>, <strong>manager</strong>, <strong>rôle</strong>).
              Un mot de passe provisoire est généré pour chaque compte créé.
            </p>
            <p className="text-sm text-muted">
              Les titres des colonnes peuvent se trouver sous quelques lignes de titre ; les autres feuilles sont ignorées.{' '}
              <a href="/admin/import-utilisateurs/modele" download className="font-medium text-primary-ink underline underline-offset-2">
                Télécharger le modèle Excel
              </a>
            </p>
          </div>
          <form action={submitPreview} className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Classeur Excel (.xlsx)</span>
              <input
                type="file"
                accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                required
                onChange={(e) => {
                  fileRef.current = e.target.files?.[0] ?? null;
                }}
                className="block w-full text-sm file:mr-3 file:rounded-control file:border-0 file:bg-raised file:px-4 file:py-2 file:text-sm file:font-medium"
              />
            </label>
            <Button type="submit" loading={previewPending}>Analyser</Button>
          </form>
        </Card>
      )}

      {step === 'preview' && preview && (
        <Card className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">Aperçu — {preview.filename}</h2>
            {preview.alreadyApplied && <Pill tone="warning">Déjà importé</Pill>}
            {hasErrors && <Pill tone="danger">Erreurs</Pill>}
            {!hasErrors && !preview.alreadyApplied && <Pill tone="success">Prêt</Pill>}
          </div>
          <p className="text-sm text-muted">{preview.summary}</p>

          <div className="grid gap-2 sm:grid-cols-3">
            <div className="rounded-control border border-line bg-raised p-3">
              <div className="text-2xl font-semibold">{preview.toCreate}</div>
              <div className="text-xs text-muted">compte(s) à créer</div>
            </div>
            <div className="rounded-control border border-line bg-raised p-3">
              <div className="text-2xl font-semibold">{preview.existing}</div>
              <div className="text-xs text-muted">déjà présent(s)</div>
            </div>
            <div className="rounded-control border border-line bg-raised p-3">
              <div className="text-2xl font-semibold">{preview.issues.length}</div>
              <div className="text-xs text-muted">problème(s)</div>
            </div>
          </div>

          {preview.issues.length > 0 && (
            <div className="max-h-56 overflow-auto rounded-control border border-line">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-raised">
                  <tr className="text-left text-xs text-muted">
                    <th className="px-3 py-2">Ligne</th>
                    <th className="px-3 py-2">Type</th>
                    <th className="px-3 py-2">Message</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.issues.map((issue, i) => (
                    <tr key={i} className="border-t border-line">
                      <td className="px-3 py-1.5 tabular-nums">{issue.row || '—'}</td>
                      <td className="px-3 py-1.5">
                        <Pill tone={issue.severity === 'error' ? 'danger' : 'warning'}>
                          {issue.severity === 'error' ? 'Erreur' : 'Avertissement'}
                        </Pill>
                      </td>
                      <td className="px-3 py-1.5">{issue.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="max-h-56 overflow-auto rounded-control border border-line">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-raised">
                <tr className="text-left text-xs text-muted">
                  <th className="px-3 py-2">Ligne</th>
                  <th className="px-3 py-2">Email</th>
                  <th className="px-3 py-2">Nom</th>
                  <th className="px-3 py-2">Équipe</th>
                  <th className="px-3 py-2">Rôle</th>
                </tr>
              </thead>
              <tbody>
                {preview.candidates.slice(0, 200).map((c) => (
                  <tr key={c.row} className="border-t border-line">
                    <td className="px-3 py-1.5 tabular-nums">{c.row}</td>
                    <td className="px-3 py-1.5">{c.email}</td>
                    <td className="px-3 py-1.5">{c.firstName} {c.lastName}</td>
                    <td className="px-3 py-1.5">{c.teamName ?? '—'}</td>
                    <td className="px-3 py-1.5">{ROLE_NAMES[c.role]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {preview.candidates.length > 200 && (
              <div className="px-3 py-2 text-xs text-muted">… et {preview.candidates.length - 200} ligne(s) de plus.</div>
            )}
          </div>

          <form action={submitApply} className="flex flex-wrap gap-2">
            <Button type="submit" loading={applyPending} disabled={hasErrors || preview.alreadyApplied || preview.toCreate === 0}>
              Créer {preview.toCreate} compte(s)
            </Button>
            <Button type="button" variant="secondary" onClick={reset}>Retour</Button>
          </form>
        </Card>
      )}

      {step === 'done' && applied && (
        <Card className="space-y-4">
          <Alert level="success">{applied.summary}</Alert>
          {applied.secrets.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium">
                Mots de passe provisoires — à transmettre une seule fois (les comptes sont obligés de les changer) :
              </p>
              <div className="max-h-72 overflow-auto rounded-control border border-line">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-raised">
                    <tr className="text-left text-xs text-muted">
                      <th className="px-3 py-2">Email</th>
                      <th className="px-3 py-2">Mot de passe provisoire</th>
                    </tr>
                  </thead>
                  <tbody>
                    {applied.secrets.map((s) => (
                      <tr key={s.email} className="border-t border-line">
                        <td className="px-3 py-1.5">{s.email}</td>
                        <td className="px-3 py-1.5 font-mono text-xs">{s.password}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <Button type="button" variant="secondary" onClick={reset}>Importer un autre fichier</Button>
        </Card>
      )}
    </div>
  );
}
