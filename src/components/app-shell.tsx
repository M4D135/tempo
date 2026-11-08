'use client';

// Coquille applicative : barre latérale (desktop), barre inférieure (mobile),
// barre supérieure avec notifications, thème et menu utilisateur.

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { CommandPaletteTrigger } from './command-palette-trigger';
import { Suspense, useEffect, useRef, useState } from 'react';
import {
  ArrowDown, ArrowUp, Bell, CalendarDays, CalendarRange, CheckSquare,
  ChevronDown, Eye, EyeOff, House, ClipboardPlus, LayoutDashboard, Link2,
  LogOut, Mail, Menu, PanelLeft, Plus, ScrollText, Search, Settings,
  CircleUser, Trash2, UsersRound, X, Handshake, Clock3, CalendarClock,
} from 'lucide-react';
import { TempoWordmark, TempoLogo } from '@/components/logo';
import { Avatar, cn } from '@/components/ui';
import { ThemeToggle } from '@/components/theme-toggle';
import { NavigationBlur } from '@/components/navigation-blur';
import { FullscreenToggle } from '@/components/fullscreen-toggle';
import { savePref } from '@/lib/save-pref';
import {
  isSafeInternalPath,
  orderNavItems,
  parseCustomShortcuts,
  parseHiddenNav,
  parseNavOrder,
  serializeCustomShortcuts,
  serializeHiddenNav,
  serializeNavOrder,
  shortcutPresetGroups,
  type CustomShortcut,
  type NavItemId,
} from '@/lib/nav-order';
import type { AmbienceMoment } from '@/lib/ambience';
import type { RuntimeEnvironment } from '@/lib/runtime-environment';
import type { LegalTextLink } from '@/server/domain/legal-texts';
import { featureHistoryLinks, featureRouteVisible, type FeatureVisibility } from '@/lib/feature-navigation';
import { mobileNavigation } from '@/lib/mobile-nav';

export interface ShellUser {
  id: string;
  displayName: string;
  email: string;
  avatarEmoji: string | null;
  avatarColor: string | null;
  avatarImageUrl: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
}

export interface ShellCapabilities {
  features?: FeatureVisibility;
  canCreate: boolean;
  canPilot: boolean;
  canManageTeams: boolean;
  canManageAttendance?: boolean;
  /** Lot 18 : une équipe de la personne a le pointage web aujourd'hui
   * (calcul serveur) ; la badgeuse prend place dans la barre mobile. */
  canWebClock?: boolean;
  /** Équipe à désigner dans le lien de la badgeuse quand ce n'est pas celle
   * que la page ouvre par défaut (équipe principale). */
  webClockTeamId?: string | null;
  canViewTeamProjection: boolean;
  canValidate: boolean;
  canRecordTeam: boolean;
  canAdmin: boolean;
  canAudit: boolean;
}

type NavGroup = 'perso' | 'equipe' | 'management' | 'admin';

interface NavItem {
  id: NavItemId;
  group: NavGroup;
  href: string;
  label: string;
  icon: React.ReactNode;
  badge?: number;
}

// Familles de menus : chaque entrée appartient à UNE famille, fixée par le
// produit — l'utilisateur réorganise et masque À L'INTÉRIEUR de sa famille,
// jamais entre elles. Le calendrier reste unique pour tous : les pouvoirs
// du manager vivent dans les pages, pas en doublons de menu.
const NAV_GROUPS: readonly NavGroup[] = ['perso', 'equipe', 'management', 'admin'];
const NAV_GROUP_LABELS: Record<NavGroup, string> = {
  perso: 'Perso',
  equipe: 'Équipe',
  management: 'Management',
  admin: 'Admin',
};

