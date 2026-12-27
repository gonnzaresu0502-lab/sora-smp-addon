import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { load, save } from "./storage.js";
import { autoBuildSpec, autoConstruct } from "./build.js";

const FREE_MIN = 3, FREE_MAX = 40;
const ZONE_MIN = 9, ZONE_MAX = 60;
const ZONE_PRICE = 1;                // 区画指定1マスあたりの費用
const ZONE_CHECK_TICKS = 600;        // 30秒ごと（テスト中は 100 などに）

const FREE_TYPES = [
  { type: "house", label: "住宅", fee: 100 },
  { type: "shop", label: "商店", fee: 200 },
  { type: "farm", label: "農場", fee: 150 },
  { type: "park", label: "公園", fee: 100 },
  { type: "hospital", label: "病院", fee: 300 },
  { type: "school", label: "学校", fee: 250 },
  { type: "factory_s", label: "工場", fee: 300 },
];

const ZONE_TYPES = {
  res: { name: "住宅区", kinds: ["house", "apartment", "mansion"], p: "minecraft:villager_happy" },
  com: { name: "商業区", kinds: ["shop"], p: "minecraft:heart" },
  ind: { name: "工業区", kinds: ["factory_s"], p: "minecraft:basic_smoke_particle" },
  park: { name: "公園区", kinds: ["park"], p: "minecraft:villager_happy" },
};

const canBuild = (t, p) => {
  const m = t.members[p.id];
  if (!m) return false;
  if (m.role === "市長") return true;
  return !m.temp && !!(t.roles?.[m.role]?.build ?? m.role === "建設担当");
};
const sayTo = (t, msg) => {
  for (const p of world.getAllPlayers()) if (t.members[p.id]) p.sendMessage(`【${t.name}】${msg}`);
};
const overlaps = (a, b) => a.x1 <= b.x2 && a.x2 >= b.x1 && a.z1 <= b.z2 && a.z2 >= b.z1;
const inOwnedIsland = (fp, t) => {
  const islands = [
    { center: t.center, reach: t.reach ?? 36 },
    ...(t.annexed ?? []).map((a) => ({ center: a.center, reach: a.reach ?? 36 })),
  ];
  return islands.some(({ center, reach }) => {
    const lim = Math.max(36, reach + 4);
    return Math.abs(fp.x1 - center.x) <= lim && Math.abs(fp.x2 - center.x) <= lim &&
      Math.abs(fp.z1 - center.z) <= lim && Math.abs(fp.z2 - center.z) <= lim;
  });
};
async function show(player, form) {
  for (let i = 0; i < 60; i++) {
    const res = await form.show(player);
    if (res.cancelationReason !== "UserBusy") return res;
    await system.waitTicks(10);
  }
  return { canceled: true };
}

function statsForFree(type, area) {
  const a = Math.max(9, area);
  switch (type) {
    case "house": return { cap: Math.max(2, Math.min(80, Math.round(a / 16))), upkeep: Math.max(3, Math.round(a * 0.08)) };
    case "shop": return { jobs: Math.max(3, Math.min(30, Math.round(a / 14))), sales: Math.max(10, Math.min(120, Math.round(a * 0.35))), upkeep: Math.max(10, Math.round(a * 0.2)) };
    case "farm": return { jobs: Math.max(3, Math.min(25, Math.round(a / 22))), sales: Math.max(8, Math.min(80, Math.round(a * 0.16))), upkeep: Math.max(6, Math.round(a * 0.08)) };
    case "park": return { upkeep: Math.max(5, Math.round(a * 0.06)) };
    case "hospital": return { jobs: Math.max(5, Math.min(30, Math.round(a / 18))), upkeep: Math.max(30, Math.round(a * 0.4)) };
    case "school": return { jobs: Math.max(4, Math.min(24, Math.round(a / 22))), upkeep: Math.max(25, Math.round(a * 0.3)) };
    case "factory_s": return { jobs: Math.max(6, Math.min(40, Math.round(a / 12))), sales: Math.max(15, Math.min(150, Math.round(a * 0.35))), upkeep: Math.max(25, Math.round(a * 0.35)) };
    default: return { upkeep: 10 };
  }
}

// ---------- 2点選択セッション ----------
const sessions = new Map();

