'use client';

// Panneau de clôture annuelle : aperçu dry-run (aucune écriture) puis
// déclenchement réel confirmé par modale. Historique des CloseoutRun.

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Archive, CirclePlay, Eye, Lock } from 'lucide-react';
import { Alert, Button, Card, Modal, Pill, StatusBadge, cn, type Status } from '@/components/ui';
import { formatRangeFr } from '@/lib/dates';
import type { CloseoutPreview } from '@/server/services/closeout';
import { previewCloseoutAction, runCloseoutAction } from '../actions';

export interface CloseoutRunRow {
  id: string;
  year: number;
  status: 'PENDING' | 'COMPLETED' | 'FAILED';
  startedAt: string;
  completedAt: string | null;
  result: { accounts?: number; expired?: number; carried?: number; skipped?: number; debts?: number } | null;
}

const dtFmt = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

function statusPill(status: CloseoutRunRow['status']) {
  if (status === 'COMPLETED') return <Pill tone="success">Clôturée</Pill>;
  if (status === 'FAILED') return <Pill tone="danger">Échec</Pill>;
  return <Pill tone="warning">En cours</Pill>;
}

export function CloseoutPanel({
  years,
  selectedYear,
  yearFinished,
  nextPeriodStart,
  runs,
}: {
  years: number[];
  selectedYear: number;
  /** Seul un exercice terminé peut être clôturée ; l'aperçu reste une projection. */
  yearFinished: boolean;
  nextPeriodStart: string;
  runs: CloseoutRunRow[];
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [inFlight, setInFlight] = useState<'preview' | 'run' | null>(null);
  const [preview, setPreview] = useState<CloseoutPreview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const yearRun = runs.find((r) => r.year === selectedYear);
  const alreadyClosed = yearRun?.status === 'COMPLETED';

  const doPreview = () => {
    setError(null);
    setMessage(null);
    setInFlight('preview');
    start(async () => {
      const res = await previewCloseoutAction(selectedYear);
      if (res.ok) setPreview(res.preview);
      else setError(res.error);
      setInFlight(null);
    });
  };

  const doRun = () => {
    setError(null);
    setMessage(null);
    setInFlight('run');
    start(async () => {
      const res = await runCloseoutAction(selectedYear);
      if (res.ok) {
        setMessage(res.message ?? 'Clôture terminée.');
        setConfirmOpen(false);
        router.refresh();
      } else {
        setError(res.error);
      }
      setInFlight(null);
    });
  };

  return (
    <div className="space-y-5">
      {/* Constat U6 : pendant la confirmation, l’erreur s’affiche dans la fenêtre. */}
      {error && !confirmOpen && <Alert level="danger">{error}</Alert>}
      {message && <Alert level="success">{message}</Alert>}

      {/* Sélecteur d'année */}
      <nav aria-label="Année de clôture" className="flex flex-wrap items-center gap-2">
        {years.map((y) => (
          <Link
            key={y}
            href={`/admin/cloture?annee=${y}`}
            className={cn(
              'press inline-flex h-9 px-3.5 rounded-full text-sm font-medium border',
              y === selectedYear
                ? 'bg-primary-soft border-primary text-primary-ink'
                : 'bg-raised border-line text-muted hover:border-line-strong',
            )}
          >
            {y}
          </Link>
        ))}
        {yearRun && <span className="ml-2">{statusPill(yearRun.status)}</span>}
      </nav>

      {/* Aperçu dry-run */}
      <Card className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-medium flex items-center gap-2">
              <Eye className="h-4 w-4 text-muted" aria-hidden /> Aperçu {selectedYear}
            </h2>
            <p className="text-sm text-muted mt-0.5">
              Simulation à effet nul : ce qui serait expiré, reporté ou porté en découvert, compte par compte.
              {!yearFinished && ' Projection : l’année n’est pas terminée.'}
            </p>
          </div>
          <Button variant="secondary" onClick={doPreview} loading={inFlight === 'preview'} disabled={pending && inFlight !== 'preview'}>
            <Eye className="h-4 w-4" aria-hidden /> Calculer l’aperçu
          </Button>
        </div>

        {preview && (
          <>
            {preview.items.length === 0 ? (
              <p className="text-sm text-muted">
                Aucun compte avec un solde disponible pour {selectedYear}
                {preview.totals.skipped > 0 && ` (${preview.totals.skipped} compte(s) déjà à zéro)`}.
              </p>
            ) : (
              <div className="overflow-x-auto -mx-5 px-5">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-muted uppercase tracking-wide border-b border-line">
                      <th className="py-2 pr-3 font-medium">Collaborateur</th>
                      <th className="py-2 pr-3 font-medium">Type</th>
                      <th className="py-2 pr-3 font-medium text-right">Disponible</th>
                      <th className="py-2 pr-3 font-medium text-right">Reporté</th>
                      <th className="py-2 pr-3 font-medium text-right">Expiré</th>
                      <th className="py-2 pr-3 font-medium text-right">Découvert reporté</th>
                      <th className="py-2 font-medium text-right">Plafond</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {preview.items.map((it) => (
                      <tr key={`${it.userId}-${it.leaveTypeCode}`}>
                        <td className="py-2 pr-3 font-medium">{it.userName}</td>
                        <td className="py-2 pr-3 text-muted">{it.leaveTypeLabel}</td>
                        <td className="py-2 pr-3 text-right tabular">{it.available.toLocaleString('fr-FR')} j</td>
                        <td className="py-2 pr-3 text-right tabular text-success">{it.carryover.toLocaleString('fr-FR')} j</td>
                        <td className={cn('py-2 pr-3 text-right tabular', it.expired > 0 ? 'text-danger font-medium' : 'text-muted')}>
                          {it.expired.toLocaleString('fr-FR')} j
                        </td>
                        <td className={cn('py-2 pr-3 text-right tabular', it.debt > 0 ? 'text-warning font-medium' : 'text-muted')}>
                          {it.debt.toLocaleString('fr-FR')} j
                        </td>
                        <td className="py-2 text-right tabular text-muted">{it.limit != null ? `${it.limit.toLocaleString('fr-FR')} j` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-line text-sm font-medium">
                      <td className="py-2 pr-3" colSpan={2}>
                        {preview.totals.accounts} compte(s) concerné(s)
                        {preview.totals.skipped > 0 && <span className="text-muted font-normal"> · {preview.totals.skipped} ignoré(s)</span>}
                      </td>
                      <td className="py-2" />
                      <td className="py-2 pr-3 text-right tabular text-success">{preview.totals.carried} report(s)</td>
                      <td className="py-2 pr-3 text-right tabular text-danger">{preview.totals.expired} expiration(s)</td>
                      <td className="py-2 pr-3 text-right tabular text-warning">{preview.totals.debts} découvert(s)</td>
                      <td className="py-2" />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
            {preview.pendingRequests.length > 0 && (
              <div className="space-y-2">
                <Alert level="warning">
                  {preview.pendingRequests.length} demande(s) encore en attente sur {selectedYear}. Décidez ces demandes avant la clôture : après, une libération tardive est reportée ou expire selon le plafond appliqué.
                </Alert>
                <ul className="divide-y divide-line text-sm">
                  {preview.pendingRequests.map((request) => (
                    <li key={request.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                      <span className="font-medium">{request.userName}</span>
                      <span className="text-muted">{request.leaveTypeLabel} · {formatRangeFr(request.startDate, request.endDate)}</span>
                      <span className="ml-auto"><StatusBadge status={request.status as Status} context="leave" /></span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </Card>

      {/* Déclenchement */}
      <Card className="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-medium flex items-center gap-2">
              <Archive className="h-4 w-4 text-muted" aria-hidden /> Exécution {selectedYear}
            </h2>
            <p className="text-sm text-muted mt-0.5">
              {alreadyClosed
                ? `L’année ${selectedYear} est déjà clôturée — l’opération est idempotente et ne sera pas rejouée.`
                : !yearFinished
                  ? `L’année ${selectedYear} n’est pas terminée : sa clôture pourra s’exécuter à partir du ${nextPeriodStart}.`
                  : 'Écrit les expirations, les reports et les découverts au grand livre, verrouille les comptes clôturés et notifie les collaborateurs.'}
            </p>
          </div>
          {yearFinished && (
            <Button
              onClick={() => setConfirmOpen(true)}
              disabled={alreadyClosed || pending}
              loading={inFlight === 'run'}
            >
              <CirclePlay className="h-4 w-4" aria-hidden /> Lancer la clôture {selectedYear}
            </Button>
          )}
        </div>
        {alreadyClosed && yearRun?.completedAt && (
          <p className="text-sm text-muted flex items-center gap-2">
            <Lock className="h-4 w-4" aria-hidden />
            Clôturée le {dtFmt.format(new Date(yearRun.completedAt))}
            {yearRun.result && (
              <>
                {' '}— {yearRun.result.accounts ?? 0} compte(s), {yearRun.result.expired ?? 0} expiration(s), {yearRun.result.carried ?? 0} report(s)
              </>
            )}
            .
          </p>
        )}
      </Card>

      {/* Historique */}
      {runs.length > 0 && (
        <Card padded={false} className="divide-y divide-line">
          <h2 className="px-5 pt-4 pb-2 text-sm font-semibold text-muted uppercase tracking-wide">Historique des clôtures</h2>
          {runs.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <span className="font-medium w-14">{r.year}</span>
              {statusPill(r.status)}
              <span className="text-sm text-muted">
                lancée le {dtFmt.format(new Date(r.startedAt))}
              </span>
              {r.result && (
                <span className="text-sm text-muted ml-auto tabular">
                  {r.result.accounts ?? 0} compte(s) · {r.result.expired ?? 0} expiration(s) · {r.result.carried ?? 0} report(s)
                </span>
              )}
            </div>
          ))}
        </Card>
      )}

      {/* Confirmation */}
      <Modal open={confirmOpen} onClose={() => setConfirmOpen(false)} label={`Confirmer la clôture ${selectedYear}`}>
        <div className="space-y-4 p-1">
          <h2 className="text-lg font-semibold">Clôturer l’année {selectedYear} ?</h2>
          <div className="text-sm text-muted space-y-2">
            <p>
              Pour chaque compte de {selectedYear} avec un solde disponible, Tempo écrira
              une <strong>expiration</strong> des jours non reportables et un <strong>report</strong> sur {selectedYear + 1}
              {' '}(dans la limite du plafond de chaque type) ; un découvert passe sur {selectedYear + 1}. Puis Tempo <strong>verrouillera</strong> le compte clôturé.
            </p>
            <p>
              Les collaborateurs concernés seront notifiés. L’opération est idempotente :
              la relancer n’aura aucun effet supplémentaire.
            </p>
          </div>
          {error && <Alert level="danger">{error}</Alert>}
          {preview && preview.items.length > 0 && (
            <Alert level="warning">
              D’après le dernier aperçu : {preview.totals.carried} report(s) et {preview.totals.expired} expiration(s)
              sur {preview.totals.accounts} compte(s).
            </Alert>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => setConfirmOpen(false)}>Annuler</Button>
            <Button onClick={doRun} loading={inFlight === 'run'} disabled={pending && inFlight !== 'run'}>
              <CirclePlay className="h-4 w-4" aria-hidden /> Confirmer la clôture
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
