# Image Tempo unique pour les trois environnements (prod, dev, staging).
#
# Les bases sont ÉPINGLÉES par empreinte (déploi/linux/images.lock, relevées sur
# le registre par l'exploitant). Aucun ARG n'est laissé flottant et aucun secret
# ne transite par ARG : une valeur de build se retrouve dans l'historique de
# l'image et dans argv.
#
# Bases officielles multiarch. Le build produit l'architecture de l'hôte ; rien
# ici ne prétend qu'une image arm64 fonctionne sur amd64.

ARG NODE_BASE=node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d

# Le module WebAssembly est identique pour les serveurs amd64 et arm64.
FROM --platform=$BUILDPLATFORM rust:1.96.1-slim-bookworm@sha256:e18a79fc84dfcfc3ab5ba72290398a644c135c97eaa881447fddc354ee4701a3 AS engine
WORKDIR /engine
RUN rustup target add wasm32-unknown-unknown
COPY Cargo.toml Cargo.lock ./
COPY rust ./rust
RUN cargo build --locked --lib --release --target wasm32-unknown-unknown

# ── 1. Dépendances ───────────────────────────────────────────────────────────
# pnpm-workspace.yaml est indispensable : il porte les overrides de sécurité et
# la politique de build (onlyBuiltDependencies / ignoredBuiltDependencies) qui
# ont servi à produire pnpm-lock.yaml. Sans lui, l'installation ne reproduit pas
# le verrou.
FROM ${NODE_BASE} AS deps
ARG TEMPO_PNPM_VERSION=11.10.0
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare "pnpm@${TEMPO_PNPM_VERSION}" --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY .npmrc* ./
COPY prisma ./prisma
# Les devDependencies sont nécessaires : prisma CLI (migrate deploy) et tsx
# (scripts d'exploitation) tournent dans le conteneur.
RUN pnpm install --frozen-lockfile

# ── 2. Construction ──────────────────────────────────────────────────────────
FROM ${NODE_BASE} AS build
ARG TEMPO_PNPM_VERSION=11.10.0
ENV NEXT_TELEMETRY_DISABLED=1 \
    CHECKPOINT_DISABLE=1 \
    NODE_ENV=production \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates openssl \
 && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare "pnpm@${TEMPO_PNPM_VERSION}" --activate
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
COPY --from=engine /engine/target/wasm32-unknown-unknown/release/tempo.wasm ./src/generated/tempo.wasm
# prisma generate lit prisma/schema.prisma via prisma.config.ts, qui importe
# lui-même src/server/domain/prisma-command-target.ts : le source doit donc être
# présent dès cette étape.
# The TypeScript worker uses a small heap by default on 2–3 GiB guests.
# This is a ceiling for the build process; leave the final server's heap alone.
RUN pnpm exec prisma generate && NODE_OPTIONS=--max-old-space-size=4096 pnpm exec next build

