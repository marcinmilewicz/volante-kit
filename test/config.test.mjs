import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, applyDefaults, loadProject, parseAddendum, validateConfig } from '../lib/config.mjs';

const minimal = { format: 3, queue: { root: '.ai/specs', example: 'mobile' }, commit: { example: 'feat(x): ... (<id>)' } };

test('a minimal config gets the defaults', () => {
  assert.deepEqual(validateConfig(minimal), []);
  const config = applyDefaults(minimal);
  assert.equal(config.queue.committed, true);
  assert.equal(config.queue.unit, 'queue');
  assert.equal(config.paths.skills, '.claude/skills');
  assert.equal(config.verify.mode, 'run', 'gates once per run by default');
  assert.deepEqual(config.verify.gates, []);
  assert.equal(config.verify.parallel, false);
  assert.equal(config.verify.retry, true);
  assert.equal(config.language.content, 'English');
  assert.deepEqual(config.runner.extra_tools, []);
  assert.equal(minimal.paths, undefined, 'applyDefaults does not mutate its input');
});

test('projects cannot add their own keys', () => {
  const errors = validateConfig({ ...minimal, steps: { run: 'my steps' } });
  assert.match(errors.join('\n'), /config\.steps: unknown key/);
  const nested = validateConfig({ ...minimal, queue: { ...minimal.queue, override_skill: true } });
  assert.match(nested.join('\n'), /config\.queue\.override_skill: unknown key/);
});

test('values outside the schema are rejected', () => {
  const errors = validateConfig({ ...minimal, verify: { mode: 'never', gates: [{ name: 'Test!', run: 'x' }, { run: 'y' }] }, runner: { extra_tools: ['Agent'] } });
  assert.match(errors.join('\n'), /verify\.mode: allowed run \| spec \| task/);
  assert.match(errors.join('\n'), /verify\.gates\[0\]\.name/);
  assert.match(errors.join('\n'), /verify\.gates\[1\]\.name: missing required key/);
  const twice = validateConfig({ ...minimal, verify: { gates: [{ name: 'test', run: 'a' }], final: [{ name: 'test', run: 'b' }] } });
  assert.match(twice.join(), /gate name test used twice/);
  assert.notDeepEqual(validateConfig({ ...minimal, verify: { gates: [{ name: 'test', run: 'echo {{x}}' }] } }), [], 'no template markers in commands');
  assert.match(errors.join('\n'), /extra_tools\[0\]/);
  assert.notDeepEqual(validateConfig({ ...minimal, language: { content: 'English {{x}}' } }), []);
});

test('an older config points to migrate', () => {
  assert.match(validateConfig({ ...minimal, format: 1 }).join(), /volante-kit migrate/);
  assert.match(validateConfig({ ...minimal, format: 2 }).join(), /format: 2 is an older format/);
});

test('addendum: only the allowed sections and a length limit', () => {
  assert.deepEqual(parseAddendum('# title\n\n<!-- note -->\n\n## Hard rules\n\n- never X\n').errors, []);
  assert.match(parseAddendum('## Steps\n\n1. differently\n').errors.join(), /allowed: Hard rules/);
  assert.match(parseAddendum('intro\n## Acceptance\n- x\n').errors.join(), /before the first ## section/);
  const long = `## Verification\n${'- x\n'.repeat(70)}`;
  assert.match(parseAddendum(long).errors.join(), /limit 60/);
  assert.match(parseAddendum('## Acceptance\n{{variable}}\n').errors.join(), /reserved/);
});

test('every example config is valid', () => {
  const dir = join(KIT_ROOT, 'examples');
  for (const name of readdirSync(dir)) {
    const { errors } = loadProject(join(dir, name, 'config.json'));
    assert.deepEqual(errors, [], name);
  }
});
