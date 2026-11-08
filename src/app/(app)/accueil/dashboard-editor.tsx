'use client';

// Mode édition du tableau de bord personnel : chaque carte se déplace (↑/↓),
// se masque (œil) et se réaffiche. L'ordre et les masques sont persistés en
// préférences serveur (accueil:ordre / accueil:masques) — la mise en page
// suit l'utilisateur sur tous ses appareils partageant la session.
//
// Les zones « Perso » et « Management » restent séparées : on réorganise
// dans sa zone, jamais entre les deux.

import { useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff, Pencil, X } from 'lucide-react';
import { cn } from '@/components/ui';
import { savePref } from '@/lib/save-pref';

export interface DashboardWidget {
  id: string;
  label: string;
  emoji: string;
  node: ReactNode;
}

function parseList(stored: string | null | undefined, allowed: readonly string[]): string[] {
  if (!stored) return [];
  const seen = new Set<string>();
  for (const token of stored.split(',')) {
    const candidate = token.trim();
    if (allowed.includes(candidate) && !seen.has(candidate)) seen.add(candidate);
  }
  return [...seen];
}

function orderWidgets<T extends { id: string }>(widgets: readonly T[], order: readonly string[]): T[] {
  if (order.length === 0) return [...widgets];
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...widgets].sort(
    (left, right) => (rank.get(left.id) ?? widgets.length) - (rank.get(right.id) ?? widgets.length),
  );
}

function WidgetShell({
  widget,
  editing,
  hidden,
  index,
  total,
  onMove,
  onToggle,
}: {
  widget: DashboardWidget;
  editing: boolean;
  hidden: boolean;
  index: number;
  total: number;
  onMove: (direction: -1 | 1) => void;
  onToggle: () => void;
}) {
  return (
    <div className={cn('relative', hidden && 'opacity-45')}>
      {editing && (
        <div className="absolute -top-2.5 left-3 z-10 flex items-center gap-1 rounded-full border border-dashed border-line bg-raised px-2 py-0.5 shadow-card">
          <span className="text-[0.65rem] font-medium" aria-hidden>{widget.emoji}</span>
          <span className={cn('text-[0.65rem] font-semibold', hidden && 'line-through')}>{widget.label}</span>
          <button
            type="button"
            onClick={onToggle}
            aria-label={hidden ? `Afficher ${widget.label}` : `Masquer ${widget.label}`}
            className="press ml-1 -my-4 inline-flex h-11 w-11 items-center justify-center text-muted hover:text-fg"
          >
            {hidden ? <EyeOff className="h-3 w-3" aria-hidden /> : <Eye className="h-3 w-3" aria-hidden />}
          </button>
          <button
            type="button"
            disabled={index === 0}
            onClick={() => onMove(-1)}
            aria-label={`Monter ${widget.label}`}
            className="press -my-4 inline-flex h-11 w-11 items-center justify-center text-muted hover:text-fg disabled:opacity-30"
          >
            <ArrowUp className="h-3 w-3" aria-hidden />
          </button>
          <button
            type="button"
            disabled={index === total - 1}
            onClick={() => onMove(1)}
            aria-label={`Descendre ${widget.label}`}
            className="press -my-4 inline-flex h-11 w-11 items-center justify-center text-muted hover:text-fg disabled:opacity-30"
          >
            <ArrowDown className="h-3 w-3" aria-hidden />
          </button>
        </div>
      )}
      {(!editing && hidden) ? null : widget.node}
    </div>
  );
}

export function DashboardEditor({
  personal,
  manager,
  initialOrder,
  initialHidden,
}: {
  personal: DashboardWidget[];
  manager?: DashboardWidget | null;
  initialOrder?: string | null;
  initialHidden?: string | null;
}) {
  const allowed = personal.map((widget) => widget.id);
  const [editing, setEditing] = useState(false);
  const [order, setOrder] = useState<string[]>(() => parseList(initialOrder, allowed));
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(parseList(initialHidden, allowed)));

  const ordered = orderWidgets(personal, order);

  const persist = (nextOrder: string[], nextHidden: Set<string>) => {
    void savePref('accueil:ordre', nextOrder.filter((id) => allowed.includes(id)).join(','));
    void savePref('accueil:masques', [...nextHidden].filter((id) => allowed.includes(id)).join(','));
  };

  const move = (id: string, direction: -1 | 1) => {
    const current = ordered.map((widget) => widget.id);
    const index = current.indexOf(id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= current.length) return;
    const next = [...current];
    [next[index], next[target]] = [next[target]!, next[index]!];
    setOrder(next);
    persist(next, hidden);
  };

  const toggle = (id: string) => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setHidden(next);
    persist(order, next);
  };

  return (
    <>
      {/* Zone MANAGEMENT — visuellement distincte, réglable indépendamment */}
      {manager && (
        <section
          aria-label="Espace management"
          className="rounded-panel border border-primary/25 bg-primary-soft/20 p-4 sm:p-5"
        >
          <div className="mb-3 flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-primary px-2.5 py-1 text-[0.65rem] font-bold uppercase tracking-wide text-primary-fg">
              🧭 Management
            </span>
            <span className="text-xs text-muted">
              Vos équipes, vos décisions — le pilotage détaillé vit dans l’onglet dédié.
            </span>
          </div>
          {manager.node}
        </section>
      )}

      {/* Zone PERSO */}
      <section aria-label="Mon espace personnel" className="space-y-5">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-sunken px-2.5 py-1 text-[0.65rem] font-bold uppercase tracking-wide text-muted">
            👤 Mon espace perso
          </span>
          <span className="h-px flex-1 bg-line" aria-hidden />
        </div>
        {ordered.map((widget, index) => (
          <WidgetShell
            key={widget.id}
            widget={widget}
            editing={editing}
            hidden={hidden.has(widget.id)}
            index={index}
            total={ordered.length}
            onMove={(direction) => move(widget.id, direction)}
            onToggle={() => toggle(widget.id)}
          />
        ))}
      </section>

      {/* Commande d'édition volontairement placée après tout le tableau de bord. */}
      <div className="space-y-3 border-t border-line pt-4">
        {editing && (
          <p className="rounded-control border border-dashed border-line bg-sunken/40 px-4 py-2.5 text-xs leading-relaxed text-muted">
            Mode édition : déplacez vos cartes aux flèches, masquez-en à l’œil —
            enregistré immédiatement. {manager ? 'La zone Management se règle à part.' : ''}
          </p>
        )}
        <button
          type="button"
          onClick={() => setEditing((value) => !value)}
          aria-pressed={editing}
          className={cn(
            'press inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-all',
            editing
              ? 'border-primary/50 bg-primary-soft text-primary-ink'
              : 'border-line bg-raised/70 text-muted hover:text-fg hover:border-primary/40',
          )}
        >
          {editing ? <X className="h-3.5 w-3.5" aria-hidden /> : <Pencil className="h-3.5 w-3.5" aria-hidden />}
          {editing ? 'Terminer' : 'Personnaliser'}
        </button>
      </div>
    </>
  );
}
