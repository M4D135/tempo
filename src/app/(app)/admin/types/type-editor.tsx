'use client';

// Éditeur d'un type d'absence et de sa politique active.
// Chaque option est expliquée : l'administrateur comprend ce qu'il règle.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { BookOpenText, Plus } from 'lucide-react';
import { Alert, Button, cn } from '@/components/ui';
import { createLeaveTypeAction, loadFamilyCatalogAction, updateLeaveTypeAction, type AdminResult } from '../actions';

export interface EditableType {
  id: string;
  code: string;
  label: string;
  description: string;
  color: string;
  privacyLevel: 'PUBLIC' | 'MASKED' | 'SENSITIVE';
  requiresBalance: boolean;
  countsAsRest: boolean;
  active: boolean;
  balanceRequired: boolean;
  allowNegative: boolean;
  negativeLimit: number;
  reserveOnSubmit: boolean;
  minimumNoticeDays: number;
  maximumConsecutiveDays: number | null;
  extraApprovalThresholdDays: number | null;
  carryoverLimit: number | null;
}

const inputClass = 'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg';

function CheckRow({
  id, label, help, checked, onChange,
}: {
  id: string; label: string; help: string; checked: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <label htmlFor={id} className="flex items-start gap-3 py-2 cursor-pointer">
      <input
        id={id} type="checkbox" checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-1 h-4 w-4 rounded accent-[var(--primary)]"
      />
      <span>
        <span className="text-sm font-medium block">{label}</span>
        <span className="text-xs text-muted block">{help}</span>
      </span>
    </label>
  );
}

