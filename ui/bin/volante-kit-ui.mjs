#!/usr/bin/env node
// In a checkout the server is TypeScript run by Node directly (type stripping, Node >= 22.18) - nothing to compile.
// The npm package carries it bundled to JavaScript (server/main.mjs, built by `npm run package`): Node does not strip
// types under node_modules.
import { existsSync } from 'node:fs';

const source = new URL('../server/main.ts', import.meta.url);
await import(existsSync(source) ? source.href : new URL('../server/main.mjs', import.meta.url).href);
