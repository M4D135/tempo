# Les vérifications du paquet imposent les mêmes références dans images.lock.
ARG RUST_BASE=rust:1.96.1-slim-bookworm@sha256:e18a79fc84dfcfc3ab5ba72290398a644c135c97eaa881447fddc354ee4701a3
ARG RUNTIME_BASE=debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
FROM ${RUST_BASE} AS engine
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock build.rs ./
COPY rust/ rust/
COPY prisma/migrations/ prisma/migrations/
COPY docs/centre/ docs/centre/
COPY docs/deployment/services/guide.json docs/deployment/services/
COPY deploy/services/ deploy/services/
COPY deploy/linux/sql/ deploy/linux/sql/
COPY public/icon.svg public/robots.txt public/favicon.ico public/
COPY public/fonts/ public/fonts/
COPY public/screenshots/ public/screenshots/
RUN rustup target add wasm32-unknown-unknown
RUN cargo build --locked --release --bin tempo

FROM ${RUNTIME_BASE} AS runner
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl fonts-dejavu-core tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1001 tempo \
    && useradd --system --no-create-home --uid 1001 --gid tempo --shell /usr/sbin/nologin tempo \
    && install -d -o tempo -g tempo -m 0700 /app/uploads
WORKDIR /app
COPY --from=engine --chown=root:root --chmod=0555 /src/target/release/tempo /app/tempo
ENV HOSTNAME_TEMPO=0.0.0.0 PORT=3000 UPLOADS_DIR=/app/uploads
USER tempo
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=10 CMD ["curl","--fail","--silent","--show-error","http://127.0.0.1:3000/api/health"]
CMD ["/app/tempo","serve"]
