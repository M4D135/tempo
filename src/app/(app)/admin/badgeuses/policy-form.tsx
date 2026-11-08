import { formatTimeOfDay } from '@/lib/time-of-day';
import { Button } from '@/components/ui';
import type { AttendancePolicyInput } from '@/server/domain/attendance-policy';
import { AttendanceForm } from '../../pointage/attendance-form';
import { attendanceSettingsAction } from './actions';
const control = 'w-full border border-line bg-raised rounded-control px-3 py-2 text-sm';
const Hidden = ({ name, value }: { name: string; value: string | number }) => <input type="hidden" name={name} value={value} />;
export function AttendancePolicyForm({ teamId, latest, effectiveFrom, timeZone }: { teamId: string; latest?: (AttendancePolicyInput & { version: number }) | null; effectiveFrom: string; timeZone: string }) {
  const timeZones = [...new Set([latest?.timeZone ?? timeZone, 'Europe/Paris', 'Europe/Brussels', 'Europe/Madrid', 'Europe/London', 'America/Montreal', 'Indian/Reunion', 'UTC'])];
  return (
    <AttendanceForm guardUnsaved key={`${teamId}:${latest?.version ?? 0}`} action={attendanceSettingsAction}>
          <Hidden name="operation" value="policy" /><Hidden name="teamId" value={teamId} /><Hidden name="version" value={latest?.version ?? 0} />
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm">Applicable à partir du<input type="date" name="effectiveFrom" required defaultValue={effectiveFrom} className={control} /></label>
            <label className="grid gap-1.5 text-sm">Fuseau horaire<input name="timeZone" list="attendance-timezones" required maxLength={100} defaultValue={latest?.timeZone ?? timeZone} className={control} /><datalist id="attendance-timezones">{timeZones.map((zone) => <option key={zone} value={zone} />)}</datalist></label>
            <label className="grid gap-1.5 text-sm">Heure de changement de journée<input type="time" name="workDayStart" required step={60} defaultValue={formatTimeOfDay(latest?.workDayStartMinutes ?? 0)} className={control} /><span className="text-xs text-muted">Hors service publié en cours, à 04:00 une entrée à 03:30 est rattachée à la veille. Un service publié en cours conserve sa date de début.</span></label>
            <label className="grid gap-1.5 text-sm">Tolérance d’écart de durée (minutes)<input type="number" name="attendanceToleranceMinutes" required min={0} max={1440} defaultValue={latest?.attendanceToleranceMinutes ?? 0} className={control} /><span className="text-xs text-muted">Compare le temps réalisé au temps prévu. Elle ne définit ni un retard ni un arrondi des heures.</span></label>
          </div>
          <div className="space-y-3 rounded-control border border-line bg-sunken p-4">
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" name="attendanceEnabled" defaultChecked={latest?.attendanceEnabled ?? false} className="mt-0.5" /><span>Activer le pointage pour l’équipe</span></label>
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" name="webClockEnabled" defaultChecked={latest?.webClockEnabled ?? false} className="mt-0.5" /><span>Autoriser le pointage personnel sur le web</span></label>
            <p className="text-xs text-muted">Les deux options activent la badgeuse dans les comptes de cette équipe. Une désactivation empêche les nouvelles entrées ; les personnes déjà en service peuvent toujours terminer leur pointage.</p>
          </div>
          <fieldset className="space-y-3 rounded-control border border-line bg-sunken p-4"><legend className="px-1 text-sm font-semibold">Rappels de sortie oubliée</legend>
            <label className="flex items-start gap-3 text-sm"><input type="checkbox" name="reminderEnabled" defaultChecked={latest?.reminderEnabled ?? false} className="mt-0.5" /><span>Rappeler aux membres leurs sessions restées ouvertes après un service publié</span></label>
            <div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Délai après la fin prévue (minutes)<input type="number" name="reminderDelayMinutes" min={5} max={1440} required defaultValue={latest?.reminderDelayMinutes ?? 30} className={control} /></label><label className="grid gap-1 text-sm">Remontée au responsable après (minutes, facultatif)<input type="number" name="reminderManagerEscalationMinutes" min={5} max={10080} defaultValue={latest?.reminderManagerEscalationMinutes ?? ''} className={control} /></label><label className="grid gap-1 text-sm">Début du silence (facultatif)<input type="time" name="reminderQuietStart" defaultValue={latest?.reminderQuietStartMinutes == null ? '' : formatTimeOfDay(latest.reminderQuietStartMinutes)} className={control} /></label><label className="grid gap-1 text-sm">Fin du silence (facultatif)<input type="time" name="reminderQuietEnd" defaultValue={latest?.reminderQuietEndMinutes == null ? '' : formatTimeOfDay(latest.reminderQuietEndMinutes)} className={control} /></label></div>
            <p className="text-xs text-muted">Notifications dans Tempo uniquement, selon la préférence de rappels de chaque destinataire. Les deux heures de silence suivent le fuseau de l’équipe. Sans service publié, aucune heure de fin n’est supposée. Aucune sortie ni absence n’est créée automatiquement. L’activation s’applique aux sessions commencées après cette révision.</p>
          </fieldset>
          <Button>Enregistrer une nouvelle révision</Button>
    </AttendanceForm>
  );
}
