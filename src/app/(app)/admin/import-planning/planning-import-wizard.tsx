'use client';

import { useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { Alert, Button, Card, Pill } from '@/components/ui';
import { formatDaysFr, formatMediumFr, todayISO } from '@/lib/dates';
import type {
  PlanningImportPreview,
  PlanningImportResult,
  PlanningImportSettings,
  PlanningPreviewPerson,
  PlanningPreviewRequest,
  PlanningWorkbookInspection,
} from '@/server/services/planning-import';
import { applyPlanningAction, inspectPlanningAction, previewPlanningAction } from './actions';

type Step = 'upload' | 'settings' | 'preview' | 'done';
type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

const inputStyle = 'mt-1 block h-10 w-full rounded-control border border-line bg-raised px-3 text-sm';
const subscribeToHydration = () => () => undefined;

const DECISIONS: Record<PlanningPreviewPerson['decision'], { label: string; tone: Tone }> = {
  existing: { label: 'Compte existant', tone: 'success' },
  new: { label: 'Compte à créer', tone: 'info' },
  ambiguous: { label: 'Plusieurs comptes possibles', tone: 'warning' },
  unknown: { label: 'Aucun compte', tone: 'warning' },
  excluded: { label: 'Écartée', tone: 'neutral' },
};
const PARTS: Record<string, string> = { MORNING: 'matin', AFTERNOON: 'après-midi' };

function withPart(date: string, part: string) {
  return PARTS[part] ? `${formatMediumFr(date)} (${PARTS[part]})` : formatMediumFr(date);
}

function describeRequest(request: PlanningPreviewRequest) {
  if (request.startDate === request.endDate) return `le ${withPart(request.startDate, request.startPart)}`;
  return `du ${withPart(request.startDate, request.startPart)} au ${withPart(request.endDate, request.endPart)}`;
}

/** Choix initiaux d'une feuille : couleurs proposées, codes reconnus, année entière. */
function settingsFor(inspection: PlanningWorkbookInspection, sheetIndex: number, year: number | null): PlanningImportSettings {
  const sheet = inspection.sheets[sheetIndex];
  const { choices } = inspection;
  const effectiveYear = sheet?.year ?? year ?? Number(todayISO().slice(0, 4));
  const codeTypes: Record<string, string | null> = {};
  for (const { code } of sheet?.codes ?? []) codeTypes[code] = choices.suggestedCodeTypes[code] ?? null;
  return {
    sheet: sheetIndex,
    year,
    teamId: choices.defaultTeamId,
    from: `${effectiveYear}-01-01`,
    to: `${effectiveYear}-12-31`,
    absenceColors: (sheet?.colors ?? []).filter((color) => color.suggested).map((color) => color.color),
    codeTypes,
    defaultLeaveTypeId: choices.defaultLeaveTypeId ?? '',
    createMissing: true,
    excluded: [],
  };
}

function Figure({ value, label }: { value: string | number; label: string }) {
  return (
    <div className="rounded-control border border-line bg-raised p-3">
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
      <div className="text-xs text-muted">{label}</div>
    </div>
  );
}

export function PlanningImportWizard() {
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  // Le classeur reste en mémoire : l'aperçu et l'enregistrement relisent le même fichier.
  const fileRef = useRef<File | null>(null);
  const [step, setStep] = useState<Step>('upload');
  const [filename, setFilename] = useState('');
  const [inspection, setInspection] = useState<PlanningWorkbookInspection | null>(null);
  const [inspectedYear, setInspectedYear] = useState<number | null>(null);
  const [yearDraft, setYearDraft] = useState('');
  const [settings, setSettings] = useState<PlanningImportSettings | null>(null);
  const [preview, setPreview] = useState<PlanningImportPreview | null>(null);
  const [stale, setStale] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const [result, setResult] = useState<PlanningImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function payload(fields: Record<string, string>) {
    const data = new FormData();
    if (fileRef.current) data.append('file', fileRef.current);
    for (const [name, value] of Object.entries(fields)) data.append(name, value);
    return data;
  }

  function inspect(year: number | null) {
    if (!fileRef.current) { setError('Choisissez le classeur Excel du planning.'); return; }
    setError(null);
    startTransition(async () => {
      const response = await inspectPlanningAction(payload(year ? { year: String(year) } : {}));
      if (!response.ok) { setError(response.error); return; }
      setFilename(response.filename);
      setInspection(response.inspection);
      setInspectedYear(year);
      setSettings(settingsFor(response.inspection, response.inspection.suggestedSheet ?? 0, year));
      setPreview(null);
      setStep('settings');
    });
  }

  function change(patch: Partial<PlanningImportSettings>) {
    setSettings((current) => (current ? { ...current, ...patch } : current));
    setStale(true);
  }

  function analyse() {
    if (!settings) return;
    setError(null);
    startTransition(async () => {
      const response = await previewPlanningAction(payload({ settings: JSON.stringify(settings) }));
      if (!response.ok) { setError(response.error); return; }
      setPreview(response.preview);
      setStale(false);
      setConfirmed(false);
      setOpened(null);
      setStep('preview');
    });
  }

  function save() {
    if (!settings || !preview) return;
    setError(null);
    startTransition(async () => {
      const response = await applyPlanningAction(payload({ settings: JSON.stringify(settings), fingerprint: preview.fingerprint }));
      if (!response.ok) { setError(response.error); return; }
      setResult(response.result);
      setStep('done');
    });
  }

  function reset() {
    fileRef.current = null;
    setStep('upload');
    setInspection(null);
    setSettings(null);
    setPreview(null);
    setResult(null);
    setError(null);
    setYearDraft('');
  }

  const sheet = inspection && settings ? inspection.sheets[settings.sheet] : null;
  const leaveTypes = inspection?.choices.leaveTypes ?? [];
  const teams = inspection?.choices.teams ?? [];
  const yearMissing = !!sheet && !sheet.error && sheet.year === null;

  return (
    <div className="space-y-4">
      {error && <Alert level="danger">{error}</Alert>}

      {step === 'upload' && (
        <Card className="space-y-4">
          <div className="space-y-2">
            <h2 className="text-base font-semibold">Choisir le planning</h2>
            <p className="text-sm text-muted">
              Un classeur Excel (.xlsx) en blocs mensuels : pour chaque mois, une ligne d’en-tête (le mois en colonne A, puis les jours 1, 2…
              chacun sur deux colonnes, matin et après-midi), puis une ligne par personne avec son nom en colonne A. Une absence est une cellule
              vide colorée, ou un code que vous associerez à un type d’absence ; les lettres d’affectation (M, F…) signifient « présent ».
            </p>
            <p className="text-sm text-muted">
              Cet import sert à la reprise initiale d’un planning tenu sous Excel ; ensuite, les absences se posent et se valident dans Tempo.
              Rien n’est enregistré avant l’aperçu et votre confirmation, et une absence déjà présente n’est jamais recréée.
            </p>
          </div>
          <form
            onSubmit={(event) => { event.preventDefault(); inspect(null); }}
            className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end"
          >
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Classeur Excel (.xlsx)</span>
              <input
                type="file"
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                required
                disabled={!ready || pending}
                onChange={(event) => { fileRef.current = event.target.files?.[0] ?? null; }}
                className="block w-full text-sm file:mr-3 file:rounded-control file:border-0 file:bg-raised file:px-4 file:py-2 file:text-sm file:font-medium"
              />
            </label>
            <Button type="submit" loading={pending} disabled={!ready}>Lire le classeur</Button>
          </form>
        </Card>
      )}

      {step === 'settings' && inspection && settings && sheet && (
        <Card className="space-y-5">
          <div className="space-y-1">
            <h2 className="text-base font-semibold">Réglages — {filename}</h2>
            <p className="text-sm text-muted">Vérifiez ce que Tempo a compris du classeur, puis lancez l’analyse : rien n’est encore enregistré.</p>
          </div>

          {leaveTypes.length === 0 && (
            <Alert level="warning">Aucun type d’absence actif : créez-en un (Administration → Types &amp; politiques) avant d’importer.</Alert>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <label className="text-sm">
              Feuille
              <select
                className={inputStyle}
                value={settings.sheet}
                onChange={(event) => { setSettings(settingsFor(inspection, Number(event.target.value), inspectedYear)); setStale(true); }}
              >
                {inspection.sheets.map((item) => (
                  <option key={item.index} value={item.index}>
                    {item.name}{item.error ? ' — illisible' : ` — ${item.months} mois, ${item.people} personne(s)`}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              Du
              <input className={inputStyle} type="date" value={settings.from} onChange={(event) => change({ from: event.target.value })} />
            </label>
            <label className="text-sm">
              Au
              <input className={inputStyle} type="date" value={settings.to} onChange={(event) => change({ to: event.target.value })} />
            </label>
          </div>

          {sheet.error && <Alert level="danger">{sheet.error}</Alert>}
          {yearMissing && (
            <div className="flex flex-wrap items-end gap-3 rounded-control border border-line bg-raised p-3">
              <label className="text-sm">
                Année du planning
                <input className={inputStyle} type="number" min={2000} max={2100} value={yearDraft} onChange={(event) => setYearDraft(event.target.value)} />
              </label>
              <Button
                type="button"
                variant="secondary"
                loading={pending}
                disabled={!/^\d{4}$/.test(yearDraft)}
                onClick={() => inspect(Number(yearDraft))}
              >
                Relire avec cette année
              </Button>
              <p className="w-full text-xs text-muted">Les mois de cette feuille sont écrits sans année et le nom de la feuille n’en porte pas.</p>
            </div>
          )}
          {!sheet.error && !yearMissing && (
            <p className="text-sm text-muted">
              {sheet.months} mois lu(s), {sheet.people} personne(s) dans la feuille « {sheet.name} ».
              {sheet.issueCount > 0 && ` ${sheet.issueCount} remarque(s) de lecture, détaillées dans l’aperçu.`}
            </p>
          )}

          {!sheet.error && !yearMissing && (
            <>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Couleurs qui signifient « absent »</legend>
                <p className="text-xs text-muted">
                  Une absence est une cellule vide de l’une de ces couleurs. Les couleurs posées surtout le week-end, ou jamais sur une cellule vide,
                  ne sont pas cochées d’office.
                </p>
                {sheet.colors.length === 0 ? (
                  <p className="text-sm text-muted">Aucune cellule colorée dans cette feuille : seuls les codes ci-dessous peuvent marquer une absence.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {sheet.colors.map((color) => (
                      <label key={color.color} className="inline-flex items-center gap-2 rounded-control border border-line px-3 py-2 text-xs">
                        <input
                          type="checkbox"
                          checked={settings.absenceColors.includes(color.color)}
                          onChange={(event) => change({
                            absenceColors: event.target.checked
                              ? [...settings.absenceColors, color.color]
                              : settings.absenceColors.filter((item) => item !== color.color),
                          })}
                        />
                        <span aria-hidden className="h-4 w-4 rounded-sm border border-line" style={{ backgroundColor: `#${color.color}` }} />
                        <span className="font-mono">#{color.color}</span>
                        <span className="text-muted">{color.emptyCount} vide(s) sur {color.count}</span>
                      </label>
                    ))}
                  </div>
                )}
                <label className="block max-w-md text-sm">
                  Type d’absence des cellules colorées
                  <select className={inputStyle} value={settings.defaultLeaveTypeId} onChange={(event) => change({ defaultLeaveTypeId: event.target.value })}>
                    {leaveTypes.map((type) => <option key={type.id} value={type.id}>{type.label}</option>)}
                  </select>
                </label>
              </fieldset>

              {sheet.codes.length > 0 && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">Codes écrits dans les cellules</legend>
                  <p className="text-xs text-muted">Un code est une affectation (présent) tant que vous ne l’associez pas à un type d’absence.</p>
                  <div className="grid max-h-72 gap-2 overflow-auto sm:grid-cols-2">
                    {sheet.codes.map(({ code, count }) => (
                      <label key={code} className="flex items-center gap-3 rounded-control border border-line px-3 py-2 text-sm">
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-mono">{code}</span> <span className="text-xs text-muted">({count})</span>
                        </span>
                        <select
                          aria-label={`Sens du code ${code}`}
                          className="h-9 rounded-control border border-line bg-raised px-2 text-sm"
                          value={settings.codeTypes[code] ?? ''}
                          onChange={(event) => change({ codeTypes: { ...settings.codeTypes, [code]: event.target.value || null } })}
                        >
                          <option value="">Présent (affectation)</option>
                          {leaveTypes.map((type) => <option key={type.id} value={type.id}>{type.label}</option>)}
                        </select>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}

              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Personnes sans compte</legend>
                <label className="flex items-start gap-2 text-sm">
                  <input className="mt-1" type="checkbox" checked={settings.createMissing} onChange={(event) => change({ createMissing: event.target.checked })} />
                  <span>
                    Créer leur compte (rôle Employé, identifiant tiré du nom écrit dans le planning, comme « camille.martin@tempo.local »,
                    mot de passe provisoire à changer à la première connexion).
                    Sinon, ces personnes sont écartées.
                  </span>
                </label>
                {settings.createMissing && (
                  <label className="block max-w-md text-sm">
                    Équipe des nouveaux comptes
                    <select className={inputStyle} value={settings.teamId ?? ''} onChange={(event) => change({ teamId: event.target.value || null })}>
                      <option value="">Sans équipe</option>
                      {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
                    </select>
                  </label>
                )}
              </fieldset>
            </>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              loading={pending}
              disabled={!!sheet.error || yearMissing || sheet.months === 0 || !settings.defaultLeaveTypeId}
              onClick={analyse}
            >
              Analyser
            </Button>
            {preview && !stale && <Button type="button" variant="secondary" onClick={() => setStep('preview')}>Revenir à l’aperçu</Button>}
            <Button type="button" variant="ghost" onClick={reset}>Changer de classeur</Button>
          </div>
        </Card>
      )}

      {step === 'preview' && preview && settings && (
        <Card className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">Aperçu — feuille « {preview.sheetName} », {formatMediumFr(preview.from)} au {formatMediumFr(preview.to)}</h2>
            {stale ? <Pill tone="warning">À mettre à jour</Pill> : <Pill tone="success">À jour</Pill>}
          </div>

          <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-5">
            <Figure value={preview.totals.requests} label={`absence(s) à créer, ${formatDaysFr(preview.totals.days)}`} />
            <Figure value={preview.totals.created} label="compte(s) à créer" />
            <Figure value={preview.totals.existing} label="personne(s) reconnue(s)" />
            <Figure value={preview.totals.alreadyInTempo} label="demi-journée(s) déjà dans Tempo" />
            <Figure value={preview.totals.skipped} label="personne(s) écartée(s)" />
          </div>

          {preview.balanceTypes.length > 0 && (
            <Alert level="warning">
              Les absences importées sont enregistrées validées sans décompter de solde ({preview.balanceTypes.join(', ')}) : le planning ne
              dit ni le motif ni le solde. Ajustez les soldes ensuite si besoin (Administration → Soldes).
            </Alert>
          )}
          {preview.totals.tempoOnly > 0 && (
            <Alert level="info">
              {preview.totals.tempoOnly} demi-journée(s) sont absentes dans Tempo mais présentes dans le planning : Tempo n’est pas modifié pour elles.
            </Alert>
          )}
          {preview.totals.uncertain > 0 && (
            <Alert level="warning">
              {preview.totals.uncertain} demi-journée(s) sont ignorées faute de pouvoir les lire avec certitude (cellule calculée ou lignes contradictoires).
            </Alert>
          )}
          {preview.conditionalFormattingIgnored && (
            <Alert level="info">Le classeur contient des couleurs conditionnelles : elles sont ignorées, seules comptent les couleurs posées à la main.</Alert>
          )}

          <div className="max-h-[28rem] overflow-auto rounded-control border border-line">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-raised">
                <tr className="text-left text-xs text-muted">
                  <th className="px-3 py-2">Importer</th>
                  <th className="px-3 py-2">Nom dans le planning</th>
                  <th className="px-3 py-2">Compte Tempo</th>
                  <th className="px-3 py-2">Absences</th>
                  <th className="px-3 py-2">Déjà dans Tempo</th>
                  <th className="px-3 py-2"><span className="sr-only">Détail</span></th>
                </tr>
              </thead>
              <tbody>
                {preview.people.map((person) => {
                  const included = !settings.excluded.includes(person.key);
                  const decision = DECISIONS[person.decision];
                  return [
                    <tr key={person.key} className="border-t border-line align-top">
                      <td className="px-3 py-1.5">
                        <input
                          type="checkbox"
                          aria-label={`Importer ${person.name}`}
                          checked={included}
                          disabled={person.decision === 'ambiguous' || person.decision === 'unknown'}
                          onChange={(event) => change({
                            excluded: event.target.checked
                              ? settings.excluded.filter((key) => key !== person.key)
                              : [...settings.excluded, person.key],
                          })}
                        />
                      </td>
                      <td className="px-3 py-1.5">
                        <div className="font-medium">{person.name}</div>
                        <div className="text-xs text-muted">ligne(s) {person.rows.join(', ')}</div>
                      </td>
                      <td className="px-3 py-1.5">
                        <Pill tone={decision.tone}>{decision.label}</Pill>
                        {person.account && (
                          <div className="mt-1 text-xs text-muted">{person.accountName ? `${person.accountName} · ` : ''}{person.account}</div>
                        )}
                      </td>
                      <td className="px-3 py-1.5 tabular-nums">
                        {person.requests ? `${person.requests} · ${formatDaysFr(person.days)}` : '—'}
                      </td>
                      <td className="px-3 py-1.5 tabular-nums">{person.alreadyInTempo ? `${person.alreadyInTempo} demi-j.` : '—'}</td>
                      <td className="px-3 py-1.5 text-right">
                        {person.requests > 0 && (
                          <Button type="button" variant="ghost" size="sm" aria-expanded={opened === person.key} onClick={() => setOpened(opened === person.key ? null : person.key)}>
                            {opened === person.key ? 'Masquer' : 'Voir'}
                          </Button>
                        )}
                      </td>
                    </tr>,
                    opened === person.key && (
                      <tr key={`${person.key}-detail`} className="border-t border-line bg-sunken">
                        <td />
                        <td colSpan={5} className="px-3 py-2">
                          <ul className="space-y-1 text-xs">
                            {person.sample.map((request, index) => (
                              <li key={index}>{describeRequest(request)} — {request.leaveTypeLabel}, {formatDaysFr(request.days)}</li>
                            ))}
                          </ul>
                          {person.requests > person.sample.length && (
                            <p className="mt-1 text-xs text-muted">… et {person.requests - person.sample.length} autre(s).</p>
                          )}
                        </td>
                      </tr>
                    ),
                  ];
                })}
              </tbody>
            </table>
          </div>

          {preview.issues.length > 0 && (
            <details className="rounded-control border border-line">
              <summary className="cursor-pointer px-3 py-2 text-sm font-medium">{preview.issueCount} remarque(s) de lecture</summary>
              <div className="max-h-56 overflow-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-raised">
                    <tr className="text-left text-xs text-muted">
                      <th className="px-3 py-2">Ligne</th>
                      <th className="px-3 py-2">Remarque</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.issues.map((issue, index) => (
                      <tr key={index} className="border-t border-line">
                        <td className="px-3 py-1.5 tabular-nums">{issue.row || '—'}</td>
                        <td className="px-3 py-1.5">{issue.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {preview.issueCount > preview.issues.length && (
                  <p className="px-3 py-2 text-xs text-muted">… et {preview.issueCount - preview.issues.length} autre(s).</p>
                )}
              </div>
            </details>
          )}

          {stale ? (
            <div className="flex flex-wrap items-center gap-2">
              <Alert level="info">Vous avez modifié la sélection : mettez l’aperçu à jour avant d’enregistrer.</Alert>
              <Button type="button" loading={pending} onClick={analyse}>Mettre à jour l’aperçu</Button>
            </div>
          ) : preview.totals.requests === 0 && preview.totals.created === 0 ? (
            <Alert level="info">Rien à enregistrer : les personnes retenues et leurs absences sont déjà dans Tempo.</Alert>
          ) : (
            <div className="space-y-3">
              <label className="flex items-start gap-2 text-sm font-medium">
                <input className="mt-1" type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                J’ai vérifié les personnes, les comptes à créer et les absences de cet aperçu.
              </label>
              <Button type="button" loading={pending} disabled={!confirmed} onClick={save}>
                Enregistrer {preview.totals.requests} absence(s){preview.totals.created ? ` et créer ${preview.totals.created} compte(s)` : ''}
              </Button>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={() => setStep('settings')}>Modifier les réglages</Button>
            <Button type="button" variant="ghost" onClick={reset}>Changer de classeur</Button>
          </div>
        </Card>
      )}

      {step === 'done' && result && (
        <Card className="space-y-4">
          <Alert level={result.applied ? 'success' : 'info'}>{result.summary}</Alert>
          {result.createdAccounts.length > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium">
                Mots de passe provisoires — à transmettre une seule fois, chaque personne devra le changer à sa première connexion.
                Cette liste ne sera plus affichée.
              </p>
              <div className="max-h-72 overflow-auto rounded-control border border-line">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-raised">
                    <tr className="text-left text-xs text-muted">
                      <th className="px-3 py-2">Nom</th>
                      <th className="px-3 py-2">Identifiant</th>
                      <th className="px-3 py-2">Mot de passe provisoire</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.createdAccounts.map((account) => (
                      <tr key={account.email} className="border-t border-line">
                        <td className="px-3 py-1.5">{account.name}</td>
                        <td className="px-3 py-1.5">{account.email}</td>
                        <td className="px-3 py-1.5 font-mono text-xs">{account.password}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <a href="/calendrier" className="text-sm font-medium text-primary-ink underline underline-offset-2">Voir le calendrier</a>
            <Button type="button" variant="secondary" onClick={reset}>Importer un autre planning</Button>
          </div>
        </Card>
      )}
    </div>
  );
}
