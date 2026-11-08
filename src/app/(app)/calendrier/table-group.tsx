'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown } from 'lucide-react';

// Repli des groupes d'équipe, mémorisé dans le navigateur (préférence locale,
// sans donnée personnelle). Le stockage peut être indisponible (navigation
// privée, quota) : chaque accès est protégé et l'état reste alors en mémoire.

const STORAGE_KEY = 'tempo:calendrier:groupes-replies';
const listeners = new Set<() => void>();
let memory: string[] | null = null;
let snapshot = '[]';

function read(): string[] {
  if (memory) return memory;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    memory = Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string').slice(0, 200) : [];
  } catch {
    memory = [];
  }
  snapshot = JSON.stringify(memory);
  return memory;
}

function write(next: string[]) {
  memory = [...new Set(next)].slice(0, 200);
  snapshot = JSON.stringify(memory);
  try {
    window.localStorage.setItem(STORAGE_KEY, snapshot);
  } catch {
    // Stockage indisponible : le repli reste valable jusqu'au rechargement.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getSnapshot = () => {
  read();
  return snapshot;
};
const getServerSnapshot = () => '[]';
const noopSubscribe = () => () => {};

function useCollapsedGroups(): string[] {
  return JSON.parse(useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)) as string[];
}

function useHydrated(): boolean {
  return useSyncExternalStore(noopSubscribe, () => true, () => false);
}

function toggleGroup(id: string) {
  const current = read();
  write(current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
}

function GroupToggle({ id, name, count, extra, className }: { id: string; name: string; count: number; extra?: string; className: string }) {
  const collapsed = useCollapsedGroups().includes(id);
  const ready = useHydrated();
  return (
    <button
      type="button"
      disabled={!ready}
      aria-expanded={!collapsed}
      onClick={() => toggleGroup(id)}
      className={className}
    >
      {collapsed ? <ChevronRight className="h-3.5 w-3.5" aria-hidden /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden />}
      {name}
      <span className="font-normal text-muted">
        ({count.toLocaleString('fr-FR')} personne{count > 1 ? 's' : ''}{extra ? ` · ${extra}` : ''})
      </span>
    </button>
  );
}

export function CalendarTableGroup({
  id, name, count, columns, children, extra,
}: { id: string; name: string | null; count: number; columns: number; children: ReactNode; extra?: string }) {
  const collapsed = useCollapsedGroups().includes(id);
  return (
    <tbody data-calendar-group={name ?? undefined}>
      {name && (
        <tr>
          <th scope="rowgroup" colSpan={columns} className="border-b border-line bg-sunken text-left">
            <GroupToggle id={id} name={name} count={count} extra={extra} className="sticky left-0 inline-flex min-h-9 items-center gap-2 px-3 text-sm font-semibold" />
          </th>
        </tr>
      )}
      {(!name || !collapsed) && children}
    </tbody>
  );
}

export function CalendarCompactGroup({
  id, name, count, children,
}: { id: string; name: string | null; count: number; children: ReactNode }) {
  const collapsed = useCollapsedGroups().includes(id);
  return (
    <section className="space-y-1" data-calendar-group={name ?? undefined}>
      {name && (
        <GroupToggle id={id} name={name} count={count} className="sticky left-0 inline-flex min-h-9 items-center gap-2 rounded-control bg-sunken px-3 text-sm font-semibold" />
      )}
      {(!name || !collapsed) && children}
    </section>
  );
}

/** « Tout replier » / « Tout déplier » pour les groupes d'équipe affichés. */
export function CalendarGroupControls({ groupIds }: { groupIds: string[] }) {
  const collapsed = useCollapsedGroups();
  const ready = useHydrated();
  if (groupIds.length < 2) return null;
  const allCollapsed = groupIds.every((id) => collapsed.includes(id));
  const noneCollapsed = groupIds.every((id) => !collapsed.includes(id));
  const buttonClass = 'press inline-flex min-h-8 items-center gap-1.5 rounded-control border border-line bg-raised px-2.5 text-xs font-medium text-muted hover:text-fg disabled:opacity-50';
  return (
    <div className="flex flex-wrap gap-2 print:hidden" role="group" aria-label="Groupes d’équipe">
      <button
        type="button"
        disabled={!ready || allCollapsed}
        onClick={() => write([...collapsed, ...groupIds])}
        className={buttonClass}
      >
        <ChevronsDownUp className="h-3.5 w-3.5" aria-hidden />
        Tout replier
      </button>
      <button
        type="button"
        disabled={!ready || noneCollapsed}
        onClick={() => write(collapsed.filter((id) => !groupIds.includes(id)))}
        className={buttonClass}
      >
        <ChevronsUpDown className="h-3.5 w-3.5" aria-hidden />
        Tout déplier
      </button>
    </div>
  );
}
