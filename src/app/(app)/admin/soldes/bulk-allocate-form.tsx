'use client';

// Allocation groupée : donne N jours (CP, RTT, ancienneté…) à plusieurs
// personnes, une équipe ou tous les actifs, à une date d'attribution bornée à
// l'exercice choisi. Le début d'un exercice entièrement futur (N+1) est accepté
// pour le préfinancer. Aperçu obligatoire avant confirmation ; idempotence liée
// au payload (rejouer la même soumission n'alloue rien de plus).

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Users, Wallet } from 'lucide-react';
import { Alert, Button } from '@/components/ui';
import { periodBoundsForYear, type LeavePeriodConfig } from '@/server/domain/period';
import {
  allocateBulkAction,
  previewBulkAllocateAction,
  type AdminResult,
  type BulkAllocationPreview,
} from '../actions';

const inputClass = 'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg';

export interface BulkType { id: string; label: string; requiresBalance: boolean }
export interface BulkTeam { id: string; name: string }

export function BulkAllocateForm({
  leaveTypes,
  teams,
  defaultYear,
  activeCount,
  people,
  periodConfig,
  today,
}: {
  leaveTypes: BulkType[];
  teams: BulkTeam[];
  defaultYear: number;
  activeCount: number;
  people: Array<{ id: string; name: string; teamName: string | null }>;
  periodConfig: LeavePeriodConfig;
  today: string;
}) {
  const router = useRouter();
  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, start] = useTransition();
  const [teamId, setTeamId] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const selectedPeople = teamId === 'selection';
  const matchingPeople = people.filter((person) => `${person.name} ${person.teamName ?? ''}`.toLocaleLowerCase('fr').includes(search.toLocaleLowerCase('fr')));
  const [leaveTypeId, setLeaveTypeId] = useState<string>(leaveTypes[0]?.id ?? '');
  const [year, setYear] = useState<number>(defaultYear);
  const [quantity, setQuantity] = useState<string>('');
  const [reason, setReason] = useState<string>('');

  // Bornes RÉELLES de l'organisation pour l'exercice affiché : elles suivent le
  // sélecteur (période juin-mai, exercice futur…), sans supposer janvier-décembre.
  const boundsFor = (value: number) => periodBoundsForYear(value, periodConfig);
  const defaultDateFor = (value: number) => {
    const bounds = boundsFor(value);
    return today < bounds.periodStart ? bounds.periodStart : today > bounds.periodEnd ? bounds.periodEnd : today;
  };
  const yearBounds = boundsFor(year);
  const maxDate = today < yearBounds.periodStart ? yearBounds.periodStart : today > yearBounds.periodEnd ? yearBounds.periodEnd : today;
  const fundingNextExercise = today < yearBounds.periodStart;
  const [effectiveDate, setEffectiveDate] = useState<string>(() => defaultDateFor(defaultYear));

  const changeYear = (next: number) => {
    setYear(next);
    setEffectiveDate(defaultDateFor(next));
  };

  // Identifiant de soumission : rejouer la même soumission n'alloue rien de plus.
  const [clientRequestId, setClientRequestId] = useState(() => crypto.randomUUID());
  const [preview, setPreview] = useState<BulkAllocationPreview | null>(null);
  const [previewSignature, setPreviewSignature] = useState<string | null>(null);

  const buildInput = () => ({
    leaveTypeId,
    year,
    quantity: Number(quantity.replace(',', '.')),
    reason,
    effectiveDate,
    teamId: selectedPeople ? undefined : teamId || undefined,
    userIds: selectedPeople ? selectedIds : undefined,
  });
  const signature = JSON.stringify(buildInput());

  const valid = Boolean(leaveTypeId && quantity && Number(quantity.replace(',', '.')) > 0 && reason.trim().length >= 3 && effectiveDate && (!selectedPeople || selectedIds.length > 0));
  const previewed = preview !== null && previewSignature === signature;

  const runPreview = () =>
    start(async () => {
      setResult(null);
      const res = await previewBulkAllocateAction({ ...buildInput(), clientRequestId });
      if (res.ok) {
        setPreview(res.preview);
        setPreviewSignature(signature);
      } else {
        setPreview(null);
        setPreviewSignature(null);
        setResult({ ok: false, error: res.error });
      }
    });

  const confirm = () =>
    start(async () => {
      if (!preview) return;
      const res = await allocateBulkAction({ ...buildInput(), clientRequestId, previewHash: preview.previewHash });
      setResult(res);
      if (res.ok) {
        setQuantity('');
        setReason('');
        setPreview(null);
        setPreviewSignature(null);
        setClientRequestId(crypto.randomUUID());
        router.refresh();
      }
    });

  return (
    <div className="bg-raised rounded-card border border-line shadow-card p-5 space-y-4">
      <div className="flex items-center gap-2">
        <span className="h-9 w-9 rounded-control inline-flex items-center justify-center bg-primary-soft text-primary-ink" aria-hidden>
          <Wallet className="h-4.5 w-4.5" />
        </span>
        <div>
          <h3 className="font-semibold">Allocation groupée</h3>
          <p className="text-sm text-muted">
            Créditez plusieurs personnes, une équipe ou tous les collaborateurs actifs en une seule opération.
          </p>
        </div>
      </div>

      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
      {result?.ok && <Alert level="success">{result.message}</Alert>}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="space-y-1.5">
          <label htmlFor="b-type" className="block text-sm font-medium">Type</label>
          <select id="b-type" value={leaveTypeId} onChange={(e) => setLeaveTypeId(e.target.value)} className={inputClass}>
            {leaveTypes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}{t.requiresBalance ? '' : ' (hors solde)'}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="b-year" className="block text-sm font-medium">Exercice (année de début)</label>
          <select id="b-year" value={year} onChange={(e) => changeYear(Number(e.target.value))} className={inputClass}>
            {[defaultYear - 1, defaultYear, defaultYear + 1].map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="b-date" className="block text-sm font-medium">Date d’attribution</label>
          <input
            id="b-date" type="date" value={effectiveDate} min={yearBounds.periodStart} max={maxDate}
            onChange={(e) => setEffectiveDate(e.target.value)} className={inputClass}
          />
          {fundingNextExercise && (
            <p className="text-xs text-muted">Exercice futur : le début de période est accepté pour le préfinancer.</p>
          )}
        </div>
        <div className="space-y-1.5">
          <label htmlFor="b-team" className="block text-sm font-medium">Périmètre</label>
          <select id="b-team" value={teamId} onChange={(e) => setTeamId(e.target.value)} className={inputClass}>
            <option value="">Tous les actifs ({activeCount})</option>
            <option value="selection">Choisir plusieurs personnes</option>
            {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="b-qty" className="block text-sm font-medium">Jours / personne</label>
          <input
            id="b-qty" type="number" min="0.5" step="0.5" value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            placeholder="Ex. 25 ou 2,5" className={inputClass}
          />
        </div>
      </div>

      {selectedPeople && (
        <fieldset className="space-y-3 rounded-control border border-line p-3">
          <legend className="px-1 text-sm font-medium">Bénéficiaires · {selectedIds.length} sélectionné(s)</legend>
          <label className="block text-xs font-medium">
            Rechercher une personne ou une équipe
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} className={`${inputClass} mt-1`} />
          </label>
          <div className="flex gap-3 text-xs">
            <button type="button" className="text-primary-ink underline" onClick={() => setSelectedIds([...new Set([...selectedIds, ...matchingPeople.map((person) => person.id)])])}>Tout sélectionner dans les résultats</button>
            <button type="button" className="text-muted underline" onClick={() => setSelectedIds([])}>Tout désélectionner</button>
          </div>
          <div className="grid max-h-60 gap-1 overflow-y-auto sm:grid-cols-2">
            {matchingPeople.map((person) => (
              <label key={person.id} className="flex items-center gap-2 rounded-control px-2 py-2 text-sm hover:bg-sunken">
                <input type="checkbox" checked={selectedIds.includes(person.id)} onChange={(event) => setSelectedIds((previous) => event.target.checked ? [...previous, person.id] : previous.filter((id) => id !== person.id))} />
                <span>{person.name}{person.teamName && <span className="block text-xs text-muted">{person.teamName}</span>}</span>
              </label>
            ))}
            {matchingPeople.length === 0 && <p className="text-sm text-muted">Aucune personne ne correspond.</p>}
          </div>
        </fieldset>
      )}

      <div className="space-y-1.5">
        <label htmlFor="b-reason" className="block text-sm font-medium">
          Justification <span className="text-danger">*</span>
        </label>
        <input
          id="b-reason" value={reason} maxLength={500}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Ex. Allocation CP 2026, RTT mensuels, prime d’ancienneté…"
          className={inputClass}
        />
      </div>

      {preview && (
        <div className="space-y-2 rounded-control border border-line bg-sunken p-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium">
              Aperçu · {preview.creditableCount} crédité(s)
              {preview.ignoredCount > 0 && <span className="text-muted"> · {preview.ignoredCount} ignoré(s)</span>}
              {' · '}{preview.leaveTypeLabel} · {preview.effectiveDate}
            </p>
            <p className="text-sm font-semibold tabular">Total {preview.total.toLocaleString('fr-FR')} j</p>
          </div>
          <ul className="max-h-48 overflow-y-auto divide-y divide-line text-sm">
            {preview.beneficiaries.map((b) => (
              <li key={b.id} className="flex items-center justify-between py-1.5">
                <span className="truncate">
                  {b.name}
                  {b.skipReason && <span className="ml-2 text-xs text-warning">{b.skipReason}</span>}
                </span>
                <span className="tabular text-muted">{b.willCredit ? `+${b.quantity.toLocaleString('fr-FR')} j` : '—'}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-faint">
            Vérifiez cette liste : elle correspond exactement à la saisie et aux comptes réellement créditables.
            Si une acquisition mensuelle automatique existe pour ce type, ces jours s’ajoutent à ceux déjà crédités chaque mois.
          </p>
          {!previewed && <p className="text-xs text-warning">La saisie a changé depuis l’aperçu : relancez « Prévisualiser ».</p>}
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-faint flex items-center gap-1.5">
          <Users className="h-3.5 w-3.5" aria-hidden />
          Une même soumission rejouée n’alloue rien de plus ; un exercice clos ou en clôture est refusé.
        </p>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" onClick={runPreview} loading={pending && !preview} disabled={!valid}>
            Prévisualiser
          </Button>
          <Button type="button" onClick={confirm} loading={pending && preview !== null} disabled={!valid || !previewed}>
            Confirmer l’allocation
          </Button>
        </div>
      </div>
    </div>
  );
}
