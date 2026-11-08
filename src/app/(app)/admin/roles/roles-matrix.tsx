'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  BriefcaseBusiness,
  CalendarRange,
  GraduationCap,
  Pencil,
  Plus,
  Save,
  ScrollText,
  Shield,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import { Button, Card, cn, Modal, Pill } from '@/components/ui';
import { PERMISSION_GROUPS, PERMISSIONS } from '@/server/acl/permissions';
import {
  assignRoleAction,
  deleteRoleAction,
  unassignRoleAction,
  updateSystemCalendarVisibilityAction,
  updateSystemGradeLevelAction,
  upsertRoleAction,
  type AdminResult,
  type RoleInput,
} from './actions';

interface RoleRow {
  id: string;
  name: string;
  description: string | null;
  icon: string;
  color: string;
  isSystem: boolean;
  sortOrder: number;
  kind: 'GRADE' | 'APP';
  level: number;
  permissions: unknown;
  _count: { assignments: number };
}

interface UserRow {
  id: string;
  firstName: string;
  lastName: string;
  displayName: string | null;
  email: string;
  avatarEmoji: string | null;
  avatarColor: string | null;
  role: string;
  isSuperAdmin: boolean;
  roleAssignments: Array<{ roleId: string }>;
}

function rolePerms(permissions: unknown): string[] {
  return Array.isArray(permissions) ? permissions as string[] : [];
}

function displayUserName(user: UserRow): string {
  return user.displayName
    ?? [user.firstName, user.lastName].filter(Boolean).join(' ');
}

