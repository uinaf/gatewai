import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { applyOverrides, mergeClientModels, mergeSections, removeModels } from './apply-overlay.mjs';

const upstream = {
  claude: [{ id: 'claude-opus-5' }, { id: 'claude-sonnet-5' }],
  'codex-pro': [{ id: 'gpt-5.5' }, { id: 'gpt-6-astra' }],
};

test('places an anchored entry after its anchor and strips the anchor key', () => {
  const { merged, added } = mergeSections(upstream, {
    claude: [{ _after: 'claude-opus-5', id: 'claude-opus-5-5' }],
  });
  assert.deepEqual(merged.claude.map((m) => m.id), ['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5']);
  assert.equal('_after' in merged.claude[1], false);
  assert.deepEqual(added, ['claude/claude-opus-5-5']);
});

test('appends when no anchor is given and skips ids upstream already has', () => {
  const { merged, skipped } = mergeSections(upstream, {
    'codex-pro': [{ id: 'gpt-6-astra' }, { id: 'gpt-6-sol' }],
  });
  assert.deepEqual(merged['codex-pro'].map((m) => m.id), ['gpt-5.5', 'gpt-6-astra', 'gpt-6-sol']);
  assert.deepEqual(skipped, ['codex-pro/gpt-6-astra']);
});

test('rejects unknown sections and missing anchors', () => {
  assert.throws(() => mergeSections(upstream, { kimi: [{ id: 'x' }] }), /does not exist upstream/);
  assert.throws(() => mergeSections(upstream, { claude: [{ _after: 'nope', id: 'x' }] }), /anchor nope not found/);
});

test('client models inherit missing fields from an upstream entry', () => {
  const base = { models: [{ slug: 'gpt-6-astra', priority: 1, base_instructions: 'prompt', shell_type: 'a' }] };
  const { merged } = mergeClientModels(base, {
    models: [{ $inherit: 'gpt-6-astra', slug: 'gpt-6-sol', priority: 2, shell_type: 'b' }],
  });
  assert.deepEqual(merged.models[1], { slug: 'gpt-6-sol', priority: 2, base_instructions: 'prompt', shell_type: 'b' });
  assert.throws(() => mergeClientModels(base, { models: [{ $inherit: 'nope', slug: 'x', priority: 9 }] }), /not found upstream/);
});

test('client models are placed by priority and deduplicated by slug', () => {
  const base = { models: [{ slug: 'gpt-6-astra', priority: 1 }, { slug: 'gpt-5.6-sol', priority: 4 }] };
  const { merged, skipped } = mergeClientModels(base, {
    models: [{ slug: 'gpt-6-sol', priority: 2 }, { slug: 'gpt-5.6-sol', priority: 4 }, { slug: 'tail', priority: 99 }, { $inherit: 'gpt-6-astra' }],
  });
  assert.deepEqual(merged.models.map((m) => m.slug), ['gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-sol', 'tail']);
  assert.deepEqual(skipped, ['client/gpt-5.6-sol', 'client/gpt-6-astra']);
  assert.throws(() => mergeClientModels(base, { models: [{ slug: 'x' }] }), /priority is required/);
});

test('overrides replace fields and report entries upstream has caught up with or dropped', () => {
  const catalog = { claude: [{ id: 'claude-sonnet-5', context_length: 200000, max_completion_tokens: 64000 }] };
  const { merged, applied, stale } = applyOverrides(catalog, {
    claude: { 'claude-sonnet-5': { context_length: 1000000 }, gone: { context_length: 1 } },
  });
  assert.deepEqual(merged.claude[0], { id: 'claude-sonnet-5', context_length: 1000000, max_completion_tokens: 64000 });
  assert.deepEqual(applied, ['claude/claude-sonnet-5']);
  assert.deepEqual(stale, ['claude/gone']);
  assert.deepEqual(applyOverrides(merged, { claude: { 'claude-sonnet-5': { context_length: 1000000 } } }).stale, ['claude/claude-sonnet-5']);
  assert.throws(() => applyOverrides(catalog, { kimi: {} }), /does not exist upstream/);
});

test('upstream client models win even when their old inheritance template is gone', () => {
  const base = { models: [{ slug: 'adopted-model', priority: 1, base_instructions: 'upstream prompt' }] };
  const { merged, added, skipped } = mergeClientModels(base, {
    models: [{ slug: 'adopted-model', $inherit: 'retired-template', priority: 2 }],
  });
  assert.deepEqual(merged, base);
  assert.deepEqual(added, []);
  assert.deepEqual(skipped, ['client/adopted-model']);
});

test('duplicate overlay client models still reject missing inheritance templates', () => {
  const base = { models: [{ slug: 'existing-model', priority: 1 }] };
  assert.throws(() => mergeClientModels(base, {
    models: [
      { slug: 'new-model', priority: 2 },
      { slug: 'new-model', $inherit: 'retired-template' },
    ],
  }), /\$inherit retired-template not found upstream/);
});

test('removed models leave every plan and the client list, except the client template', () => {
  const removed = { codex: ['gpt-5.5', 'gpt-6-sol'], xai: ['grok-4.6'] };
  const { merged, dropped } = removeModels({
    'codex-free': [{ id: 'gpt-5.5' }, { id: 'gpt-6-luna' }],
    'codex-pro': [{ id: 'gpt-6-sol' }, { id: 'gpt-5.5' }],
    xai: [{ id: 'grok-4.6' }, { id: 'grok-4.7' }],
    copilot: [{ id: 'gpt-6-sol' }],
  }, removed);
  assert.deepEqual(merged, {
    'codex-free': [{ id: 'gpt-6-luna' }], 'codex-pro': [], xai: [{ id: 'grok-4.7' }], copilot: [{ id: 'gpt-6-sol' }],
  });
  assert.deepEqual(dropped.sort(), ['codex/gpt-5.5', 'codex/gpt-6-sol', 'xai/grok-4.6']);
  const client = { models: [{ slug: 'gpt-5.5' }, { slug: 'gpt-6-sol' }] };
  assert.deepEqual(removeModels(client, removed).merged.models, [{ slug: 'gpt-5.5' }]);
  const devin = { devin: [{ id: 'swe-1-6' }, { id: 'swe-2' }] };
  assert.deepEqual(removeModels(devin, { devin: ['swe-1-6'] }).merged, { devin: [{ id: 'swe-2' }] });
});

test('the committed catalog has no removed model', async () => {
  const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
  const removed = await read('removed.json');
  for (const file of ['models', 'codex_client_models', 'devin_models']) {
    assert.deepEqual(removeModels(await read(`models/${file}.json`), removed).dropped, [], 'run catalog/refresh.sh');
  }
});

test('the committed catalog includes every overlay model', async () => {
  const read = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
  const built = 'models/';
  const [models, overlay] = [await read(`${built}models.json`), await read('overlay/models.json')];
  for (const [section, entries] of Object.entries(overlay)) {
    for (const { id } of entries) assert.ok(models[section].some((m) => m.id === id), `run catalog/refresh.sh: ${section}/${id}`);
  }
  const [client, clientOverlay] = [await read(`${built}codex_client_models.json`), await read('overlay/codex_client_models.json')];
  for (const { slug } of clientOverlay.models) assert.ok(client.models.some((m) => m.slug === slug), `run catalog/refresh.sh: ${slug}`);
});