function drawBox(dim, x1, x2, z1, z2, y, particle) {
  const step = Math.max(2, Math.floor(((x2 - x1) + (z2 - z1)) / 24));
  const dot = (x, z) => { try { dim.spawnParticle(particle, { x, y, z }); } catch {} };
  for (let x = x1; x <= x2 + 1; x += step) { dot(x, z1); dot(x, z2 + 1); }
  for (let z = z1; z <= z2 + 1; z += step) { dot(x1, z); dot(x2 + 1, z); }
}

system.runInterval(() => {
  for (const [pid, s] of sessions) {
    const p = world.getAllPlayers().find((x) => x.id === pid);
    if (!p || !p.isValid) { sessions.delete(pid); continue; }
    const cx = Math.floor(p.location.x), cz = Math.floor(p.location.z), gy = Math.floor(p.location.y) - 1;
    if (!s.c1) {
      try { p.dimension.spawnParticle("minecraft:villager_happy", { x: cx + 0.5, y: gy + 1.3, z: cz + 0.5 }); } catch {}
      p.onScreenDisplay.setActionBar(`${s.mode === "free" ? "自作建物" : "区画"}：1つ目の角でコンパス　しゃがみ＋コンパス：やめる`);
    } else {
      const x1 = Math.min(s.c1.x, cx), x2 = Math.max(s.c1.x, cx), z1 = Math.min(s.c1.z, cz), z2 = Math.max(s.c1.z, cz);
      drawBox(p.dimension, x1, x2, z1, z2, s.c1.y + 1.2, "minecraft:villager_happy");
      p.onScreenDisplay.setActionBar(`${x2 - x1 + 1}×${z2 - z1 + 1}マス　コンパス：決定　しゃがみ＋コンパス：やめる`);
    }
  }
}, 8);

async function finishFree(player, s, c2) {
  const d = load(), t = d.teams[s.team];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const x1 = Math.min(s.c1.x, c2.x), x2 = Math.max(s.c1.x, c2.x);
  const z1 = Math.min(s.c1.z, c2.z), z2 = Math.max(s.c1.z, c2.z);
  const sx = x2 - x1 + 1, sz = z2 - z1 + 1;
  if (sx < FREE_MIN || sz < FREE_MIN || sx > FREE_MAX || sz > FREE_MAX)
    return player.sendMessage(`サイズは ${FREE_MIN}〜${FREE_MAX}マス にしてください`);
  const fp = { x1, x2, z1, z2 };
  if (!inOwnedIsland(fp, t)) return player.sendMessage("自分の島の外です");
  if ((t.buildings ?? []).some((b) => overlaps(fp, { x1: b.x, x2: b.x + b.sx - 1, z1: b.z, z2: b.z + b.sz - 1 })))
    return player.sendMessage("他の登録済み建物と重なっています");

  const dim = world.getDimension("overworld"), gy = s.c1.y;
  let built = 0;
  for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) {
    for (let y = gy + 1; y <= gy + 8; y++) {
      const blk = dim.getBlock({ x, y, z });
      if (blk && !blk.isAir) { built++; break; }
    }
  }
  if (built < 4) return player.sendMessage("この範囲に建物がほとんどありません（先にブロックで建ててね）");

  const area = sx * sz;
  const f = player.getViewDirection();
  const face = Math.abs(f.x) > Math.abs(f.z) ? [Math.sign(f.x), 0] : [0, Math.sign(f.z)];
  const res = await show(player, new ModalFormData().title("自作建物の登録")
    .textField(`建物の名前（${sx}×${sz}）`, "マイホーム")
    .dropdown("種類", FREE_TYPES.map((x) => `${x.label}（登録料 ${x.fee}円）`)));
  if (res.canceled) return;
  const info = FREE_TYPES[res.formValues[1]];
  const label = String(res.formValues[0]).trim().slice(0, 14) || `自作${info.label}`;
  const d2 = load(), t2 = d2.teams[s.team];
  if (!t2 || !canBuild(t2, player)) return;
  if (t2.money < info.fee) return player.sendMessage(`国庫が足りません（${info.fee}円）`);

  const st = statsForFree(info.type, area);
  t2.money -= info.fee;
  (t2.buildings ??= []).push({
    type: info.type, custom: true, label,
    x: x1, y: gy, z: z1, sx, sz, f: face,
    fee: info.fee, ...st,
  });
  save(d2);
  player.sendMessage(`「${label}」（${info.label}）を登録しました！（-${info.fee}円）`);
}

