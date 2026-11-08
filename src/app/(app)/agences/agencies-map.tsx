import { ExternalLink, MapPin } from 'lucide-react';
import { Alert } from '@/components/ui';

export interface MapSite {
  id: string;
  name: string;
  address: string | null;
  postalCode: string | null;
  city: string | null;
  latitude: number;
  longitude: number;
  userCount: number;
}

export interface PositionedMapSite extends MapSite {
  left: number;
  top: number;
}

const MIN_LATITUDE = -85.051129;
const MAX_LATITUDE = 85.051129;
const MAP_INSET = 8;

function isValidPosition(site: MapSite): boolean {
  return Number.isFinite(site.latitude)
    && Number.isFinite(site.longitude)
    && site.latitude >= MIN_LATITUDE
    && site.latitude <= MAX_LATITUDE
    && site.longitude >= -180
    && site.longitude <= 180;
}

function mercatorPosition(site: MapSite): { x: number; y: number } {
  const latitude = site.latitude * Math.PI / 180;
  const x = (site.longitude + 180) / 360;
  const y = 0.5 - Math.log((1 + Math.sin(latitude)) / (1 - Math.sin(latitude))) / (4 * Math.PI);
  return { x, y };
}

/**
 * Positionne les sites sur un plan Mercator local. Le cadrage est calculé sur
 * les seuls points reçus pour garder des agences proches lisibles, sans CDN ni
 * bibliothèque de cartographie côté navigateur.
 */
export function layoutMapSites(sites: MapSite[]): {
  positioned: PositionedMapSite[];
  invalid: MapSite[];
} {
  const valid = sites.filter(isValidPosition);
  const invalid = sites.filter((site) => !isValidPosition(site));
  const projected = valid.map((site) => ({ site, ...mercatorPosition(site) }));
  if (projected.length === 0) return { positioned: [], invalid };

  const xs = projected.map((point) => point.x);
  const ys = projected.map((point) => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const usable = 100 - MAP_INSET * 2;

  return {
    invalid,
    positioned: projected.map(({ site, x, y }) => ({
      ...site,
      left: spanX === 0 ? 50 : MAP_INSET + ((x - minX) / spanX) * usable,
      top: spanY === 0 ? 50 : MAP_INSET + ((y - minY) / spanY) * usable,
    })),
  };
}

function osmUrl(site: MapSite): string {
  return `https://www.openstreetmap.org/?mlat=${site.latitude}&mlon=${site.longitude}`
    + `#map=15/${site.latitude}/${site.longitude}`;
}

export function AgenciesMap({ sites }: { sites: MapSite[] }) {
  const { positioned, invalid } = layoutMapSites(sites);
  if (sites.length === 0) return null;

  return (
    <section className="space-y-3" aria-labelledby="agencies-map-title">
      <div className="flex flex-wrap items-start justify-between gap-2 px-1">
        <div>
          <h2 id="agencies-map-title" className="text-sm font-semibold">Repères géographiques</h2>
          <p className="mt-0.5 text-xs text-muted">
            Vue locale sans traceur externe. Sélectionnez un repère pour ouvrir le plan détaillé.
          </p>
        </div>
        <span className="rounded-full border border-line bg-sunken px-2.5 py-1 text-xs text-muted">
          {positioned.length} agence{positioned.length > 1 ? 's' : ''} sur le plan
        </span>
      </div>

      {positioned.length > 0 ? (
        <div
          className="relative h-72 w-full overflow-hidden rounded-card border border-line bg-sunken sm:h-80"
          role="group"
          aria-label={`Plan géographique de ${positioned.length} agence${positioned.length > 1 ? 's' : ''}`}
        >
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="absolute inset-0 h-full w-full text-line"
            aria-hidden
          >
            <defs>
              <pattern id="tempo-map-grid" width="12.5" height="12.5" patternUnits="userSpaceOnUse">
                <path d="M 12.5 0 L 0 0 0 12.5" fill="none" stroke="currentColor" strokeWidth="0.35" />
              </pattern>
              <radialGradient id="tempo-map-glow" cx="50%" cy="45%" r="65%">
                <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.11" />
                <stop offset="100%" stopColor="var(--primary)" stopOpacity="0" />
              </radialGradient>
            </defs>
            <rect width="100" height="100" fill="url(#tempo-map-grid)" />
            <rect width="100" height="100" fill="url(#tempo-map-glow)" />
            <path d="M 4 50 H 96 M 50 4 V 96" fill="none" stroke="currentColor" strokeWidth="0.5" strokeDasharray="2 2" />
          </svg>
          <span className="absolute left-2 top-2 text-[10px] font-medium uppercase tracking-wider text-faint" aria-hidden>Nord</span>
          <span className="absolute bottom-2 right-2 text-[10px] font-medium uppercase tracking-wider text-faint" aria-hidden>Sud · Est</span>

          {positioned.map((site, index) => (
            <a
              key={site.id}
              href={osmUrl(site)}
              target="_blank"
              rel="noreferrer noopener"
              style={{ left: `${site.left}%`, top: `${site.top}%` }}
              className="group absolute z-10 -translate-x-1/2 -translate-y-1/2 rounded-full outline-none focus-visible:ring-4 focus-visible:ring-primary/30"
              aria-label={`Ouvrir ${site.name} dans OpenStreetMap`}
              title={`${site.name}${site.city ? ` — ${site.city}` : ''}`}
            >
              <span className="flex h-9 w-9 items-center justify-center rounded-full border-2 border-raised bg-primary text-xs font-bold text-primary-fg shadow-pop transition-transform group-hover:scale-110 group-focus-visible:scale-110">
                {index + 1}
              </span>
            </a>
          ))}
        </div>
      ) : (
        <Alert level="warning" title="Coordonnées non exploitables">
          Vérifiez les latitudes et longitudes des sites dans l’administration.
        </Alert>
      )}

      {positioned.length > 0 && (
        <ol className="grid gap-2 sm:grid-cols-2">
          {positioned.map((site, index) => (
            <li key={site.id}>
              <a
                href={osmUrl(site)}
                target="_blank"
                rel="noreferrer noopener"
                className="press flex items-center gap-2 rounded-control border border-line bg-raised px-3 py-2 text-sm hover:border-primary/35"
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary-ink">
                  {index + 1}
                </span>
                <MapPin className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{site.name}</span>
                  <span className="block truncate text-xs text-muted">
                    {[site.postalCode, site.city].filter(Boolean).join(' ') || 'Adresse détaillée'}
                  </span>
                </span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
              </a>
            </li>
          ))}
        </ol>
      )}

      {invalid.length > 0 && positioned.length > 0 && (
        <Alert level="warning">
          {invalid.length} site{invalid.length > 1 ? 's ont' : ' a'} des coordonnées invalides et
          {invalid.length > 1 ? ' ne figurent' : ' ne figure'} pas sur le plan.
        </Alert>
      )}
    </section>
  );
}