# ── 3. Exécution ─────────────────────────────────────────────────────────────
FROM ${NODE_BASE} AS runner
ARG TEMPO_PNPM_VERSION=11.10.0
# Aucune sortie vers Internet depuis le conteneur : ni la télémétrie de Next, ni
# la vérification de version que le CLI Prisma tente à chaque « migrate deploy »
# (checkpoint.prisma.io). Sur un serveur dont le réseau avale les paquets, cette
# vérification coûtait 4 s par base ; capturée sur la passerelle, c'était la
# seule sortie tentée par Tempo.
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    CHECKPOINT_DISABLE=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    DEBIAN_FRONTEND=noninteractive
# Aucun client PostgreSQL ici : tout ce qui touche la base (pg_dump, pg_restore,
# psql, migrations de contrôle) s'exécute dans le conteneur PostgreSQL, avec son
# propre client. L'image applicative n'a donc aucune raison d'en embarquer un.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl openssl \
 && rm -rf /var/lib/apt/lists/*
# Utilisateur sans privilège : jamais root, jamais SUPERUSER PostgreSQL.
RUN groupadd --system --gid 1001 tempo \
 && useradd --system --uid 1001 --gid tempo --create-home --home-dir /home/tempo tempo
# Le CLI d'exploitation (prisma migrate deploy) est invoqué par l'installateur :
# pnpm doit donc être activé aussi dans l'image finale.
#
# Le cache de Corepack est le point de défaillance réel : « corepack prepare »
# exécuté en root écrit dans le HOME de root, et le processus tourne en UID 1001.
# Sans cache lisible, Corepack tente de retélécharger pnpm sur
# registry.npmjs.org — échec immédiat dès que le conteneur n'a pas de réseau, ce
# qui est le cas de la pile (aucun port publié, réseau interne). Le gestionnaire
# de paquets est donc préparé dans un répertoire PARTAGÉ puis rendu LISIBLE par
# tous.
#
# ORDRE OBLIGATOIRE : COREPACK_HOME est posé AVANT la préparation (le cache doit
# atterrir ici), mais COREPACK_ENABLE_NETWORK=0 ne peut être posé qu'APRÈS. Le
# poser avant viderait le cache et ferait échouer « prepare », qui doit
# télécharger pnpm une première fois pendant la CONSTRUCTION. La coupure réseau
# est donc installée entre la préparation et l'auto-contrôle : c'est ce qui
# garantit que l'image finale n'a plus aucun besoin de réseau.
ENV COREPACK_HOME=/opt/corepack
RUN mkdir -p "${COREPACK_HOME}" \
 && corepack enable \
 && corepack prepare "pnpm@${TEMPO_PNPM_VERSION}" --activate \
 && chmod -R a+rX "${COREPACK_HOME}"
# Posé ici, après la préparation : toute tentative ultérieure de téléchargement
# devient une erreur immédiate au lieu d'un besoin de réseau.
ENV COREPACK_ENABLE_NETWORK=0
WORKDIR /app

# Le serveur standalone est l'artefact réellement exécuté (jamais « next start »).
COPY --from=build --chown=tempo:tempo /app/.next/standalone ./
# node_modules complet : nécessaire aux CLI (prisma, tsx) et aux adaptateurs pg.
COPY --from=build --chown=tempo:tempo /app/node_modules ./node_modules
# Ce que standalone ne copie pas, plus les fichiers lus par les CLI à l'exécution.
COPY --from=build --chown=tempo:tempo /app/.next/static ./.next/static
COPY --from=build --chown=tempo:tempo /app/public ./public
COPY --from=build --chown=tempo:tempo /app/prisma ./prisma
COPY --from=build --chown=tempo:tempo /app/src ./src
COPY --from=build --chown=tempo:tempo /app/scripts ./scripts
COPY --from=build --chown=tempo:tempo /app/deploy/linux ./deploy/linux
COPY --from=build --chown=tempo:tempo /app/package.json ./
COPY --from=build --chown=tempo:tempo /app/tsconfig.json ./
COPY --from=build --chown=tempo:tempo /app/next.config.ts ./
COPY --from=build --chown=tempo:tempo /app/pnpm-lock.yaml ./
COPY --from=build --chown=tempo:tempo /app/pnpm-workspace.yaml ./
COPY --from=build --chown=tempo:tempo /app/prisma.config.ts ./
COPY --from=build --chown=tempo:tempo /app/vitest.config.ts ./

# Les téléversements vivent sur un volume monté ici ; le répertoire doit appartenir
# à l'utilisateur du processus (UID 1001), sinon toute pièce jointe échoue.
RUN mkdir -p /app/uploads && chown -R tempo:tempo /app/uploads

# Auto-contrôle de construction, dans les conditions RÉELLES d'exécution : même
# UID (1001), même HOME, même répertoire de travail et même chemin de CLI que
# celui que l'installateur invoque (« pnpm exec prisma … »), réseau coupé par
# COREPACK_ENABLE_NETWORK=0. Une image qui aurait besoin d'aller chercher pnpm
# sur le registre échoue ici, à la construction, au lieu d'échouer plus tard
# devant l'exploitant. Aucun réseau n'est ajouté aux tests pour masquer cette
# dépendance : c'est l'image qui doit se suffire à elle-même.
# « migrate --help » est utilisé plutôt que « --version » : ce dernier interroge
# le registre pour annoncer les mises à jour, ce qui n'a rien à vérifier ici.
RUN node -e 'const { execFileSync } = require("node:child_process");\
const env = { ...process.env, HOME: "/home/tempo", XDG_CACHE_HOME: "/tmp/.cache", PRISMA_HIDE_UPDATE_MESSAGE: "1" };\
process.setgid(1001); process.setuid(1001);\
const out = execFileSync("pnpm", ["--version"], { encoding: "utf8", cwd: "/app", env }).trim();\
if (out !== process.argv[1]) { console.error(`pnpm ${out} attendu ${process.argv[1]}`); process.exit(1); }\
execFileSync("pnpm", ["exec", "prisma", "migrate", "--help"], { encoding: "utf8", cwd: "/app", env, stdio: "inherit" });' "${TEMPO_PNPM_VERSION}"

USER tempo
EXPOSE 3000
CMD ["node", "server.js"]
