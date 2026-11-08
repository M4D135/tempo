import React from 'react';
import Link from 'next/link';
import { ArrowLeft, Info, CircleCheck, TriangleAlert, CircleAlert } from 'lucide-react';

// 1. cn
export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

// 2. Button
export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ variant = 'primary', size = 'md', loading, className, children, disabled, ...props }, ref) => {
    const baseStyles = 'tempo-button max-w-full rounded-control font-semibold inline-flex items-center justify-center gap-2 border leading-5 disabled:opacity-50 disabled:pointer-events-none [&_svg]:shrink-0';
    const sizeStyles = {
      sm: 'h-9 px-3 text-sm',
      md: 'h-10 px-4 text-sm',
      lg: 'h-11 px-6 text-base',
    };
    const variantStyles = {
      primary: 'tempo-primary border-transparent bg-primary text-primary-fg',
      secondary: 'tempo-button-secondary bg-raised border-line-strong text-fg',
      ghost: 'border-transparent hover:bg-sunken text-muted hover:text-fg',
      danger: 'border-transparent bg-danger text-danger-fg hover:bg-danger-strong',
    };

    return (
      <button
        ref={ref}
        className={cn(baseStyles, sizeStyles[size], variantStyles[variant], className)}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        {...props}
      >
        {loading && (
          <svg aria-hidden className="animate-spin h-4 w-4 text-current" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
        )}
        {children}
      </button>
    );
  }
);
Button.displayName = 'Button';

// 3. Card
export interface CardProps extends React.HTMLAttributes<HTMLElement> {
  padded?: boolean;
}

export const Card = ({ className, children, padded = true, ...props }: CardProps) => {
  return (
    <section
      {...props}
      className={cn(
        'tempo-card bg-raised rounded-card shadow-card border border-line',
        padded ? 'tempo-card-padded' : '',
        className
      )}
    >
      {children}
    </section>
  );
};

// 4. PageHeader
export interface PageHeaderProps {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  /** Lien de retour affiché au-dessus du titre (ex. : « ← Administration »). */
  backHref?: string;
  backLabel?: string;
}

export const PageHeader = ({ title, subtitle, actions, backHref, backLabel }: PageHeaderProps) => {
  return (
    <header className="tempo-page-header flex flex-col gap-5 mb-8 sm:mb-9 md:flex-row md:items-end md:justify-between">
      <div className="min-w-0">
        {backHref && (
          <Link
            href={backHref}
            className="inline-flex items-center gap-1.5 rounded-control -ml-0.5 mb-3 text-sm font-medium text-muted hover:text-primary-ink"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden />
            {backLabel ?? 'Retour'}
          </Link>
        )}
        <h1 className="tempo-page-title text-[1.75rem] sm:text-[2rem] font-semibold leading-tight tracking-[-0.035em] text-fg">{title}</h1>
        {subtitle && <div className="text-muted text-sm mt-2 max-w-3xl leading-relaxed">{subtitle}</div>}
      </div>
      {actions && <div className="flex w-full flex-wrap items-center gap-2 md:w-auto md:shrink-0">{actions}</div>}
    </header>
  );
};

// 5. StatusBadge
export type Status = 'DRAFT' | 'PENDING' | 'CHANGES_REQUESTED' | 'APPROVED' | 'REJECTED' | 'CANCELLATION_PENDING' | 'CANCELLED' | 'SHORTEN_PENDING';

