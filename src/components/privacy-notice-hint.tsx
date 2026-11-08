'use client';

// Constat R3 : à l'ouverture de la badgeuse, un lien discret vers
// l'information sur les données personnelles, tant que la personne ne l'a pas
// consultée (ou masquée) sur cet appareil. Mémoire propre à l'appareil : une
// commodité d'affichage, pas une preuve d'information. Une nouvelle version du
// texte fait réapparaître le lien.
//
// Relecture croisée de la vague 3 : la mémoire est un cookie fonctionnel que
// le serveur lit aussi (src/lib/privacy-notice.ts). La note est ainsi rendue
// dès le HTML ; insérée après l'hydratation, elle faisait sauter la badgeuse
// d'une centaine de pixels au moment de pointer.

import Link from 'next/link';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { privacyNoticeCookie, privacyNoticeCookieName, readCookieValue } from '@/lib/privacy-notice';

const CHANGE_EVENT = 'tempo:privacy-notice-seen';
// Cookies refusés : la note masquée le reste au moins jusqu'au rechargement.
const dismissedHere = new Set<string>();
const seenKey = (href: string, version: string) => `${href}\n${version}`;

function isSeen(href: string, version: string): boolean {
  if (dismissedHere.has(seenKey(href, version))) return true;
  try {
    return readCookieValue(document.cookie, privacyNoticeCookieName(href)) === version;
  } catch {
    return false;
  }
}

function markSeen(href: string, version: string) {
  dismissedHere.add(seenKey(href, version));
  try {
    document.cookie = privacyNoticeCookie(href, version, window.location.protocol === 'https:');
  } catch {
    // Cookies indisponibles : le lien réapparaîtra au prochain chargement.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}

// Contrôles atteignables au clavier.
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Relecture croisée de la vague 3 (WCAG 2.4.3) : la note disparaît avec le
 * bouton qui avait le focus. Avant cela, le focus passe au premier contrôle
 * visible qui la suit (le choix d'équipe de la badgeuse), sinon au titre de la
 * page, pour ne pas repartir du haut du document.
 */
function keepFocusPast(note: HTMLElement | null) {
  if (!note || !note.contains(document.activeElement)) return;
  const scope = note.closest('main') ?? document.body;
  const next = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).find((element) =>
    !note.contains(element)
    && (note.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    && element.getClientRects().length > 0);
  if (next) {
    next.focus();
    return;
  }
  const heading = scope.querySelector<HTMLElement>('h1');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus();
  }
}

/**
 * `initiallySeen` : état lu par le serveur dans le même cookie. `returnTo` :
 * chemin interne proposé au retour par la page publique (Tempo installé n'a
 * pas de bouton Précédent).
 */
export function PrivacyNoticeHint({ href, version, initiallySeen, returnTo }: { href: string; version: string; initiallySeen: boolean; returnTo?: string }) {
  const noteRef = useRef<HTMLParagraphElement>(null);
  const seen = useSyncExternalStore(subscribe, () => isSeen(href, version), () => initiallySeen);
  if (seen) return null;
  const dismiss = () => {
    keepFocusPast(noteRef.current);
    markSeen(href, version);
  };
  const readHref = returnTo ? `${href}${href.includes('?') ? '&' : '?'}retour=${encodeURIComponent(returnTo)}` : href;
  return (
    <p ref={noteRef} role="note" className="flex items-start gap-2 rounded-control border border-line bg-raised px-3 py-2 text-sm text-muted">
      <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
      <span className="min-w-0 flex-1">
        Votre organisation a publié une information sur vos données personnelles :{' '}
        <Link href={readHref} className="font-medium text-primary-ink underline underline-offset-2" onClick={() => markSeen(href, version)}>
          la consulter
        </Link>
        .
      </span>
      <button type="button" className="-m-2.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control text-faint hover:bg-sunken hover:text-fg" onClick={dismiss} aria-label="Masquer ce lien">
        <X className="h-4 w-4" aria-hidden />
      </button>
    </p>
  );
}

/** Posé sur la page publique : la lecture du texte vaut « vu » sur cet appareil. */
export function PrivacyNoticeSeen({ href, version }: { href: string; version: string }) {
  useEffect(() => { markSeen(href, version); }, [href, version]);
  return null;
}