async function finishZone(player, s, c2) {
  const d = load(), t = d.teams[s.team];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const x1 = Math.min(s.c1.x, c2.x), x2 = Math.max(s.c1.x, c2.x);
  const z1 = Math.min(s.c1.z, c2.z), z2 = Math.max(s.c1.z, c2.z);
  const sx = x2 - x1 + 1, sz = z2 - z1 + 1;
  if (sx < ZONE_MIN || sz < ZONE_MIN || sx > ZONE_MAX || sz > ZONE_MAX)
    return player.sendMessage(`区画のサイズは ${ZONE_MIN}〜${ZONE_MAX}マス にしてください`);
  const fp = { x1, x2, z1, z2 };
  if (!inOwnedIsland(fp, t)) return player.sendMessage("自分の島の外です");
  if ((t.zones ?? []).some((z) => overlaps(fp, { x1: z.x1, x2: z.x2, z1: z.z1, z2: z.z2 })))
    return player.sendMessage("他の区画と重なっています");

  const price = sx * sz * ZONE_PRICE;
  const zKeys = Object.keys(ZONE_TYPES);
  const res = await show(player, new ModalFormData().title("区画の指定")
    .dropdown(`種類（費用 ${price}円）`, zKeys.map((k) => ZONE_TYPES[k].name)));
  if (res.canceled) return;
  const kind = zKeys[res.formValues[0]];
  const d2 = load(), t2 = d2.teams[s.team];
  if (!t2 || !canBuild(t2, player)) return;
  if (t2.money < price) return player.sendMessage(`国庫が足りません（${price}円）`);

  t2.money -= price;
  (t2.zones ??= []).push({ kind, x1, x2, z1, z2, y: s.c1.y });
  save(d2);
  player.sendMessage(`${ZONE_TYPES[kind].name}（${sx}×${sz}）を指定しました（-${price}円）`);
}

// main.js から呼ぶ：コンパスを使った時、選択中なら true
export function zoneUse(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  if (player.isSneaking) {
    sessions.delete(player.id);
    player.sendMessage("選択をやめました");
    return true;
  }
  const cur = { x: Math.floor(player.location.x), y: Math.floor(player.location.y) - 1, z: Math.floor(player.location.z) };
  if (!s.c1) {
    s.c1 = cur;
    player.sendMessage("1つ目の角を決めました。反対の角へ歩いてコンパスで決定します");
    return true;
  }
  sessions.delete(player.id);
  if (s.mode === "free") finishFree(player, s, cur);
  else finishZone(player, s, cur);
  return true;
}

// ---------- 区画の自動発展（30秒ごと） ----------
function findSpotInZone(dim, t, z, spec) {
  const busy = [
    ...(t.buildings ?? []).map((b) => ({ x1: b.x, x2: b.x + b.sx - 1, z1: b.z, z2: b.z + b.sz - 1 })),
    ...(t.buildingJobs ?? []).map((j) => ({ x1: j.x, x2: j.x + j.sx - 1, z1: j.z, z2: j.z + j.sz - 1 })),
  ];
  for (let bx = z.x1; bx <= z.x2 - spec.w + 1; bx += 2) {
    for (let bz = z.z1; bz <= z.z2 - spec.d + 1; bz += 2) {
      const fp = { x1: bx, x2: bx + spec.w - 1, z1: bz, z2: bz + spec.d - 1 };
      if (busy.some((b) => overlaps(fp, b))) continue;
      let ok = true;
      for (let x = fp.x1; x <= fp.x2 && ok; x += 2) {
        for (let zz = fp.z1; zz <= fp.z2 && ok; zz += 2) {
          const g = dim.getBlock({ x, y: z.y, z: zz });
          const up = dim.getBlock({ x, y: z.y + 1, z: zz });
          if (!g || g.isAir || g.isLiquid || !up || !up.isAir) ok = false;
        }
      }
      if (ok) return { bx, bz };
    }
  }
  return null;
}

