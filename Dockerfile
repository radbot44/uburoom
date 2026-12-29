FROM node:22-trixie-slim

ARG GPU_DRIVERS=all

# Install ffmpeg, ca-certificates, and optional GPU drivers (none | vulkan | all)
RUN set -eu; \
    extra_pkgs=""; \
    case "$GPU_DRIVERS" in \
        none) ;; \
        vulkan) extra_pkgs="mesa-vulkan-drivers" ;; \
        all) \
            extra_pkgs="mesa-vulkan-drivers mesa-va-drivers"; \
            if [ "$(dpkg --print-architecture)" = "amd64" ]; then \
                extra_pkgs="$extra_pkgs intel-media-va-driver"; \
            fi \
            ;; \
        *) echo "Unsupported GPU_DRIVERS='$GPU_DRIVERS' (expected none, vulkan, or all)" >&2; exit 1 ;; \
    esac; \
    apt-get update && \
    apt-get install -y --no-install-recommends \
        ffmpeg \
        ca-certificates \
        $extra_pkgs && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install production dependencies
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy application code, shared libraries, static web assets, diagnostics, demo media, and public reference files
COPY --chown=node:node server/ ./server/
COPY --chown=node:node shared/ ./shared/
COPY --chown=node:node web/ ./web/
COPY --chown=node:node diagnostics/ ./diagnostics/
COPY --chown=node:node docs/privacy-policy.md docs/terms-of-service.md ./docs/
COPY --chown=node:node assets/demo/ ./assets/demo/
COPY --chown=node:node scripts/doctor.js ./scripts/doctor.js
COPY --chown=node:node scripts/update-state.js ./scripts/update-state.js
COPY --chown=node:node scripts/backup-saved.js ./scripts/backup-saved.js
COPY --chown=node:node config.example.yaml LICENSE ./
RUN node server/http/prepare-static.js

# Release builds supply the exact commit of the archived application sources.
ARG UBUROOM_REVISION=""
RUN if [ -n "$UBUROOM_REVISION" ]; then \
      node -e 'const fs = require("node:fs"); const commit = process.argv[1]; if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("UBUROOM_REVISION must be a full Git commit"); fs.writeFileSync("BUILD_INFO.json", JSON.stringify({uburoom: {version: require("./package.json").version, commit, shortCommit: commit.slice(0, 7), dirty: false}}) + "\n");' "$UBUROOM_REVISION"; \
    fi
LABEL org.opencontainers.image.source="https://github.com/radbot44/uburoom" \
      org.opencontainers.image.revision="$UBUROOM_REVISION" \
      org.opencontainers.image.description="Self-hosted watch parties"

ENV XDG_DATA_HOME=/var/lib/uburoom
# /config holds config.yaml, certs/ and data/. Mount it as a writable folder:
# Server settings saves write a new config.yaml beside the old one and swap it in.
RUN mkdir -p /var/lib/uburoom /config && \
    chown -R node:node /var/lib/uburoom /config && \
    chmod 700 /var/lib/uburoom /config

USER node

EXPOSE 5756

# During first-run setup there is no config yet: the defaults (5756, HTTPS) reach setup's own /health.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "let port = 5756, listen = 'https'; try { ({ port, listen } = require('./server/config').loadConfig('/config/config.yaml', [])); } catch {} const client = require(listen === 'http-proxy' ? 'node:http' : 'node:https'); const req = client.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', rejectUnauthorized: false }, res => process.exit(res.statusCode === 200 ? 0 : 1)); req.on('error', () => process.exit(1)); req.end();"

# With no /config/config.yaml, use the Docker host address and published port with the code from docker logs.
CMD ["node", "server/index.js", "--config", "/config/config.yaml", "--setup-host", "0.0.0.0", "--setup-published"]
