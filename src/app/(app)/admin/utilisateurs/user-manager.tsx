'use client';

// Gestion des utilisateurs : création, édition, désactivation, mot de passe.

import { useState, useTransition, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { KeyRound, LogOut, Plus, Trash2, UserCheck, X } from 'lucide-react';
import { Alert, Avatar, Button, Card, Pill, cn } from '@/components/ui';
import {
  createUserAction, setPasswordAction, setUserStatusAction, updateUserAction,
  type AdminResult,
} from '../actions';
import { OffboardModal } from './offboard-modal';
import { DeleteUserModal } from './delete-user-modal';
import { temporaryFilterActive } from '@/server/domain/temporary-contract';

export interface ManagedUser {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  birthDate: string | null;
  birthdayVisible: boolean;
  autoApprove: boolean;
  temporaryContract: boolean;
  name: string;
  systemRoles: Array<'EMPLOYEE' | 'MANAGER' | 'ADMIN' | 'AUDITOR'>;
  effectiveGrade: { id: string; name: string; level: number; color: string } | null;
  appRoles: Array<{ id: string; name: string; color: string }>;
  status: 'ACTIVE' | 'DISABLED';
  teamName: string | null;
  siteName: string | null;
  primaryTeamId: string | null;
  managerId: string | null;
  workScheduleId: string | null;
  siteId: string | null;
  avatarEmoji: string | null;
  avatarColor: string | null;
  hasImage: boolean;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
  isSuperAdmin: boolean;
  mustChangePassword: boolean;
}

export interface Option { id: string; label: string }

const inputClass = 'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg';

export function UserManager({
  users, canManageSuperAdmins, teams, managers, schedules, sites, today,
}: {
  users: ManagedUser[];
  canManageSuperAdmins: boolean;
  teams: Option[];
  managers: Option[];
  schedules: Option[];
  sites: Option[];
  today: string;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<ManagedUser | 'new' | null>(null);
  const [result, setResult] = useState<AdminResult | null>(null);
  const [pending, start] = useTransition();
  const [search, setSearch] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [offboardingFor, setOffboardingFor] = useState<ManagedUser | null>(null);
  const [deletingFor, setDeletingFor] = useState<ManagedUser | null>(null);
  const [onlyTemporary, setOnlyTemporary] = useState(false);

  const run = (fn: () => Promise<AdminResult>, closeOnSuccess = true) =>
    start(async () => {
      const res = await fn();
      setResult(res);
      if (res.ok && closeOnSuccess) {
        setEditing(null);
        router.refresh();
      } else if (res.ok) {
        router.refresh();
      }
    });

  const submit = (form: FormData) => {
    const input = {
      email: String(form.get('email') ?? ''),
      firstName: String(form.get('firstName') ?? ''),
      lastName: String(form.get('lastName') ?? ''),
      birthDate: String(form.get('birthDate') ?? ''),
      birthdayVisible: form.get('birthdayVisible') === 'true',
      autoApprove: form.get('autoApprove') === 'true',
      temporaryContract: form.get('temporaryContract') === 'true',
      systemRoles: [
        ...(form.get('role-employee') === 'true' ? ['EMPLOYEE' as const] : []),
        ...(form.get('role-admin') === 'true' ? ['ADMIN' as const] : []),
        ...(form.get('role-manager') === 'true' ? ['MANAGER' as const] : []),
        ...(form.get('role-auditor') === 'true' ? ['AUDITOR' as const] : []),
      ],
      primaryTeamId: String(form.get('primaryTeamId') ?? '') || undefined,
      managerId: String(form.get('managerId') ?? '') || undefined,
      workScheduleId: String(form.get('workScheduleId') ?? '') || undefined,
      siteId: String(form.get('siteId') ?? '') || undefined,
    };
    if (editing === 'new') run(() => createUserAction(input));
    else if (editing) run(() => updateUserAction(editing.id, input));
  };

  // Envoi par onSubmit et non par l'attribut action : React réinitialise les
  // champs d'un formulaire à action après chaque envoi, y compris après un
  // refus. La saisie doit rester affichée à côté du message d'erreur.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit(new FormData(event.currentTarget));
  };

  const temporaryCount = users.filter((u) => u.temporaryContract).length;
  // Le filtre disparaît quand plus aucun compte n'est concerné : il ne doit
  // alors plus masquer la liste, ni se réactiver tout seul quand un nouveau
  // compte temporaire apparaît — l'état est réinitialisé ici, avant le rendu.
  if (onlyTemporary && temporaryCount === 0) setOnlyTemporary(false);
  const showOnlyTemporary = temporaryFilterActive({ onlyTemporary, temporaryCount });
  const query = search.trim().toLowerCase();
  const filtered = users.filter(
    (u) =>
      (!showOnlyTemporary || u.temporaryContract) &&
      (!query ||
        u.name.toLowerCase().includes(query) ||
        u.email.toLowerCase().includes(query)),
  );

  return (
    <div className="space-y-4">
      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}
      {result && result.ok && (
        <Alert level="success">
          {result.message}
          {result.secret && (
            <span className="block mt-1.5">
              Mot de passe provisoire :{' '}
              <code className="font-mono bg-raised border border-line rounded px-1.5 py-0.5 select-all">{result.secret}</code>
              {' '}— transmettez-le de façon sécurisée, il ne sera plus affiché.
            </span>
          )}
        </Alert>
      )}

      <div className="flex flex-wrap gap-2 items-center">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Rechercher un nom ou un email…"
          aria-label="Rechercher un utilisateur"
          className="h-10 px-3.5 rounded-control border border-line bg-raised text-fg placeholder:text-faint flex-1 min-w-52"
        />
        {temporaryCount > 0 && (
          <button
            type="button"
            aria-pressed={showOnlyTemporary}
            onClick={() => setOnlyTemporary(!showOnlyTemporary)}
            className={cn(
              'press inline-flex h-10 items-center gap-2 rounded-control border px-3.5 text-sm font-medium',
              showOnlyTemporary
                ? 'border-primary bg-primary-soft text-primary-ink'
                : 'border-line bg-raised text-muted hover:text-fg',
            )}
          >
            Contrat temporaire
            <span className="tabular rounded-full bg-sunken px-1.5 text-xs font-semibold text-muted" aria-hidden>
              {temporaryCount}
            </span>
            <span className="sr-only">
              {temporaryCount > 1 ? ` (${temporaryCount} comptes)` : ' (1 compte)'}
            </span>
          </button>
        )}
        <Button onClick={() => { setEditing('new'); setNewPassword(''); setResult(null); }}>
          <Plus className="h-4 w-4" aria-hidden /> Nouvel utilisateur
        </Button>
      </div>

      {editing && (
        <Card className="p-5 space-y-4 fade-up">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">{editing === 'new' ? 'Créer un utilisateur' : `Modifier ${editing.name}`}</h2>
            <button type="button" onClick={() => { setEditing(null); setNewPassword(''); }} aria-label="Fermer" className="h-8 w-8 inline-flex items-center justify-center rounded-control text-muted hover:bg-sunken">
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
          <form
            key={editing === 'new' ? 'new' : editing.id}
            onSubmit={handleSubmit}
            className="grid grid-cols-1 sm:grid-cols-2 gap-4"
          >
            <div className="space-y-1.5">
              <label htmlFor="u-first" className="block text-sm font-medium">Prénom</label>
              <input id="u-first" name="firstName" required maxLength={80} defaultValue={editing === 'new' ? '' : editing.firstName} className={inputClass} />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="u-last" className="block text-sm font-medium">Nom <span className="font-normal text-muted">(facultatif)</span></label>
              <input id="u-last" name="lastName" maxLength={80} defaultValue={editing === 'new' ? '' : editing.lastName} className={inputClass} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <label htmlFor="u-email" className="block text-sm font-medium">Email</label>
              <input id="u-email" name="email" type="email" required defaultValue={editing === 'new' ? '' : editing.email} className={inputClass} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <label htmlFor="u-birth-date" className="block text-sm font-medium">Date de naissance</label>
              <input
                id="u-birth-date"
                name="birthDate"
                type="date"
                max={today}
                defaultValue={editing === 'new' ? '' : editing.birthDate ?? ''}
                className={inputClass}
              />
              <p className="text-xs text-muted">
                Visible ici par les administrateurs. Dans le calendrier d’équipe,
                l’année et l’âge ne sont jamais affichés.
              </p>
              <label htmlFor="u-birthday-visible" className="flex items-start gap-2.5 pt-1 cursor-pointer">
                <input
                  id="u-birthday-visible"
                  name="birthdayVisible"
                  type="checkbox"
                  value="true"
                  defaultChecked={editing !== 'new' && editing.birthdayVisible}
                  className="mt-0.5 h-4 w-4 rounded accent-[var(--primary)]"
                />
                <span className="text-sm">Afficher l’anniversaire dans le calendrier d’équipe</span>
              </label>
            </div>
            <fieldset className="space-y-2 sm:col-span-2 rounded-control border border-line bg-sunken/35 p-3.5">
              <legend className="px-1 text-sm font-medium">Accès et responsabilités</legend>
              <p className="text-xs leading-relaxed text-muted">
                Parmi les grades, seul celui du niveau le plus élevé est effectif. Les
                responsabilités d’application, comme Administration, restent indépendantes
                et se cumulent au grade.
              </p>
              {editing !== 'new' && editing.effectiveGrade && (
                <p className="rounded-control bg-primary-soft px-3 py-2 text-xs font-medium text-primary-ink">
                  Grade effectif actuel : {editing.effectiveGrade.name} · niveau {editing.effectiveGrade.level}
                </p>
              )}
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <RoleCheckbox
                  name="role-employee"
                  label="Collaborateur"
                  help="Grade hiérarchique"
                  defaultChecked={editing === 'new' || editing.systemRoles.includes('EMPLOYEE')}
                />
                <RoleCheckbox
                  name="role-manager"
                  label="Manager"
                  help="Grade hiérarchique supérieur"
                  defaultChecked={editing !== 'new' && editing.systemRoles.includes('MANAGER')}
                />
                <RoleCheckbox
                  name="role-admin"
                  label="Administration"
                  help="Responsabilité d’application"
                  defaultChecked={editing !== 'new' && editing.systemRoles.includes('ADMIN')}
                />
                <RoleCheckbox
                  name="role-auditor"
                  label="Auditeur"
                  help="Responsabilité d’application"
                  defaultChecked={editing !== 'new' && editing.systemRoles.includes('AUDITOR')}
                />
              </div>
              <label className="flex cursor-pointer items-start gap-2.5 rounded-control border border-line bg-raised p-3">
                <input
                  type="checkbox"
                  name="autoApprove"
                  value="true"
                  defaultChecked={editing !== 'new' && editing.autoApprove}
                  className="mt-0.5 h-4 w-4 rounded accent-[var(--primary)]"
                />
                <span>
                  <span className="block text-sm font-medium">Mode confiance</span>
                  <span className="block text-xs text-muted">
                    Ses demandes sont pré-validées d’office — le manager reçoit une
                    alerte informative, sans aucune action requise. Pour les équipes
                    qui se font confiance ; sinon, garder le circuit de validation.
                  </span>
                </span>
              </label>
              <Link href="/admin/roles" className="inline-flex text-xs font-medium text-primary-ink hover:underline">
                Définir les grades, leurs niveaux et les responsabilités
              </Link>
              {editing !== 'new' && !editing.isSuperAdmin && (
                <Link
                  href={`/admin/utilisateurs/${editing.id}/permissions`}
                  className="inline-flex text-xs font-medium text-primary-ink hover:underline"
                >
                  Permissions individuelles — autoriser ou refuser une fonctionnalité pour ce compte
                </Link>
              )}
            </fieldset>
            <fieldset className="grid grid-cols-1 gap-4 sm:col-span-2 sm:grid-cols-2 rounded-control border border-line bg-sunken/35 p-3.5">
              <legend className="px-1 text-sm font-medium">Emploi et rattachement</legend>
              <div className="space-y-1.5">
                <label htmlFor="u-team" className="block text-sm font-medium">Équipe principale</label>
                <select id="u-team" name="primaryTeamId" defaultValue={editing === 'new' ? '' : editing.primaryTeamId ?? ''} className={inputClass}>
                  <option value="">— Aucune —</option>
                  {teams.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="u-manager" className="block text-sm font-medium">Responsable hiérarchique</label>
                <select id="u-manager" name="managerId" aria-describedby="u-manager-help" defaultValue={editing === 'new' ? '' : editing.managerId ?? ''} className={inputClass}>
                  <option value="">— Aucun —</option>
                  {managers
                    .filter((m) => editing === 'new' || m.id !== editing.id)
                    .map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
                <p id="u-manager-help" className="text-xs text-muted">
                  Seuls les comptes avec le profil Manager sont proposés.
                </p>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="u-schedule" className="block text-sm font-medium">Rythme de travail</label>
                <select id="u-schedule" name="workScheduleId" defaultValue={editing === 'new' ? '' : editing.workScheduleId ?? ''} className={inputClass}>
                  <option value="">Temps plein (par défaut)</option>
                  {schedules.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="u-site" className="block text-sm font-medium">Site</label>
                <select id="u-site" name="siteId" defaultValue={editing === 'new' ? '' : editing.siteId ?? ''} className={inputClass}>
                  <option value="">— Aucun —</option>
                  {sites.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                </select>
              </div>
              <label htmlFor="u-temporary-contract" className="flex cursor-pointer items-start gap-2.5 rounded-control border border-line bg-raised p-3 sm:col-span-2">
                <input
                  id="u-temporary-contract"
                  type="checkbox"
                  name="temporaryContract"
                  value="true"
                  aria-labelledby="u-temporary-contract-label"
                  aria-describedby="u-temporary-contract-help"
                  defaultChecked={editing !== 'new' && editing.temporaryContract}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded accent-[var(--primary)]"
                />
                <span className="min-w-0">
                  <span id="u-temporary-contract-label" className="block text-sm font-medium">Contrat temporaire</span>
                  <span id="u-temporary-contract-help" className="block text-xs text-muted">
                    Repère discret dans le calendrier, visible par les responsables et l’administration
                  </span>
                </span>
              </label>
            </fieldset>
            <div className="sm:col-span-2 flex flex-wrap items-end gap-2.5 pt-1">
              <Button type="submit" loading={pending}>
                {editing === 'new' ? 'Créer le compte' : 'Enregistrer'}
              </Button>
              {editing !== 'new' && (
                <>
                  <div className="basis-full sm:basis-auto sm:min-w-72 space-y-1">
                    <label htmlFor="u-new-password" className="block text-xs font-medium text-muted">
                      Nouveau mot de passe
                    </label>
                    <input
                      id="u-new-password"
                      type="password"
                      value={newPassword}
                      onChange={(event) => setNewPassword(event.target.value)}
                      minLength={10}
                      maxLength={128}
                      autoComplete="new-password"
                      placeholder="10 caractères minimum"
                      className={inputClass}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={pending || newPassword.length < 10}
                    onClick={() => {
                      const password = newPassword;
                      run(async () => {
                        const response = await setPasswordAction(editing.id, password);
                        if (response.ok) setNewPassword('');
                        return response;
                      }, false);
                    }}
                  >
                    <KeyRound className="h-4 w-4" aria-hidden /> Définir ce mot de passe
                  </Button>
                  {editing.status === 'ACTIVE' ? (
                    !editing.isSuperAdmin ? (
                      <Button type="button" variant="ghost" className="text-danger" disabled={pending} onClick={() => { setOffboardingFor(editing); }}>
                        <LogOut className="h-4 w-4" aria-hidden /> Désactiver…
                      </Button>
                    ) : null
                  ) : (
                    <>
                      <Button type="button" variant="ghost" loading={pending} onClick={() => run(() => setUserStatusAction(editing.id, true))}>
                        <UserCheck className="h-4 w-4" aria-hidden /> Réactiver
                      </Button>
                      {!editing.isSuperAdmin && (
                        <Button
                          type="button"
                          variant="ghost"
                          className="text-danger"
                          disabled={pending}
                          onClick={() => setDeletingFor(editing)}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden /> Supprimer…
                        </Button>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          </form>
        </Card>
      )}

      <Card padded={false} className="divide-y divide-line">
        {filtered.map((u) => (
          <button
            key={u.id}
            type="button"
            disabled={u.isSuperAdmin && !canManageSuperAdmins}
            title={u.isSuperAdmin && !canManageSuperAdmins
              ? 'Compte protégé — réservé au super-administrateur plateforme'
              : undefined}
            onClick={() => { setEditing(u); setNewPassword(''); setResult(null); }}
            className={cn(
              'w-full flex items-center gap-3.5 px-5 py-3 text-left hover:bg-sunken/50',
              u.status === 'DISABLED' && 'opacity-55',
              u.isSuperAdmin && !canManageSuperAdmins && 'cursor-not-allowed opacity-65 hover:bg-transparent',
            )}
          >
            <Avatar
              name={u.name}
              size="sm"
              emoji={u.avatarEmoji}
              color={u.avatarColor ?? undefined}
              imageUrl={u.hasImage ? `/avatars/${u.id}` : null}
              zoom={u.avatarZoom}
              offsetX={u.avatarOffsetX}
              offsetY={u.avatarOffsetY}
            />
            <span className="flex-1 min-w-0">
              <span className="font-medium block truncate">{u.name}</span>
              <span className="text-xs text-muted block truncate">{u.email}{u.siteName ? ` · ${u.siteName}` : ''}{u.teamName ? ` · ${u.teamName}` : ''}</span>
            </span>
            {/* Les pastilles passent à la ligne au lieu de déborder sur téléphone. */}
            <span className="flex max-w-[55%] shrink-0 flex-wrap justify-end gap-1.5">
              {u.effectiveGrade && (
                <Pill tone="neutral">
                  <span
                    className="mr-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: u.effectiveGrade.color }}
                    aria-hidden
                  />
                  {u.effectiveGrade.name} · N{u.effectiveGrade.level}
                </Pill>
              )}
              {u.appRoles.map((role) => (
                <Pill key={role.id} tone="info">
                  <span
                    className="mr-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: role.color }}
                    aria-hidden
                  />
                  {role.name}
                </Pill>
              ))}
              {u.temporaryContract && <Pill tone="neutral">Contrat temporaire</Pill>}
              {u.status === 'DISABLED' && <Pill tone="danger">Désactivé</Pill>}
              {u.mustChangePassword && u.status === 'ACTIVE' && (
                <Pill tone="neutral">Mot de passe provisoire</Pill>
              )}
              {u.isSuperAdmin && <Pill tone="info">Plateforme</Pill>}
            </span>
          </button>
        ))}
        {filtered.length === 0 && (
          <p className="px-5 py-8 text-sm text-muted text-center">Aucun utilisateur ne correspond.</p>
        )}
      </Card>

      <OffboardModal
        key={offboardingFor?.id ?? 'closed'}
        open={!!offboardingFor}
        onClose={() => setOffboardingFor(null)}
        userId={offboardingFor?.id ?? ''}
        userName={offboardingFor?.name ?? ''}
        today={today}
      />
      <DeleteUserModal
        key={deletingFor?.id ?? 'delete-closed'}
        open={!!deletingFor}
        onClose={() => setDeletingFor(null)}
        onDeleted={(message) => {
          setDeletingFor(null);
          setEditing(null);
          setResult({ ok: true, message });
          router.refresh();
        }}
        userId={deletingFor?.id ?? ''}
        userName={deletingFor?.name ?? ''}
      />
    </div>
  );
}

function RoleCheckbox({
  name,
  label,
  help,
  defaultChecked,
}: {
  name: string;
  label: string;
  help: string;
  defaultChecked: boolean;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-control border border-line bg-raised p-3">
      <input
        type="checkbox"
        name={name}
        value="true"
        defaultChecked={defaultChecked}
        className="mt-0.5 h-4 w-4 rounded accent-[var(--primary)]"
      />
      <span>
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-muted">{help}</span>
      </span>
    </label>
  );
}
