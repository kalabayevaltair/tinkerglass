# The test environment, and nothing else: Node, pnpm at the version package.json names
# (`tg dev test` passes its packageManager as PNPM), a C compiler and git on Linux (the tests
# make their own repositories with it). `tg dev test`
# runs the repository's own tests in it wherever they can't all run natively (Windows, macOS);
# the checkout comes in as a volume. pnpm comes from npm, not corepack: the corepack bundled with
# Node 24 cannot start pnpm 12 (it looks for bin/pnpm.cjs, which pnpm 12 no longer ships).
FROM node:24.11.0-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc libc6-dev git \
 && rm -rf /var/lib/apt/lists/*
ARG PNPM=pnpm
RUN npm install --global --no-fund --no-audit "$PNPM"
