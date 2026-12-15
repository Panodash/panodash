# The base image is pinned by digest; Dependabot proposes digest updates.
# Node.js and npm are pinned to a major line only: Alpine keeps a single
# build of each package per release, so an exact version stops installing
# the day the next patch is published.
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS build
RUN apk upgrade --no-cache \
    && apk add --no-cache "nodejs~24" "npm~11" ca-certificates
WORKDIR /repo
COPY package.json package-lock.json tsconfig.json ./
COPY apps/bridge/package.json ./apps/bridge/package.json
COPY packages/bridge-core/package.json packages/bridge-core/tsconfig.build.json ./packages/bridge-core/
COPY packages/bridge-core/src ./packages/bridge-core/src
RUN npm ci --include-workspace-root --workspace @panodash/bridge-core
RUN npm run build --workspace @panodash/bridge-core

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
RUN apk upgrade --no-cache \
    && apk add --no-cache "nodejs~24" ca-certificates \
    && addgroup -g 1000 node \
    && adduser -u 1000 -G node -s /bin/sh -D node \
    # A new named volume mounted at /data copies this ownership, so the
    # unprivileged process can write its session store there.
    && mkdir /data \
    && chown node:node /data \
    && chmod 700 /data
WORKDIR /app
COPY apps/bridge/src ./apps/bridge/src
COPY packages/bridge-core/package.json ./node_modules/@panodash/bridge-core/package.json
COPY --from=build /repo/packages/bridge-core/dist ./node_modules/@panodash/bridge-core/dist
ENV PORT=8787
EXPOSE 8787
USER node
CMD ["node", "apps/bridge/src/server.ts"]