export const StatusBadge = ({
  status,
  context = 'default',
}: {
  status: Status;
  context?: 'default' | 'leave';
}) => {
  const styles = {
    DRAFT: { bg: 'bg-sunken', text: 'text-muted', label: 'Brouillon' },
    PENDING: {
      bg: 'bg-warning-soft',
      text: 'text-warning',
      label: context === 'leave' ? 'En pré-validation' : 'En attente',
    },
    CHANGES_REQUESTED: { bg: 'bg-info-soft', text: 'text-info', label: 'Modifications demandées' },
    APPROVED: {
      bg: 'bg-success-soft',
      text: 'text-success',
      label: context === 'leave' ? 'Pré-validée' : 'Approuvée',
    },
    REJECTED: {
      bg: 'bg-danger-soft',
      text: 'text-danger',
      label: context === 'leave' ? 'Non pré-validée' : 'Refusée',
    },
    CANCELLATION_PENDING: { bg: 'bg-warning-soft', text: 'text-warning', label: 'Annulation demandée' },
    CANCELLED: { bg: 'bg-sunken', text: 'text-muted', label: 'Annulée' },
    SHORTEN_PENDING: { bg: 'bg-info-soft', text: 'text-info', label: 'Raccourcissement demandé' },
  };

  const { bg, text, label } = styles[status];

  return (
    <span className={cn('tempo-pill inline-flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium leading-snug', bg, text)}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden />
      {label}
    </span>
  );
};

// 6. Avatar
export interface AvatarProps {
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  color?: string;
  /** Emoji de la bibliothèque intégrée (prioritaire sur les initiales). */
  emoji?: string | null;
  /** Image importée (prioritaire sur tout le reste). */
  imageUrl?: string | null;
  /** Cadrage commun aux images et emojis. 1 = taille naturelle. */
  zoom?: number;
  /** Décalage horizontal/vertical en pourcentage du contenu. */
  offsetX?: number;
  offsetY?: number;
}

export const Avatar = ({
  name,
  size = 'md',
  color,
  emoji,
  imageUrl,
  zoom = 1,
  offsetX = 0,
  offsetY = 0,
  className,
}: AvatarProps) => {
  const initials = name
    .split(' ')
    .map((word) => word[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();

  const sizeClasses = {
    xs: 'h-6 w-6 text-[0.6rem]',
    sm: 'h-8 w-8 text-xs',
    md: 'h-10 w-10 text-sm',
    lg: 'h-12 w-12 text-base',
    xl: 'h-28 w-28 text-2xl',
  };
  // Emoji lisible sans être rogné : la couleur personnelle reste visible
  // comme un anneau dans les calendriers.
  const emojiSizes = {
    xs: 'text-[1.2rem]',
    sm: 'text-[1.65rem]',
    md: 'text-[2.1rem]',
    lg: 'text-[2.55rem]',
    xl: 'text-[5.8rem]',
  };
  const safeZoom = Math.min(2.5, Math.max(0.7, Number.isFinite(zoom) ? zoom : 1));
  const safeOffsetX = Math.min(100, Math.max(-100, Number.isFinite(offsetX) ? offsetX : 0));
  const safeOffsetY = Math.min(100, Math.max(-100, Number.isFinite(offsetY) ? offsetY : 0));
  const framingStyle = {
    transform: `translate3d(${safeOffsetX}%, ${safeOffsetY}%, 0) scale(${safeZoom})`,
    transformOrigin: 'center',
  };

  if (imageUrl) {
    return (
      <span
        title={name}
        className={cn(
          'avatar-shell relative inline-flex shrink-0 overflow-hidden rounded-full bg-sunken select-none ring-1 ring-line shadow-[0_1px_3px_rgb(22_24_29/0.12)]',
          sizeClasses[size],
          className,
        )}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- avatars servis par notre propre route */}
        <img
          src={imageUrl}
          alt={name}
          draggable={false}
          className="h-full w-full object-cover"
          style={framingStyle}
        />
      </span>
    );
  }

  if (emoji) {
    return (
      <span
        className={cn(
          'avatar-shell avatar-emoji-shell rounded-full inline-flex items-center justify-center select-none shrink-0 overflow-hidden ring-1 ring-line shadow-[0_1px_3px_rgb(22_24_29/0.1)]',
          sizeClasses[size],
          emojiSizes[size],
          className,
        )}
        style={{ backgroundColor: color ? `color-mix(in srgb, ${color} 30%, var(--bg-sunken))` : 'var(--bg-sunken)' }}
        title={name}
        aria-label={name}
      >
        <span
          aria-hidden
          className="avatar-emoji-glyph inline-flex h-full w-full items-center justify-center leading-none"
          style={framingStyle}
        >
          {emoji}
        </span>
      </span>
    );
  }

  // Teinte stable dérivée du nom — indépendante du thème clair/sombre via color-mix.
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  const hue = color ? undefined : [8, 32, 48, 152, 176, 200, 244, 276][hash % 8];
  const style = color
    ? {
        backgroundColor: `color-mix(in srgb, ${color} 22%, var(--bg-raised))`,
        color: `color-mix(in srgb, ${color} 80%, var(--fg))`,
      }
    : {
        backgroundColor: `color-mix(in srgb, hsl(${hue} 70% 55%) 22%, var(--bg-raised))`,
        color: `color-mix(in srgb, hsl(${hue} 70% 45%) 80%, var(--fg))`,
      };

  return (
    <span
      className={cn(
        'rounded-full inline-flex items-center justify-center text-center font-semibold select-none shrink-0 ring-1 ring-line shadow-[0_1px_3px_rgb(22_24_29/0.08)]',
        sizeClasses[size],
        className,
      )}
      style={style}
      title={name}
      aria-label={name}
    >
      {initials}
    </span>
  );
};

// 7. AvatarGroup
export interface AvatarGroupProps {
  names: string[];
  max?: number;
}

export const AvatarGroup = ({ names, max = 4 }: AvatarGroupProps) => {
  const displayed = names.slice(0, max);
  const remaining = names.length - max;

  return (
    <span className="inline-flex -space-x-2" role="group" aria-label={names.join(', ')}>
      {displayed.map((name, i) => (
        <span key={i} className="ring-2 ring-raised rounded-full inline-flex">
          <Avatar name={name} size="sm" />
        </span>
      ))}
      {remaining > 0 && (
        <span className="ring-2 ring-raised rounded-full inline-flex items-center justify-center bg-sunken text-xs font-medium text-muted h-8 w-8 shrink-0">
          +{remaining}
        </span>
      )}
    </span>
  );
};

// 8. EmptyState
export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
}

