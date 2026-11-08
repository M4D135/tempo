// Erreurs métier typées — traduites en problem+json côté API
// et en messages utilisateur côté UI.

export class DomainError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: 400 | 403 | 404 | 409 | 422 | 503 = 422,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export function notFound(what = 'Ressource'): DomainError {
  return new DomainError('not_found', `${what} introuvable.`, 404);
}

export function forbidden(message = 'Action non autorisée.'): DomainError {
  return new DomainError('forbidden', message, 403);
}

export function conflict(code: string, message: string): DomainError {
  return new DomainError(code, message, 409);
}
