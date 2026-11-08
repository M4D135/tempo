// Célébration d'anniversaire : carte décorée pour la personne concernée et
// alerte bienveillante pour les collègues du périmètre. Emoji et couleur
// d'accent sont paramétrables par organisation (Administration → Modules &
// célébrations). Aucune donnée d'âge n'est jamais affichée — seulement le
// prénom choisi par la personne.

import type { CelebrationSettings } from '@/server/services/celebrations';

const CONFETTI_COLORS = ['#f59e0b', '#ef4444', '#22c55e', '#3b82f6', '#a855f7', '#ec4899'];

/** Carte du jour J, affichée uniquement à la personne concernée. */
export function SelfBirthdayCard({
  firstName,
  settings,
}: {
  firstName: string;
  settings: Pick<CelebrationSettings, 'birthdayEmoji' | 'birthdayColor'>;
}) {
  const accent = settings.birthdayColor ?? undefined;
  return (
    <section
      aria-label="Joyeux anniversaire"
      className="birthday-hero rounded-card p-5 shadow-card sm:p-6"
      style={accent ? { borderColor: accent } : undefined}
      data-birthday-card=""
    >
      {CONFETTI_COLORS.map((color, index) => (
        <span
          key={index}
          aria-hidden
          className="birthday-hero__confetti"
          style={{
            left: `${6 + index * 15}%`,
            backgroundColor: color,
            transform: `rotate(${index * 36}deg)`,
            animationDelay: `${index * 0.5}s`,
          }}
        />
      ))}
      <div className="relative flex items-center gap-4">
        <span
          className="inline-flex h-14 w-14 shrink-0 items-center justify-center rounded-card border border-solar/30 bg-solar-soft text-3xl"
          style={accent ? {
            backgroundColor: `color-mix(in srgb, ${accent} 18%, transparent)`,
            borderColor: `color-mix(in srgb, ${accent} 40%, transparent)`,
          } : undefined}
          aria-hidden
        >
          {settings.birthdayEmoji}
        </span>
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">
            Joyeux anniversaire, {firstName}&nbsp;!
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Toute l’équipe vous souhaite une très belle journée — et pourquoi pas
            quelques jours de congé pour en profiter&nbsp;?
          </p>
        </div>
        <span className="ml-auto hidden shrink-0 text-3xl sm:block" aria-hidden>
          {settings.birthdayEmoji}
        </span>
      </div>
    </section>
  );
}

/** Alerte discrète pour les collègues : anniversaires du jour dans le périmètre. */
export function TeamBirthdaysAlert({
  names,
  settings,
}: {
  names: string[];
  settings: Pick<CelebrationSettings, 'birthdayEmoji' | 'birthdayColor'>;
}) {
  if (names.length === 0) return null;
  const accent = settings.birthdayColor ?? undefined;
  return (
    <section
      aria-label="Anniversaires du jour"
      className="flex flex-wrap items-center gap-3 rounded-control border border-solar/25 bg-solar-soft/40 px-4 py-3"
      style={accent
        ? {
            backgroundColor: `color-mix(in srgb, ${accent} 10%, transparent)`,
            borderColor: `color-mix(in srgb, ${accent} 30%, transparent)`,
          }
        : undefined}
      data-birthday-alert=""
    >
      <span className="text-xl" aria-hidden>{settings.birthdayEmoji}</span>
      <p className="min-w-0 flex-1 text-sm">
        <span className="font-medium">
          {names.length === 1
            ? `Aujourd’hui, c’est l’anniversaire de ${names[0]}`
            : `Aujourd’hui, c’est l’anniversaire de ${names.slice(0, -1).join(', ')} et de ${names[names.length - 1]}`}
        </span>
        <span className="text-muted"> — pensez à leur souhaiter&nbsp;!</span>
      </p>
    </section>
  );
}
