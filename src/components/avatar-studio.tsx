'use client';

// Studio avatar réutilisable : bibliothèque Unicode complète et cadrage.

import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Check, ImageUp, Move, RotateCcw, Search, Trash2, X, ZoomIn } from 'lucide-react';
import { Alert, Avatar, Button, cn } from '@/components/ui';
import {
  AVATAR_COLORS,
  AVATAR_EMOJI_GROUPS,
  AVATAR_LIBRARY,
  normalizeEmojiSearch,
  UNICODE_AVATAR_EMOJIS,
} from '@/lib/avatar-library';

export type AvatarFraming = {
  zoom: number;
  offsetX: number;
  offsetY: number;
};

export type AvatarStudioResult =
  | { ok: true; emoji?: string | null; color?: string }
  | { ok: false; error?: string };

export type AvatarStudioProps = {
  name: string;
  currentEmoji: string | null;
  currentColor: string | null;
  hasImage: boolean;
  imageUrl: string | null;
  currentZoom?: number;
  currentOffsetX?: number;
  currentOffsetY?: number;
  setEmojiAction: (
    emoji: string,
    color: string,
    framing: AvatarFraming,
  ) => Promise<AvatarStudioResult>;
  uploadImageAction: (formData: FormData) => Promise<AvatarStudioResult>;
  clearAvatarAction: () => Promise<AvatarStudioResult>;
  saveFramingAction: (
    framing: AvatarFraming & { color: string },
  ) => Promise<AvatarStudioResult>;
  clearLabel?: string;
};

type PreviewKind = 'image' | 'emoji' | 'initials';

const PAGE_SIZE = 360;
const clampZoom = (value: number) => Math.min(2.5, Math.max(0.7, value));
const clampOffset = (value: number) => Math.min(100, Math.max(-100, Math.round(value)));

