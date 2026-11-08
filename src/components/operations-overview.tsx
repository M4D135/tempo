import Link from 'next/link';
import { CalendarClock, ArrowLeftRight, Clock3 } from 'lucide-react';
import { Card } from './ui';
import { formatLongFr } from '@/lib/dates';
import { formatShiftInstant } from '@/lib/shift-time';
import type { getMyOperations, getManagedOperations } from '@/server/services/operations-overview';
import { featureVisible, type FeatureVisibility } from '@/lib/feature-navigation';

export function MyOperations({ data, features }: { data: Awaited<ReturnType<typeof getMyOperations>>; features?: FeatureVisibility }) {
  const planning = featureVisible(features, 'team_planning');
  const attendance = featureVisible(features, 'attendance');
  const openClock = data.clock?.state === 'WORKING' || data.clock?.state === 'BREAK';
  if (!planning && !attendance && !openClock && !data.exchanges) return null;
  return <Card className="p-5" aria-label="Mon planning et mon pointage">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="flex items-center gap-2 font-semibold"><CalendarClock className="h-5 w-5 text-primary-ink" aria-hidden />{planning ? 'Mon planning' : attendance || openClock ? 'Ma badgeuse' : 'Mes échanges en cours'}</h2>
      <div className="flex flex-wrap gap-3 text-sm font-medium text-primary-ink">
        {planning && <Link className="py-2 hover:underline" href="/planning-equipe">Tous mes horaires</Link>}
        {(attendance || openClock) && <Link className="py-2 hover:underline" href="/pointage">{attendance ? 'Ouvrir ma badgeuse' : 'Terminer mon service'}</Link>}
      </div>
    </div>
    {data.clock && (attendance || openClock) && <div aria-label="État de ma badgeuse" className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-control border border-line bg-sunken p-4">
      <div className="space-y-1">
        <p className="flex items-center gap-2 text-sm font-semibold"><Clock3 className="h-4 w-4 text-primary-ink" aria-hidden />{data.clock.state === 'WORKING' ? 'En service' : data.clock.state === 'BREAK' ? 'En pause' : data.clock.lastPoint ? 'Service terminé' : 'Pas encore d’entrée'}</p>
        <p className="text-sm text-muted">{data.clock.teamName} · Journée du {formatLongFr(data.clock.workDate)}</p>
        <p className="text-xs text-muted">État relevé à {new Intl.DateTimeFormat('fr-FR', { timeZone: data.clock.timeZone, timeStyle: 'short' }).format(new Date(data.clock.asOf))} · {data.clock.timeZone}</p>
      </div>
      <Link className="inline-flex min-h-10 items-center rounded-control border border-line bg-raised px-4 text-sm font-medium text-primary-ink" href={`/pointage?teamId=${encodeURIComponent(data.clock.teamId)}`}>Voir ma journée</Link>
    </div>}
    {data.exchanges > 0 && <Link href="/planning-equipe/echanges" className="mt-3 block rounded-control bg-warning-soft p-3 text-sm font-medium text-warning">
      {data.exchanges} proposition{data.exchanges > 1 ? 's' : ''} d’échange à examiner
    </Link>}
    {planning && (data.shifts.length ? <ul className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
      {data.shifts.map((shift) => <li key={shift.id} className="rounded-control border border-line p-3 text-sm">
        <Link href={`/planning-equipe?equipe=${encodeURIComponent(shift.teamId)}&debut=${shift.date}`} className="block space-y-1 hover:text-primary-ink">
          <span className="block font-semibold first-letter:uppercase">{formatLongFr(shift.date)}</span>
          <span className="block">{formatShiftInstant(shift.startsAt, shift.timeZone)} → {formatShiftInstant(shift.endsAt, shift.timeZone)}{new Intl.DateTimeFormat('en-CA', { timeZone: shift.timeZone }).format(shift.startsAt) !== new Intl.DateTimeFormat('en-CA', { timeZone: shift.timeZone }).format(shift.endsAt) ? ' (+1 j)' : ''}</span>
          <span className="block text-xs text-muted">{shift.team.name} · {shift.positionLabel} · {shift.timeZone}</span>
        </Link>
      </li>)}
    </ul> : <p className="mt-2 text-sm text-muted">Vos prochains créneaux apparaîtront ici dès la publication du planning par votre responsable.</p>)}
  </Card>;
}

export function ManagedOperations({ data, features }: { data: Awaited<ReturnType<typeof getManagedOperations>>; features?: FeatureVisibility }) {
  if (!data) return null;
  const items = [
    { href: '/planning-equipe', icon: CalendarClock, title: featureVisible(features, 'team_planning') ? 'Planning & couverture' : 'Planning enregistré', detail: data.drafts ? `${data.drafts} brouillon${data.drafts > 1 ? 's' : ''} ${featureVisible(features, 'team_planning') ? 'à préparer' : `enregistré${data.drafts > 1 ? 's' : ''}`}` : 'Horaires publiés, postes et alertes' },
    { href: '/planning-equipe/echanges', icon: ArrowLeftRight, title: 'Échanges & remplacements', detail: data.exchanges ? `${data.exchanges} échange${data.exchanges > 1 ? 's' : ''} à décider` : 'Trouver une personne disponible' },
    { href: data.corrections ? '/equipe-maintenant#corrections' : '/equipe-maintenant', icon: Clock3, title: 'Suivi d’équipe', detail: data.corrections ? `${data.corrections} correction${data.corrections > 1 ? 's' : ''} à examiner` : 'En service, en pause et points à vérifier' },
  ].filter((_, index) => index === 0 ? featureVisible(features, 'team_planning') || data.drafts > 0 : index === 1 ? featureVisible(features, 'shift_swaps') || data.exchanges > 0 : featureVisible(features, 'attendance') || data.corrections > 0);
  if (!items.length) return null;
  return <section aria-label="Organisation des équipes" className="grid gap-3 md:grid-cols-3">
    {items.map((item) => <Link key={item.href} href={item.href} className="press rounded-card border border-line bg-raised p-4 hover:border-primary/40">
      <span className="flex items-center gap-2 text-sm font-semibold"><item.icon className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />{item.title}</span>
      <span className="mt-2 block text-sm text-muted">{item.detail}</span>
    </Link>)}
  </section>;
}
