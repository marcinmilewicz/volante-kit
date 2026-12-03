import assert from 'node:assert/strict';
import { test } from 'node:test';
import { render } from '../lib/template.mjs';

const ctx = { a: { on: true, off: false, name: 'x', list: ['p', 'q'], empty: [] } };

test('variable, if/else and negation', () => {
  assert.equal(render('{{a.name}}', ctx), 'x');
  assert.equal(render('{{#if a.on}}T{{else}}F{{/if}}', ctx), 'T');
  assert.equal(render('{{#if a.off}}T{{else}}F{{/if}}', ctx), 'F');
  assert.equal(render('{{#if !a.off}}T{{/if}}', ctx), 'T');
  assert.equal(render('{{#if a.empty}}T{{else}}F{{/if}}', ctx), 'F');
});

test('nested if and each', () => {
  const tpl = '{{#if a.on}}[{{#if a.off}}no{{else}}{{#each a.list}}<{{.}}>{{/each}}{{/if}}]{{/if}}';
  assert.equal(render(tpl, ctx), '[<p><q>]');
});

test('a block tag alone on its line disappears with the line', () => {
  const tpl = 'a\n{{#if a.off}}\nhidden\n{{/if}}\nb\n';
  assert.equal(render(tpl, ctx), 'a\nb\n');
});

test('an unknown variable and an unclosed block are errors', () => {
  assert.throws(() => render('{{a.missing}}', ctx), /unknown variable/);
  assert.throws(() => render('{{#if a.on}}x', ctx), /unclosed/);
  assert.throws(() => render('{{a.list}}', ctx), /is not text/);
});