export function RolesMatrix({
  roles,
  users,
}: {
  roles: RoleRow[];
  users: UserRow[];
}) {
  const router = useRouter();
  const [editingRole, setEditingRole] = useState<RoleRow | null>(null);
  const [showNewRole, setShowNewRole] = useState(false);
  const [showAssign, setShowAssign] = useState<RoleRow | null>(null);
  const [result, setResult] = useState<AdminResult | null>(null);
  const [isPending, startTransition] = useTransition();

  const grades = roles
    .filter((role) => role.kind === 'GRADE')
    .sort((left, right) => right.level - left.level || left.sortOrder - right.sortOrder);
  const appResponsibilities = roles
    .filter((role) => role.kind === 'APP')
    .sort((left, right) => left.sortOrder - right.sortOrder);

  function handleResult(response: AdminResult, closeEditors = true) {
    setResult(response);
    if (response.ok && closeEditors) {
      setEditingRole(null);
      setShowNewRole(false);
      setShowAssign(null);
    }
    if (response.ok) {
      router.refresh();
    }
  }

  function saveCustomRole(roleId: string | null, data: RoleInput) {
    startTransition(async () => {
      handleResult(await upsertRoleAction(roleId, data));
    });
  }

  function renderRole(role: RoleRow) {
    const isEditing = editingRole?.id === role.id;
    return (
      <Card key={role.id} className="p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-control text-lg"
              style={{
                backgroundColor: `color-mix(in srgb, ${role.color} 18%, transparent)`,
                color: role.color,
              }}
            >
              {roleIcon(role.icon)}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium">{role.name}</p>
                <Pill tone={role.kind === 'GRADE' ? 'info' : 'neutral'}>
                  {role.kind === 'GRADE'
                    ? `Grade · niveau ${role.level}`
                    : 'Responsabilité application'}
                </Pill>
                {role.isSystem && <Pill tone="neutral">Système</Pill>}
              </div>
              {role.description && (
                <p className="mt-0.5 text-sm text-muted">{role.description}</p>
              )}
              <p className="mt-0.5 text-xs text-faint">
                {rolePerms(role.permissions).length} permission
                {rolePerms(role.permissions).length > 1 ? 's' : ''}
                {' · '}
                {role._count.assignments} assignation
                {role._count.assignments > 1 ? 's' : ''}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowAssign(role)}
              title="Assigner aux utilisateurs"
              aria-label={`Assigner ${role.name}`}
            >
              <Users className="h-4 w-4" aria-hidden />
            </Button>
            {(!role.isSystem || role.kind === 'GRADE') && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowNewRole(false);
                  setEditingRole(isEditing ? null : role);
                }}
                title={role.isSystem ? 'Modifier le niveau' : 'Modifier'}
                aria-label={
                  role.isSystem
                    ? `Modifier le niveau du grade ${role.name}`
                    : `Modifier le rôle ${role.name}`
                }
              >
                <Pencil className="h-4 w-4" aria-hidden />
              </Button>
            )}
            {!role.isSystem && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (!confirm(`Supprimer le rôle « ${role.name} » ?`)) return;
                  startTransition(async () => {
                    handleResult(await deleteRoleAction(role.id));
                  });
                }}
                title="Supprimer"
                aria-label={`Supprimer le rôle ${role.name}`}
                disabled={isPending}
              >
                <Trash2 className="h-4 w-4 text-danger" aria-hidden />
              </Button>
            )}
          </div>
        </div>

        {isEditing && role.isSystem && role.kind === 'GRADE' ? (
          <SystemGradeLevelEditor
            role={role}
            isPending={isPending}
            onCancel={() => setEditingRole(null)}
            onSave={(level) => {
              startTransition(async () => {
                handleResult(await updateSystemGradeLevelAction(role.id, level));
              });
            }}
          />
        ) : isEditing ? (
          <RoleEditor
            role={role}
            onSave={(data) => saveCustomRole(role.id, data)}
            onCancel={() => setEditingRole(null)}
            isPending={isPending}
          />
        ) : (
          <PermissionBar permissions={rolePerms(role.permissions)} />
        )}
        {!isEditing && role.isSystem && (
          <SystemCalendarVisibilityControl
            enabled={rolePerms(role.permissions).includes('calendar.view.all')}
            fallbackToTeam={rolePerms(role.permissions).includes('calendar.view.team')}
            isPending={isPending}
            onToggle={(enabled) => {
              startTransition(async () => {
                handleResult(
                  await updateSystemCalendarVisibilityAction(role.id, enabled),
                );
              });
            }}
          />
        )}
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {result && (
        <div
          role="status"
          aria-live="polite"
          className={cn(
            'rounded-card border p-4 text-sm font-medium',
            result.ok
              ? 'border-success-soft bg-success-soft text-success'
              : 'border-danger-soft bg-danger-soft text-danger',
          )}
        >
          {result.ok ? result.message ?? 'Modification enregistrée.' : result.error}
          <button
            type="button"
            onClick={() => setResult(null)}
            className="ml-3 underline"
            aria-label="Fermer le message"
          >
            &times;
          </button>
        </div>
      )}

      <Card className="grid gap-3 border-primary/20 bg-primary-soft/30 sm:grid-cols-2">
        <div className="flex gap-3">
          <GraduationCap className="mt-0.5 h-5 w-5 shrink-0 text-primary-ink" aria-hidden />
          <div>
            <h2 className="font-semibold text-fg">Grades hiérarchiques</h2>
            <p className="text-sm text-muted">
              Une personne peut recevoir plusieurs grades, mais seul le niveau le plus
              élevé s’applique. Les grades ex æquo se cumulent.
            </p>
          </div>
        </div>
        <div className="flex gap-3">
          <BriefcaseBusiness className="mt-0.5 h-5 w-5 shrink-0 text-primary-ink" aria-hidden />
          <div>
            <h2 className="font-semibold text-fg">Responsabilités application</h2>
            <p className="text-sm text-muted">
              Elles ajoutent des capacités précises et se cumulent toujours au grade
              effectif, sans modifier la position hiérarchique.
            </p>
          </div>
        </div>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Configuration des accès</h2>
          <p className="text-sm text-muted">
            Créez un grade ou une responsabilité, puis assignez-le aux personnes concernées.
          </p>
        </div>
        <Button
          onClick={() => {
            setEditingRole(null);
            setShowNewRole(true);
          }}
          size="sm"
        >
          <Plus className="h-4 w-4" /> Nouveau
        </Button>
      </div>

      {showNewRole && (
        <Card className="border-primary/40 p-4">
          <h3 className="font-medium">Nouveau grade ou responsabilité</h3>
          <RoleEditor
            role={null}
            onSave={(data) => saveCustomRole(null, data)}
            onCancel={() => setShowNewRole(false)}
            isPending={isPending}
          />
        </Card>
      )}

      <section className="space-y-3" aria-labelledby="grade-heading">
        <div className="flex items-center gap-2">
          <GraduationCap className="h-5 w-5 text-primary-ink" aria-hidden />
          <h2 id="grade-heading" className="text-lg font-semibold">
            Grades
          </h2>
          <Pill tone="neutral">{grades.length}</Pill>
        </div>
        <div className="grid gap-3">
          {grades.map(renderRole)}
          {grades.length === 0 && (
            <Card className="text-sm text-muted">Aucun grade configuré.</Card>
          )}
        </div>
      </section>

      <section className="space-y-3" aria-labelledby="app-heading">
        <div className="flex items-center gap-2">
          <BriefcaseBusiness className="h-5 w-5 text-primary-ink" aria-hidden />
          <h2 id="app-heading" className="text-lg font-semibold">
            Responsabilités application
          </h2>
          <Pill tone="neutral">{appResponsibilities.length}</Pill>
        </div>
        <div className="grid gap-3">
          {appResponsibilities.map(renderRole)}
          {appResponsibilities.length === 0 && (
            <Card className="text-sm text-muted">
              Aucune responsabilité application configurée.
            </Card>
          )}
        </div>
      </section>

      <Modal
        open={!!showAssign}
        onClose={() => setShowAssign(null)}
        label={showAssign ? `Assigner ${showAssign.name}` : 'Assigner un rôle'}
      >
        {showAssign && (
          <RoleAssigner
            role={showAssign}
            users={users}
            onAssign={(userId, add) => {
              startTransition(async () => {
                handleResult(
                  add
                    ? await assignRoleAction(userId, showAssign.id)
                    : await unassignRoleAction(userId, showAssign.id),
                  false,
                );
              });
            }}
            isPending={isPending}
          />
        )}
      </Modal>
    </div>
  );
}

