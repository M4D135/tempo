'use client';

import { useMemo, useState, useTransition } from 'react';
import { Alert, Button, Card } from '@/components/ui';
import {
  createRechargeAction,
  previewRechargeAction,
  previewRechargeEditAction,
  updateRechargeAction,
} from './actions';
import type { RechargeEditPreview, RechargePreview } from '@/server/services/recharge-programs';

interface LeaveTypeOption { id: string; label: string }
interface TeamOption { id: string; name: string }
interface UserOption { id: string; name: string }

export interface RechargeProgramInitial {
  id: string;
  name: string;
  reason: string | null;
  leaveTypeId: string;
  cadence: 'ONCE' | 'MONTHLY' | 'YEARLY';
  firstDate: string;
  endDate: string | null;
  dayOfMonth: number | null;
  monthOfYear: number | null;
  quantity: number;
  scope: 'ALL_ACTIVE' | 'TEAM' | 'USERS';
  teamId: string | null;
  userIds: string[];
  hasRuns: boolean;
}

interface PreviewState {
  data: RechargePreview | RechargeEditPreview;
  signature: string;
}

export function RechargeForm({ leaveTypes, teams, users, program, onDone }: {
  leaveTypes: LeaveTypeOption[];
  teams: TeamOption[];
  users: UserOption[];
  program?: RechargeProgramInitial;
  onDone?: () => void;
}) {
  const editing = Boolean(program);
  const idPrefix = program ? `rc-edit-${program.id}` : 'rc-new';
  const fieldId = (field: string) => `${idPrefix}-${field}`;
  const [name, setName] = useState(program?.name ?? '');
  const [reason, setReason] = useState(program?.reason ?? '');
  const [leaveTypeId, setLeaveTypeId] = useState(program?.leaveTypeId ?? leaveTypes[0]?.id ?? '');
  const [cadence, setCadence] = useState<'ONCE' | 'MONTHLY' | 'YEARLY'>(program?.cadence ?? 'MONTHLY');
  const [firstDate, setFirstDate] = useState(program?.firstDate ?? '');
  const [endDate, setEndDate] = useState(program?.endDate ?? '');
  const [dayOfMonth, setDayOfMonth] = useState(
    String(program?.dayOfMonth ?? (program?.firstDate ? Number(program.firstDate.slice(8, 10)) : 15)),
  );
  const [monthOfYear, setMonthOfYear] = useState(
    String(program?.monthOfYear ?? (program?.firstDate ? Number(program.firstDate.slice(5, 7)) : 1)),
  );
  const [quantity, setQuantity] = useState(String(program?.quantity ?? 2));
  const [scope, setScope] = useState<'ALL_ACTIVE' | 'TEAM' | 'USERS'>(program?.scope ?? 'ALL_ACTIVE');
  const [teamId, setTeamId] = useState(program?.teamId ?? teams[0]?.id ?? '');
  const [selectedUsers, setSelectedUsers] = useState<string[]>(program?.userIds ?? []);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  const calendarFieldsLocked = editing && Boolean(program?.hasRuns);
  const selectedInactive = selectedUsers.filter((id) => !users.some((u) => u.id === id));

  function draft() {
    return {
      name,
      reason: reason.trim() || null,
      leaveTypeId,
      cadence,
      firstDate,
      endDate: endDate || null,
      dayOfMonth: cadence === 'MONTHLY' || cadence === 'YEARLY' ? Number(dayOfMonth) : null,
      monthOfYear: cadence === 'YEARLY' ? Number(monthOfYear) : null,
      quantity: Number(quantity),
      scope,
      teamId: scope === 'TEAM' ? teamId : null,
      userIds: scope === 'USERS' ? [...selectedUsers].sort() : null,
    };
  }

  // La saisie courante doit être exactement celle de l'aperçu : toute
  // modification après l'aperçu révoque la confirmation.
  const signature = useMemo(
    () => JSON.stringify(draft()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [name, reason, leaveTypeId, cadence, firstDate, endDate, dayOfMonth, monthOfYear, quantity, scope, teamId, selectedUsers],
  );
  const canConfirm = preview !== null && preview.signature === signature
    && !(preview.data as RechargeEditPreview).calendarLocked;

  function onPreview() {
    setMessage(null);
    start(async () => {
      const r = program
        ? await previewRechargeEditAction(program.id, draft())
        : await previewRechargeAction(draft());
      if (r.ok) setPreview({ data: r.preview, signature });
      else {
        setMessage({ ok: false, text: r.error });
        setPreview(null);
      }
    });
  }

  function onSubmit() {
    if (!canConfirm || !preview) return;
    setMessage(null);
    start(async () => {
      const r = program
        ? await updateRechargeAction(program.id, draft(), preview.data.hash)
        : await createRechargeAction(draft(), preview.data.hash);
      setMessage({ ok: r.ok, text: r.ok ? r.message ?? 'Enregistré.' : r.error ?? 'Échec.' });
      if (r.ok) {
        setPreview(null);
        onDone?.();
      }
    });
  }

  const inputCls = 'w-full h-10 px-3 rounded-control border border-line bg-raised text-fg disabled:opacity-60';
  const lockCls = calendarFieldsLocked ? ' opacity-60' : '';

  return (
    <Card>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor={fieldId('name')} className="block text-sm font-medium">Nom</label>
          <input id={fieldId('name')} className={inputCls} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={fieldId('type')} className="block text-sm font-medium">Type de congé</label>
          <select id={fieldId('type')} className={inputCls} value={leaveTypeId} onChange={(e) => setLeaveTypeId(e.target.value)}>
            {leaveTypes.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <label htmlFor={fieldId('reason')} className="block text-sm font-medium">Motif (visible dans le grand livre)</label>
          <input
            id={fieldId('reason')}
            className={inputCls}
            value={reason}
            maxLength={500}
            placeholder="Ex. : solde initial 2026, accord d’entreprise…"
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        <div className={`space-y-1.5${lockCls}`}>
          <label htmlFor={fieldId('cadence')} className="block text-sm font-medium">Cadence</label>
          <select id={fieldId('cadence')} className={inputCls} value={cadence} disabled={calendarFieldsLocked} onChange={(e) => setCadence(e.target.value as typeof cadence)}>
            <option value="ONCE">Ponctuelle</option>
            <option value="MONTHLY">Mensuelle</option>
            <option value="YEARLY">Annuelle</option>
          </select>
        </div>
        <div className={`space-y-1.5${lockCls}`}>
          <label htmlFor={fieldId('first')} className="block text-sm font-medium">Première attribution</label>
          <input id={fieldId('first')} type="date" className={inputCls} value={firstDate} disabled={calendarFieldsLocked} onChange={(e) => setFirstDate(e.target.value)} />
        </div>
        <div className={`space-y-1.5${lockCls}`}>
          <label htmlFor={fieldId('end')} className="block text-sm font-medium">Fin (optionnelle)</label>
          <input id={fieldId('end')} type="date" className={inputCls} value={endDate} disabled={calendarFieldsLocked} onChange={(e) => setEndDate(e.target.value)} />
        </div>
        {(cadence === 'MONTHLY' || cadence === 'YEARLY') && (
          <div className={`space-y-1.5${lockCls}`}>
            <label htmlFor={fieldId('day')} className="block text-sm font-medium">Jour {cadence === 'YEARLY' ? 'annuel' : 'du mois'} (1–31)</label>
            <input id={fieldId('day')} type="number" min={1} max={31} className={inputCls} value={dayOfMonth} disabled={calendarFieldsLocked} onChange={(e) => setDayOfMonth(e.target.value)} />
          </div>
        )}
        {cadence === 'YEARLY' && (
          <div className={`space-y-1.5${lockCls}`}>
            <label htmlFor={fieldId('month')} className="block text-sm font-medium">Mois annuel (1–12)</label>
            <input id={fieldId('month')} type="number" min={1} max={12} className={inputCls} value={monthOfYear} disabled={calendarFieldsLocked} onChange={(e) => setMonthOfYear(e.target.value)} />
          </div>
        )}
        <div className="space-y-1.5">
          <label htmlFor={fieldId('qty')} className="block text-sm font-medium">Quantité (jours)</label>
          <input id={fieldId('qty')} type="number" step="0.5" min="0.5" max="365" className={inputCls} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={fieldId('scope')} className="block text-sm font-medium">Portée</label>
          <select id={fieldId('scope')} className={inputCls} value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
            <option value="ALL_ACTIVE">Tous les actifs</option>
            <option value="TEAM">Une équipe</option>
            <option value="USERS">Personnes choisies</option>
          </select>
        </div>
        {scope === 'TEAM' && (
          <div className="space-y-1.5">
            <label htmlFor={fieldId('team')} className="block text-sm font-medium">Équipe</label>
            <select id={fieldId('team')} className={inputCls} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </div>
        )}
      </div>

      {calendarFieldsLocked && (
        <p className="mt-3 text-xs text-muted">
          Le calendrier est figé car des occurrences ont déjà été exécutées. La quantité, le motif et le périmètre restent modifiables pour les occurrences futures ; créez un nouveau programme pour changer de rythme.
        </p>
      )}

      {scope === 'USERS' && (
        <div className="mt-3 max-h-40 overflow-auto rounded-control border border-line">
          {users.length === 0 && <p className="px-3 py-2 text-sm text-muted">Aucune personne active.</p>}
          {users.map((u) => (
            <label key={u.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <input
                type="checkbox"
                checked={selectedUsers.includes(u.id)}
                onChange={(e) => setSelectedUsers((prev) => (e.target.checked ? [...prev, u.id] : prev.filter((x) => x !== u.id)))}
              />
              {u.name}
            </label>
          ))}
          {selectedInactive.length > 0 && (
            <div className="border-t border-line px-3 py-2 text-sm">
              <p className="text-muted">Sélection encore présente mais personne inactive ou supprimée :</p>
              <ul className="mt-1 space-y-1">
                {selectedInactive.map((id) => (
                  <li key={id} className="flex flex-wrap items-center gap-2">
                    <span>Personne inactive ou supprimée</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setSelectedUsers((prev) => prev.filter((x) => x !== id))}
                    >
                      Retirer
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {preview && (
        <div className="mt-4 rounded-control border border-line bg-raised p-3 text-sm" role="status" aria-live="polite">
          <p className="font-medium">Aperçu serveur ({preview.data.occurrences.length} occurrence(s) à venir)</p>
          <p>Prochaines dates : {preview.data.occurrences.slice(0, 6).join(', ') || '—'}</p>
          <p>Bénéficiaires créditables : {preview.data.creditableCount} sur {preview.data.beneficiaryCount} · {preview.data.quantity} j chacun{preview.data.creditableCount > 0 ? ` (${preview.data.creditableCount * preview.data.quantity} j par occurrence)` : ''}.</p>
          {preview.data.skippedPast > 0 && (
            <p className="text-muted">
              {preview.data.skippedPast} occurrence(s) passée(s) ne seront pas créditées automatiquement
              {preview.data.pastOccurrences.length > 0 ? ` (six dernières : ${preview.data.pastOccurrences.join(', ')})` : ''}.
            </p>
          )}
          {preview.data.ignored.length > 0 && (
            <p className="text-muted">Ignoré(s) : {preview.data.ignored.map((i) => `${i.name} (${i.reason})`).join(', ')}.</p>
          )}
          {preview.data.clampNotes.map((n) => <p key={n} className="text-muted">{n}</p>)}
          {preview.data.activationBlocked && <Alert level="warning">{preview.data.activationBlocked.message}</Alert>}
          {preview.data.closeoutPending && (
            <Alert level="warning">Une clôture est en cours sur cet exercice : les occurrences seront différées puis rejouées, jamais perdues.</Alert>
          )}
          {preview.data.monthlyAccrualWarning && (
            <p className="text-muted">Attention : une acquisition mensuelle existe sur ce type — les recharges s’ajouteront à l’acquisition en cours.</p>
          )}
          {(preview.data as RechargeEditPreview).calendarLocked && (
            <Alert level="danger">Le calendrier a changé alors que des occurrences existent. Le serveur refusera cette modification.</Alert>
          )}
        </div>
      )}

      {message && <div className="mt-3"><Alert level={message.ok ? 'success' : 'danger'}>{message.text}</Alert></div>}

      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" variant="secondary" onClick={onPreview} loading={pending}>Prévisualiser</Button>
        <Button type="button" onClick={onSubmit} loading={pending} disabled={!canConfirm}>
          {editing ? 'Enregistrer les modifications' : 'Créer (en pause)'}
        </Button>
        {editing && <Button type="button" variant="ghost" onClick={() => onDone?.()}>Annuler</Button>}
      </div>
      {!canConfirm && <p className="mt-2 text-xs text-muted">Lancez ou relancez l’aperçu : la confirmation est verrouillée sur la saisie exacte.</p>}
    </Card>
  );
}