export function AvatarStudio({
  name,
  currentEmoji,
  currentColor,
  hasImage,
  imageUrl,
  currentZoom = 1,
  currentOffsetX = 0,
  currentOffsetY = 0,
  setEmojiAction,
  uploadImageAction,
  clearAvatarAction,
  saveFramingAction,
  clearLabel = 'Revenir aux initiales',
}: AvatarStudioProps) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    offsetX: number;
    offsetY: number;
    width: number;
  } | null>(null);
  const [color, setColor] = useState(currentColor ?? AVATAR_COLORS[0]);
  const [draftEmoji, setDraftEmoji] = useState(currentEmoji);
  const [previewKind, setPreviewKind] = useState<PreviewKind>(
    hasImage ? 'image' : currentEmoji ? 'emoji' : 'initials',
  );
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);
  const [customEmoji, setCustomEmoji] = useState('');
  const [search, setSearch] = useState('');
  const [activeGroup, setActiveGroup] = useState<string>('shortcuts');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [zoom, setZoom] = useState(clampZoom(currentZoom));
  const [offsetX, setOffsetX] = useState(clampOffset(currentOffsetX));
  const [offsetY, setOffsetY] = useState(clampOffset(currentOffsetY));
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  useEffect(
    () => () => {
      if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    },
    [pendingPreviewUrl],
  );

  const framing: AvatarFraming = { zoom, offsetX, offsetY };
  const framingChanged =
    zoom !== clampZoom(currentZoom) ||
    offsetX !== clampOffset(currentOffsetX) ||
    offsetY !== clampOffset(currentOffsetY);
  const appearanceChanged =
    framingChanged
    || color.toUpperCase() !== (currentColor ?? AVATAR_COLORS[0]).toUpperCase();

  const normalizedSearch = normalizeEmojiSearch(search);
  const emojiResults = useMemo(() => {
    const terms = normalizedSearch.split(/\s+/).filter(Boolean);
    return UNICODE_AVATAR_EMOJIS.filter((option) => {
      if (!normalizedSearch && option.group !== activeGroup) return false;
      return terms.every((term) => option.searchText.includes(term));
    });
  }, [activeGroup, normalizedSearch]);
  const visibleEmojiResults = emojiResults.slice(0, visibleCount);

  const done = (res: AvatarStudioResult) => {
    if (res.ok) {
      setError(null);
      router.refresh();
    } else {
      setError(res.error ?? 'Une erreur est survenue.');
    }
  };

  const saveFraming = async (): Promise<AvatarStudioResult> =>
    saveFramingAction({ ...framing, color });

  const chooseEmoji = (emoji: string) => {
    setDraftEmoji(emoji);
    setPreviewKind('emoji');
    setPendingFile(null);
    if (pendingPreviewUrl) {
      URL.revokeObjectURL(pendingPreviewUrl);
      setPendingPreviewUrl(null);
    }
  };

  const saveEmoji = () => {
    if (!draftEmoji) return;
    start(async () => {
      done(await setEmojiAction(draftEmoji, color, framing));
    });
  };

  const selectImage = (file: File) => {
    if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    setPendingFile(file);
    setPendingPreviewUrl(URL.createObjectURL(file));
    setPreviewKind('image');
    setError(null);
  };

  const saveImage = () => {
    if (!pendingFile) return;
    const formData = new FormData();
    formData.set('avatar', pendingFile);
    formData.set('zoom', String(zoom));
    formData.set('offsetX', String(offsetX));
    formData.set('offsetY', String(offsetY));
    formData.set('color', color);
    start(async () => {
      const avatarResult = await uploadImageAction(formData);
      if (avatarResult.ok) setPendingFile(null);
      done(avatarResult);
    });
  };

  const clearAvatar = () => {
    start(async () => {
      const result = await clearAvatarAction();
      if (result.ok) {
        setDraftEmoji(result.emoji ?? null);
        setPreviewKind(result.emoji ? 'emoji' : 'initials');
        if (result.color) setColor(result.color);
        setPendingFile(null);
        setZoom(1);
        setOffsetX(0);
        setOffsetY(0);
      }
      done(result);
    });
  };

  const resetFraming = () => {
    setZoom(1);
    setOffsetX(0);
    setOffsetY(0);
  };

  const saveExistingFraming = () => start(async () => done(await saveFraming()));

  const previewImageUrl = previewKind === 'image' ? pendingPreviewUrl ?? imageUrl : null;
  const previewEmoji = previewKind === 'emoji' ? draftEmoji : null;

  return (
    <div className="space-y-5">
      {error && <Alert level="danger">{error}</Alert>}

      <section className="rounded-card border border-line bg-sunken/40 p-4 sm:p-5">
        <div className="grid gap-5 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-center">
          <div className="flex flex-col items-center gap-2">
            <div
              className="relative touch-none cursor-grab rounded-full p-2 active:cursor-grabbing"
              role="group"
              aria-label="Aperçu de l’avatar. Faites glisser pour le repositionner."
              onPointerDown={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                dragRef.current = {
                  pointerId: event.pointerId,
                  clientX: event.clientX,
                  clientY: event.clientY,
                  offsetX,
                  offsetY,
                  width: rect.width,
                };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const drag = dragRef.current;
                if (!drag || drag.pointerId !== event.pointerId) return;
                const ratio = 100 / Math.max(drag.width, 1);
                setOffsetX(clampOffset(drag.offsetX + (event.clientX - drag.clientX) * ratio));
                setOffsetY(clampOffset(drag.offsetY + (event.clientY - drag.clientY) * ratio));
              }}
              onPointerUp={(event) => {
                dragRef.current = null;
                event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onPointerCancel={() => {
                dragRef.current = null;
              }}
            >
              <div
                className="absolute inset-0 rounded-full opacity-25 blur-xl"
                style={{ backgroundColor: color }}
                aria-hidden
              />
              <Avatar
                name={name}
                size="xl"
                emoji={previewEmoji}
                color={color}
                imageUrl={previewImageUrl}
                zoom={zoom}
                offsetX={offsetX}
                offsetY={offsetY}
              />
            </div>
            <p className="inline-flex items-center gap-1 text-xs text-faint">
              <Move className="h-3.5 w-3.5" aria-hidden />
              Glissez pour cadrer
            </p>
          </div>

          <div className="space-y-4">
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-3 text-sm">
                <label htmlFor="avatar-zoom" className="inline-flex items-center gap-1.5 font-medium text-fg">
                  <ZoomIn className="h-4 w-4 text-muted" aria-hidden />
                  Zoom
                </label>
                <span className="tabular-nums text-xs text-faint">{Math.round(zoom * 100)} %</span>
              </div>
              <input
                id="avatar-zoom"
                type="range"
                min="0.7"
                max="2.5"
                step="0.05"
                value={zoom}
                onChange={(event) => setZoom(clampZoom(Number(event.target.value)))}
                className="w-full accent-primary"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="text-xs font-medium text-muted">
                Horizontal
                <input
                  type="range"
                  min="-100"
                  max="100"
                  step="1"
                  value={offsetX}
                  onChange={(event) => setOffsetX(clampOffset(Number(event.target.value)))}
                  className="mt-1 block w-full accent-primary"
                />
              </label>
              <label className="text-xs font-medium text-muted">
                Vertical
                <input
                  type="range"
                  min="-100"
                  max="100"
                  step="1"
                  value={offsetY}
                  onChange={(event) => setOffsetY(clampOffset(Number(event.target.value)))}
                  className="mt-1 block w-full accent-primary"
                />
              </label>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" type="button" onClick={resetFraming}>
                <RotateCcw className="h-4 w-4" aria-hidden />
                Recentrer
              </Button>
              {appearanceChanged
                && !pendingFile
                && (
                  (previewKind === 'image' && hasImage)
                  || (previewKind === 'emoji' && !!currentEmoji && draftEmoji === currentEmoji)
                ) && (
                <Button size="sm" type="button" onClick={saveExistingFraming} loading={pending}>
                  <Check className="h-4 w-4" aria-hidden />
                  Enregistrer le cadrage
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Couleur de fond">
        <span className="mr-1 text-xs font-semibold uppercase tracking-wide text-muted">Couleur</span>
        {AVATAR_COLORS.map((candidate) => (
          <button
            key={candidate}
            type="button"
            role="radio"
            aria-checked={color === candidate}
            aria-label={`Couleur ${candidate}`}
            onClick={() => setColor(candidate)}
            className={cn(
              'press h-8 w-8 rounded-full border-2',
              color === candidate ? 'scale-110 border-fg' : 'border-transparent',
            )}
            style={{ backgroundColor: candidate }}
          />
        ))}
        <label className="ml-1 inline-flex items-center gap-2 text-sm text-muted">
          Libre
          <input
            type="color"
            value={color}
            onChange={(event) => setColor(event.target.value)}
            className="h-8 w-11 cursor-pointer rounded-control border border-line bg-raised"
          />
        </label>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()} loading={pending}>
          <ImageUp className="h-4 w-4" aria-hidden />
          Importer une image
        </Button>
        {pendingFile && (
          <Button size="sm" onClick={saveImage} loading={pending}>
            <Check className="h-4 w-4" aria-hidden />
            Utiliser cette image
          </Button>
        )}
        {(currentEmoji || hasImage || draftEmoji) && (
          <Button variant="ghost" size="sm" onClick={clearAvatar} disabled={pending}>
            <Trash2 className="h-4 w-4" aria-hidden />
            {clearLabel}
          </Button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="sr-only"
          aria-label="Importer une image d’avatar"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) selectImage(file);
            event.target.value = '';
          }}
        />
      </div>
      <p className="-mt-3 text-xs text-faint">
        PNG, JPEG, WebP ou GIF animé, 5 Mo maximum. Le cadrage reste modifiable.
      </p>

      <section className="space-y-4" aria-labelledby="avatar-emoji-title">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h3 id="avatar-emoji-title" className="text-sm font-semibold text-fg">
              Choisir un emoji
            </h3>
            <p className="mt-0.5 text-xs text-faint">
              Catalogue Unicode complet, variantes et drapeaux compris.
            </p>
          </div>
          <div className="relative sm:w-72">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint"
              aria-hidden
            />
            <input
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setVisibleCount(PAGE_SIZE);
              }}
              placeholder="Rechercher un emoji"
              aria-label="Rechercher dans tous les emojis"
              className="h-10 w-full rounded-control border border-line bg-raised pl-9 pr-9 text-sm"
            />
            {search && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setVisibleCount(PAGE_SIZE);
                }}
                className="press absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-sunken hover:text-fg"
                aria-label="Effacer la recherche"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>
        </div>

        {!normalizedSearch && (
          <div
            className="flex gap-1.5 overflow-x-auto pb-1"
            role="tablist"
            aria-label="Catégories d’emojis"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeGroup === 'shortcuts'}
              onClick={() => {
                setActiveGroup('shortcuts');
                setVisibleCount(PAGE_SIZE);
              }}
              className={cn(
                'press shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium',
                activeGroup === 'shortcuts'
                  ? 'border-primary bg-primary-soft text-primary-ink'
                  : 'border-line bg-raised text-muted hover:text-fg',
              )}
            >
              ✨ Sélection
            </button>
            {AVATAR_EMOJI_GROUPS.map((group) => (
              <button
                key={group.id}
                type="button"
                role="tab"
                aria-selected={activeGroup === group.id}
                onClick={() => {
                  setActiveGroup(group.id);
                  setVisibleCount(PAGE_SIZE);
                }}
                className={cn(
                  'press shrink-0 rounded-full border px-3 py-1.5 text-xs font-medium',
                  activeGroup === group.id
                    ? 'border-primary bg-primary-soft text-primary-ink'
                    : 'border-line bg-raised text-muted hover:text-fg',
                )}
              >
                {group.shortLabel}
              </button>
            ))}
          </div>
        )}

        <div className="max-h-[32rem] overflow-y-auto rounded-card border border-line bg-sunken/35 p-3.5">
          {!normalizedSearch && activeGroup === 'shortcuts' ? (
            <div className="space-y-4">
              {AVATAR_LIBRARY.map((group) => (
                <div key={group.theme}>
                  <div className="mb-2">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted">{group.theme}</p>
                    <p className="text-[0.7rem] text-faint">{group.description}</p>
                  </div>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(2.6rem,1fr))] gap-1">
                    {group.emojis.map((emoji) => (
                      <EmojiButton
                        key={`${group.theme}-${emoji}`}
                        emoji={emoji}
                        selected={draftEmoji === emoji && previewKind === 'emoji'}
                        onChoose={chooseEmoji}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <>
              <p className="mb-2 text-xs text-faint" aria-live="polite">
                {emojiResults.length.toLocaleString('fr-FR')} emoji{emojiResults.length > 1 ? 's' : ''}
              </p>
              {visibleEmojiResults.length > 0 ? (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(2.6rem,1fr))] gap-1">
                  {visibleEmojiResults.map((option) => (
                    <EmojiButton
                      key={option.emoji}
                      emoji={option.emoji}
                      description={option.description}
                      selected={draftEmoji === option.emoji && previewKind === 'emoji'}
                      onChoose={chooseEmoji}
                    />
                  ))}
                </div>
              ) : (
                <div className="py-10 text-center">
                  <p className="text-3xl" aria-hidden>🔎</p>
                  <p className="mt-2 text-sm font-medium text-fg">Aucun emoji trouvé</p>
                  <p className="mt-1 text-xs text-faint">Essayez un thème, un mot-clé ou l’emoji lui-même.</p>
                </div>
              )}
              {visibleCount < emojiResults.length && (
                <div className="mt-3 flex justify-center">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
                  >
                    Afficher {Math.min(PAGE_SIZE, emojiResults.length - visibleCount)} de plus
                  </Button>
                </div>
              )}
            </>
          )}
        </div>

        <div className="grid gap-3 rounded-card border border-line bg-raised p-3.5 sm:grid-cols-[minmax(0,1fr)_auto]">
          <div className="flex gap-2">
            <input
              value={customEmoji}
              onChange={(event) => setCustomEmoji(event.target.value)}
              placeholder="Ou collez directement un emoji"
              aria-label="Emoji personnalisé"
              className="h-10 min-w-0 flex-1 rounded-control border border-line bg-raised px-3 text-sm"
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={!customEmoji.trim()}
              onClick={() => chooseEmoji(customEmoji.trim())}
            >
              Aperçu
            </Button>
          </div>
          <Button
            size="sm"
            disabled={!draftEmoji || previewKind !== 'emoji'}
            onClick={saveEmoji}
            loading={pending}
          >
            <Check className="h-4 w-4" aria-hidden />
            Utiliser cet emoji
          </Button>
        </div>
      </section>

    </div>
  );
}

function EmojiButton({
  emoji,
  description,
  selected,
  onChoose,
}: {
  emoji: string;
  description?: string;
  selected: boolean;
  onChoose: (emoji: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onChoose(emoji)}
      aria-label={description ? `Choisir ${description}` : `Choisir ${emoji}`}
      aria-pressed={selected}
      title={description}
      className={cn(
        'emoji-option press relative inline-flex h-11 min-w-11 items-center justify-center rounded-control text-[1.7rem] hover:bg-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
        selected && 'bg-raised ring-2 ring-primary',
      )}
    >
      <span aria-hidden className="emoji-option-glyph inline-flex leading-none">
        {emoji}
      </span>
      {selected && (
        <span
          className="absolute -right-0.5 -top-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full bg-primary text-primary-fg"
          aria-hidden
        >
          <Check className="h-2.5 w-2.5" strokeWidth={3} />
        </span>
      )}
    </button>
  );
}
