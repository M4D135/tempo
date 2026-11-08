'use client';
import { Button } from '@/components/ui';
import { formatTimeOfDay, parseTimeOfDay } from '@/lib/time-of-day';
export type PlannedBreak = { startMinute: number; dayOffset: 0 | 1; durationMinutes: number };
const field = 'h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
export function PlannedBreaksEditor({ breaks, startMinute, endDayOffset, onChange }: { breaks: readonly PlannedBreak[]; startMinute: number; endDayOffset: number; onChange: (breaks: PlannedBreak[]) => void }) {
  const update = (index: number, patch: Partial<PlannedBreak>) => onChange(breaks.map((item, i) => i === index ? { ...item, ...patch } : item));
  return <fieldset className="space-y-3 rounded-control border border-dashed border-line p-3"><legend className="px-2 text-xs font-medium">Pauses prévisionnelles horodatées</legend>
    <p className="text-xs text-muted">Une pause horodatée retire la personne de la couverture pendant cette plage. Sans plage, seule la durée globale est déduite des heures.</p>
    {breaks.map((item, index) => <div key={index} className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
      <label className="grid gap-1 text-xs">Début pause {index + 1}<input className={field} type="time" required value={formatTimeOfDay(item.startMinute)} onChange={(event) => { const minute = parseTimeOfDay(event.target.value); if (minute !== null) update(index, { startMinute: minute }); }} /></label>
      <label className="grid gap-1 text-xs">Jour de la pause<select className={field} value={item.dayOffset} onChange={(event) => update(index, { dayOffset: Number(event.target.value) as 0 | 1 })}><option value={0}>Même jour</option>{endDayOffset > 0 && <option value={1}>Lendemain</option>}</select></label>
      <label className="grid gap-1 text-xs">Durée (minutes)<input className={field} type="number" required min={1} max={240} value={item.durationMinutes} onChange={(event) => update(index, { durationMinutes: Number(event.target.value) })} /></label>
      <Button type="button" variant="ghost" className="self-end" onClick={() => onChange(breaks.filter((_, i) => i !== index))}>Retirer la pause {index + 1}</Button>
    </div>)}
    <Button type="button" variant="secondary" size="sm" disabled={breaks.length >= 8} onClick={() => onChange([...breaks, { startMinute: (startMinute + 120) % 1440, dayOffset: (startMinute + 120 >= 1440 ? 1 : 0), durationMinutes: 15 }])}>Ajouter une pause horodatée</Button>
  </fieldset>;
}