export function AppShell({
  user,
  capabilities,
  pendingApprovals: initialPendingApprovals,
  unreadNotifications: initialUnreadNotifications,
  unreadMessages: initialUnreadMessages = 0,
  messagingEnabled = true,
  initialSidebarCollapsed = false,
  initialNavOrder = null,
  initialNavHidden = null,
  initialNavShortcuts = null,
  ambience,
  environment,
  legalLinks = [],
  onLogout,
  children,
}: {
  user: ShellUser;
  capabilities: ShellCapabilities;
  pendingApprovals: number;
  unreadNotifications: number;
  unreadMessages?: number;
  /** La messagerie interne est un module optionnel par organisation. */
  messagingEnabled?: boolean;
  /** Lue du cookie côté serveur : rendu correct dès le SSR, pas de CLS. */
  initialSidebarCollapsed?: boolean;
  /** Ordre personnel de navigation (CSV d'identifiants), lu côté serveur. */
  initialNavOrder?: string | null;
  /** Identifiants masqués (CSV) et raccourcis personnalisés, lus côté serveur. */
  initialNavHidden?: string | null;
  initialNavShortcuts?: string | null;
  /** Moment d'ambiance du jour : pilote le liseré de la barre du haut.
   *  Null quand l'organisation a coupé la saison en cours. */
  ambience: AmbienceMoment | null;
  environment: RuntimeEnvironment;
  /** Constat R3 : textes publics de l'organisation, liés en pied de chaque page. */
  legalLinks?: readonly LegalTextLink[];
  onLogout: () => Promise<void>;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Constat U10 : le layout n'est pas re-rendu en navigation interne ; les
  // pastilles sont relues au retour au premier plan puis toutes les 3 minutes.
  const initialCounters = { pendingApprovals: initialPendingApprovals, unreadNotifications: initialUnreadNotifications, unreadMessages: initialUnreadMessages };
  const [counters, setCounters] = useState(initialCounters);
  const [countersSource, setCountersSource] = useState(initialCounters);
  if (countersSource.pendingApprovals !== initialPendingApprovals || countersSource.unreadNotifications !== initialUnreadNotifications
    || countersSource.unreadMessages !== initialUnreadMessages) {
    setCountersSource(initialCounters);
    setCounters(initialCounters);
  }
  useEffect(() => {
    let cancelled = false;
    const reload = () => {
      if (document.visibilityState !== 'visible') return;
      fetch('/api/v1/me/counters', { cache: 'no-store' })
        .then((response) => (response.ok ? response.json() : null))
        .then((next: typeof initialCounters | null) => { if (next && !cancelled) setCounters(next); })
        .catch(() => {});
    };
    const timer = window.setInterval(reload, 3 * 60_000);
    document.addEventListener('visibilitychange', reload);
    return () => { cancelled = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', reload); };
  }, []);
  const { pendingApprovals, unreadNotifications, unreadMessages } = counters;
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const mobileMoreButtonRef = useRef<HTMLButtonElement>(null);
  const mobileMoreCloseRef = useRef<HTMLButtonElement>(null);
  const mobileMorePanelRef = useRef<HTMLElement>(null);

  // Sidebar repliable, persistée par cookie serveur (initialisée côté SSR :
  // pas de flash de largeur, pas de mismatch d'hydratation).
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(initialSidebarCollapsed);
  const toggleSidebar = () => {
    // Constat U9 : l'enregistrement sort de l'updater d'état (qui doit rester pur).
    const collapsed = !sidebarCollapsed;
    setSidebarCollapsed(collapsed);
    void savePref('sidebar', collapsed ? 'collapsed' : 'expanded');
  };

  // Ferme le menu à chaque navigation (ajustement d'état pendant le rendu)
  const [prevPath, setPrevPath] = useState(pathname);
  if (prevPath !== pathname) {
    setPrevPath(pathname);
    setMenuOpen(false);
    setMobileMoreOpen(false);
  }

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, []);

  useEffect(() => {
    if (!mobileMoreOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    mobileMoreCloseRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileMoreOpen(false);
        mobileMoreButtonRef.current?.focus();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = [...(mobileMorePanelRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? [])].filter((element) => !element.hidden);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [mobileMoreOpen]);

  // Clavier : Échap referme et rend le focus au bouton ; sortie de focus referme.
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setMenuOpen(false);
      menuButtonRef.current?.focus();
    }
  };
  const onMenuBlur = (e: React.FocusEvent) => {
    if (menuRef.current && !menuRef.current.contains(e.relatedTarget as Node)) {
      setMenuOpen(false);
    }
  };

  const canValidate = capabilities.canValidate || pendingApprovals > 0;
  const [navEditing, setNavEditing] = useState(false);
  const [navOrder, setNavOrder] = useState<NavItemId[] | null>(
    parseNavOrder(initialNavOrder),
  );
  const [navHidden, setNavHidden] = useState<Set<NavItemId>>(
    parseHiddenNav(initialNavHidden),
  );
  const [shortcuts, setShortcuts] = useState<CustomShortcut[]>(
    parseCustomShortcuts(initialNavShortcuts),
  );
  const [shortcutPresetUrl, setShortcutPresetUrl] = useState('');
  const [shortcutLabel, setShortcutLabel] = useState('');
  const [shortcutUrl, setShortcutUrl] = useState('');
  const [shortcutFeedback, setShortcutFeedback] = useState('');
  const [shortcutSaving, setShortcutSaving] = useState(false);
  const [navSaving, setNavSaving] = useState(false);
  const [navFeedback, setNavFeedback] = useState('');
  const items = orderNavItems<NavItem>(([
    { id: 'accueil', group: 'perso', href: '/accueil', label: 'Accueil', icon: <House className="h-[1.15rem] w-[1.15rem]" /> },
    { id: 'mes-conges', group: 'perso', href: '/mes-conges', label: 'Mes congés', icon: <CalendarRange className="h-[1.15rem] w-[1.15rem]" /> },
    { id: 'relais', group: 'perso', href: '/relais', label: 'Mes relais', icon: <Handshake className="h-[1.15rem] w-[1.15rem]" /> },
    { id: 'calendrier', group: 'equipe', href: '/calendrier', label: 'Calendrier', icon: <CalendarDays className="h-[1.15rem] w-[1.15rem]" /> },
    { id: 'planning-equipe', group: 'equipe', href: '/planning-equipe', label: 'Planning d’équipe', icon: <CalendarClock className="h-[1.15rem] w-[1.15rem]" /> },
    { id: 'releve', group: 'equipe', href: '/releve', label: 'Cahier de relève', icon: <Handshake className="h-[1.15rem] w-[1.15rem]" /> },
    { id: 'pointage', group: 'perso', href: '/pointage', label: 'Badgeuse', icon: <Clock3 className="h-[1.15rem] w-[1.15rem]" /> },
    ...(messagingEnabled
      ? [{ id: 'messagerie' as NavItemId, group: 'perso' as const, href: '/messagerie', label: 'Messagerie', icon: <Mail className="h-[1.15rem] w-[1.15rem]" />, badge: unreadMessages }]
      : []),
    ...(capabilities.canPilot
      ? [{ id: 'pilotage' as NavItemId, group: 'management' as const, href: '/pilotage', label: 'Pilotage', icon: <LayoutDashboard className="h-[1.15rem] w-[1.15rem]" /> }]
      : []),
    ...(capabilities.canManageAttendance
      ? [{ id: 'equipe-maintenant' as NavItemId, group: 'management' as const, href: '/equipe-maintenant', label: 'Suivi d’équipe', icon: <UsersRound className="h-[1.15rem] w-[1.15rem]" /> }]
      : []),
    ...(canValidate
      ? [{ id: 'validations' as NavItemId, group: 'management' as const, href: '/validations', label: 'Pré-validations', icon: <CheckSquare className="h-[1.15rem] w-[1.15rem]" />, badge: pendingApprovals }]
      : []),
    ...(capabilities.canManageTeams
      ? [{ id: 'mes-equipes' as NavItemId, group: 'management' as const, href: '/mes-equipes', label: 'Mes équipes', icon: <UsersRound className="h-[1.15rem] w-[1.15rem]" /> }]
      : []),
    ...(capabilities.canRecordTeam
      ? [{ id: 'absence-equipe' as NavItemId, group: 'management' as const, href: '/equipe/absences', label: 'Absence d’équipe', icon: <ClipboardPlus className="h-[1.15rem] w-[1.15rem]" /> }]
      : []),
    ...(capabilities.canAdmin
      ? [{ id: 'admin' as NavItemId, group: 'admin' as const, href: '/admin', label: 'Administration', icon: <Settings className="h-[1.15rem] w-[1.15rem]" /> }]
      : []),
    ...(capabilities.canAudit && !capabilities.canAdmin
      ? [{ id: 'audit' as NavItemId, group: 'admin' as const, href: '/admin/audit', label: 'Audit', icon: <ScrollText className="h-[1.15rem] w-[1.15rem]" /> }]
      : []),
  ] satisfies NavItem[]).filter((item) => featureRouteVisible(item.href, capabilities.features)), navOrder);
  const activeShortcuts = shortcuts.filter((shortcut) => featureRouteVisible(shortcut.url, capabilities.features));
  const historyLinks = featureHistoryLinks(capabilities.features, capabilities.canManageAttendance);
  const mobileNav = mobileNavigation({ webClock: capabilities.canWebClock === true, webClockTeamId: capabilities.webClockTeamId, visibleIds: items.map((item) => item.id) });
  const mobileOperationalItems = items.filter((item) => mobileNav.moreIds.includes(item.id));
  const presetGroups = shortcutPresetGroups({
    ...capabilities,
    canValidate,
    messagingEnabled,
  });
  const availablePresetGroups = presetGroups
    .map((group) => ({
      ...group,
      shortcuts: group.shortcuts.filter((preset) => (
        !shortcuts.some((shortcut) => shortcut.url === preset.url)
      )),
    }))
    .filter((group) => group.shortcuts.length > 0);
  const selectedPreset = presetGroups
    .flatMap((group) => group.shortcuts)
    .find((preset) => preset.url === shortcutPresetUrl);
  // Hors édition, les entrées masquées disparaissent ; en édition on montre
  // TOUT (barré + œil éteint) pour pouvoir les réafficher.
  const visibleItems = items.filter((item) => !navHidden.has(item.id));

  // Mode « Modifier » : les liens deviennent des lignes à flèches ↑/↓.
  // Chaque déplacement persiste immédiatement (cookie serveur nav:ordre,
  // CSV d'ids whitelistés — voir lib/nav-order.ts). Les ids inconnus d'une
  // préférence ancienne sont ignorés, les items absents gardent l'ordre
  // par défaut : une évolution du menu ne casse jamais une préférence.
  const toggleNavHidden = async (id: NavItemId) => {
    const previous = navHidden;
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setNavHidden(next);
    setNavSaving(true);
    try {
      const saved = await savePref('nav:masques', serializeHiddenNav(next));
      if (!saved.ok) {
        setNavHidden(previous);
        setNavFeedback(`Modification annulée : ${saved.error}`);
      } else {
        setNavFeedback('Menu enregistré.');
      }
    } catch {
      setNavHidden(previous);
      setNavFeedback('Modification annulée : enregistrement indisponible.');
    } finally {
      setNavSaving(false);
    }
  };

  const addShortcut = async (shortcut: CustomShortcut) => {
    const label = shortcut.label.trim().slice(0, 30);
    const url = shortcut.url.trim();
    if (
      !label
      || !isSafeInternalPath(url)
      || !featureRouteVisible(url, capabilities.features)
      || shortcuts.length >= 3
      || shortcuts.some((current) => current.url === url)
    ) return;
    const next = [...shortcuts, { label, url }];
    setShortcutSaving(true);
    try {
      const saved = await savePref('nav:liens', serializeCustomShortcuts(next));
      if (!saved.ok) {
        setShortcutFeedback(`Impossible d’ajouter ce raccourci : ${saved.error}`);
        return;
      }
      setShortcuts(next);
      setShortcutPresetUrl('');
      setShortcutLabel('');
      setShortcutUrl('');
      setShortcutFeedback(`${label} ajouté aux raccourcis.`);
    } catch {
      setShortcutFeedback('Impossible d’ajouter ce raccourci : enregistrement indisponible.');
    } finally {
      setShortcutSaving(false);
    }
  };

  const removeShortcut = async (index: number) => {
    const next = shortcuts.filter((_, position) => position !== index);
    const removed = shortcuts[index];
    if (!removed) return;
    setShortcutSaving(true);
    try {
      const saved = await savePref('nav:liens', serializeCustomShortcuts(next));
      if (!saved.ok) {
        setShortcutFeedback(`Impossible de supprimer ce raccourci : ${saved.error}`);
        return;
      }
      setShortcuts(next);
      setShortcutFeedback(`${removed.label} supprimé des raccourcis.`);
    } catch {
      setShortcutFeedback('Impossible de supprimer ce raccourci : enregistrement indisponible.');
    } finally {
      setShortcutSaving(false);
    }
  };

  const customShortcutIsDuplicate = shortcuts.some(
    (shortcut) => shortcut.url === shortcutUrl.trim(),
  );
  const customShortcutPathIsInvalid = shortcutUrl.trim() !== ''
    && !isSafeInternalPath(shortcutUrl.trim());
  const customShortcutIsValid = !!shortcutLabel.trim()
    && isSafeInternalPath(shortcutUrl.trim())
    && featureRouteVisible(shortcutUrl.trim(), capabilities.features)
    && !customShortcutIsDuplicate;
  const hasMobileMoreItems = messagingEnabled
    || capabilities.canPilot
    || canValidate
    || capabilities.canManageTeams
    || capabilities.canViewTeamProjection
    || capabilities.canRecordTeam
    || capabilities.canAdmin
    || capabilities.canAudit
    || activeShortcuts.length > 0
    || historyLinks.length > 0
    || mobileOperationalItems.length > 0;

  const moveNavItem = async (id: NavItemId, direction: -1 | 1) => {
    // Contrainte clé : on échange avec le voisin de MÊME famille —
    // impossible de faire migrer « Administration » dans « Perso ».
    const current = items.map((item) => item.id);
    const group = items.find((item) => item.id === id)?.group;
    if (!group) return;
    const sameGroupIds = items
      .filter((item) => item.group === group)
      .map((item) => item.id);
    const position = sameGroupIds.indexOf(id);
    const neighbourId = sameGroupIds[position + direction];
    if (position < 0 || !neighbourId) return;
    const next = [...current];
    const left = next.indexOf(id);
    const right = next.indexOf(neighbourId);
    [next[left], next[right]] = [next[right]!, next[left]!];
    const previous = navOrder;
    setNavOrder(next);
    setNavSaving(true);
    try {
      const saved = await savePref('nav:ordre', serializeNavOrder(next));
      if (!saved.ok) {
        setNavOrder(previous);
        setNavFeedback(`Déplacement annulé : ${saved.error}`);
      } else {
        setNavFeedback('Ordre du menu enregistré.');
      }
    } catch {
      setNavOrder(previous);
      setNavFeedback('Déplacement annulé : enregistrement indisponible.');
    } finally {
      setNavSaving(false);
    }
  };

  const isActive = (href: string) => {
    const target = new URL(href, 'https://tempo.local');
    if (target.pathname === '/admin') {
      return pathname.startsWith('/admin') && !pathname.startsWith('/admin/audit');
    }
    // La page détail d'une demande (/demandes/[id]) appartient au bloc « Mes congés ».
    const pathMatches = target.pathname === '/mes-conges'
      ? pathname.startsWith('/mes-conges') || pathname.startsWith('/demandes/')
      : pathname.startsWith(target.pathname);
    if (!pathMatches) return false;
    return [...target.searchParams].every(
      ([key, value]) => searchParams.get(key) === value,
    );
  };

  return (
    <div
      className="min-h-screen bg-bg flex"
      data-ambience={ambience?.id ?? 'none'}
      data-environment={environment}
    >
      <a href="#contenu" className="skip-link">Aller au contenu</a>
      <CommandPaletteTrigger capabilities={{ ...capabilities, canValidate }} />

      {/* Barre latérale desktop — repliable */}
      <aside
        className={cn(
          'hidden lg:flex flex-col shrink-0 border-r border-line bg-raised/72 backdrop-blur-xl sticky top-0 h-screen transition-[width] duration-200 shadow-[8px_0_30px_rgb(22_24_29/0.025)] print:hidden',
          sidebarCollapsed ? 'w-16 px-2 py-5' : 'w-60 px-3 py-5',
        )}
        aria-label="Navigation principale"
      >
        <div className={cn('flex items-center mb-6', sidebarCollapsed ? 'justify-center' : 'px-2 justify-between')}>
          {sidebarCollapsed ? (
            <Link href="/accueil" aria-label="Accueil Tempo" className="flex items-center justify-center">
              <TempoLogo className="h-8" />
            </Link>
          ) : (
            <Link href="/accueil" className="flex items-center gap-2">
              <TempoWordmark className="h-10" />
              {environment === 'dev' && (
                <span className="rounded-full bg-solar-soft px-2 py-0.5 text-[0.6rem] font-bold uppercase tracking-wider text-solar">
                  DEV
                </span>
              )}
            </Link>
          )}
        </div>
        {capabilities.canCreate && (
          <Link
            href="/poser"
            title={sidebarCollapsed ? 'Poser un congé' : undefined}
            aria-label="Poser un congé"
            className={cn(
              'press mb-5 mx-1 h-11 rounded-control inline-flex items-center justify-center gap-2 font-medium text-sm',
              'tempo-primary bg-primary text-primary-fg shadow-card',
              sidebarCollapsed && 'w-12 mx-auto',
            )}
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden />
            {!sidebarCollapsed && 'Poser un congé'}
          </Link>
        )}
        <nav
          className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-1"
          aria-label={navEditing ? 'Réorganisation de la navigation' : undefined}
        >
          {NAV_GROUPS.map((group) => {
          const groupItems = (navEditing ? items : visibleItems).filter((item) => item.group === group);
          if (groupItems.length === 0) return null;
          return (
          <div key={group} className="space-y-0.5">
          {!sidebarCollapsed && (
            <p className="px-3 pt-3 pb-1 text-[0.58rem] font-bold uppercase tracking-[0.14em] text-faint">
              {NAV_GROUP_LABELS[group]}
            </p>
          )}
          {groupItems.map((item, index) => navEditing ? (
            <div
              key={item.id}
              className={cn(
                'flex items-center gap-2 h-10 rounded-control text-sm font-medium px-2',
                'bg-sunken/60 border border-dashed border-line',
              )}
            >
              <span className="shrink-0 text-muted" aria-hidden>{item.icon}</span>
              <span className={cn('flex-1 min-w-0 truncate', navHidden.has(item.id) && 'opacity-40 line-through')}>
                {item.label}
              </span>
              <button
                type="button"
                onClick={() => void toggleNavHidden(item.id)}
                disabled={navSaving}
                aria-label={navHidden.has(item.id) ? `Afficher ${item.label}` : `Masquer ${item.label}`}
                title={navHidden.has(item.id) ? 'Réafficher dans le menu' : 'Masquer du menu'}
                className="press h-8 w-8 shrink-0 rounded-control text-muted hover:bg-raised hover:text-fg"
              >
                {navHidden.has(item.id)
                  ? <EyeOff className="h-4 w-4" aria-hidden />
                  : <Eye className="h-4 w-4" aria-hidden />}
              </button>
              <span className="flex shrink-0 gap-1">
                <button
                  type="button"
                  disabled={navSaving || index === 0}
                  onClick={() => void moveNavItem(item.id, -1)}
                  aria-label={`Monter ${item.label}`}
                  className="press h-8 w-8 rounded-control inline-flex items-center justify-center text-muted hover:bg-raised hover:text-fg disabled:opacity-30"
                >
                  <ArrowUp className="h-4 w-4" aria-hidden />
                </button>
                <button
                  type="button"
                  disabled={navSaving || index === groupItems.length - 1}
                  onClick={() => void moveNavItem(item.id, 1)}
                  aria-label={`Descendre ${item.label}`}
                  className="press h-8 w-8 rounded-control inline-flex items-center justify-center text-muted hover:bg-raised hover:text-fg disabled:opacity-30"
                >
                  <ArrowDown className="h-4 w-4" aria-hidden />
                </button>
              </span>
            </div>
          ) : (
            <Link
              key={item.id}
              href={item.href}
              title={sidebarCollapsed ? item.label : undefined}
              aria-label={item.label}
              aria-current={isActive(item.href) ? 'page' : undefined}
              className={cn(
                'flex items-center gap-3 h-10 rounded-control text-sm font-medium relative',
                sidebarCollapsed ? 'justify-center px-0' : 'px-3',
                isActive(item.href)
                  ? 'bg-primary-soft text-primary-ink shadow-[inset_3px_0_0_var(--primary)]'
                  : 'text-muted hover:bg-sunken hover:text-fg',
              )}
            >
              {item.icon}
              {!sidebarCollapsed && <span className="flex-1">{item.label}</span>}
              {item.badge ? (
                <span className={cn(
                  'min-w-5 h-5 px-1.5 rounded-full bg-coral text-coral-fg text-xs font-semibold inline-flex items-center justify-center',
                  sidebarCollapsed && 'absolute -top-0.5 -right-0.5 min-w-4 h-4 text-[0.6rem]',
                )}>
                  {item.badge}
                </span>
              ) : null}
            </Link>
          ))}
          </div>
          );
          })}

          {navEditing && !sidebarCollapsed && (
            <p className="px-3 pt-2 text-xs text-muted" aria-live="polite">
              {navSaving ? 'Enregistrement du menu…' : navFeedback}
            </p>
          )}

          {historyLinks.length > 0 && !navEditing && <details className="rounded-control border border-line p-2 text-sm">
            <summary className="cursor-pointer py-1 text-muted" title="Historiques conservés">{sidebarCollapsed ? <ScrollText className="h-5 w-5" aria-label="Historiques" /> : 'Historiques conservés'}</summary>
            <div className="mt-1 space-y-1">{historyLinks.map((item) => <Link key={item.url} href={item.url} className="block rounded-control p-2 text-xs hover:bg-sunken">{item.label}</Link>)}</div>
          </details>}
          {activeShortcuts.length > 0 && !navEditing && !sidebarCollapsed && (
            <p className="px-3 pt-3 pb-1 text-[0.58rem] font-bold uppercase tracking-[0.14em] text-faint">
              Mes raccourcis
            </p>
          )}
          {activeShortcuts.length > 0 && !navEditing && activeShortcuts.map((shortcut, index) => (
            <Link
              key={`shortcut-${index}`}
              href={shortcut.url}
              aria-label={shortcut.label}
              aria-current={isActive(shortcut.url) ? 'page' : undefined}
              title={sidebarCollapsed ? shortcut.label : undefined}
              className={cn(
                'flex items-center gap-3 h-10 rounded-control text-sm font-medium relative',
                sidebarCollapsed ? 'justify-center px-0' : 'px-3',
                isActive(shortcut.url)
                  ? 'bg-primary-soft text-primary-ink shadow-[inset_3px_0_0_var(--primary)]'
                  : 'text-muted hover:bg-sunken hover:text-fg',
              )}
            >
              <Link2 className="h-[1.15rem] w-[1.15rem]" aria-hidden />
              {!sidebarCollapsed && <span className="flex-1 truncate">{shortcut.label}</span>}
            </Link>
          ))}

          {navEditing && !sidebarCollapsed && (
            <div className="space-y-3 rounded-control border border-dashed border-line bg-sunken/40 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-muted">
                  <Link2 className="h-3.5 w-3.5" aria-hidden /> Mes raccourcis
                </p>
                <span className="rounded-full bg-raised px-2 py-0.5 text-[0.6rem] font-semibold text-faint">
                  {shortcuts.length}/3
                </span>
              </div>
              {shortcuts.map((shortcut, index) => (
                <div key={`edit-${index}`} className="flex items-center gap-2 rounded-control border border-line bg-raised px-2.5 py-1.5">
                  <Link2 className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
                  <span className="flex-1 min-w-0 truncate text-sm">{shortcut.label}</span>
                  <button
                    type="button"
                    onClick={() => void removeShortcut(index)}
                    disabled={shortcutSaving}
                    aria-label={`Supprimer le raccourci ${shortcut.label}`}
                    className="press h-7 w-7 rounded-control text-muted hover:bg-danger-soft hover:text-danger"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>
              ))}
              {shortcuts.length === 0 && (
                <p className="rounded-control bg-raised/70 px-3 py-2 text-xs leading-relaxed text-muted">
                  Aucun raccourci pour l’instant. Choisissez simplement une page ci-dessous.
                </p>
              )}
              {shortcuts.length < 3 && (
                <div className="space-y-2.5 border-t border-line pt-2.5">
                  <div className="space-y-1.5">
                    <label htmlFor="shortcut-preset" className="block text-xs font-medium text-fg">
                      Ajouter une page
                    </label>
                    <select
                      id="shortcut-preset"
                      value={shortcutPresetUrl}
                      onChange={(event) => setShortcutPresetUrl(event.target.value)}
                      className="h-9 w-full rounded-control border border-line bg-raised px-2 text-xs text-fg"
                    >
                      <option value="">Choisir une page…</option>
                      {availablePresetGroups.map((group) => (
                        <optgroup key={group.label} label={group.label}>
                          {group.shortcuts.map((preset) => (
                            <option key={preset.url} value={preset.url}>{preset.label}</option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </div>
                  <button
                    type="button"
                    onClick={() => selectedPreset && void addShortcut(selectedPreset)}
                    disabled={!selectedPreset || shortcutSaving}
                    className="press inline-flex h-9 w-full items-center justify-center gap-2 rounded-control bg-primary px-3 text-xs font-semibold text-primary-fg disabled:opacity-40"
                  >
                    <Plus className="h-4 w-4" aria-hidden />
                    Ajouter la page
                  </button>

                  <details className="group rounded-control border border-line bg-raised/60">
                    <summary className="flex cursor-pointer list-none items-center gap-2 px-2.5 py-2 text-xs font-medium text-muted hover:text-fg">
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 -rotate-90 transition-transform group-open:rotate-0" aria-hidden />
                      <span className="flex-1">Adresse personnalisée</span>
                      <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[0.55rem] uppercase tracking-wide text-faint">
                        Avancé
                      </span>
                    </summary>
                    <div className="space-y-2 border-t border-line p-2.5">
                      <div className="space-y-1">
                        <label htmlFor="shortcut-label" className="block text-[0.65rem] font-medium text-muted">
                          Nom affiché
                        </label>
                        <input
                          id="shortcut-label"
                          type="text"
                          value={shortcutLabel}
                          onChange={(event) => setShortcutLabel(event.target.value)}
                          placeholder="Ex. Absences à venir"
                          maxLength={30}
                          className="h-8 w-full rounded-control border border-line bg-raised px-2 text-xs"
                        />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor="shortcut-url" className="block text-[0.65rem] font-medium text-muted">
                          Adresse interne
                        </label>
                        <input
                          id="shortcut-url"
                          type="text"
                          value={shortcutUrl}
                          onChange={(event) => setShortcutUrl(event.target.value)}
                          placeholder="/pilotage?vue=absences"
                          aria-describedby="shortcut-url-help"
                          aria-invalid={customShortcutPathIsInvalid || customShortcutIsDuplicate}
                          maxLength={120}
                          className="h-8 w-full rounded-control border border-line bg-raised px-2 text-xs"
                        />
                        <p id="shortcut-url-help" className="text-[0.6rem] leading-relaxed text-faint">
                          Commence par / et reste dans Tempo.
                        </p>
                        {customShortcutIsDuplicate && (
                          <p className="text-[0.6rem] text-danger">Cette page est déjà dans vos raccourcis.</p>
                        )}
                        {customShortcutPathIsInvalid && (
                          <p className="text-[0.6rem] text-danger">Utilisez une adresse interne commençant par /.</p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void addShortcut({ label: shortcutLabel, url: shortcutUrl })}
                        disabled={!customShortcutIsValid || shortcutSaving}
                        className="press inline-flex h-8 w-full items-center justify-center gap-2 rounded-control border border-primary/40 bg-primary-soft px-3 text-xs font-semibold text-primary-ink disabled:opacity-40"
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden />
                        Ajouter ce lien
                      </button>
                    </div>
                  </details>
                </div>
              )}
              {shortcuts.length >= 3 && (
                <p className="rounded-control bg-raised/70 px-3 py-2 text-xs leading-relaxed text-muted">
                  Vos 3 emplacements sont utilisés. Supprimez un raccourci pour en ajouter un autre.
                </p>
              )}
              <p className="text-[0.65rem] leading-relaxed text-muted">
                Le choix guidé remplit le nom et l’adresse pour vous. Tout est enregistré immédiatement.
              </p>
              <p className="text-[0.65rem] leading-relaxed text-muted" aria-live="polite">
                {shortcutSaving ? 'Enregistrement…' : shortcutFeedback}
              </p>
            </div>
          )}
        </nav>
        <div className="border-t border-line pt-3 mt-3 space-y-0.5">
          <Link
            href="/profil"
            title={sidebarCollapsed ? 'Profil' : undefined}
            aria-label="Profil"
            className={cn(
              'flex items-center gap-3 h-10 rounded-control text-sm font-medium',
              sidebarCollapsed ? 'justify-center px-0' : 'px-3',
              pathname.startsWith('/profil') ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken hover:text-fg',
            )}
          >
            <CircleUser className="h-[1.15rem] w-[1.15rem]" aria-hidden />
            {!sidebarCollapsed && 'Profil'}
          </Link>
          <button
            type="button"
            onClick={() => setNavEditing((editing) => !editing)}
            title={sidebarCollapsed ? (navEditing ? 'Terminer la réorganisation' : 'Réorganiser le menu') : undefined}
            aria-pressed={navEditing}
            className={cn(
              'press w-full flex items-center gap-3 h-10 rounded-control text-sm font-medium',
              sidebarCollapsed ? 'justify-center px-0' : 'px-3',
              navEditing
                ? 'bg-primary-soft text-primary-ink'
                : 'text-muted hover:bg-sunken hover:text-fg',
            )}
          >
            <ArrowDown className={cn('h-[1.15rem] w-[1.15rem] transition-transform', navEditing && 'rotate-180')} aria-hidden />
            {!sidebarCollapsed && (
              <span className="flex-1 text-left">{navEditing ? 'Terminer' : 'Modifier'}</span>
            )}
          </button>
          <button
            type="button"
            onClick={toggleSidebar}
            title={sidebarCollapsed ? 'Déployer le menu' : 'Replier le menu'}
            aria-label={sidebarCollapsed ? 'Déployer le menu' : 'Replier le menu'}
            aria-expanded={!sidebarCollapsed}
            className={cn(
              'press w-full flex items-center gap-3 h-10 rounded-control text-sm font-medium text-muted hover:bg-sunken hover:text-fg',
              sidebarCollapsed ? 'justify-center px-0' : 'px-3',
            )}
          >
            <PanelLeft className="h-[1.15rem] w-[1.15rem]" aria-hidden />
            {!sidebarCollapsed && <span className="flex-1 text-left">Replier</span>}
          </button>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        {/* Barre supérieure — le liseré inférieur prend la teinte du moment
            d'ambiance du jour (férié, vacances scolaires, saison) : discret,
            sans texte, aucun espace pris. */}
        <header className="sticky top-0 z-40 h-14 border-b border-line bg-bg/78 backdrop-blur-xl flex items-center gap-2 px-4 shadow-[0_1px_0_rgb(255_255_255/0.25)] print:hidden">
          {ambience && (
            <div
              aria-hidden
              className="amb-hairline"
              data-ambience={ambience.id}
              style={{ background: ambience.palette.hairline }}
            />
          )}
          <div aria-hidden className="top-progress" />
          <Link href="/accueil" className="lg:hidden mr-1" aria-label="Accueil">
            <TempoLogo className="h-8 w-8" />
          </Link>
          {environment === 'dev' && (
            <span className="rounded-full bg-solar-soft px-2 py-0.5 text-[0.6rem] font-bold uppercase tracking-wider text-solar">
              DEV
            </span>
          )}
          <button
            type="button"
            onClick={(event) => window.dispatchEvent(new CustomEvent('tempo:command-palette', { detail: event.currentTarget }))}
            className="hidden sm:flex items-center gap-2 h-9 px-3 rounded-control border border-line bg-raised text-sm text-faint hover:border-line-strong min-w-48"
          >
            <Search className="h-3.5 w-3.5" aria-hidden />
            <span className="flex-1 text-left">Rechercher…</span>
            <kbd className="text-[0.65rem] border border-line rounded px-1 py-0.5">⌘K</kbd>
          </button>
          <button
            type="button"
            onClick={(event) => window.dispatchEvent(new CustomEvent('tempo:command-palette', { detail: event.currentTarget }))}
            className="sm:hidden press h-11 w-11 rounded-control inline-flex items-center justify-center text-muted hover:bg-sunken hover:text-fg"
            aria-label="Rechercher"
          >
            <Search className="h-[1.15rem] w-[1.15rem]" aria-hidden />
          </button>
          <div className="flex-1" />
          {capabilities.canAdmin && (
            <Link
              href="/admin"
              className="lg:hidden press h-11 w-11 rounded-control inline-flex items-center justify-center text-muted hover:bg-sunken hover:text-fg"
              aria-label="Administration"
              title="Administration"
            >
              <Settings className="h-[1.15rem] w-[1.15rem]" aria-hidden />
            </Link>
          )}
          {capabilities.canAudit && !capabilities.canAdmin && (
            <Link
              href="/admin/audit"
              className="lg:hidden press h-11 w-11 rounded-control inline-flex items-center justify-center text-muted hover:bg-sunken hover:text-fg"
              aria-label="Journal d’audit"
              title="Journal d’audit"
            >
              <ScrollText className="h-[1.15rem] w-[1.15rem]" aria-hidden />
            </Link>
          )}
          <Link
            href="/notifications"
            className="relative press h-11 w-11 rounded-control inline-flex items-center justify-center text-muted hover:bg-sunken hover:text-fg"
            aria-label={`Notifications${unreadNotifications ? ` — ${unreadNotifications} non lues` : ''}`}
          >
            <Bell className="h-[1.15rem] w-[1.15rem]" aria-hidden />
            {unreadNotifications > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-4.5 h-4.5 px-1 rounded-full bg-coral text-coral-fg text-[0.65rem] font-semibold inline-flex items-center justify-center">
                {unreadNotifications > 9 ? '9+' : unreadNotifications}
              </span>
            )}
          </Link>
          <ThemeToggle />
          <FullscreenToggle />
          <div className="relative" ref={menuRef} onKeyDown={onMenuKeyDown} onBlur={onMenuBlur}>
            <button
              type="button"
              ref={menuButtonRef}
              onClick={() => setMenuOpen((o) => !o)}
              className="press flex items-center gap-1.5 rounded-full pl-1 pr-2 h-10 hover:bg-sunken"
              aria-haspopup="true"
              aria-expanded={menuOpen}
              aria-label="Menu utilisateur"
            >
              <Avatar
                name={user.displayName}
                size="sm"
                emoji={user.avatarEmoji}
                color={user.avatarColor ?? undefined}
                imageUrl={user.avatarImageUrl}
                zoom={user.avatarZoom}
                offsetX={user.avatarOffsetX}
                offsetY={user.avatarOffsetY}
              />
              <span className="hidden max-w-28 truncate text-sm font-medium xl:block">
                {user.displayName}
              </span>
              <ChevronDown className="h-3.5 w-3.5 text-faint" aria-hidden />
            </button>
            {menuOpen && (
              <div className="tempo-card absolute right-0 mt-2 w-56 bg-raised/96 backdrop-blur-xl rounded-card border border-line shadow-pop py-1.5 fade-up">
                <div className="px-3.5 py-2 border-b border-line mb-1">
                  <p className="text-sm font-medium truncate">{user.displayName}</p>
                  <p className="text-xs text-muted truncate">{user.email}</p>
                </div>
                <Link
                  href="/profil"
                  className="flex items-center gap-2.5 px-3.5 py-2 text-sm text-fg hover:bg-sunken"
                >
                  <CircleUser className="h-4 w-4 text-muted" aria-hidden />
                  Profil et préférences
                </Link>
                <form action={onLogout}>
                  <button
                    type="submit"
                    className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm text-danger hover:bg-danger-soft"
                  >
                    <LogOut className="h-4 w-4" aria-hidden />
                    Se déconnecter
                  </button>
                </form>
              </div>
            )}
          </div>
        </header>

        {/* Flou de transition pendant les chargements longs */}
        <Suspense fallback={null}>
          <NavigationBlur sidebarCollapsed={sidebarCollapsed} />
        </Suspense>

        {/* Contenu */}
        <main
          id="contenu"
          className="flex-1 w-full max-w-[100rem] mx-auto px-4 py-6 pb-24 sm:px-6 sm:py-8 lg:px-10 lg:py-10 lg:pb-12 2xl:px-14"
        >
          {/* Au moins une hauteur d'écran : le pied des textes publics commence
              sous la ligne de flottaison et ne glisse pas quand la page remplace
              l'écran de chargement. */}
          <div className={legalLinks.length > 0 ? 'min-h-[100dvh]' : undefined}>{children}</div>
          {legalLinks.length > 0 && (
            <footer className="mt-12 border-t border-line pt-4">
              <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-faint" aria-label="Textes de l’organisation">
                {legalLinks.map((link) => (
                  <li key={link.kind}>
                    <Link href={link.href} className="inline-flex min-h-11 items-center hover:text-fg hover:underline">{link.label}</Link>
                  </li>
                ))}
              </ul>
            </footer>
          )}
        </main>
      </div>

      {mobileMoreOpen && (
        <div className="lg:hidden fixed inset-0 z-50 print:hidden">
          <button
            type="button"
            aria-label="Fermer le menu"
            className="absolute inset-0 bg-black/25 backdrop-blur-[2px]"
            onClick={() => {
              setMobileMoreOpen(false);
              mobileMoreButtonRef.current?.focus();
            }}
          />
          <section
            ref={mobileMorePanelRef}
            role="dialog"
            aria-modal="true"
            aria-label="Navigation complémentaire"
            className="tempo-card absolute inset-x-3 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] max-h-[70vh] overflow-y-auto rounded-panel border border-line bg-raised/96 backdrop-blur-xl shadow-pop p-2 fade-up"
          >
            <div className="flex items-center justify-between px-2 py-1.5">
              <p className="text-sm font-semibold">Plus</p>
              <button
                type="button"
                ref={mobileMoreCloseRef}
                onClick={() => {
                  setMobileMoreOpen(false);
                  mobileMoreButtonRef.current?.focus();
                }}
                className="press h-8 w-8 rounded-full inline-flex items-center justify-center text-muted hover:bg-sunken"
                aria-label="Fermer"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1">
              {mobileOperationalItems.map((item) => <Link key={item.id} href={item.href} className="press flex items-center gap-2.5 rounded-control px-3 py-3 hover:bg-sunken"><span className="text-primary-ink" aria-hidden>{item.icon}</span><span className="text-sm font-medium">{item.label}</span></Link>)}
              {messagingEnabled && (
                <Link href="/messagerie" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <Mail className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium flex-1">Messages</span>
                  {unreadMessages > 0 && <span className="min-w-5 h-5 px-1 rounded-full bg-coral text-coral-fg text-xs inline-flex items-center justify-center">{unreadMessages > 9 ? '9+' : unreadMessages}</span>}
                </Link>
              )}
              {capabilities.canPilot && (
                <Link href="/pilotage" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <LayoutDashboard className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium flex-1">Pilotage</span>
                  {pendingApprovals > 0 && <span className="min-w-5 h-5 px-1 rounded-full bg-coral text-coral-fg text-xs inline-flex items-center justify-center">{pendingApprovals > 9 ? '9+' : pendingApprovals}</span>}
                </Link>
              )}
              {capabilities.canManageTeams && (
                <Link href="/mes-equipes" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <UsersRound className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium">Mes équipes</span>
                </Link>
              )}
              {capabilities.canViewTeamProjection && (
                <Link href="/projection-equipe" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <CalendarRange className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium">Projection équipe</span>
                </Link>
              )}
              {canValidate && (
                <Link href="/validations" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <CheckSquare className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium flex-1">Pré-validations</span>
                  {pendingApprovals > 0 && <span className="min-w-5 h-5 px-1 rounded-full bg-coral text-coral-fg text-xs inline-flex items-center justify-center">{pendingApprovals > 9 ? '9+' : pendingApprovals}</span>}
                </Link>
              )}
              {capabilities.canRecordTeam && (
                <Link href="/equipe/absences" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <ClipboardPlus className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium">Absence d’équipe</span>
                </Link>
              )}
              <Link href="/profil" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                <CircleUser className="h-5 w-5 text-primary-ink" aria-hidden />
                <span className="text-sm font-medium">Profil</span>
              </Link>
              {capabilities.canAdmin && (
                <Link href="/admin" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <Settings className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium">Administration</span>
                </Link>
              )}
              {capabilities.canAudit && !capabilities.canAdmin && (
                <Link href="/admin/audit" className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken">
                  <ScrollText className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="text-sm font-medium">Journal d’audit</span>
                </Link>
              )}
              {activeShortcuts.map((shortcut, index) => (
                <Link
                  key={`mobile-shortcut-${index}`}
                  href={shortcut.url}
                  aria-current={isActive(shortcut.url) ? 'page' : undefined}
                  className="press rounded-control px-3 py-3 flex items-center gap-2.5 hover:bg-sunken"
                >
                  <Link2 className="h-5 w-5 text-primary-ink" aria-hidden />
                  <span className="min-w-0 truncate text-sm font-medium">{shortcut.label}</span>
                </Link>
              ))}
            </div>
            {historyLinks.length > 0 && <details className="mt-2 rounded-control border-t border-line px-3 py-2 text-sm"><summary className="cursor-pointer py-2 font-medium">Historiques conservés</summary><div className="grid gap-1">{historyLinks.map((item) => <Link key={item.url} href={item.url} className="rounded-control px-2 py-3 hover:bg-sunken">{item.label}</Link>)}</div></details>}
          </section>
        </div>
      )}

      {/* Barre inférieure mobile */}
      <nav
        aria-label="Navigation mobile"
        className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-raised/88 backdrop-blur-xl border-t border-line shadow-[0_-8px_30px_rgb(22_24_29/0.08)] pb-[env(safe-area-inset-bottom)] print:hidden"
      >
        <div className="grid grid-cols-5 h-16 items-center px-1">
          <MobileItem href="/accueil" label="Accueil" active={isActive('/accueil')} icon={<House className="h-5 w-5" />} />
          <MobileItem href="/mes-conges" label={featureRouteVisible('/mes-conges', capabilities.features) ? 'Congés' : 'Historique'} active={isActive('/mes-conges')} icon={<CalendarRange className="h-5 w-5" />} />
          <div className="flex justify-center">
            {capabilities.canCreate ? (
              <Link
                href="/poser"
                aria-label="Poser un congé"
                className="press tempo-primary -mt-6 h-14 w-14 rounded-full bg-primary text-primary-fg shadow-pop inline-flex items-center justify-center"
              >
                <Plus className="h-6 w-6" aria-hidden />
              </Link>
            ) : (
              <Link
                href="/profil"
                aria-label="Ouvrir le profil"
                className="press -mt-6 h-14 w-14 rounded-full border border-line bg-raised text-muted shadow-pop inline-flex items-center justify-center"
              >
                <CircleUser className="h-6 w-6" aria-hidden />
              </Link>
            )}
          </div>
          {mobileNav.fourthSlot === 'pointage' ? (
            <MobileItem href={mobileNav.clockHref} label="Badgeuse" active={isActive('/pointage')} icon={<Clock3 className="h-5 w-5" />} />
          ) : (
            <MobileItem href="/calendrier" label="Calendrier" active={isActive('/calendrier')} icon={<CalendarDays className="h-5 w-5" />} />
          )}
          {hasMobileMoreItems ? (
            <button
              type="button"
              ref={mobileMoreButtonRef}
              onClick={() => setMobileMoreOpen(true)}
              aria-expanded={mobileMoreOpen}
              className={cn(
                'relative flex flex-col items-center justify-center gap-0.5 h-full text-[0.65rem] font-medium',
                pathname.startsWith('/messagerie') || pathname.startsWith('/validations')
                  || pathname.startsWith('/equipe/absences') || pathname.startsWith('/profil')
                  || pathname.startsWith('/pilotage') || pathname.startsWith('/mes-equipes')
                  || (mobileNav.fourthSlot === 'pointage' && pathname.startsWith('/calendrier'))
                  ? 'text-primary-ink'
                  : 'text-muted',
              )}
            >
              <Menu className="h-5 w-5" aria-hidden />
              Plus
              {pendingApprovals + unreadMessages > 0 && (
                <span className="absolute top-1.5 right-[calc(50%-1.4rem)] min-w-4 h-4 px-1 rounded-full bg-coral text-coral-fg text-[0.6rem] font-semibold inline-flex items-center justify-center">
                  {pendingApprovals + unreadMessages > 9 ? '9+' : pendingApprovals + unreadMessages}
                </span>
              )}
            </button>
          ) : messagingEnabled ? (
            <MobileItem
              href="/messagerie"
              label="Messages"
              active={isActive('/messagerie')}
              icon={<Mail className="h-5 w-5" />}
              badge={unreadMessages}
            />
          ) : (
            <MobileItem
              href="/profil"
              label="Profil"
              active={isActive('/profil')}
              icon={<CircleUser className="h-5 w-5" />}
            />
          )}
        </div>
      </nav>
    </div>
  );
}

function MobileItem({
  href, label, icon, active, badge,
}: {
  href: string; label: string; icon: React.ReactNode; active: boolean; badge?: number;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'relative flex flex-col items-center justify-center gap-0.5 h-full text-[0.65rem] font-medium',
        active ? 'text-primary-ink' : 'text-muted',
      )}
    >
      {icon}
      {label}
      {badge ? (
        <span className="absolute top-1.5 right-[calc(50%-1.4rem)] min-w-4 h-4 px-1 rounded-full bg-coral text-coral-fg text-[0.6rem] font-semibold inline-flex items-center justify-center">
          {badge > 9 ? '9+' : badge}
        </span>
      ) : null}
    </Link>
  );
}
