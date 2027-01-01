#!/usr/bin/env node
// Merge the uinaf overlay into the upstream router-for-me/models catalogs.
//
//   node scripts/apply-overlay.mjs --upstream <dir> --overlay <dir> --out <dir>
//
// Upstream wins: an overlay entry whose id (or slug) already exists upstream is
// skipped and reported, so the overlay can be pruned once upstream catches up.
// An overlay entry may carry `_after: "<id>"` to choose its position; the key is
// stripped from the output. Entries without an anchor go to the end of the
// section. Codex client entries are placed by their upstream `priority`.
// `overrides.json` corrects fields on upstream entries, keyed by catalog file;
// see applyOverrides.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export function mergeSections(upstream, overlay) {
  const out = structuredClone(upstream);
  const skipped = [];
  const added = [];
  for (const [section, entries] of Object.entries(overlay)) {
    if (!Array.isArray(out[section])) {
      throw new Error(`overlay section ${section} does not exist upstream`);
    }
    for (const raw of entries) {
      const { _after: after, ...entry } = raw;
      const ids = out[section].map((m) => m.id);
      if (ids.includes(entry.id)) {
        skipped.push(`${section}/${entry.id}`);
        continue;
      }
      let index = out[section].length;
      if (after !== undefined) {
        const anchor = ids.indexOf(after);
        if (anchor === -1) {
          throw new Error(`overlay ${section}/${entry.id}: anchor ${after} not found`);
        }
        index = anchor + 1;
      }
      out[section].splice(index, 0, entry);
      added.push(`${section}/${entry.id}`);
    }
  }
  return { merged: out, added, skipped };
}

// Overrides replace top-level fields of upstream entries, keyed by section and
// id. An override is reported for pruning once upstream carries the same values
// or drops the entry.
export function applyOverrides(catalog, overrides) {
  const out = structuredClone(catalog);
  const applied = [];
  const stale = [];
  for (const [section, entries] of Object.entries(overrides)) {
    if (!Array.isArray(out[section])) {
      throw new Error(`override section ${section} does not exist upstream`);
    }
    for (const [id, fields] of Object.entries(entries)) {
      const entry = out[section].find((m) => m.id === id);
      if (!entry || Object.entries(fields).every(([key, value]) => isDeepStrictEqual(entry[key], value))) {
        stale.push(`${section}/${id}`);
        continue;
      }
      Object.assign(entry, structuredClone(fields));
      applied.push(`${section}/${id}`);
    }
  }
  return { merged: out, applied, stale };
}

// Client entries served to Codex carry live-only fields such as the
// `base_instructions` system prompt that the openai/codex source file lacks.
// `$inherit: "<slug>"` fills every missing key from that upstream entry; keys
// set on the overlay entry win. The directive is stripped from the output.
export function mergeClientModels(upstream, overlay) {
  const out = structuredClone(upstream);
  const skipped = [];
  const added = [];
  const slugs = () => out.models.map((m) => m.slug);
  for (const raw of overlay.models ?? []) {
    const { $inherit: parent, ...own } = raw;
    if (upstream.models.some((model) => model.slug === own.slug)) {
      skipped.push(`client/${own.slug}`);
      continue;
    }
    let entry = own;
    if (parent !== undefined) {
      const base = upstream.models.find((m) => m.slug === parent);
      if (!base) {
        throw new Error(`client ${own.slug}: $inherit ${parent} not found upstream`);
      }
      entry = { ...structuredClone(base), ...own };
    }
    if (slugs().includes(entry.slug)) {
      skipped.push(`client/${entry.slug}`);
      continue;
    }
    if (typeof entry.priority !== 'number') {
      throw new Error(`client ${entry.slug}: priority is required for placement`);
    }
    let index = out.models.findIndex((m) => typeof m.priority === 'number' && m.priority > entry.priority);
    if (index === -1) index = out.models.length;
    out.models.splice(index, 0, entry);
    added.push(`client/${entry.slug}`);
  }
  return { merged: out, added, skipped };
}

// The gateway uses this entry as the template for custom models, so it outlives the model.
const clientTemplate = 'gpt-5.5';

// `removed.json` lists retired models by provider. `codex` covers every plan
// (codex-free, codex-pro, ...) and the client entries.
export function removeModels(name, catalog, removed) {
  const out = structuredClone(catalog);
  const dropped = [];
  for (const [provider, ids] of Object.entries(removed)) {
    const keep = (key) => (model) => {
      if (!ids.includes(model[key]) || (key === 'slug' && model.slug === clientTemplate)) return true;
      dropped.push(`${provider}/${model[key]}`);
      return false;
    };
    if (name === 'models.json') {
      const sections = Object.keys(out).filter((s) => s === provider || s.startsWith(`${provider}-`));
      if (sections.length === 0) throw new Error(`removed provider ${provider} does not exist upstream`);
      for (const section of sections) out[section] = out[section].filter(keep('id'));
    } else if (name === 'codex_client_models.json' && provider === 'codex') {
      out.models = out.models.filter(keep('slug'));
    }
  }
  return { merged: out, dropped: [...new Set(dropped)] };
}

// Catalog files and how overlay additions merge into them; null passes through.
const files = {
  'models.json': mergeSections,
  'codex_client_models.json': mergeClientModels,
  'devin_models.json': null,
};

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function readOptionalJson(path) {
  try {
    return await readJson(path);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function write(path, value) {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function main(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 2) args.set(argv[i], argv[i + 1]);
  const upstream = args.get('--upstream');
  const overlay = args.get('--overlay');
  const out = args.get('--out');
  if (!upstream || !overlay || !out) {
    throw new Error('usage: apply-overlay.mjs --upstream <dir> --overlay <dir> --out <dir>');
  }
  await mkdir(out, { recursive: true });
  const report = { added: [], skipped: [], overridden: [], gone: [] };
  const removed = await readOptionalJson(join(overlay, '..', 'removed.json'));
  const overrides = await readOptionalJson(join(overlay, 'overrides.json'));
  for (const name of Object.keys(overrides)) {
    if (!(name in files) || name === 'codex_client_models.json') {
      throw new Error(`overrides for ${name} are not supported`);
    }
  }
  for (const [name, merge] of Object.entries(files)) {
    const base = await readJson(join(upstream, name));
    let catalog = base;
    if (merge) {
      const result = merge(base, await readOptionalJson(join(overlay, name)));
      catalog = result.merged;
      report.added.push(...result.added);
      report.skipped.push(...result.skipped);
    }
    if (overrides[name]) {
      const corrected = applyOverrides(catalog, overrides[name]);
      catalog = corrected.merged;
      report.overridden.push(...corrected.applied);
      report.skipped.push(...corrected.stale);
    }
    const pruned = removeModels(name, catalog, removed);
    await write(join(out, name), pruned.merged);
    if (name === 'models.json') {
      report.gone = Object.entries(removed)
        .flatMap(([provider, ids]) => ids.map((id) => `${provider}/${id}`))
        .filter((id) => !pruned.dropped.includes(id) && !id.endsWith(`/${clientTemplate}`));
    }
  }
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await main(process.argv.slice(2));
  console.log(`added: ${report.added.join(', ') || 'none'}`);
  console.log(`overridden: ${report.overridden.join(', ') || 'none'}`);
  if (report.gone.length > 0) {
    console.log(`no longer upstream, prune from removed.json: ${report.gone.join(', ')}`);
  }
  if (report.skipped.length > 0) {
    console.log(`already upstream, prune from overlay: ${report.skipped.join(', ')}`);
  }
}