export function TypeEditor({ types }: { types: EditableType[] }) {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState(types[0]?.id ?? '');
  const base = types.find((t) => t.id === selectedId) ?? types[0];
  const [draft, setDraft] = useState<EditableType>(base);
  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, start] = useTransition();

  // Mode création d'un nouveau type.
  const [creating, setCreating] = useState(false);
  const [newType, setNewType] = useState({
    code: '',
    label: '',
    description: '',
    color: '#5B5BD6',
    privacyLevel: 'PUBLIC' as 'PUBLIC' | 'MASKED' | 'SENSITIVE',
    requiresBalance: false,
    countsAsRest: false,
    sortOrder: types.length + 1,
  });
  const [createResult, setCreateResult] = useState<AdminResult | null>(null);
  const [createPending, startCreate] = useTransition();
  const [catalogResult, setCatalogResult] = useState<AdminResult | null>(null);
  const [catalogPending, startCatalog] = useTransition();
  const [catalogConfirm, setCatalogConfirm] = useState(false);

  const loadCatalog = () => {
    startCatalog(async () => {
      setCatalogResult(null);
      const response = await loadFamilyCatalogAction();
      setCatalogResult(response);
      setCatalogConfirm(false);
      if (response.ok) router.refresh();
    });
  };

  const submitCreate = () =>
    startCreate(async () => {
      const res = await createLeaveTypeAction(newType);
      setCreateResult(res);
      if (res.ok) {
        setCreating(false);
        setNewType((n) => ({ ...n, code: '', label: '', description: '' }));
        router.refresh();
      }
    });

  const select = (id: string) => {
    const t = types.find((x) => x.id === id);
    if (t) {
      setSelectedId(id);
      setDraft(t);
      setResult(null);
      setCreating(false);
    }
  };

  const set = <K extends keyof EditableType>(key: K, value: EditableType[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  const save = () =>
    start(async () => {
      const res = await updateLeaveTypeAction(draft.id, {
        label: draft.label,
        description: draft.description || undefined,
        color: draft.color,
        privacyLevel: draft.privacyLevel,
        requiresBalance: draft.requiresBalance,
        countsAsRest: draft.countsAsRest,
        active: draft.active,
        balanceRequired: draft.balanceRequired,
        allowNegative: draft.allowNegative,
        negativeLimit: draft.negativeLimit,
        reserveOnSubmit: draft.reserveOnSubmit,
        minimumNoticeDays: draft.minimumNoticeDays,
        maximumConsecutiveDays: draft.maximumConsecutiveDays ?? undefined,
        extraApprovalThresholdDays: draft.extraApprovalThresholdDays ?? undefined,
        carryoverLimit: draft.carryoverLimit,
      });
      setResult(res);
      if (res.ok) router.refresh();
    });

    const catalogButton = catalogConfirm ? (
    <span className="flex flex-wrap items-center gap-2">
      <span className="text-sm text-muted">Charger les 9 types légaux (mariage, naissance, deuil…) ?</span>
      <Button type="button" loading={catalogPending} onClick={loadCatalog}>Oui, charger</Button>
      <button
        type="button"
        className="press h-10 rounded-control px-4 text-sm font-medium text-muted hover:bg-sunken hover:text-fg"
        onClick={() => setCatalogConfirm(false)}
      >
        Annuler
      </button>
    </span>
  ) : (
    <button
      type="button"
      className="press h-10 inline-flex items-center justify-center gap-2 rounded-control px-4 text-sm font-medium text-muted hover:bg-sunken hover:text-fg"
      onClick={() => { setCatalogConfirm(true); setCatalogResult(null); }}
    >
      <BookOpenText className="h-4 w-4" aria-hidden />
      Charger le catalogue légal (événements familiaux)
    </button>
  );

  if (!base && !creating) {

  return (
      <Button onClick={() => setCreating(true)}>
        <Plus className="h-4 w-4" aria-hidden /> Créer le premier type
      </Button>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[15rem_1fr] gap-4 items-start">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line bg-sunken/30 p-3">
        <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted">
          Le catalogue légal des congés pour événements familiaux (art. L3142-4 : mariage 4 j,
          naissance 3 j, deuil d’un enfant 12 j…) crée les types absents avec leur durée
          maximale — sans solde, masqués, sur justification. Rejouable sans doublon.
        </p>
        {catalogButton}
      </div>
      {catalogResult && (
        <Alert level={catalogResult.ok ? 'success' : 'danger'}>
          {catalogResult.ok ? catalogResult.message : catalogResult.error}
        </Alert>
      )}


      <nav aria-label="Types d'absence" className="bg-raised rounded-card border border-line shadow-card p-1.5 space-y-0.5">
        {types.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => select(t.id)}
            aria-current={t.id === selectedId && !creating}
            className={cn(
              'w-full flex items-center gap-2.5 px-3 h-10 rounded-control text-sm font-medium text-left',
              t.id === selectedId && !creating ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken',
              !t.active && 'opacity-50',
            )}
          >
            <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: t.color }} aria-hidden />
            <span className="flex-1 truncate">{t.label}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => { setCreating(true); setCreateResult(null); }}
          aria-current={creating}
          className={cn(
            'w-full flex items-center gap-2.5 px-3 h-10 rounded-control text-sm font-medium text-left border-t border-line mt-1 pt-1',
            creating ? 'bg-primary-soft text-primary-ink' : 'text-primary-ink hover:bg-primary-soft/50',
          )}
        >
          <Plus className="h-4 w-4 shrink-0" aria-hidden />
          <span className="flex-1 truncate">Nouveau type</span>
        </button>
      </nav>

      <div className="bg-raised rounded-card border border-line shadow-card p-5 space-y-5 min-w-0">
        {creating ? (
          <>
            <h2 className="text-lg font-semibold">Nouveau type d’absence</h2>
            {createResult && !createResult.ok && <Alert level="danger">{createResult.error}</Alert>}
            {createResult?.ok && <Alert level="success">{createResult.message}</Alert>}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="n-code" className="block text-sm font-medium">Code (unique)</label>
                <input
                  id="n-code" value={newType.code} maxLength={12}
                  onChange={(e) => setNewType((n) => ({ ...n, code: e.target.value.toUpperCase() }))}
                  placeholder="Ex. RTT, FORM…" className={inputClass}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="n-label" className="block text-sm font-medium">Libellé</label>
                <input
                  id="n-label" value={newType.label}
                  onChange={(e) => setNewType((n) => ({ ...n, label: e.target.value }))}
                  placeholder="Ex. RTT, Formation…" className={inputClass}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="n-color" className="block text-sm font-medium">Couleur</label>
                <div className="flex items-center gap-2">
                  <input
                    id="n-color" type="color" value={newType.color}
                    onChange={(e) => setNewType((n) => ({ ...n, color: e.target.value }))}
                    className="h-11 w-14 rounded-control border border-line bg-raised p-1"
                  />
                  <code className="text-sm text-muted">{newType.color}</code>
                </div>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="n-privacy" className="block text-sm font-medium">Confidentialité</label>
                <select
                  id="n-privacy" value={newType.privacyLevel}
                  onChange={(e) => {
                    const privacyLevel = e.target.value as 'PUBLIC' | 'MASKED' | 'SENSITIVE';
                    setNewType((n) => ({
                      ...n,
                      privacyLevel,
                      countsAsRest: privacyLevel === 'PUBLIC' ? n.countsAsRest : false,
                    }));
                  }}
                  className={inputClass}
                >
                  <option value="PUBLIC">Publique — l’équipe voit le type</option>
                  <option value="MASKED">Masquée — l’équipe voit « Absent »</option>
                  <option value="SENSITIVE">Sensible — masquée + motif réservé à l’admin</option>
                </select>
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <label htmlFor="n-desc" className="block text-sm font-medium">Description (optionnel)</label>
                <input
                  id="n-desc" value={newType.description}
                  onChange={(e) => setNewType((n) => ({ ...n, description: e.target.value }))}
                  className={inputClass}
                />
              </div>
            </div>
            <div className="border-t border-line pt-3">
              <CheckRow
                id="n-balance"
                label="Suivi de solde"
                help="Le type consomme un compte de solde (CP, RTT…). Décoché : absence sans décompte (maladie, formation…)."
                checked={newType.requiresBalance}
                onChange={(v) => setNewType((n) => ({ ...n, requiresBalance: v }))}
              />
              {newType.privacyLevel === 'PUBLIC' ? (
                <CheckRow
                  id="n-rest"
                  label="Compter comme pause planifiée"
                  help="Alimente les repères de pauses avec les congés approuvés. Réservé aux repos publics (CP, RTT, récupération) — jamais maladie, formation ou événement familial."
                  checked={newType.countsAsRest}
                  onChange={(v) => setNewType((n) => ({ ...n, countsAsRest: v }))}
                />
              ) : (
                <p className="py-2 text-xs text-muted">
                  Un type masqué ou sensible est toujours exclu des repères de pauses.
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button onClick={submitCreate} loading={createPending}>
                <Plus className="h-4 w-4" aria-hidden /> Créer le type
              </Button>
              <Button variant="ghost" onClick={() => setCreating(false)}>Annuler</Button>
            </div>
            <p className="text-xs text-faint">
              La politique par défaut sera créée. Vous pourrez l’affiner ensuite en sélectionnant ce type.
            </p>
          </>
        ) : (
          <>
            {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
            {result?.ok && <Alert level="success">{result.message}</Alert>}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="t-label" className="block text-sm font-medium">Libellé</label>
                <input id="t-label" value={draft.label} onChange={(e) => set('label', e.target.value)} className={inputClass} />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="t-color" className="block text-sm font-medium">Couleur</label>
                <div className="flex items-center gap-2">
                  <input
                    id="t-color" type="color" value={draft.color}
                    onChange={(e) => set('color', e.target.value)}
                    className="h-11 w-14 rounded-control border border-line bg-raised p-1"
                  />
                  <code className="text-sm text-muted">{draft.color}</code>
                </div>
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <label htmlFor="t-desc" className="block text-sm font-medium">Description</label>
                <input id="t-desc" value={draft.description} onChange={(e) => set('description', e.target.value)} className={inputClass} />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="t-privacy" className="block text-sm font-medium">Confidentialité</label>
                <select
                  id="t-privacy" value={draft.privacyLevel}
                  onChange={(e) => {
                    const privacyLevel = e.target.value as EditableType['privacyLevel'];
                    setDraft((current) => ({
                      ...current,
                      privacyLevel,
                      countsAsRest: privacyLevel === 'PUBLIC' ? current.countsAsRest : false,
                    }));
                  }}
                  className={inputClass}
                >
                  <option value="PUBLIC">Publique — l’équipe voit le type</option>
                  <option value="MASKED">Masquée — l’équipe voit « Absent »</option>
                  <option value="SENSITIVE">Sensible — masquée + motif réservé à l’administration</option>
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="t-notice" className="block text-sm font-medium">Délai de prévenance (jours)</label>
                <input
                  id="t-notice" type="number" min={0} max={365} value={draft.minimumNoticeDays}
                  onChange={(e) => set('minimumNoticeDays', Number(e.target.value))}
                  className={inputClass}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="t-max" className="block text-sm font-medium">Durée maximale consécutive (jours, vide = illimitée)</label>
                <input
                  id="t-max" type="number" min={0} max={365} step={0.5}
                  value={draft.maximumConsecutiveDays ?? ''}
                  onChange={(e) => set('maximumConsecutiveDays', e.target.value === '' ? null : Number(e.target.value))}
                  className={inputClass}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="t-extra" className="block text-sm font-medium">Seuil de validation supplémentaire (jours, vide = jamais)</label>
                <input
                  id="t-extra" type="number" min={0} max={365} step={0.5}
                  value={draft.extraApprovalThresholdDays ?? ''}
                  onChange={(e) => set('extraApprovalThresholdDays', e.target.value === '' ? null : Number(e.target.value))}
                  className={inputClass}
                />
              </div>
            </div>

            <div className="border-t border-line pt-3">
              <CheckRow id="c-active" label="Type actif" help="Un type inactif n’apparaît plus dans le parcours de pose ; l’historique est conservé." checked={draft.active} onChange={(v) => set('active', v)} />
              <CheckRow id="c-balance" label="Suivi de solde" help="Le type consomme un compte de solde (CP, RTT…). Décoché : absence sans décompte (maladie, formation…)." checked={draft.requiresBalance} onChange={(v) => set('requiresBalance', v)} />
              {draft.privacyLevel === 'PUBLIC' ? (
                <CheckRow
                  id="c-rest"
                  label="Compter comme pause planifiée"
                  help="Inclut ce type public dans les repères factuels de pauses. Indépendant du suivi de solde ; ne jamais activer pour maladie, formation ou événement familial."
                  checked={draft.countsAsRest}
                  onChange={(v) => set('countsAsRest', v)}
                />
              ) : (
                <p className="py-2 text-xs text-muted">
                  Un type masqué ou sensible est toujours exclu des repères de pauses.
                </p>
              )}
              {draft.requiresBalance && (
                <>
                  <CheckRow id="c-required" label="Solde requis pour soumettre" help="Décoché : la demande passe même sans solde suffisant (à utiliser avec prudence)." checked={draft.balanceRequired} onChange={(v) => set('balanceRequired', v)} />
                  <CheckRow id="c-reserve" label="Réserver dès la soumission" help="La quantité est bloquée pendant la validation — deux demandes ne peuvent pas dépenser le même jour." checked={draft.reserveOnSubmit} onChange={(v) => set('reserveOnSubmit', v)} />
                  <div className="space-y-1.5 max-w-80 py-2">
                    <label htmlFor="t-carryover" className="block text-sm font-medium">Plafond de report à la clôture (jours)</label>
                    <input
                      id="t-carryover" type="number" min={0} max={365} step={0.5}
                      value={draft.carryoverLimit ?? ''}
                      onChange={(e) => set('carryoverLimit', e.target.value === '' ? null : Number(e.target.value))}
                      aria-describedby="t-carryover-help" className={inputClass}
                    />
                    <p id="t-carryover-help" className="text-xs text-muted">Vide : tout le reliquat est reporté. 0 : tout le reliquat expire à la fin de l’exercice. Le plafond appliqué est celui en vigueur le jour de la clôture.</p>
                  </div>
                  <CheckRow id="c-negative" label="Autoriser un solde négatif" help="Permet l’anticipation dans la limite ci-dessous." checked={draft.allowNegative} onChange={(v) => set('allowNegative', v)} />
                  {draft.allowNegative && (
                    <div className="space-y-1.5 pl-7 max-w-56 pb-2">
                      <label htmlFor="t-neg" className="block text-sm font-medium">Découvert maximal (jours)</label>
                      <input
                        id="t-neg" type="number" min={0} max={365} step={0.5} value={draft.negativeLimit}
                        onChange={(e) => set('negativeLimit', Number(e.target.value))}
                        className={inputClass}
                      />
                    </div>
                  )}
                </>
              )}
            </div>

            <Button onClick={save} loading={pending}>Enregistrer</Button>
          </>
        )}
      </div>
    </div>
  );
}
