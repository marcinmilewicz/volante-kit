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
