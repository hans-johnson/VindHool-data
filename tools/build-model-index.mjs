#!/usr/bin/env node
/** 从 fleet.json 生成紧凑车型分布索引 data/model-index.json。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fleet = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fleet.json'), 'utf8'));
const vehicles = fleet.vehicles || {};
const models = new Map();

for (const recs of Object.values(vehicles)) {
  if (!Array.isArray(recs)) continue;
  const perModel = new Map();
  for (const rec of recs) {
    if (!rec || typeof rec !== 'object') continue;
    const model = String(rec.model || '').trim();
    if (!model) continue;
    if (!perModel.has(model)) perModel.set(model, { cities: new Set(), depots: new Set() });
    const info = perModel.get(model);
    if (rec.city) info.cities.add(String(rec.city).trim());
    if (rec.depot) info.depots.add(String(rec.depot).trim());
  }
  for (const [model, info] of perModel) {
    if (!models.has(model)) models.set(model, { count: 0, cities: new Map(), depots: new Map() });
    const entry = models.get(model);
    entry.count += 1;
    for (const city of info.cities) entry.cities.set(city, (entry.cities.get(city) || 0) + 1);
    for (const depot of info.depots) entry.depots.set(depot, (entry.depots.get(depot) || 0) + 1);
  }
}

const byDesc = (m) => Object.fromEntries([...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
const sorted = [...models].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));

const out = {
  builtAt: new Date().toISOString(),
  source: 'VindHool fleet.json',
  coverage: fleet.coverage || null,
  models: {},
};
for (const [model, entry] of sorted) {
  out.models[model] = {
    count: entry.count,
    cities: byDesc(entry.cities),
    depots: byDesc(entry.depots),
  };
}

fs.writeFileSync(path.join(ROOT, 'data', 'model-index.json'), JSON.stringify(out), 'utf8');
console.log(`model-index: ${sorted.length} models`);