export const EmptyState = ({ icon, title, description, action }: EmptyStateProps) => {
  return (
    <div className="flex flex-col items-center justify-center text-center py-10 sm:py-12 px-4">
      <div className="h-12 w-12 rounded-2xl bg-primary-soft text-primary-ink flex items-center justify-center mb-4" aria-hidden>
        {icon || (
          <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4" />
          </svg>
        )}
      </div>
      <h3 className="text-base font-semibold tracking-tight text-fg">{title}</h3>
      {description && <p className="text-muted text-sm mt-2 max-w-md leading-relaxed">{description}</p>}
      {action && <div className="mt-5 max-w-full">{action}</div>}
    </div>
  );
};

// 9. Skeleton
export interface SkeletonProps {
  className?: string;
}

export const Skeleton = ({ className }: SkeletonProps) => {
  return <div className={cn('animate-pulse bg-gradient-to-r from-sunken via-raised to-sunken bg-[length:200%_100%] rounded-control', className)} />;
};

// 10. Alert
export interface AlertProps {
  level: 'info' | 'success' | 'warning' | 'danger';
  title?: string;
  children: React.ReactNode;
}

export const Alert = ({ level, title, children }: AlertProps) => {
  const styles = {
    info: { bg: 'bg-info-soft', border: 'border-info/20', icon: Info, iconColor: 'text-info', role: 'status' },
    success: { bg: 'bg-success-soft', border: 'border-success/20', icon: CircleCheck, iconColor: 'text-success', role: 'status' },
    warning: { bg: 'bg-warning-soft', border: 'border-warning/20', icon: TriangleAlert, iconColor: 'text-warning', role: 'alert' },
    danger: { bg: 'bg-danger-soft', border: 'border-danger/20', icon: CircleAlert, iconColor: 'text-danger', role: 'alert' },
  };

  const { bg, border, icon: Icon, iconColor, role } = styles[level];

  return (
    <div
      role={role}
      className={cn('rounded-control border p-4 flex items-start gap-3 text-fg', bg, border)}
    >
      <div className={cn('mt-0.5 shrink-0', iconColor)} aria-hidden>
        <Icon className="h-5 w-5" />
      </div>
      <div className="min-w-0 break-words">
        {title && <h4 className="text-sm font-semibold leading-relaxed text-fg">{title}</h4>}
        <div className={cn('text-sm leading-relaxed text-fg', title && 'mt-1')}>{children}</div>
      </div>
    </div>
  );
};

