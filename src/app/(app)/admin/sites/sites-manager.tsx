'use client';

// Gestion des sites et agences : création, édition (adresse, coordonnées,
// calendrier férié), désactivation et suppression si aucun compte rattaché.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Building2, Plus, Trash2, X } from 'lucide-react';
import { Alert, Button, Card, Pill, cn } from '@/components/ui';
import { Modal } from '@/components/modal';
import type { SiteRow } from '@/server/services/sites';
import { deleteSiteAction, upsertSiteAction } from './actions';

const inputClass = 'w-full h-10 px-3 rounded-control border border-line bg-raised text-fg text-sm';

interface Draft {
  name: string;
  address: string;
  postalCode: string;
  city: string;
  latitude: string;
  longitude: string;
  holidayCalendarId: string;
  active: boolean;
}

const EMPTY_DRAFT: Draft = {
  name: '', address: '', postalCode: '', city: '', latitude: '', longitude: '',
  holidayCalendarId: '', active: true,
};

function draftOf(site: SiteRow): Draft {
  return {
    name: site.name,
    address: site.address ?? '',
    postalCode: site.postalCode ?? '',
    city: site.city ?? '',
    latitude: site.latitude != null ? String(site.latitude) : '',
    longitude: site.longitude != null ? String(site.longitude) : '',
    holidayCalendarId: site.holidayCalendarId ?? '',
    active: site.active,
  };
}

function toInput(draft: Draft) {
  const latitude = draft.latitude.trim() === '' ? null : Number(draft.latitude);
  const longitude = draft.longitude.trim() === '' ? null : Number(draft.longitude);
  if (latitude != null && !Number.isFinite(latitude)) {
    return { error: 'Latitude invalide.', input: undefined } as const;
  }
  if (longitude != null && !Number.isFinite(longitude)) {
    return { error: 'Longitude invalide.', input: undefined } as const;
  }
  return {
    error: undefined,
    input: {
      name: draft.name,
      address: draft.address,
      postalCode: draft.postalCode,
      city: draft.city,
      latitude,
      longitude,
      holidayCalendarId: draft.holidayCalendarId || null,
      active: draft.active,
    },
  } as const;
}

