'use client';
import { useId, useState, useSyncExternalStore, useTransition } from 'react';
import Link from 'next/link';
import { Check, Layers3, Settings2, Sparkles } from 'lucide-react';
import { Alert, Button, Card, Pill } from '@/components/ui';
import type { getFeatureConfiguration } from '@/server/services/feature-configuration';
import { FEATURE_CATALOG, type FeatureChanges, type FeatureKey } from '@/server/domain/feature-configuration';
import { FEATURE_PROFILES, featureProfileChanges, previewFeatureChanges, type FeatureProfileId } from '@/lib/feature-profiles';
import { saveFeatureConfigurationAction } from './actions';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';

type Configuration = Awaited<ReturnType<typeof getFeatureConfiguration>>;
const subscribeToHydration = () => () => undefined;
const field = 'h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
const sourceLabels = { DEFAULT: 'Choix initial', LEGACY: 'Réglage existant', ORGANIZATION: 'Entreprise', TEAM: 'Cette équipe' };
const settingLinks: Partial<Record<FeatureKey, { href: string; label: string }>> = {
  team_planning: { href: '/admin/equipes', label: 'Horaires, cycles et postes' },
  attendance: { href: '/admin/badgeuses', label: 'Règles datées de la badgeuse' },
  daily_messages: { href: '/admin/messages-du-jour', label: 'Contenu et apparence des messages' },
  birthdays: { href: '/admin/ambiances', label: 'Célébrations et confidentialité' },
  seasonal_ambience: { href: '/admin/ambiances', label: 'Décors et apparence' },
  school_holidays: { href: '/admin/feries', label: 'Zone et calendrier scolaires' },
};

export function FeatureSettings({ data }: { data: Configuration }) {
  return <FeatureSettingsForm key={`${data.organization.id}:${data.team?.id ?? 'organization'}`} data={data} />;
}

