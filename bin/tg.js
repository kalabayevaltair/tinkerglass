#!/usr/bin/env node
// Development launcher (`pnpm tg …`): runs the TypeScript sources through tsx, so it also works with a Node
// without type stripping. The published package runs the compiled CLI (host/release/pack-npm.mjs) instead.
import { register } from "tsx/esm/api";

register();
await import("../host/cli/src/main.ts");
