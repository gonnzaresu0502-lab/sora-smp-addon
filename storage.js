import { world } from "@minecraft/server";

const LEGACY_KEY = "sora:data";
const META_KEY = "sora:meta";
const teamKey = (id) => `sora:team:${id}`;
const cache = new Map();

function readMeta() {
  const raw = world.getDynamicProperty(META_KEY);
  if (raw) {
    try { return JSON.parse(raw); } catch {}
  }
  const legacy = world.getDynamicProperty(LEGACY_KEY);
  if (legacy) {
    try {
      const old = JSON.parse(legacy);
      const ids = Object.keys(old.teams ?? {});
      for (const id of ids) {
        const json = JSON.stringify(old.teams[id]);
        world.setDynamicProperty(teamKey(id), json);
        cache.set(id, json);
      }
      const meta = { next: old.next ?? 0, ids };
      world.setDynamicProperty(META_KEY, JSON.stringify(meta));
      world.setDynamicProperty(LEGACY_KEY, undefined);
      return meta;
    } catch {}
  }
  return { next: 0, ids: [] };
}

export function load() {
  const meta = readMeta();
  const teams = {};
  for (const id of meta.ids) {
    const raw = world.getDynamicProperty(teamKey(id));
    if (!raw) continue;
    try {
      teams[id] = JSON.parse(raw);
      cache.set(id, raw);
    } catch {}
  }
  return { next: meta.next ?? 0, teams };
}

export function save(d) {
  const prevIds = new Set(readMeta().ids);
  const nextIds = Object.keys(d.teams ?? {});
  const nextSet = new Set(nextIds);

  for (const id of prevIds) {
    if (!nextSet.has(id)) {
      world.setDynamicProperty(teamKey(id), undefined);
      cache.delete(id);
    }
  }
  for (const id of nextIds) {
    const json = JSON.stringify(d.teams[id]);
    if (cache.get(id) !== json) {
      try {
        world.setDynamicProperty(teamKey(id), json);
        cache.set(id, json);
      } catch (e) {
        world.sendMessage(`§c【保存エラー】国(${id})のデータが大きすぎます: ${e}`);
      }
    }
  }
  const metaJson = JSON.stringify({ next: d.next ?? 0, ids: nextIds });
  if (world.getDynamicProperty(META_KEY) !== metaJson) {
    world.setDynamicProperty(META_KEY, metaJson);
  }
}