function SystemCalendarVisibilityControl({
  enabled,
  fallbackToTeam,
  onToggle,
  isPending,
}: {
  enabled: boolean;
  fallbackToTeam: boolean;
  onToggle: (enabled: boolean) => void;
  isPending: boolean;
}) {
  return (
    <div className="mt-4 flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-center">
      <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
        <CalendarRange className="h-4 w-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">Calendriers de toutes les équipes</p>
        <p className="text-xs text-muted">
          {enabled
            ? 'Les membres de ce profil voient toutes les équipes actives.'
            : fallbackToTeam
              ? 'Le calendrier reste borné aux équipes liées à chaque membre.'
              : 'Ce profil n’a plus accès aux calendriers d’équipe.'}
        </p>
      </div>
      <Button
        type="button"
        variant={enabled ? 'secondary' : 'ghost'}
        size="sm"
        aria-pressed={enabled}
        onClick={() => onToggle(!enabled)}
        disabled={isPending}
      >
        {enabled ? 'Désactiver' : 'Activer'}
      </Button>
    </div>
  );
}

function PermissionBar({ permissions }: { permissions: string[] }) {
  const grouped = PERMISSION_GROUPS.map((group) => ({
    ...group,
    active: group.permissions.filter((permission) =>
      permissions.includes(permission),
    ).length,
  }));
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {grouped.map((group) => group.active > 0 && (
        <span
          key={group.domain}
          className="rounded-full bg-primary-soft px-2.5 py-1 text-xs font-medium text-primary-ink"
        >
          {group.domain} ({group.active}/{group.permissions.length})
        </span>
      ))}
      {permissions.length === 0 && (
        <span className="text-xs text-faint">Aucune permission</span>
      )}
    </div>
  );
}

function SystemGradeLevelEditor({
  role,
  onSave,
  onCancel,
  isPending,
}: {
  role: RoleRow;
  onSave: (level: number) => void;
  onCancel: () => void;
  isPending: boolean;
}) {
  const [level, setLevel] = useState(role.level);
  return (
    <div className="mt-4 flex flex-wrap items-end gap-3 border-t border-line pt-4">
      <div className="grid gap-1">
        <label htmlFor={`system-grade-level-${role.id}`} className="text-xs font-medium text-muted">
          Niveau hiérarchique
        </label>
        <input
          id={`system-grade-level-${role.id}`}
          type="number"
          min={0}
          max={1000}
          value={level}
          onChange={(event) => setLevel(Number(event.target.value))}
          className="h-10 w-36 rounded-control border border-line bg-raised px-3 text-sm"
        />
      </div>
      <p className="max-w-md text-xs text-muted">
        Pour préserver le socle Tempo, le nom, le type et les permissions de ce
        grade système restent verrouillés, hors visibilité globale du calendrier.
      </p>
      <div className="ml-auto flex gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={isPending}>
          <X className="h-4 w-4" /> Annuler
        </Button>
        <Button
          onClick={() => onSave(level)}
          disabled={!Number.isInteger(level) || level < 0 || level > 1000 || isPending}
        >
          <Save className="h-4 w-4" /> Enregistrer le niveau
        </Button>
      </div>
    </div>
  );
}

