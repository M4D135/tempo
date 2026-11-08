'use client';

import { useState } from 'react';
import { CalendarPlus, LoaderCircle } from 'lucide-react';

export function AddToDeviceCalendar({ url }: { url: string }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function addToCalendar() {
    setPending(true);
    setMessage(null);

    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error('Export impossible');

      const blob = await response.blob();
      const file = new File([blob], 'tempo-absences.ics', {
        type: 'text/calendar;charset=utf-8',
      });
      const shareData = {
        files: [file],
        title: 'Calendrier Tempo',
        text: 'Absences de l’équipe exportées depuis Tempo',
      };

      if (navigator.share && navigator.canShare?.(shareData)) {
        await navigator.share(shareData);
        setMessage('Calendrier envoyé à votre appareil.');
        return;
      }

      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = file.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
      setMessage('Fichier calendrier téléchargé : ouvrez-le pour l’ajouter.');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setMessage('Impossible d’ouvrir le calendrier de cet appareil.');
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col items-stretch gap-1 sm:flex-none sm:items-end">
      <button
        type="button"
        onClick={addToCalendar}
        disabled={pending}
        className="press tempo-primary inline-flex min-h-9 justify-center rounded-control bg-primary px-3.5 text-sm font-medium text-primary-fg disabled:opacity-60 items-center gap-2"
      >
        {pending
          ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
          : <CalendarPlus className="h-4 w-4" aria-hidden />}
        {pending
          ? 'Préparation…'
          : (
            <>
              <span className="sm:hidden">Ajouter</span>
              <span className="hidden sm:inline">Ajouter à mon calendrier</span>
            </>
          )}
      </button>
      {message && <p className="max-w-72 text-left text-xs text-muted sm:text-right" role="status">{message}</p>}
    </div>
  );
}
