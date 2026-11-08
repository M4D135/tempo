'use client';
import { useMemo, useState } from 'react';
import { Alert, Button } from '@/components/ui';
import { validateAttendanceCorrection, type AttendanceKind, type AttendancePoint } from '@/server/domain/attendance';
import { attendanceCorrectionMetrics, attendanceWallFields, attendanceWallInstant } from '@/server/domain/attendance-correction-preview';

const control = 'border border-line bg-raised rounded-control px-3 py-2 text-sm';
const kinds = { IN: 'Entrée', BREAK_START: 'Début de pause', BREAK_END: 'Fin de pause', OUT: 'Sortie' };
type Row = { id: number; kind: AttendanceKind; date: string; time: string; originalAt?: number; originalDate?: string; originalTime?: string };
function sourceRows(points: readonly AttendancePoint[], timeZone: string): Row[] {
  return points.map((point, index) => { const wall = attendanceWallFields(point.at, timeZone); return { id: index + 1, kind: point.kind, ...wall, originalAt: point.at, originalDate: wall.date, originalTime: wall.time }; });
}
const duration = (value: number) => `${Math.floor(value / 3_600_000)} h ${String(Math.floor(value % 3_600_000 / 60_000)).padStart(2, '0')}`;
export function CorrectionEditor({ date, timeZone = 'Europe/Paris', initialPoints = [], plannedStartAt, plannedEndAt }: {
  date: string; timeZone?: string; initialPoints?: readonly AttendancePoint[]; plannedStartAt?: string; plannedEndAt?: string;
}) {
  const [rows, setRows] = useState<Row[]>(() => sourceRows(initialPoints, timeZone));
  const [nextId, setNextId] = useState(initialPoints.length + 1);
  function update(id: number, key: 'kind' | 'date' | 'time', value: string) { setRows(rows.map((r) => r.id === id ? { ...r, [key]: value } as Row : r)); }
  const preview = useMemo(() => {
    try {
      const points = rows.map((row) => ({ kind: row.kind, at: row.originalAt !== undefined && row.date === row.originalDate && row.time === row.originalTime
        ? row.originalAt : attendanceWallInstant(row.date, row.time, timeZone) }));
      validateAttendanceCorrection({ points, reason: 'Aperçu de la correction' });
      return { points, before: attendanceCorrectionMetrics(initialPoints, timeZone), after: attendanceCorrectionMetrics(points, timeZone), error: null };
    } catch (error) { return { points: [], before: null, after: null, error: error instanceof Error ? error.message : 'Vérifiez les horaires.' }; }
  }, [rows, initialPoints, timeZone]);
  return <div className="space-y-4">
    <input name="pointsJson" type="hidden" value={preview.error ? '' : JSON.stringify(preview.points)} />
    <p className="text-sm text-muted">{initialPoints.length ? 'Les horaires effectifs sont repris, avec leur précision d’origine. Modifiez uniquement ce qui doit être corrigé.' : 'Aucun horaire réalisé connu. Ajoutez les événements réellement effectués ; le planning reste une suggestion distincte.'}</p>
    {initialPoints.length > 0 && <section aria-label="Chronologie avant correction" className="rounded-control border border-line bg-sunken p-3"><h3 className="text-sm font-semibold">Avant cette proposition · {timeZone}</h3><ol className="mt-2 space-y-1 text-sm">{initialPoints.map((point, index) => { const wall = attendanceWallFields(point.at, timeZone); return <li key={index} className="break-words">{kinds[point.kind]} · <time dateTime={new Date(point.at).toISOString()}>{wall.date} à {wall.time}</time></li>; })}</ol><p className="mt-2 text-xs text-muted">Référence conservée : les lignes modifiables ci-dessous constituent votre proposition.</p></section>}
    {plannedStartAt && plannedEndAt && <Button type="button" variant="secondary" onClick={() => { setRows(sourceRows([{ kind: 'IN', at: new Date(plannedStartAt).getTime() }, { kind: 'OUT', at: new Date(plannedEndAt).getTime() }], timeZone)); setNextId(3); }}>Utiliser les bornes du service prévu comme suggestion</Button>}
    {plannedStartAt && plannedEndAt && <p className="text-xs text-muted">Cette suggestion remplace les lignes du formulaire ; ajoutez vos pauses réelles. Elle ne prouve pas le temps effectué.</p>}
    {rows.map((row, index) => <div key={row.id} className="flex flex-wrap items-end gap-2"><label className="grid gap-1 text-sm">Événement {index + 1}<select aria-label={`Type événement ${index + 1}`} value={row.kind} onChange={(e) => update(row.id, 'kind', e.target.value)} className={control}>{Object.entries(kinds).map(([key, name]) => <option value={key} key={key}>{name}</option>)}</select></label><label className="grid gap-1 text-sm">Date<input aria-label={`Date événement ${index + 1}`} type="date" required value={row.date} onChange={(e) => update(row.id, 'date', e.target.value)} className={control} /></label><label className="grid gap-1 text-sm">Heure<input aria-label={`Heure événement ${index + 1}`} type="time" step="0.001" required value={row.time} onChange={(e) => update(row.id, 'time', e.target.value)} className={control} /></label><Button type="button" variant="ghost" onClick={() => setRows(rows.filter((r) => r.id !== row.id))} aria-label={`Retirer événement ${index + 1}`}>Retirer</Button></div>)}
    {!rows.length && <Alert level="warning">Cette proposition indique zéro temps réalisé pour toute la journée. Une justification et la décision d’un responsable restent nécessaires.</Alert>}
    <Button type="button" variant="secondary" disabled={rows.length >= 64} onClick={() => { setRows([...rows, { id: nextId, kind: rows.length ? 'OUT' : 'IN', date: rows.at(-1)?.date ?? date, time: '' }]); setNextId(nextId + 1); }}>Ajouter un horaire</Button>
    {preview.error ? <Alert level="warning">{preview.error}</Alert> : <div className="overflow-x-auto rounded-control border border-line p-3" aria-label="Comparaison de la correction"><table className="w-full text-sm"><thead><tr className="text-left"><th className="pb-2">Durées</th><th>Avant</th><th>Proposition</th><th>Écart</th></tr></thead><tbody>{([
      ['Travail', 'workedMilliseconds'], ['Pauses', 'breakMilliseconds'], ['Part entre 22 h et 6 h', 'nightMilliseconds'],
    ] as const).map(([label, key]) => { const before = preview.before![key]; const after = preview.after![key]; const delta = before !== null && after !== null ? after - before : null; return <tr key={key} className="border-t border-line"><th className="py-2 text-left font-medium pr-3">{label}</th><td className="pr-3 whitespace-nowrap">{before === null ? 'Non calculable' : duration(before)}</td><td className="pr-3 whitespace-nowrap">{after === null ? 'Non calculable' : duration(after)}</td><td className="whitespace-nowrap">{delta === null ? 'Non comparable' : `${delta < 0 ? '−' : '+'}${duration(Math.abs(delta))}`}</td></tr>; })}</tbody></table><p className="text-xs text-muted mt-2">Segments terminés uniquement. La plage 22 h–6 h est un repère de comparaison, sans règle de paie.</p></div>}
  </div>;
}
