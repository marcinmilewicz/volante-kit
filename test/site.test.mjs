import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, KIT_VERSION } from '../lib/config.mjs';

test('the site pins the released kit version', () => {
  const config = readFileSync(join(KIT_ROOT, 'docs', '_config.yml'), 'utf8');
  const pinned = config.match(/^kit_version:\s*(\S+)\s*$/m)?.[1];
  assert.equal(pinned, KIT_VERSION, 'docs/_config.yml kit_version must equal package.json version');
});

test('the README tells people to install this kit version', () => {
  const readme = readFileSync(join(KIT_ROOT, 'README.md'), 'utf8');
  const named = [...readme.matchAll(/(?:volante-kit@|chore\(volante-kit\): )(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  assert.ok(named.length);
  assert.deepEqual([...new Set(named)], [KIT_VERSION]);
});