// 11. Stat
export interface StatProps {
  /** Icône d'ancrage visuel — ancre le chiffre dans son domaine. */
  icon?: React.ReactNode;
  label: string;
  value: string;
  hint?: string;
  tone?: 'default' | 'success' | 'warning' | 'danger';
}

export const Stat = ({ label, value, hint, tone = 'default', icon }: StatProps) => {
  const renderIcon = () => {
    if (!icon) return null;
    return (
      <span className="absolute right-0 top-0 inline-flex h-8 w-8 items-center justify-center rounded-control bg-sunken text-muted" aria-hidden>
        {icon}
      </span>
    );
  };
  const toneStyles = {
    default: 'text-fg',
    success: 'text-success',
    warning: 'text-warning',
    danger: 'text-danger',
  };

  return (
    <div className="relative min-w-0 flex flex-col">
      {renderIcon()}
      <span className={cn('text-xs font-medium text-muted leading-relaxed', !!icon && 'pr-11')}>{label}</span>
      <div className={cn('flex flex-wrap items-baseline gap-x-2 gap-y-1 mt-2', !!icon && 'pr-10')}>
        <span className={cn('text-[1.75rem] sm:text-[2rem] font-semibold tracking-tight leading-tight break-words tabular', toneStyles[tone])}>{value}</span>
        {hint && <span className="text-xs text-muted leading-relaxed">{hint}</span>}
      </div>
    </div>
  );
};


// Pastille générique pour états et modes
export const Pill = ({ tone = 'neutral', children }: { tone?: 'neutral' | 'success' | 'warning' | 'danger' | 'info'; children: React.ReactNode }) => {
  const tones = {
    neutral: 'bg-sunken text-muted',
    success: 'bg-success-soft text-success',
    warning: 'bg-warning-soft text-warning',
    danger: 'bg-danger-soft text-danger',
    info: 'bg-info-soft text-info',
  };
  return (
    <span className={cn('tempo-pill inline-flex max-w-full items-center rounded-full px-2.5 py-1 text-xs font-medium leading-snug', tones[tone])}>
      {children}
    </span>
  );
};

// 12. Divider
export const Divider = ({ className }: { className?: string }) => {
  return <hr className={cn('border-t border-line my-4', className)} />;
};

// 13. Modal — ré-export du composant accessible (portal + focus trap).
// Conservé ici pour ne pas casser les imports existants.
export { Modal } from '@/components/modal';

// 14. Segmented — contrôle segmenté à la Apple (onglets dans un rail plein).
export interface SegmentedProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string; count?: number }>;
  size?: 'sm' | 'md';
  className?: string;
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  size = 'md',
  className,
}: SegmentedProps<T>) {
  return (
    <div
      role="tablist"
      aria-label="Onglets"
      className={cn(
        'inline-flex max-w-full flex-wrap gap-1 p-1 rounded-control bg-sunken border border-line',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              'tempo-button rounded-[calc(var(--radius-control)-4px)] font-medium',
              size === 'sm' ? 'h-7 px-3 text-xs' : 'h-9 px-4 text-sm',
              active
                ? 'bg-raised text-primary-ink shadow-sm'
                : 'text-muted hover:text-fg',
            )}
          >
            {opt.label}
            {opt.count !== undefined && opt.count > 0 && (
              <span
                className={cn(
                  'ml-1.5 tabular text-[0.7em] font-semibold rounded-full px-1.5',
                  active ? 'bg-primary-soft text-primary-ink' : 'bg-raised text-muted',
                )}
              >
                {opt.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
