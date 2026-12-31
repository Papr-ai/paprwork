#!/usr/bin/env node
// Exercise the real shell in a throwaway workspace. The deterministic cases mock
// retrieval; tests/memory/code-embed.live.test.ts exercises installed models.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = new URL('../', import.meta.url);
const result = spawnSync(process.execPath, [
  fileURLToPath(new URL('node_modules/vitest/vitest.mjs', root)),
  'run', '--project', 'unit-backend', '--silent',
  'tests/memory/search-shell-parity.test.ts',
  'tests/memory/review-search-replay.test.ts',
  'tests/chat/review-context-replay.test.ts',
], { cwd: fileURLToPath(root), stdio: 'inherit', env: { ...process.env, PAPR_ALLOW_REAL_WORKSPACE_IN_TESTS: '0' } });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