function FeatureSettingsForm({ data }: { data: Configuration }) {
  const filterId = useId();
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [edit, setDraft] = useState({ configuration: data, changes: {} as FeatureChanges });
  // Keep the confirmed action result while revalidated props catch up. A newer
  // server revision starts a fresh draft without scheduling an update in render.
  const draft = edit.configuration.version >= data.version && edit.configuration.organizationVersion >= data.organizationVersion
    ? edit : { configuration: data, changes: {} as FeatureChanges };
  const [selectedProfile, setSelectedProfile] = useState<FeatureProfileId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [groupFilter, setGroupFilter] = useState('all');
  const [pending, startTransition] = useTransition();
  const configuration = draft.configuration;
  const teamScope = configuration.scope === 'TEAM';
  const changes = draft.changes;
  const features = configuration.features;
  const effective = previewFeatureChanges(features, changes, teamScope);
  const profile = FEATURE_PROFILES.find((item) => item.id === selectedProfile);
  const requestedProposal = profile ? featureProfileChanges(profile.id) : null;
  const blockedProfile = requestedProposal ? features.filter((feature) => teamScope && requestedProposal[feature.key] === true && !feature.organizationEnabled) : [];
  const proposal = requestedProposal ? Object.fromEntries(Object.entries(requestedProposal).filter(([key]) => !blockedProfile.some((feature) => feature.key === key))) as FeatureChanges : null;
  const profileChanges = proposal ? features.filter((feature) => Object.hasOwn(proposal, feature.key) && (Object.hasOwn(changes, feature.key) ? changes[feature.key] : feature.configured) !== proposal[feature.key]) : [];
  const groups = [...new Set(FEATURE_CATALOG.map((feature) => feature.group))];
  const changed = features.filter((feature) => Object.hasOwn(changes, feature.key) && changes[feature.key] !== feature.configured);
  useUnsavedChanges(changed.length > 0);
  const setChoice = (key: FeatureKey, value: boolean | null) => { setDraft({ ...draft, changes: { ...changes, [key]: value } }); setError(null); setNotice(null); };
  const save = () => startTransition(async () => {
    setError(null); setNotice(null);
    try {
      const result = await saveFeatureConfigurationAction({ teamId: configuration.team?.id, expectedVersion: configuration.version, expectedOrganizationVersion: configuration.organizationVersion,
        changes: Object.fromEntries(changed.map((feature) => [feature.key, changes[feature.key]])) });
      if (!result.ok) { setError(result.error); return; }
      setDraft({ configuration: result.data, changes: {} });
      setNotice(`Réglages enregistrés · version ${result.data.version}. Les menus seront actualisés.`);
    } catch { setError('La réponse du serveur n’a pas pu être confirmée. Rechargez les réglages avant de réessayer.'); }
  });
  return <fieldset disabled={!ready || pending || !configuration.canManage} aria-label="Choix des fonctionnalités" className="min-w-0 space-y-5">
    {error && <Alert level="danger">{error}<Button type="button" variant="secondary" className="mt-2" onClick={() => window.location.reload()}>Recharger les réglages</Button></Alert>}
    {notice && <Alert level="success">{notice}</Alert>}
    <Card className="space-y-4 border-primary/25">
      <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="flex items-center gap-2 font-semibold"><Layers3 className="h-5 w-5 text-primary-ink" aria-hidden />{configuration.team?.name ?? configuration.organization.name}</h2><p className="mt-1 text-xs text-muted">{teamScope ? 'Réglages de l’équipe' : 'Réglages de l’entreprise'} · version {configuration.version}{teamScope && ` · entreprise v${configuration.organizationVersion}`}</p></div><Pill tone="info">{features.filter((feature) => effective[feature.key]).length} outils actifs dans l’aperçu</Pill></div>
      <p className="text-sm text-muted">Partez d’un profil ou ajustez les choix ci-dessous. Un profil propose des outils ; il ne crée aucun horaire ni aucune règle de pointage.</p>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">{FEATURE_PROFILES.map((item) => <Button type="button" key={item.id} variant="secondary" className="h-auto min-h-12 whitespace-normal py-2 text-left" aria-pressed={selectedProfile === item.id} onClick={() => setSelectedProfile(item.id)}>{item.label}</Button>)}</div>
      {profile && proposal && <section aria-label="Aperçu du profil" className="space-y-3 rounded-control border border-primary/25 bg-primary-soft/20 p-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="h-4 w-4" aria-hidden />{profile.label}</h3><p className="text-sm text-muted">{profile.description}</p>
        <p className="text-xs text-muted">Communication, calendriers, décors et exports sont conservés. Les paramètres métier restent inchangés.</p>
        {profileChanges.length ? <ul className="grid gap-1.5 text-sm sm:grid-cols-2">{profileChanges.map((feature) => <li key={feature.key}>{proposal[feature.key] ? 'Activer' : 'Désactiver'} · {feature.label}</li>)}</ul> : <p className="text-sm text-muted">Ces choix correspondent déjà au formulaire.</p>}
        {blockedProfile.length > 0 && <Alert level="warning">Désactivés par l’entreprise et conservés tels quels : {blockedProfile.map((feature) => feature.label).join(', ')}.</Alert>}
        <div className="flex flex-wrap gap-2"><Button type="button" disabled={!profileChanges.length} onClick={() => { setDraft({ ...draft, changes: { ...changes, ...proposal } }); setSelectedProfile(null); setError(null); setNotice(null); }}>Utiliser ces choix dans le formulaire</Button><Button type="button" variant="ghost" onClick={() => setSelectedProfile(null)}>Fermer l’aperçu</Button></div>
      </section>}
    </Card>
    <Card aria-label="Enregistrement des fonctionnalités" className="sticky top-20 z-20 flex flex-wrap items-end justify-between gap-3 border-primary/25 bg-raised/95 p-3 shadow-card backdrop-blur-sm">
      <div className="grid min-w-0 flex-1 gap-1 text-xs font-medium text-muted"><label htmlFor={filterId}>Filtrer les fonctionnalités</label><select id={filterId} className={field} value={groupFilter} onChange={(event) => setGroupFilter(event.target.value)}><option value="all">Tous les groupes</option>{groups.map((group) => <option key={group} value={group}>{group}</option>)}</select></div>
      <div className="flex flex-wrap items-center gap-3"><span className="text-xs text-muted" aria-live="polite">{changed.length ? `${changed.length} choix à enregistrer` : 'Aucune modification'}</span><Button type="button" disabled={!changed.length} loading={pending} onClick={save}><Check className="h-4 w-4" aria-hidden />Enregistrer les fonctionnalités</Button></div>
    </Card>
    {groups.filter((group) => groupFilter === 'all' || groupFilter === group).map((group) => <section key={group} aria-label={`Fonctionnalités · ${group}`} className="space-y-2"><h2 className="text-sm font-semibold">{group}</h2><div className="grid gap-2 lg:grid-cols-2">{features.filter((feature) => feature.group === group).map((feature) => {
      const configured = Object.hasOwn(changes, feature.key) ? changes[feature.key] : feature.configured;
      const disabled = teamScope && !feature.teamScoped;
      const parent = feature.parentKey && features.find((item) => item.key === feature.parentKey);
      const link = settingLinks[feature.key];
      const href = feature.key === 'team_planning' && configuration.team ? `/admin/equipes/${configuration.team.id}/organisation` : feature.key === 'attendance' && configuration.team ? `/admin/badgeuses?teamId=${configuration.team.id}` : link?.href;
      return <Card key={feature.key} className={`space-y-3 p-4 ${feature.parentKey ? 'border-dashed' : ''}`}>
        <div className="flex items-start justify-between gap-3"><h3 className="min-w-0 text-sm font-semibold">{feature.label}</h3><Pill tone={effective[feature.key] ? 'success' : 'neutral'}>{effective[feature.key] ? 'Actif' : 'Désactivé'}</Pill></div>
        <p className="text-xs leading-relaxed text-muted">{feature.description}</p>
        {feature.key === 'attendance' && <p className="text-xs text-muted">Autorise le module ; une règle de badgeuse activée reste nécessaire par équipe.</p>}
        <div className="flex flex-wrap items-center gap-3"><label className="grid min-w-0 flex-1 gap-1 text-xs text-muted">Choix · {feature.label}<select className={field} disabled={disabled} value={configured === null || configured === undefined ? 'inherit' : configured ? 'on' : 'off'} onChange={(event) => setChoice(feature.key, event.target.value === 'inherit' ? null : event.target.value === 'on')}>
          <option value="inherit">{teamScope ? 'Hériter de l’entreprise' : 'Réglage initial'}</option><option value="on" disabled={teamScope && !feature.organizationEnabled}>Activer</option><option value="off">Désactiver</option>
        </select></label><span className="text-xs text-muted">{Object.hasOwn(changes, feature.key) ? 'Modification à enregistrer' : sourceLabels[feature.source]}</span></div>
        {disabled && <p className="text-xs text-muted">Réglage commun à toute l’entreprise.</p>}
        {teamScope && !feature.organizationEnabled && configured !== false && <p className="text-xs text-warning">Désactivé par l’entreprise ; l’équipe ne peut pas l’activer seule.</p>}
        {parent && !effective[parent.key] && <p className="text-xs text-warning">Nécessite « {parent.label} » activé.</p>}
        {link && href && <Link href={href} className="inline-flex min-h-9 items-center gap-1.5 text-xs font-medium text-primary-ink underline underline-offset-2"><Settings2 className="h-3.5 w-3.5" aria-hidden />{link.label}</Link>}
      </Card>;
    })}</div></section>)}
    {configuration.warnings.map((warning) => <Alert key={warning} level="info">{warning}</Alert>)}
    <Card className="space-y-3 border-primary/25 bg-primary-soft/15">
      <div><h2 className="text-sm font-semibold">{changed.length ? `${changed.length} choix à enregistrer` : 'Aucune modification à enregistrer'}</h2><p className="mt-1 text-xs text-muted">Une désactivation conserve les données, l’historique et le traitement des dossiers déjà engagés.</p></div>
      {changed.length > 0 && <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">{changed.map((feature) => <li key={feature.key}>{feature.label} : {changes[feature.key] === null ? teamScope ? 'hériter' : 'réglage initial' : changes[feature.key] ? 'activer' : 'désactiver'}</li>)}</ul>}
    </Card>
  </fieldset>;
}
