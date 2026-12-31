# syntax=docker/dockerfile:1
ARG PREVIOUS=lit-candidate:core
ARG CURRENT=lit-candidate:core
FROM ${PREVIOUS} AS previous
FROM ${CURRENT}
USER root
RUN --network=none --mount=type=bind,from=previous,source=/app/dist,target=/previous \
    --mount=type=bind,source=retain-assets.mjs,target=/tmp/retain-assets.mjs \
    node --input-type=module -e "import { retainAssets } from '/tmp/retain-assets.mjs'; retainAssets('/app/dist','/previous')"
USER node
