'use client';

// Palette de commandes (⌘K / Ctrl+K) : navigation, actions, et recherche de
// collaborateurs (périmètre appliqué côté serveur). Pattern APG combobox :
// l'input garde le focus, aria-activedescendant suit l'option active.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  CalendarDays, CalendarRange, CheckSquare, CircleUser, ClipboardPlus, House,
  LayoutDashboard, Moon, Plus, Search, Settings, ScrollText,
} from 'lucide-react';
import { Avatar } from '@/components/ui';
import { searchUsersAction, type PaletteUser } from '@/app/(app)/palette-actions';
import { featureHistoryLinks, featureRouteVisible, type FeatureVisibility } from '@/lib/feature-navigation';

interface Command {
  id: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function CommandPalette({
  capabilities, onClose,
}: {
  onClose: () => void;
  capabilities: {
    features?: FeatureVisibility;
    canCreate: boolean;
    canPilot: boolean;
    canManageAttendance?: boolean;
    canValidate: boolean;
    canRecordTeam: boolean;
    canAdmin: boolean;
    canAudit: boolean;
  };
}) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [people, setPeople] = useState<PaletteUser[]>([]);
  const [peopleQuery, setPeopleQuery] = useState('');
  const [peopleSearching, setPeopleSearching] = useState(false);
  const [peopleError, setPeopleError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchSeq = useRef(0);

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  // Recherche de collaborateurs, avec anti-course. La remise à zéro pour les
  // requêtes trop courtes se fait aussi de façon asynchrone (règle React :
  // pas de setState synchrone dans un effet).
  useEffect(() => {
    const q = query.trim();
    const seq = ++searchSeq.current;
    let cancelled = false;
    const t = setTimeout(async () => {
      if (q.length < 2) {
        if (!cancelled && seq === searchSeq.current) {
          setPeople([]);
          setPeopleQuery(q);
          setPeopleSearching(false);
          setPeopleError(false);
        }
        return;
      }
      setPeopleSearching(true);
      try {
        const results = await searchUsersAction(q);
        if (!cancelled && seq === searchSeq.current) {
          setPeople(results);
          setPeopleQuery(q);
          setPeopleError(false);
        }
      } catch {
        if (!cancelled && seq === searchSeq.current) {
          setPeople([]);
          setPeopleQuery(q);
          setPeopleError(true);
        }
      } finally {
        if (!cancelled && seq === searchSeq.current) setPeopleSearching(false);
      }
    }, q.length < 2 ? 0 : 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [query]);

  const go = useCallback(
    (path: string) => {
      onClose();
      router.push(path);
    },
    [router, onClose],
  );

  const commands = useMemo<Command[]>(() => {
    const base: Command[] = [
      { id: 'accueil', label: 'Accueil', icon: <House className="h-4 w-4" />, run: () => go('/accueil') },
      { id: 'mes-conges', label: 'Mes congés', icon: <CalendarRange className="h-4 w-4" />, run: () => go('/mes-conges') },
      { id: 'planning-equipe', label: 'Planning d’équipe', icon: <CalendarDays className="h-4 w-4" />, run: () => go('/planning-equipe') },
      { id: 'releve', label: 'Cahier de relève', icon: <ClipboardPlus className="h-4 w-4" />, run: () => go('/releve') },
      { id: 'pointage', label: 'Badgeuse', icon: <CalendarDays className="h-4 w-4" />, run: () => go('/pointage') },
      { id: 'echanges', label: 'Échanges et remplacements', icon: <CalendarDays className="h-4 w-4" />, run: () => go('/planning-equipe/echanges') },
      { id: 'calendrier', label: 'Calendrier', icon: <CalendarDays className="h-4 w-4" />, run: () => go('/calendrier') },
      { id: 'profil', label: 'Profil et préférences', icon: <CircleUser className="h-4 w-4" />, run: () => go('/profil') },
      {
        id: 'theme', label: 'Basculer le mode sombre', icon: <Moon className="h-4 w-4" />,
        run: () => {
          const next = !document.documentElement.classList.contains('dark');
          document.documentElement.classList.toggle('dark', next);
          try { localStorage.setItem('tempo-theme', next ? 'dark' : 'light'); } catch {}
          onClose();
        },
      },
    ];
    if (capabilities.canManageAttendance) base.push({ id: 'equipe-maintenant', label: 'Suivi d’équipe', icon: <LayoutDashboard className="h-4 w-4" />, run: () => go('/equipe-maintenant') });
    if (capabilities.canCreate) {
      base.unshift({
        id: 'poser', label: 'Poser un congé', hint: 'Nouvelle demande', icon: <Plus className="h-4 w-4" />, run: () => go('/poser'),
      });
    }
    if (capabilities.canValidate) {
      base.splice(2, 0, {
        id: 'validations', label: 'Demandes à pré-valider', icon: <CheckSquare className="h-4 w-4" />, run: () => go('/validations'),
      });
    }
    if (capabilities.canRecordTeam) {
      base.splice(2, 0, {
        id: 'absence-equipe', label: 'Enregistrer une absence d’équipe', icon: <ClipboardPlus className="h-4 w-4" />, run: () => go('/equipe/absences'),
      });
    }
    if (capabilities.canPilot) {
      base.splice(2, 0, {
        id: 'pilotage', label: 'Pilotage d’équipe', hint: 'Centre de contrôle', icon: <LayoutDashboard className="h-4 w-4" />, run: () => go('/pilotage'),
      });
    }
    if (capabilities.canAdmin) {
      base.push({ id: 'admin', label: 'Administration', icon: <Settings className="h-4 w-4" />, run: () => go('/admin') });
    }
    if (capabilities.canAudit) {
      base.push({ id: 'audit', label: 'Journal d’audit', icon: <ScrollText className="h-4 w-4" />, run: () => go('/admin/audit') });
    }
    return [
      ...base.filter((command) => featureRouteVisible(command.id === 'echanges' ? '/planning-equipe/echanges' : `/${command.id}`, capabilities.features)),
      ...featureHistoryLinks(capabilities.features, capabilities.canManageAttendance).map((item) => ({ id: `history-${item.url}`, label: item.label, hint: 'Historique conservé', icon: <ScrollText className="h-4 w-4" />, run: () => go(item.url) })),
    ];
  }, [capabilities, go, onClose]);

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((c) => c.label.toLowerCase().includes(q) || c.hint?.toLowerCase().includes(q));
  }, [commands, query]);

  // Liste unifiée : commandes puis personnes
  const currentPeople = useMemo(
    () => (peopleQuery === query.trim() ? people : []),
    [people, peopleQuery, query],
  );
  const peopleLoading = query.trim().length >= 2
    && (peopleQuery !== query.trim() || peopleSearching);

  const options = useMemo(() => {
    const personCommands: Command[] = currentPeople.map((p) => ({
      id: `user-${p.id}`,
      label: p.name,
      hint: p.teamName ?? undefined,
      icon: (
        <Avatar
          name={p.name}
          size="xs"
          emoji={p.emoji}
          color={p.color ?? undefined}
          imageUrl={p.imageUrl}
          zoom={p.zoom}
          offsetX={p.offsetX}
          offsetY={p.offsetY}
        />
      ),
      run: () => go(p.teamId ? `/calendrier?equipe=${p.teamId}` : '/calendrier?equipe=toutes'),
    }));
    return [...filteredCommands, ...personCommands];
  }, [filteredCommands, currentPeople, go]);

  const clampedActive = Math.min(active, Math.max(0, options.length - 1));

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[18vh] px-4"
      role="dialog"
      aria-modal="true"
      aria-label="Palette de commandes"
    >
      <button
        type="button"
        className="absolute inset-0 bg-black/30 backdrop-blur-[2px]"
        aria-label="Fermer"
        tabIndex={-1}
        onClick={() => onClose()}
      />
      <div className="tempo-card relative w-full max-w-lg bg-raised/96 backdrop-blur-xl rounded-panel shadow-pop border border-line overflow-hidden fade-up">
        <div className="flex items-center gap-2.5 px-4 border-b border-line">
          <Search className="h-4 w-4 text-faint" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-options"
            aria-activedescendant={options.length > 0 ? `palette-option-${clampedActive}` : undefined}
            aria-autocomplete="list"
            onChange={(e) => { setQuery(e.target.value); setActive(0); }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); onClose(); }
              if (e.key === 'Tab') e.preventDefault(); // le focus reste dans la palette
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, options.length - 1)); }
              if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
              if (e.key === 'Enter' && options[clampedActive]) { e.preventDefault(); options[clampedActive].run(); }
            }}
            placeholder="Naviguer, agir, chercher un collaborateur…"
            className="w-full h-12 bg-transparent outline-none text-fg placeholder:text-faint"
            aria-label="Rechercher une action ou un collaborateur"
          />
          <kbd className="text-[0.65rem] text-faint border border-line rounded px-1.5 py-0.5">Échap</kbd>
        </div>
        <ul id="palette-options" className="max-h-72 overflow-y-auto py-1.5" role="listbox">
          {options.length === 0 && (
            <li className="px-4 py-6 text-sm text-muted text-center" role="presentation">
              {peopleLoading
                ? 'Recherche des collaborateurs…'
                : peopleError
                  ? 'La recherche est indisponible. Réessayez.'
                  : query.trim().length >= 2
                    ? 'Aucune action ni collaborateur ne correspond.'
                    : 'Aucune action ne correspond.'}
            </li>
          )}
          {options.map((c, i) => (
            <li
              key={c.id}
              id={`palette-option-${i}`}
              role="option"
              aria-selected={i === clampedActive}
              onClick={c.run}
              onMouseEnter={() => setActive(i)}
              className={`flex items-center gap-3 px-4 py-2.5 text-sm cursor-pointer ${
                i === clampedActive ? 'bg-primary-soft text-primary-ink' : 'text-fg'
              }`}
            >
              <span className="text-muted inline-flex items-center">{c.icon}</span>
              <span className="flex-1">{c.label}</span>
              {c.hint && <span className="text-xs text-faint">{c.hint}</span>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
