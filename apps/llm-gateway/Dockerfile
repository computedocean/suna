# Standalone LLM gateway (apps/llm-gateway): an OpenAI-compatible proxy that
# every sandbox model call routes through. Build from the repo root:
#   docker build -f apps/llm-gateway/Dockerfile -t kortix-gateway .
#
# Far simpler than apps/api — no sandbox-agent/CLI stages, no migrations. Just
# the Bun+Hono server plus its workspace packages (@kortix/llm-gateway →
# @kortix/shared + @kortix/llm-catalog, plus the shared IAM catalog in
# @kortix/sdk) and hono + langfuse.
#
# LOAD-BEARING: every @kortix/* package that appears anywhere in the gateway's
# transitive workspace dependency graph MUST be COPYed below. The synthetic
# workspace root globs `packages/*`, but bun only sees the package dirs actually
# copied into the image — a declared `workspace:*` dep whose directory is absent
# fails install with "Workspace dependency not found", NOT a clear message. This
# bit us once: the AI-SDK migration added @kortix/llm-catalog to
# packages/llm-gateway's deps but not here, and because the gateway image only
# rebuilds when something under it changes, the break stayed invisible until the
# next gateway change and then blocked that deploy. If you add a @kortix/* dep to
# the gateway or any package it pulls in, add its COPY to BOTH stages here.

# Every base image is named `${DOCKER_HUB}/<repository>:<tag>`. DOCKER_HUB is
# the registry that serves Docker Hub's images: local and self-host builds keep
# the default, Docker Hub itself. CI passes the ECR pull-through cache of Docker
# Hub (.github/actions/docker-hub-cache), because the shared CI Docker Hub
# account ran out of pulls (429 Too Many Requests, 2026-12-10/11). Official
# images keep their `library/` path. The file has no `# syntax=` line: that
# frontend image was one more Docker Hub pull per build, and BuildKit's bundled
# frontend supports every instruction used here.
ARG DOCKER_HUB=docker.io

# The gateway runs on the same Bun as every test lane (`bun-version` in
# .github/workflows/tests.yml). tests/unit/image-bun.test.ts fails when the two
# differ.
ARG BUN_VERSION=1.4.4

# ---- Deps Stage ----
# A MINIMAL synthetic workspace (only the gateway + its packages) so we don't
# drag in the real root package.json's deps (@kortix/agent-tunnel, …). Same trick
# the API Dockerfile uses for the CLI. bun resolves the @kortix/* workspaces to
# source + pulls hono + langfuse.
FROM ${DOCKER_HUB}/oven/bun:${BUN_VERSION}-slim AS deps

WORKDIR /app

COPY apps/llm-gateway ./apps/llm-gateway
COPY packages/llm-gateway ./packages/llm-gateway
COPY packages/shared ./packages/shared
COPY packages/sdk ./packages/sdk
COPY packages/llm-catalog ./packages/llm-catalog

RUN printf '{"name":"kortix-gateway-build","private":true,"workspaces":["apps/llm-gateway","packages/*"]}\n' > package.json \
    && bun install --no-save

# ---- Runner Stage ----
FROM ${DOCKER_HUB}/oven/bun:${BUN_VERSION}-slim AS runner

WORKDIR /app

ENV NODE_ENV=production

# Baked once at build; surfaced by /health and traces so we know which code is live.
ARG KORTIX_VERSION=dev
ARG KORTIX_COMMIT=unknown
ENV KORTIX_VERSION=${KORTIX_VERSION}
ENV KORTIX_COMMIT=${KORTIX_COMMIT}

# The whole install in ONE layer: node_modules (the bun store) + the workspace
# sources whose node_modules links point into it. package.json "main" points
# at src, so bun runs the TypeScript directly — no separate build step.
# Separate COPY layers let the build cache reuse a stale store next to fresh
# links: 2026-10-26, `hono` linked to 4.13.14 while a cached store from
# 2026-10-23 held 4.13.13, and every gateway task exited with ENOENT.
COPY --from=deps /app ./

# Fail the build when any direct dependency link dangles in the final image.
RUN for dir in apps/llm-gateway packages/llm-gateway; do \
      (cd "$dir" && bun -e "for (const d of Object.keys(require('./package.json').dependencies ?? {})) require('fs').realpathSync(Bun.resolveSync(d, process.cwd()))") || exit 1; \
    done

WORKDIR /app/apps/llm-gateway

# Non-root (the oven/bun image ships a 'bun' user).
USER bun

# Chart sets PORT from containerPort (8090); the server reads it from config.
EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "fetch('http://localhost:'+(process.env.PORT||8090)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "run", "src/main.ts"]
