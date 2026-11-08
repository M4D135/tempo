import type { AttendanceFormState } from './actions';

export type ClockAction = (previous: AttendanceFormState, data: FormData) => Promise<AttendanceFormState>;
const refreshConflicts = new Set(['stale_clock', 'idempotency_conflict', 'invalid_transition', 'other_team_session', 'event_order']);

/** Une réponse perdue ne permet pas de déduire que le serveur n’a rien écrit.
 * Conserver toute la tentative jusqu’à une réponse explicite, même si le panneau
 * a reçu entre-temps un nouveau token d’état. */
export function createClockSubmission() {
  let attempt: FormData | null = null;
  return {
    async submit(action: ClockAction, previous: AttendanceFormState, data: FormData) {
      const sent = attempt ?? data;
      attempt = sent;
      try {
        const state = await action(previous, sent);
        attempt = null;
        return { state, uncertain: false, renewEventId: Boolean(state.recorded || refreshConflicts.has(state.code ?? '')) };
      } catch {
        return {
          state: { error: 'La réponse du serveur n’a pas pu être confirmée. Vérifiez la même action ci-dessous avant de pointer à nouveau.' } as AttendanceFormState,
          uncertain: true, renewEventId: false,
        };
      }
    },
  };
}
