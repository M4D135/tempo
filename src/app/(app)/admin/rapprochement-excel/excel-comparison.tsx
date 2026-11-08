'use client';

import { useRef, useState, useSyncExternalStore } from 'react';
import { FileSpreadsheet, ArrowRight } from 'lucide-react';
import { Button, Card } from '@/components/ui';
import { buildInteropCsv } from '@/lib/csv';
import type { ExcelMapping } from '@/server/domain/excel-reconciliation';
import { inspectExcelAction, compareExcelAction } from './actions';

type Preview = Extract<Awaited<ReturnType<typeof inspectExcelAction>>, { ok: true }>['sheets'];
type Result = Extract<Awaited<ReturnType<typeof compareExcelAction>>, { ok: true }>['result'];
const inputStyle = 'mt-1 block h-10 w-full rounded-control border border-line bg-raised px-3 text-sm';
const subscribeToHydration = () => () => undefined;
function columnLabel(index: number): string { let result = ''; for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) result = String.fromCharCode(65 + (value - 1) % 26) + result; return result; }

export function ExcelComparison({ today }: { today: string }) {
  // Le fichier ne peut être choisi qu’une fois son gestionnaire client installé.
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [file, setFile] = useState<File | null>(null);
  const [sheets, setSheets] = useState<Preview>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const generation = useRef(0);
  const [mapping, setMapping] = useState<ExcelMapping>({ sheet: 0, format: 'grid', headerRow: 1, personColumn: 1, startColumn: 2, endColumn: 3,
    startPartColumn: 0, endPartColumn: 0, firstDateColumn: 2, absenceMarkers: 'CP, RTT, CONGÉ, ABS, X', absenceColors: [],
    from: `${today.slice(0, 4)}-01-01`, to: `${today.slice(0, 4)}-12-31`, includeWeekends: false });
  const sheet = sheets[mapping.sheet];
  const change = (patch: Partial<ExcelMapping>) => { generation.current++; setMapping((current) => ({ ...current, ...patch })); setResult(null); setConfirmed(false); setError(''); };

  async function inspect(next: File | null) {
    const id = ++generation.current;
    setFile(next); setSheets([]); setResult(null); setError(''); setConfirmed(false);
    setMapping((current) => ({ ...current, sheet: 0, absenceColors: [] }));
    if (!next) return;
    setBusy(true);
    try {
      const data = new FormData(); data.set('file', next);
      const response = await inspectExcelAction(data);
      if (id !== generation.current) return;
      if (response.ok) setSheets(response.sheets); else setError(response.error);
    } catch { if (id === generation.current) setError('L’analyse n’a pas abouti. Vérifiez la connexion puis réessayez.'); }
    finally { if (id === generation.current) setBusy(false); }
  }

  async function compare() {
    if (!file || !confirmed) return;
    const id = ++generation.current; setBusy(true); setError(''); setResult(null);
    try {
      const data = new FormData(); data.set('file', file); data.set('mapping', JSON.stringify(mapping));
      const response = await compareExcelAction(data);
      if (id !== generation.current) return;
      if (response.ok) setResult(response.result); else setError(response.error);
    } catch { if (id === generation.current) setError('La comparaison n’a pas abouti. Réessayez dans un instant.'); }
    finally { if (id === generation.current) setBusy(false); }
  }

  function download() {
    if (!result) return;
    const rows = result.differences.map((item) => ({ Personne: item.name, Date: item.date, Partie: item.part, Constat: item.source }));
    const csv = buildInteropCsv(['Personne', 'Date', 'Partie', 'Constat'], rows.map((row) => [row.Personne, row.Date, row.Partie, row.Constat]));
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = `ecarts-excel-tempo-${result.from}-${result.to}.csv`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function columnSelect(key: 'personColumn' | 'startColumn' | 'endColumn' | 'startPartColumn' | 'endPartColumn' | 'firstDateColumn', label: string, optional = false) {
    return <label className="text-sm" key={key}>{label}<select className={inputStyle} value={mapping[key]} onChange={(event) => change({ [key]: Number(event.target.value) })}>
      {optional && <option value={0}>Journée entière</option>}
      {Array.from({ length: sheet?.columnCount ?? 1 }, (_, index) => <option value={index + 1} key={index}>{columnLabel(index + 1)}{sheet?.preview[mapping.headerRow - 1]?.[index]?.text ? ` — ${sheet.preview[mapping.headerRow - 1][index].text.slice(0, 45)}` : ''}</option>)}
    </select></label>;
  }

  return <div className="space-y-5 max-w-6xl">
    <Card className="space-y-3">
      <div className="flex items-center gap-3"><FileSpreadsheet className="h-6 w-6 text-primary-ink" aria-hidden /><h2 className="font-semibold">1. Choisir la feuille de l’équipe</h2></div>
      <p className="text-sm text-muted">Le classeur est analysé pour cette comparaison, sans conservation du fichier. Les demandes, personnes et soldes de Tempo restent inchangés.</p>
      <label className="block text-sm">Classeur Excel (.xlsx, 5 Mo maximum)
        <input type="file" accept=".xlsx" disabled={!ready || busy} className="mt-2 block w-full text-sm file:mr-3 file:rounded-control file:border file:border-line file:bg-sunken file:px-4 file:py-2 file:text-fg" onChange={(event) => void inspect(event.target.files?.[0] ?? null)} />
      </label>
    </Card>
    {sheet && <Card className="space-y-5">
      <h2 className="font-semibold">2. Vérifier la lecture du planning</h2>
      <fieldset disabled={busy} className="min-w-0 space-y-5 disabled:opacity-70">
        <div className="grid sm:grid-cols-3 gap-4">
          <label className="text-sm">Feuille<select className={inputStyle} value={mapping.sheet} onChange={(event) => change({ sheet: Number(event.target.value), absenceColors: [] })}>{sheets.map((item, index) => <option key={index} value={index}>{item.name}</option>)}</select></label>
          <label className="text-sm">Format<select className={inputStyle} value={mapping.format} onChange={(event) => change({ format: event.target.value as ExcelMapping['format'] })}>
            <option value="grid">Planning : une date par colonne</option><option value="list">Liste : une absence par ligne</option><option value="sauge">Calendrier SAUGE exporté par Tempo</option>
          </select></label>
          <label className="text-sm">Ligne des en-têtes<input className={inputStyle} type="number" min={1} max={2499} value={mapping.headerRow} onChange={(event) => change({ headerRow: Number(event.target.value) })} /></label>
        </div>
        <details className="rounded-control border border-line p-3" open><summary className="cursor-pointer text-sm font-medium">Aperçu : premières lignes et colonnes ({sheet.rowCount} lignes)</summary>
          <div className="overflow-auto mt-3 max-h-60"><table className="w-full text-xs"><thead><tr><th className="p-2 text-left">Ligne</th>{sheet.preview[0]?.map((_, index) => <th className="p-2 text-left" key={index}>{columnLabel(index + 1)}</th>)}</tr></thead><tbody>{sheet.preview.map((row, index) => <tr className="border-t border-line" key={index}><th className="p-2 text-left">{index + 1}</th>{row.map((cell, col) => <td key={col} className="p-2 min-w-20 max-w-44"><span className="flex gap-1 items-center">{cell.color && <span aria-label={`Fond ${cell.color}`} className="shrink-0 h-3 w-3 border border-line rounded-sm" style={{ backgroundColor: `#${cell.color}` }} />}<span className="truncate">{cell.text || '—'}</span></span></td>)}</tr>)}</tbody></table></div>
        </details>
        {mapping.format === 'sauge' ? <p className="text-sm text-muted">Blocs mensuels avec le mois en colonne A, puis deux colonnes par jour. La colonne A des lignes suivantes contient les prénoms. Un prénom n’est rapproché que s’il désigne une seule personne de votre périmètre.</p>
          : <div className="grid sm:grid-cols-3 gap-4">{columnSelect('personColumn', 'Personne : e-mail ou nom complet')}{mapping.format === 'list' ? <>
            {columnSelect('startColumn', 'Début de l’absence')}{columnSelect('endColumn', 'Fin de l’absence')}{columnSelect('startPartColumn', 'Partie de début', true)}{columnSelect('endPartColumn', 'Partie de fin', true)}
          </> : columnSelect('firstDateColumn', 'Première colonne de dates')}</div>}
        {mapping.format !== 'list' && <div className="space-y-3">
          <label className="block text-sm">Codes qui signifient « absent » (séparés par une virgule)<input className={inputStyle} value={mapping.absenceMarkers} onChange={(event) => change({ absenceMarkers: event.target.value })} /></label>
          {sheet.colors.length > 0 && <div><p className="text-sm mb-2">Cochez uniquement les couleurs des cellules d’absence vides.</p><div className="flex flex-wrap gap-2">{sheet.colors.map((color) => <label key={color} className="inline-flex items-center gap-2 rounded-control border border-line px-3 py-2 text-xs"><input type="checkbox" checked={mapping.absenceColors.includes(color)} onChange={(event) => change({ absenceColors: event.target.checked ? [...mapping.absenceColors, color] : mapping.absenceColors.filter((item) => item !== color) })} /><span className="h-4 w-4 border border-line rounded-sm" style={{ backgroundColor: `#${color}` }} />#{color}</label>)}</div></div>}
          <p className="text-xs text-muted">Une cellule vide d’une autre couleur est lue comme présente. Les textes inconnus et formules sont exclus et signalés. Les mises en forme conditionnelles ne sont pas interprétées.</p>
        </div>}
        <div className="flex flex-wrap gap-4 items-end"><label className="text-sm">Du<input className={inputStyle} type="date" value={mapping.from} onChange={(event) => change({ from: event.target.value })} /></label><label className="text-sm">Au<input className={inputStyle} type="date" value={mapping.to} onChange={(event) => change({ to: event.target.value })} /></label><label className="text-sm py-2 inline-flex items-center gap-2"><input type="checkbox" checked={mapping.includeWeekends} onChange={(event) => change({ includeWeekends: event.target.checked })} />Inclure samedis et dimanches</label></div>
        <div className="rounded-control bg-sunken p-4 text-sm space-y-2"><p>La comparaison porte sur les absences pré-validées dans Tempo, y compris les annulations et raccourcissements encore en attente. Elle ne compare ni les soldes ni les motifs d’absence.</p>
          <p>{mapping.format === 'list' ? 'La liste doit contenir toutes les absences des personnes présentes dans le fichier, sur la période choisie. Les personnes sans ligne ne sont pas comparées.' : 'Seules les dates et personnes reconnues dans la feuille sont comparées. Ce format de planning utilise une journée entière par colonne ; le format SAUGE distingue les deux demi-journées.'}</p>
          <label className="flex items-start gap-2 font-medium pt-1"><input className="mt-1" type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />J’ai vérifié le format, les colonnes, la légende et la période.</label>
        </div>
        <Button onClick={() => void compare()} disabled={!confirmed} loading={busy}>Comparer avec Tempo <ArrowRight className="h-4 w-4" aria-hidden /></Button>
      </fieldset>
    </Card>}
    {busy && <p role="status" className="text-sm text-muted">Analyse en cours…</p>}
    {error && <p role="alert" className="rounded-control border border-danger bg-danger-soft text-danger p-4 text-sm">{error}</p>}
    {result && <Card className="space-y-4" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="font-semibold">Résultat du rapprochement</h2><Button variant="secondary" onClick={download} disabled={result.differences.length === 0}>Télécharger les écarts (.csv)</Button></div>
      <p className="text-sm text-muted">{result.people} personne(s) comparée(s), du {result.from} au {result.to}, {result.includeWeekends ? 'week-ends inclus' : 'du lundi au vendredi'}. Lecture Tempo du {new Date(result.comparedAt).toLocaleString('fr-FR')}.</p>
      <div className="grid sm:grid-cols-3 gap-3">{[[result.matchingHalves, 'demi-journées d’absence identiques'], [result.excelOnly, 'demi-journées dans Excel uniquement'], [result.tempoOnly, 'demi-journées dans Tempo uniquement']].map(([value, label]) => <div key={label} className="rounded-control border border-line p-4"><div className="text-2xl font-semibold">{value}</div><div className="text-sm text-muted">{label}</div></div>)}</div>
      {result.comparedHalves === 0 ? <p className="text-warning font-medium">Aucune journée n’a pu être comparée. Vérifiez les personnes, les dates et le format avant de conclure.</p> : result.differences.length === 0 && <p className="text-sm">Aucun écart sur les cellules effectivement comparées.{result.issues.length > 0 && ' Des éléments exclus restent à vérifier ci-dessous.'}</p>}
      {result.issues.length > 0 && <details open className="border border-line rounded-control p-3"><summary className="text-sm font-medium cursor-pointer">{result.issues.length} élément(s) à vérifier ou exclus</summary><ul className="mt-3 text-sm space-y-2 max-h-72 overflow-auto">{result.issues.map((issue, index) => <li key={index}>Ligne {issue.row} — {issue.person} : {issue.message}</li>)}</ul></details>}
      {result.differences.length > 0 && <><p className="text-sm">Vérifiez les écarts avec l’équipe avant de modifier la feuille ou une demande. {result.differences.length > 200 && 'Les 200 premiers sont affichés ; le téléchargement contient tous les écarts.'}</p><div className="overflow-auto"><table className="w-full text-sm"><thead><tr>{['Personne', 'Date', 'Demi-journée', 'Constat'].map((label) => <th className="text-left p-2" key={label}>{label}</th>)}</tr></thead><tbody>{result.differences.slice(0, 200).map((item, index) => <tr className="border-t border-line" key={index}><td className="p-2">{item.name}</td><td className="p-2 whitespace-nowrap">{item.date}</td><td className="p-2">{item.part}</td><td className="p-2">{item.source}</td></tr>)}</tbody></table></div></>}
    </Card>}
  </div>;
}
