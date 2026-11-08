import type { Metadata } from 'next';
import Link from 'next/link';
import { Check, ChevronRight, Circle, Settings2 } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { addDays, formatLongFr, isValidISODate, todayISO } from '@/lib/dates';
import { Alert, Button, Card, PageHeader, Pill } from '@/components/ui';
import { TEAM_SETUP_STEPS } from '@/server/domain/team-setup';
import { getTeamSetup } from '@/server/services/team-setup';
import { getFeatureConfiguration } from '@/server/services/feature-configuration';
import { getTeamPlanningWorkspace } from '@/server/services/team-planning';
import { getTeamRotationGroups } from '@/server/services/team-rotation-groups';
import { getAttendanceAdmin } from '@/server/services/attendance-admin';
import { FeatureSettings } from '../../../fonctionnalites/feature-settings';
import { TeamPlanningSettingsForm } from '../organisation/settings-form';
import { RotationGroups } from '../rotations/rotation-groups';
import { AttendancePolicyForm } from '../../../badgeuses/policy-form';

export const metadata: Metadata = { title: 'Configurer une équipe' };
const linkStyle = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-control border border-line bg-raised px-4 text-sm font-medium';
export default async function TeamSetupPage({ params, searchParams }: { params: Promise<{ teamId: string }>; searchParams: Promise<{ step?: string; date?: string }> }) {
  const actor = await requirePageUser();
  const [{ teamId }, query] = await Promise.all([params, searchParams]);
  const today = todayISO(actor.timezone);
  const tomorrow = addDays(today, 1);
  const date = query.date && isValidISODate(query.date) ? query.date : tomorrow;
  const step = TEAM_SETUP_STEPS.find((item) => item.id === query.step)?.id ?? 'tools';
  const data = await getTeamSetup(actor, teamId, date);
  const href = (target: string) => `/admin/equipes/${teamId}/configuration?step=${target}&date=${date}`;
  const index = TEAM_SETUP_STEPS.findIndex((item) => item.id === step);
  let content;
  if (step === 'tools') content = <FeatureSettings data={await getFeatureConfiguration(actor, { teamId })} />;
  else if (step === 'schedule') {
    const planning = await getTeamPlanningWorkspace(actor, teamId, date, addDays(date, 13));
    content = <TeamPlanningSettingsForm key={`${teamId}:${planning.configVersion}:${planning.assignments.map((row) => `${row.id}:${row.version}`).join(',')}`} data={planning} tomorrow={date < tomorrow ? tomorrow : date} />;
  } else if (step === 'rotations') {
    if (data.settings?.mode === 'OFFICE') content = <Card className="space-y-3"><h2 className="font-semibold">Les horaires de bureau n’ont pas besoin de groupes</h2><p className="text-sm text-muted">Chaque personne suit sa semaine de travail. Les créneaux et postes se préparent à l’étape Horaires.</p><Link href={href('schedule')} className={linkStyle}>Vérifier les horaires</Link></Card>;
    else content = <RotationGroups data={await getTeamRotationGroups(actor, teamId)} enabled={data.features.rotation_groups} tomorrow={date < tomorrow ? tomorrow : date} />;
  } else if (step === 'attendance') {
    const admin = await getAttendanceAdmin(actor);
    const latest = admin.policies.find((policy) => policy.teamId === teamId);
    const effectiveFrom = latest && latest.effectiveFrom > date ? latest.effectiveFrom : date < today ? today : date;
    content = <Card className="space-y-4"><div><h2 className="font-semibold">Badgeuse · {data.team.name}</h2><p className="mt-1 text-sm text-muted">Le formulaire reprend la dernière révision enregistrée. Une nouvelle révision s’appliquera à la date choisie.</p></div><AttendancePolicyForm teamId={teamId} latest={latest} effectiveFrom={effectiveFrom} timeZone={actor.timezone} /><Link href={`/admin/badgeuses?teamId=${teamId}`} className="text-sm text-primary-ink underline">Voir l’historique des règles</Link></Card>;
  } else content = <div className="space-y-4"><Card className="space-y-4"><h2 className="text-lg font-semibold">Vérification du {formatLongFr(date)}</h2><p className="text-sm text-muted">{data.missing.length ? `${data.missing.length} point(s) à examiner pour les outils choisis.` : 'Les paramètres nécessaires sont en place à cette date.'} La simulation du planning reste nécessaire avant chaque publication.</p><ul className="divide-y divide-line">{data.checks.map((check) => <li key={check.step} className="flex gap-3 py-4"><span className="mt-0.5">{check.status === 'READY' ? <Check className="h-5 w-5 text-success" aria-hidden /> : <Circle className={`h-5 w-5 ${check.status === 'ATTENTION' ? 'text-warning' : 'text-muted'}`} aria-hidden />}</span><div className="min-w-0 flex-1"><p className="font-medium">{check.label}</p><p className="mt-1 text-sm text-muted">{check.detail}</p>{check.status === 'ATTENTION' && check.step !== 'review' && <Link href={href(check.step)} className="mt-2 inline-flex min-h-9 items-center text-sm text-primary-ink underline">Examiner cette étape</Link>}</div></li>)}</ul><div className="flex flex-wrap gap-2">{data.features.team_planning && <Link href={`/planning-equipe?equipe=${teamId}&debut=${date}`} className={linkStyle}>Préparer et vérifier le planning<ChevronRight className="h-4 w-4" aria-hidden /></Link>}{data.features.attendance && <Link href={`/equipe-maintenant?teamId=${teamId}`} className={linkStyle}>Ouvrir le suivi d’équipe</Link>}</div></Card></div>;
  return <div className="mx-auto max-w-7xl space-y-5">
    <PageHeader title={`Configurer · ${data.team.name}`} backHref={`/admin/fonctionnalites?teamId=${teamId}`} backLabel="Fonctionnalités de l’équipe" subtitle="Un parcours unique pour les outils, les horaires, les affectations et la badgeuse. Chaque étape enregistre ses propres réglages." />
    <Card className="space-y-4 border-primary/25"><div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="flex items-center gap-2 font-semibold"><Settings2 className="h-5 w-5 text-primary-ink" aria-hidden />Configuration de l’équipe</h2><p className="mt-1 text-sm text-muted">Les vérifications suivent la date choisie et les règles réellement enregistrées.</p></div><Pill tone={data.missing.length ? 'warning' : 'success'}>{data.missing.length ? `${data.missing.length} point(s) à examiner` : 'Paramètres en place'}</Pill></div>
      <form method="get" className="flex flex-wrap items-end gap-3"><input type="hidden" name="step" value={step} /><label className="grid gap-1 text-sm">Vérifier pour le<input type="date" required name="date" defaultValue={date} className="h-10 rounded-control border border-line bg-raised px-3" /></label><Button variant="secondary">Actualiser la vérification</Button></form>
      <nav aria-label="Étapes de configuration" className="grid gap-2 sm:grid-cols-5">{TEAM_SETUP_STEPS.map((item, position) => { const check = data.checks.find((row) => row.step === item.id)!; return <Link key={item.id} href={href(item.id)} aria-current={step === item.id ? 'step' : undefined} className={`flex min-h-12 items-center gap-2 rounded-control border px-3 py-2 text-sm ${step === item.id ? 'border-primary bg-primary-soft font-semibold text-primary-ink' : 'border-line bg-raised'}`}><span className="text-xs tabular-nums">{position + 1}.</span><span className="flex-1">{item.label}</span><span className="sr-only">{check.status === 'READY' ? 'Vérifié' : check.status === 'ATTENTION' ? 'À examiner' : 'Facultatif'}</span>{check.status === 'READY' && <Check className="h-4 w-4 text-success" aria-hidden />}{check.status === 'ATTENTION' && <Circle className="h-3 w-3 text-warning" aria-hidden />}</Link>; })}</nav>
    </Card>
    {query.date && !isValidISODate(query.date) && <Alert level="warning">La date fournie est invalide. La vérification porte sur demain.</Alert>}
    {step !== 'tools' && data.checks.find((check) => check.step === step)?.status === 'OFF' && <Alert level="info">{data.checks.find((check) => check.step === step)?.detail} Vous pouvez préparer les réglages avant l’activation.</Alert>}
    {content}
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"><div>{index > 0 && <Link className={linkStyle} href={href(TEAM_SETUP_STEPS[index - 1].id)}>Étape précédente</Link>}</div>{index < TEAM_SETUP_STEPS.length - 1 && <Link className={linkStyle} href={href(TEAM_SETUP_STEPS[index + 1].id)}>Étape suivante<ChevronRight className="h-4 w-4" aria-hidden /></Link>}</div>
  </div>;
}
