# Self-hosted Sveltia CMS Additions on Bun. Build the single-file executable with
# `bun build --compile` and run it on a minimal non-root runtime image.
FROM docker.io/oven/bun:1.5.0 AS build

WORKDIR /src

# Direct dependencies are pinned in package.json; production dependencies are enough to compile.
COPY package.json ./
RUN bun install --production --ignore-scripts

COPY bin ./bin
COPY lib ./lib
COPY migrations ./migrations

RUN bun build --compile ./bin/sveltia-additions-bun.js --outfile /out/sveltia-additions-bun \
    && mkdir -p /data

FROM gcr.io/distroless/cc-debian12:nonroot

# Keep this in sync with package.json's version; the image tag uses the same value.
ARG VERSION=1.5.1
ARG GIT_REVISION=unknown
ARG OCI_SOURCE_URL=https://github.com/sveltia/sveltia-cms-additions

LABEL org.opencontainers.image.title="sveltia-cms-additions-bun" \
      org.opencontainers.image.description="Self-hosted Sveltia CMS Additions on Bun" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$GIT_REVISION" \
      org.opencontainers.image.source="$OCI_SOURCE_URL"

COPY --from=build /out/sveltia-additions-bun /usr/local/bin/sveltia-additions-bun
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build --chown=65532:65532 /data /data

ENV DATA_DIR=/data
ENV PORT=8787
ENV TMPDIR=/data

USER 65532:65532
VOLUME ["/data"]
EXPOSE 8787

ENTRYPOINT ["/usr/local/bin/sveltia-additions-bun"]
