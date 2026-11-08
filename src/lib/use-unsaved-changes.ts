'use client';

import { useCallback, useEffect, useRef } from 'react';

const prompt = 'Des modifications ne sont pas enregistrées. Quitter et les abandonner ?';
// Plusieurs formulaires peuvent cohabiter : une navigation donne un seul choix.
const forms = new Map<symbol, { current: boolean }>();
let navigationAcceptedUntil = 0;
const isDirty = () => [...forms.values()].some((form) => form.current);
function confirmNavigation() {
  if (!isDirty() || Date.now() < navigationAcceptedUntil) return true;
  if (!window.confirm(prompt)) return false;
  // Autorise les événements successifs du même geste (click / navigate /
  // beforeunload), sans désarmer un formulaire si la navigation échoue.
  navigationAcceptedUntil = Date.now() + 500;
  return true;
}
function sameDocumentTarget(href: string) {
  const target = new URL(href, location.href);
  return target.origin === location.origin && target.pathname === location.pathname && target.search === location.search;
}
function beforeUnload(event: BeforeUnloadEvent) {
  if (!isDirty() || Date.now() < navigationAcceptedUntil) return;
  event.preventDefault();
  event.returnValue = '';
}
function linkNavigation(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!(link instanceof HTMLAnchorElement) || link.download || (link.target && link.target !== '_self') || sameDocumentTarget(link.href)) return;
  if (!confirmNavigation()) { event.preventDefault(); event.stopImmediatePropagation(); }
}
function formNavigation(event: SubmitEvent) {
  const form = event.target;
  // Les server actions conservent leur propre état. Ici : sélecteurs d’équipe
  // et filtres qui remplacent la page par une navigation GET.
  if (!(form instanceof HTMLFormElement) || form.hasAttribute('data-unsaved-mutation') || form.method.toLowerCase() !== 'get' || (form.target && form.target !== '_self')) return;
  if (!confirmNavigation()) { event.preventDefault(); event.stopImmediatePropagation(); }
}
interface NavigationEvent extends Event { destination: { url: string }; sameDocument?: boolean; }
function browserNavigation(event: Event) {
  const navigation = event as NavigationEvent;
  if (!event.cancelable || sameDocumentTarget(navigation.destination.url)) return;
  if (!confirmNavigation()) event.preventDefault();
}
function navigationTarget(): EventTarget | undefined {
  // Navigation API couvre aussi Précédent/Suivant et les navigations
  // programmatiques dans les navigateurs qui la proposent.
  return (window as Window & { navigation?: EventTarget }).navigation;
}

/** Annuler garde exactement la saisie ; aucune donnée personnelle en stockage navigateur. */
export function useUnsavedChanges(dirty: boolean) {
  const current = useRef(dirty);
  const id = useRef(Symbol('unsaved-form'));
  useEffect(() => { current.current = dirty; }, [dirty]);
  useEffect(() => {
    const key = id.current;
    forms.set(key, current);
    if (forms.size === 1) {
      window.addEventListener('beforeunload', beforeUnload);
      document.addEventListener('click', linkNavigation, true);
      document.addEventListener('submit', formNavigation, true);
      navigationTarget()?.addEventListener('navigate', browserNavigation);
    }
    return () => {
      forms.delete(key);
      if (forms.size) return;
      navigationAcceptedUntil = 0;
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', linkNavigation, true);
      document.removeEventListener('submit', formNavigation, true);
      navigationTarget()?.removeEventListener('navigate', browserNavigation);
    };
  }, []);
  const confirmDiscardChanges = useCallback(() => confirmNavigation(), []);
  return { confirmDiscardChanges };
}