export function SitesManager({
  sites,
  calendars,
}: {
  sites: SiteRow[];
  calendars: Array<{ id: string; label: string }>;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [siteToDelete, setSiteToDelete] = useState<SiteRow | null>(null);
  const [pending, start] = useTransition();

  const begin = (target: string | 'new', initial: Draft) => {
    setEditing(target);
    setDraft(initial);
    setError(null);
    setNotice(null);
  };

  const save = () => {
    const parsed = toInput(draft);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    start(async () => {
      const result = await upsertSiteAction(editing === 'new' ? null : editing, parsed.input!);
      if (result.ok) {
        setEditing(null);
        setError(null);
        router.refresh();
      } else {
        setError(result.error ?? 'Enregistrement impossible.');
      }
    });
  };

  const remove = (site: SiteRow) => {
    start(async () => {
      setError(null);
      setNotice(null);
      try {
        const result = await deleteSiteAction(site.id);
        if (result.ok) {
          setSiteToDelete(null);
          if (editing === site.id) setEditing(null);
          setNotice(`Le site « ${site.name} » a été supprimé.`);
          router.refresh();
        } else {
          setError(result.error ?? 'Suppression impossible.');
        }
      } catch {
        setError('Suppression impossible. Réessayez.');
      }
    });
  };

  return (
    <div className="space-y-4">
      {error && <Alert level="danger">{error}</Alert>}
      {notice && <Alert level="success">{notice}</Alert>}

      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => begin('new', EMPTY_DRAFT)} disabled={pending}>
          <Plus className="h-4 w-4" aria-hidden /> Nouveau site
        </Button>
        <p className="text-xs text-muted">
          Les adresses alimentent la carte partagée (/agences) ; les coordonnées
          sont facultatives (site alors hors carte).
        </p>
      </div>

      {editing && (
        <Card className="space-y-4 p-5 fade-up">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">
              {editing === 'new' ? 'Créer un site' : 'Modifier le site'}
            </h2>
            <button
              type="button"
              onClick={() => setEditing(null)}
              aria-label="Fermer"
              className="h-8 w-8 inline-flex items-center justify-center rounded-control text-muted hover:bg-sunken"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
          <form
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Nom</span>
              <input
                required
                maxLength={80}
                value={draft.name}
                onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
                className={inputClass}
                placeholder="Agence de Lyon"
              />
            </label>
            <label className="space-y-1.5 sm:col-span-2">
              <span className="block text-sm font-medium">Adresse</span>
              <input
                maxLength={200}
                value={draft.address}
                onChange={(event) => setDraft((current) => ({ ...current, address: event.target.value }))}
                className={inputClass}
                placeholder="12 rue de la République"
              />
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Code postal</span>
              <input
                maxLength={10}
                value={draft.postalCode}
                onChange={(event) => setDraft((current) => ({ ...current, postalCode: event.target.value }))}
                className={inputClass}
                placeholder="69002"
              />
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Ville</span>
              <input
                maxLength={80}
                value={draft.city}
                onChange={(event) => setDraft((current) => ({ ...current, city: event.target.value }))}
                className={inputClass}
                placeholder="Lyon"
              />
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Calendrier férié</span>
              <select
                value={draft.holidayCalendarId}
                onChange={(event) => setDraft((current) => ({ ...current, holidayCalendarId: event.target.value }))}
                className={inputClass}
              >
                <option value="">— Aucun —</option>
                {calendars.map((calendar) => (
                  <option key={calendar.id} value={calendar.id}>{calendar.label}</option>
                ))}
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Latitude</span>
              <input
                inputMode="decimal"
                value={draft.latitude}
                onChange={(event) => setDraft((current) => ({ ...current, latitude: event.target.value }))}
                className={inputClass}
                placeholder="45.7640 (facultatif)"
              />
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Longitude</span>
              <input
                inputMode="decimal"
                value={draft.longitude}
                onChange={(event) => setDraft((current) => ({ ...current, longitude: event.target.value }))}
                className={inputClass}
                placeholder="4.8357 (facultatif)"
              />
            </label>
            <label className="flex items-center gap-2.5 self-end rounded-control border border-line bg-sunken/40 px-3 text-sm font-medium h-10">
              <input
                type="checkbox"
                checked={draft.active}
                onChange={(event) => setDraft((current) => ({ ...current, active: event.target.checked }))}
                className="h-4 w-4 accent-[var(--primary)]"
              />
              Site actif
            </label>
            <div className="sm:col-span-2 lg:col-span-3 flex flex-wrap items-center gap-2.5">
              <Button type="submit" loading={pending}>
                {editing === 'new' ? 'Créer le site' : 'Enregistrer'}
              </Button>
              <a
                href={`https://nominatim.openstreetmap.com/ui/search.html?q=${encodeURIComponent(`${draft.address} ${draft.postalCode} ${draft.city}`)}`}
                target="_blank"
                rel="noreferrer noopener"
                className="text-xs font-medium text-primary-ink hover:underline"
              >
                Trouver les coordonnées sur OpenStreetMap
              </a>
            </div>
          </form>
        </Card>
      )}

      <Card padded={false}>
        {sites.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-muted">
            Aucun site pour l’instant — créez le premier pour alimenter la carte.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {sites.map((site) => (
              <li key={site.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Building2 className="h-5 w-5 shrink-0 text-faint" aria-hidden />
                <span className="flex-1 min-w-48">
                  <span className="block text-sm font-medium leading-snug">
                    {site.name}
                    {!site.active && <span className="ml-2 text-xs text-muted">(désactivé)</span>}
                  </span>
                  <span className="block text-xs text-muted">
                    {site.address
                      ? `${site.address}${site.postalCode ? `, ${site.postalCode}` : ''}${site.city ? ` — ${site.city}` : ''}`
                      : 'Adresse non renseignée'}
                    {` · ${site.userCount} compte${site.userCount > 1 ? 's' : ''}`}
                    {site.latitude == null && ' · hors carte'}
                  </span>
                </span>
                <Pill tone={site.active ? 'success' : 'neutral'}>
                  {site.active ? 'Actif' : 'Inactif'}
                </Pill>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={pending}
                    onClick={() => begin(site.id, draftOf(site))}
                  >
                    Modifier
                  </Button>
                  <button
                    type="button"
                    disabled={pending || site.userCount > 0}
                    title={site.userCount > 0
                      ? 'Des comptes sont rattachés à ce site — désactivez-le plutôt.'
                      : 'Supprimer définitivement'}
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setSiteToDelete(site);
                    }}
                    aria-label={`Supprimer ${site.name}`}
                    className={cn(
                      'press h-9 w-9 inline-flex items-center justify-center rounded-control text-muted',
                      'hover:bg-danger-soft hover:text-danger disabled:opacity-30 disabled:pointer-events-none',
                    )}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal
        open={siteToDelete !== null}
        onClose={() => {
          if (!pending) setSiteToDelete(null);
        }}
        label="Confirmer la suppression du site"
      >
        <div className="space-y-5">
          <div>
            <h2 className="text-lg font-semibold">Supprimer ce site ?</h2>
            <p className="mt-1 text-sm text-muted">
              Le site « {siteToDelete?.name} » disparaîtra de l’administration et de la carte des agences.
              Cette action est définitive.
            </p>
          </div>
          {error && <Alert level="danger">{error}</Alert>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setSiteToDelete(null)}
              disabled={pending}
            >
              Annuler
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => {
                if (siteToDelete) remove(siteToDelete);
              }}
              loading={pending}
            >
              <Trash2 className="h-4 w-4" aria-hidden /> Supprimer définitivement
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