system.runInterval(() => {
  const d = load(), dim = world.getDimension("overworld");
  let changed = false;
  for (const t of Object.values(d.teams)) {
    if (t.zoneAuto === false || !t.zones?.length) continue;
    for (const z of t.zones) {
      const zt = ZONE_TYPES[z.kind];
      if (!zt) continue;
      const pick = zt.kinds[Math.floor(Math.random() * zt.kinds.length)];
      const spec = autoBuildSpec(pick);
      if (!spec || t.money < spec.cost) continue;
      const spot = findSpotInZone(dim, t, z, spec);
      if (!spot) continue;
      const ax = spot.bx + (spec.w - 1) - (spec.w >> 1);
      const az = spot.bz;
      t.money -= spec.cost;
      (t.buildings ??= []).push({
        type: pick, x: spot.bx, y: z.y, z: spot.bz, sx: spec.w, sz: spec.d, f: [0, 1],
      });
      autoConstruct(pick, ax, az, z.y, { x: 0, z: 1 }, t.name);
      sayTo(t, `${zt.name}に${spec.name}が自動で建ちました！（-${spec.cost}円）`);
      changed = true;
      break;
    }
  }
  if (changed) save(d);
}, ZONE_CHECK_TICKS);

// ---------- メニュー ----------
function previewZones(player, t) {
  const zones = t.zones ?? [];
  if (!zones.length) return player.sendMessage("区画がまだありません");
  const dim = player.dimension;
  let count = 0;
  const id = system.runInterval(() => {
    for (const z of zones) {
      const p = ZONE_TYPES[z.kind]?.p ?? "minecraft:villager_happy";
      drawBox(dim, z.x1, z.x2, z.z1, z.z2, z.y + 1.2, p);
    }
    if (++count >= 10) system.clearRun(id);
  }, 20);
  player.sendMessage("区画の枠を10秒間表示します");
}

export async function zoneMenu(player, id) {
  const t = load().teams[id];
  if (!canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const auto = t.zoneAuto !== false;
  const customCount = (t.buildings ?? []).filter((b) => b.custom).length;
  const res = await show(player, new ActionFormData().title("自作建物・区画")
    .body(`自作登録：${customCount}件／区画：${(t.zones ?? []).length}個\n自動発展：${auto ? "ON" : "OFF"}`)
    .button("自作建物を登録する")
    .button("自作建物の登録を外す")
    .button("区画を指定する（1円/マス）")
    .button(`自動発展を切り替える（今：${auto ? "ON" : "OFF"}）`)
    .button("区画の枠を見る（10秒）")
    .button("区画を削除する"));
  if (res.canceled) return;

  if (res.selection === 0) {
    sessions.set(player.id, { mode: "free", team: id, c1: null });
    return player.sendMessage("建物の1つ目の角に立って、コンパスを使ってください");
  }
  if (res.selection === 1) {
    const customs = (t.buildings ?? []).map((b, i) => ({ b, i })).filter((x) => x.b.custom);
    if (!customs.length) return player.sendMessage("登録された自作建物はありません");
    const f = new ActionFormData().title("登録を外す").body("どれを外しますか？（ブロックは残ります）");
    customs.forEach(({ b }) => f.button(`${b.label}（${b.sx}×${b.sz}）`));
    const r = await show(player, f);
    if (r.canceled) return;
    const d2 = load(), t2 = d2.teams[id];
    const target = customs[r.selection].b;
    const idx = (t2.buildings ?? []).findIndex((b) => b.custom && b.x === target.x && b.z === target.z && b.label === target.label);
    if (idx >= 0) { t2.buildings.splice(idx, 1); save(d2); player.sendMessage("登録を外しました"); }
    return;
  }
  if (res.selection === 2) {
    sessions.set(player.id, { mode: "zone", team: id, c1: null });
    return player.sendMessage("区画の1つ目の角に立って、コンパスを使ってください");
  }
  if (res.selection === 3) {
    const d2 = load(), t2 = d2.teams[id];
    t2.zoneAuto = t2.zoneAuto === false;
    save(d2);
    return player.sendMessage(`区画の自動発展を ${t2.zoneAuto ? "ON" : "OFF"} にしました`);
  }
  if (res.selection === 4) return previewZones(player, t);
  if (res.selection === 5) {
    const zones = t.zones ?? [];
    if (!zones.length) return player.sendMessage("削除できる区画はありません");
    const f = new ActionFormData().title("区画を削除").body("どれを削除しますか？（建った建物は残ります）");
    zones.forEach((z) => f.button(`${ZONE_TYPES[z.kind]?.name ?? z.kind}（${z.x2 - z.x1 + 1}×${z.z2 - z.z1 + 1}）`));
    const r = await show(player, f);
    if (r.canceled) return;
    const d2 = load(), t2 = d2.teams[id];
    t2.zones.splice(r.selection, 1);
    save(d2);
    player.sendMessage("区画を削除しました");
  }
}
