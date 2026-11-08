// Logo Tempo : carré arrondi, deux feuilles de calendrier décalées,
// pastille solaire. Original, fonctionne en clair, sombre et monochrome.

/** Couleurs du logo, reprises par les icônes d'application (lot 18). */
export const TEMPO_LOGO_COLORS = { from: '#5457D6', to: '#7A5CE0', solar: '#F5A623' } as const;

/** `size` fixe la taille en pixels quand aucune classe ne peut s'appliquer
 * (rendu d'image des icônes d'application). */
export function TempoLogo({ className = 'h-9 w-9', size }: { className?: string; size?: number }) {
  return (
    <svg
      viewBox="0 0 48 48"
      width={size}
      height={size}
      className={className}
      role="img"
      aria-label="Tempo"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id="tempo-bg" x1="0" y1="0" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop stopColor={TEMPO_LOGO_COLORS.from} />
          <stop offset="1" stopColor={TEMPO_LOGO_COLORS.to} />
        </linearGradient>
      </defs>
      {/* Carré arrondi */}
      <rect x="2" y="2" width="44" height="44" rx="13" fill="url(#tempo-bg)" />
      {/* Feuille de calendrier arrière, décalée */}
      <rect x="12" y="13" width="20" height="22" rx="5" fill="#ffffff" opacity="0.35" />
      {/* Feuille de calendrier avant */}
      <rect x="16" y="16" width="20" height="22" rx="5" fill="#ffffff" />
      {/* Reliure */}
      <rect x="21" y="13.5" width="2.6" height="6" rx="1.3" fill={TEMPO_LOGO_COLORS.from} />
      <rect x="28.4" y="13.5" width="2.6" height="6" rx="1.3" fill={TEMPO_LOGO_COLORS.from} />
      {/* Jour coché */}
      <path
        d="M21.5 28.5l3.2 3.2 6-6.4"
        stroke={TEMPO_LOGO_COLORS.from}
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Pastille solaire — la pause */}
      <circle cx="37" cy="11" r="6" fill={TEMPO_LOGO_COLORS.solar} stroke="#fff" strokeWidth="2" />
    </svg>
  );
}

export function TempoWordmark({ className = 'h-9' }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <TempoLogo className="h-full w-auto" />
      <span className="leading-none">
        <span className="block text-lg font-bold tracking-tight">Tempo</span>
        <span className="block text-[0.6rem] font-semibold uppercase tracking-[0.18em] text-faint">
          Congés · Présences
        </span>
      </span>
    </span>
  );
}