function RoleEditor({
  role,
  onSave,
  onCancel,
  isPending,
}: {
  role: RoleRow | null;
  onSave: (data: RoleInput) => void;
  onCancel: () => void;
  isPending: boolean;
}) {
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [color, setColor] = useState(role?.color ?? '#5B5BD6');
  const [kind, setKind] = useState<'GRADE' | 'APP'>(role?.kind ?? 'GRADE');
  const [level, setLevel] = useState(role?.kind === 'GRADE' ? role.level : 10);
  const [selected, setSelected] = useState<Set<string>>(
    new Set(role ? rolePerms(role.permissions) : []),
  );

  function toggle(permission: string) {
    const next = new Set(selected);
    if (next.has(permission)) next.delete(permission);
    else next.add(permission);
    setSelected(next);
  }

  return (
    <div className="mt-4 space-y-4 border-t border-line pt-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div>
          <label htmlFor="role-name" className="text-xs font-medium text-muted">
            Nom
          </label>
          <input
            id="role-name"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            className="mt-1 h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
            placeholder="Ex : Chef d’activité"
          />
        </div>
        <div className="lg:col-span-2">
          <label htmlFor="role-description" className="text-xs font-medium text-muted">
            Description
          </label>
          <input
            id="role-description"
            type="text"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            className="mt-1 h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
            placeholder="Optionnelle"
          />
        </div>
        <div>
          <label htmlFor="role-kind" className="text-xs font-medium text-muted">
            Type
          </label>
          <select
            id="role-kind"
            value={kind}
            onChange={(event) => {
              const nextKind = event.target.value as 'GRADE' | 'APP';
              setKind(nextKind);
              if (nextKind === 'APP') setLevel(0);
            }}
            className="mt-1 h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
          >
            <option value="GRADE">Grade hiérarchique</option>
            <option value="APP">Responsabilité application</option>
          </select>
        </div>
        <div>
          {kind === 'GRADE' ? (
            <>
              <label htmlFor="role-level" className="text-xs font-medium text-muted">
                Niveau
              </label>
              <input
                id="role-level"
                type="number"
                min={0}
                max={1000}
                value={level}
                onChange={(event) => setLevel(Number(event.target.value))}
                className="mt-1 h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
              />
            </>
          ) : (
            <>
              <label htmlFor="role-color" className="text-xs font-medium text-muted">
                Couleur
              </label>
              <input
                id="role-color"
                type="color"
                value={color}
                onChange={(event) => setColor(event.target.value)}
                className="mt-1 h-10 w-full cursor-pointer rounded-control border border-line bg-raised"
              />
            </>
          )}
        </div>
      </div>

      {kind === 'GRADE' && (
        <div className="flex items-center gap-3">
          <div>
            <label htmlFor="role-color-grade" className="text-xs font-medium text-muted">
              Couleur
            </label>
            <input
              id="role-color-grade"
              type="color"
              value={color}
              onChange={(event) => setColor(event.target.value)}
              className="ml-2 h-8 w-16 cursor-pointer rounded-control border border-line bg-raised align-middle"
            />
          </div>
          <p className="text-xs text-muted">
            Seules les permissions du ou des grades au niveau maximal seront actives.
          </p>
        </div>
      )}
      {kind === 'APP' && (
        <p className="text-xs text-muted">
          Une responsabilité application a toujours le niveau 0 et se cumule au grade actif.
        </p>
      )}

      <div>
        <p className="mb-2 text-xs font-medium text-muted">Permissions</p>
        <div className="space-y-2">
          {PERMISSION_GROUPS.map((group) => (
            <fieldset key={group.domain}>
              <legend className="mb-1.5 text-sm font-medium">{group.domain}</legend>
              <div className="flex flex-wrap gap-1.5">
                {group.permissions.map((permission) => (
                  <button
                    key={permission}
                    type="button"
                    onClick={() => toggle(permission)}
                    aria-pressed={selected.has(permission)}
                    className={cn(
                      'rounded-full border px-2.5 py-1 text-xs font-medium transition',
                      selected.has(permission)
                        ? 'border-primary bg-primary text-primary-fg'
                        : 'border-line bg-raised text-muted hover:border-line-strong',
                    )}
                    title={PERMISSIONS[permission]}
                  >
                    {PERMISSIONS[permission]}
                  </button>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
        {selected.size === 0 && (
          <p className="mt-1 text-xs text-faint">
            Aucune permission sélectionnée — ce rôle n’apporte aucun accès.
          </p>
        )}
      </div>

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={isPending}>
          <X className="h-4 w-4" /> Annuler
        </Button>
        <Button
          onClick={() => onSave({
            name: name.trim(),
            description: description.trim() || undefined,
            icon: role?.icon ?? 'shield',
            color,
            kind,
            level: kind === 'APP' ? 0 : level,
            permissions: [...selected],
          })}
          disabled={
            !name.trim()
            || !Number.isInteger(level)
            || level < 0
            || level > 1000
            || isPending
          }
        >
          <Save className="h-4 w-4" /> {role ? 'Enregistrer' : 'Créer le rôle'}
        </Button>
      </div>
    </div>
  );
}

function RoleAssigner({
  role,
  users,
  onAssign,
  isPending,
}: {
  role: RoleRow;
  users: UserRow[];
  onAssign: (userId: string, add: boolean) => void;
  isPending: boolean;
}) {
  const assignedIds = new Set(
    users.flatMap((user) =>
      user.roleAssignments
        .filter((assignment) => assignment.roleId === role.id)
        .map(() => user.id),
    ),
  );
  const [search, setSearch] = useState('');
  const filtered = search
    ? users.filter((user) =>
        `${displayUserName(user)} ${user.email}`
          .toLowerCase()
          .includes(search.toLowerCase()),
      )
    : users;

  return (
    <div className="space-y-4 p-1">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-lg font-semibold">Assigner « {role.name} »</h3>
          <Pill tone={role.kind === 'GRADE' ? 'info' : 'neutral'}>
            {role.kind === 'GRADE' ? `Grade niveau ${role.level}` : 'Responsabilité'}
          </Pill>
        </div>
        <p className="mt-1 text-sm text-muted">
          {role.kind === 'GRADE'
            ? 'Ce grade ne sera effectif que s’il est au niveau le plus élevé de la personne.'
            : 'Cette responsabilité se cumulera au grade effectif de la personne.'}
        </p>
      </div>
      <input
        type="text"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Rechercher une personne…"
        aria-label="Rechercher une personne"
        className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
      />
      <div className="max-h-80 space-y-1 overflow-y-auto">
        {filtered.map((user) => {
          const checked = assignedIds.has(user.id);
          return (
            <label
              key={user.id}
              className={cn(
                'flex cursor-pointer items-center gap-3 rounded-control px-3 py-2 text-sm hover:bg-sunken',
                checked && 'bg-primary-soft',
              )}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onAssign(user.id, !checked)}
                disabled={isPending || user.isSuperAdmin}
                className="h-4 w-4 rounded accent-primary"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">
                  {displayUserName(user)}
                </span>
                <span className="text-xs text-faint">{user.email}</span>
              </span>
              {user.isSuperAdmin && (
                <span className="text-xs font-medium text-solar">Super-admin</span>
              )}
            </label>
          );
        })}
        {filtered.length === 0 && (
          <p className="py-6 text-center text-sm text-muted">Aucun résultat.</p>
        )}
      </div>
    </div>
  );
}

function roleIcon(icon: string) {
  switch (icon) {
    case 'shield':
      return <Shield className="h-5 w-5" />;
    case 'users':
      return <Users className="h-5 w-5" />;
    case 'user':
      return <User className="h-5 w-5" />;
    case 'scroll':
      return <ScrollText className="h-5 w-5" />;
    default:
      return <Shield className="h-5 w-5" />;
  }
}
