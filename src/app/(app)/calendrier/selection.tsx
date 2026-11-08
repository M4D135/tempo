'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createContext, useContext, useMemo, useState } from 'react';
import { Check, Gamepad2, X } from 'lucide-react';
import { cn } from '@/components/ui';
import {
  leaveRangeFromSelection,
  type LeaveSelectionHalf,
  type LeaveSelectionPoint,
} from '@/lib/leave-form';
import { calendarSelectionToolbarState } from '@/lib/calendar-selection';

type Half = LeaveSelectionHalf;
type Point = LeaveSelectionPoint;

interface SelectionState {
  enabled: boolean;
  anchor: Point | null;
  toggle: () => void;
  choose: (point: Point) => void;
}

const SelectionContext = createContext<SelectionState | null>(null);

export function CalendarSelectionProvider({
  children,
  initialEnabled = false,
}: {
  children: React.ReactNode;
  initialEnabled?: boolean;
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [anchor, setAnchor] = useState<Point | null>(null);

  const value = useMemo<SelectionState>(() => ({
    enabled,
    anchor,
    toggle: () => {
      setEnabled((current) => !current);
      setAnchor(null);
    },
    choose: (point) => {
      if (!anchor) {
        setAnchor(point);
        return;
      }
      const range = leaveRangeFromSelection(anchor, point);
      const params = new URLSearchParams({
        start: range.startDate,
        end: range.endDate,
        startPart: range.startPart,
        endPart: range.endPart,
      });
      router.push(`/poser?${params.toString()}`);
    },
  }), [enabled, anchor, router]);

  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

export function CalendarSelectionToolbar({ switchHref }: { switchHref?: string }) {
  const selection = useContext(SelectionContext);
  if (!selection) return null;

  if (switchHref) {
    return (
      <Link
        href={switchHref}
        className="press h-9 px-3 rounded-control border border-line bg-raised text-sm font-medium inline-flex items-center gap-2 text-muted hover:text-fg hover:border-primary/35"
        title="La sélection matin/après-midi s’ouvre dans le planning détaillé"
      >
        <Gamepad2 className="h-4 w-4 text-primary-ink" aria-hidden />
        Sélectionner
      </Link>
    );
  }

  const state = calendarSelectionToolbarState(selection.enabled, !!selection.anchor);

  if (!state.actionable) {
    return (
      <div
        role="status"
        className="flex h-9 min-w-0 items-center gap-2 rounded-control border border-primary/30 bg-primary-soft pl-3 text-sm font-medium text-primary-ink"
      >
        <Check className="h-4 w-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{state.label}</span>
        <button
          type="button"
          onClick={selection.toggle}
          className="press inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control hover:bg-primary/10"
          aria-label="Annuler la sélection"
          title="Annuler la sélection"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={selection.toggle}
      aria-pressed={selection.enabled}
      className={cn(
        'press h-9 px-3 rounded-control border text-sm font-medium inline-flex items-center gap-2',
        selection.enabled
          ? 'tempo-primary bg-primary border-primary text-primary-fg'
          : 'border-line bg-raised text-muted hover:text-fg hover:border-primary/35',
      )}
    >
      {state.mode === 'cancel'
        ? <X className="h-4 w-4" aria-hidden />
        : <Gamepad2 className="h-4 w-4 text-primary-ink" aria-hidden />}
      {state.label}
    </button>
  );
}

export function SelectableCalendarCell({
  date,
  half,
  href,
  label,
  className,
  style,
  title,
  inactiveAsSpan = false,
  children,
}: {
  date: string;
  half: Half;
  href: string;
  label: string;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
  inactiveAsSpan?: boolean;
  children?: React.ReactNode;
}) {
  const selection = useContext(SelectionContext);
  const selected = selection?.enabled && selection.anchor?.date === date && selection.anchor.half === half;

  if (!selection?.enabled) {
    if (inactiveAsSpan) {
      return (
        <span className={className} style={style} title={title} aria-hidden>
          {children}
        </span>
      );
    }
    return <Link href={href} className={className} style={style} title={title} aria-label={label} />;
  }

  return (
    <button
      type="button"
      onClick={() => selection.choose({ date, half })}
      className={cn(
        className,
        'relative cursor-crosshair transition-shadow',
        selected && 'z-10 ring-2 ring-inset ring-primary bg-primary-soft',
      )}
      style={style}
      title={title}
      aria-label={selected ? `${label} Première case sélectionnée, choisissez la fin.` : `${label} Sélectionner cette case.`}
    >
      {children}
      {selected && <span className="absolute inset-0 flex items-center justify-center text-primary-ink font-bold" aria-hidden>1</span>}
    </button>
  );
}
