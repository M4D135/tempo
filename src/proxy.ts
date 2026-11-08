import { NextResponse, type NextRequest } from 'next/server';
import { randomBytes } from 'node:crypto';
import { isLocalHttpDevelopment } from '@/lib/local-http-development';

// CSP stricte avec nonce par requête (guide officiel Next.js).
// L'app n'a aucune ressource externe : tout est servi par le même domaine.
// Next.js extrait le nonce de l'en-tête et l'applique automatiquement aux
// scripts/styles inline du framework (streaming RSC, hydratation).
//
// 'unsafe-eval' en dev uniquement : React l'utilise pour les stacks d'erreur.
export function proxy(request: NextRequest) {
  const nonce = randomBytes(16).toString('base64');
  const isDev = process.env.NODE_ENV === 'development';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    // Les styles dynamiques React (couleurs d'équipe/avatar, dimensions de
    // graphiques) sont des attributs style, pas des balises <style>. On les
    // autorise explicitement sans élargir style-src aux balises injectées.
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // WebKit applique aussi cette directive sur localhost : le serveur de
    // test HTTP ne parle pas TLS. Seule la configuration serveur DEV l'exempte.
    ...(isLocalHttpDevelopment() ? [] : ['upgrade-insecure-requests']),
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);

  const response = NextResponse.next({
    request: { headers: requestHeaders },
  });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!api|_next/static|_next/image|favicon.ico|icon.svg).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
