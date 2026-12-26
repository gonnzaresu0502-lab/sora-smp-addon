import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { autoBuildSpec, autoConstruct } from "./build.js";

const ZONE_CHECK_TICKS = 600; // 30秒ごとに自動発展（テスト中は 100 に）
const FREE_MIN = 3, FREE_MAX = 40;
const ZONE_MIN = 9, ZONE_MAX = 60;
const ZONE_FEE_PER_CELL = 1;  // ゾーン設定の登録料（1マス1円）
const PASS = new Set(["minecraft:short_grass", "minecraft:tall_grass", "minecraft:fern",
  "minecraft:large_fern", "minecraft:snow_layer", "minecraft:dandelion", "minecraft:poppy"]);

const FREE_TYPES = [
  { type: "house", name: "住宅", rate: 4 },
  { type: "shop", name: "商店・商業", rate: 5 },
  { type: "farm", name: "農場", rate: 3 },
  { type: "park", name: "公園", rate: 2 },
  { type: "hospital", name: "病院", rate: 6 },
  { type: "school", name: "学校", rate: 6 },
  { type: "factory_s", name: "工場・工業", rate: 5 },
];
const ZONE_TYPES = [
  { kind: "res", name: "住宅区", color: "minecraft:villager_happy", picks: ["mansion", "apartment", "house"] },
  { kind: "com", name: "商業区", color: "minecraft:enchanting_table_particle", picks: ["shop"] },
  { kind: "ind", name: "工業区", color: "minecraft:villager_angry", picks: ["factory_s"] },
  { kind: "park", name: "公園区", color: "minecraft:heart", picks: ["park"] },
];
const ZONE_MAP = Object.fromEntries(ZONE_TYPES.map((z) => [z.kind, z]));

const load = () => JSON.parse(world.getDynamicProperty("sora:data") ?? '{"next":0,"teams":{}}');
const save = (d) => world.setDynamicProperty("sora:data", JSON.stringify(d));
const canBuild = (t, p) => {
  const m = t.members[p.id];
  if (!m) return false;
  if (m.role === "市長") return true;
  return !m.temp && !!(t.roles?.[m.role]?.build ?? m.role === "建設担当");
};
const sayTo = (t, msg) => {
  for (const p of world.getAllPlayers()) if (t.members[p.id]) p.sendMessage(`【${t.name}】${msg}`);
};
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const boxOf = (b) => ({ x1: b.x, x2: b.x + b.sx - 1, z1: b.z, z2: b.z + b.sz - 1 });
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

function calcFreeStats(ft, area) {
  const fee = area * ft.rate;
  if (ft.type === "house") {
    const cap = clamp(Math.floor(area / 12), 2, 80);
    return { fee, cap, jobs: 0, sales: 0, upkeep: Math.max(4, Math.round(cap * 1.4)) };
  }
  if (ft.type === "shop") {
    const jobs = clamp(Math.floor(area / 14), 2, 40);
    return { fee, cap: 0, jobs, sales: jobs * 4, upkeep: Math.max(8, jobs * 3) };
  }
  if (ft.type === "farm") {
    const jobs = clamp(Math.floor(area / 20), 2, 30);
    return { fee, cap: 0, jobs, sales: jobs * 3, upkeep: Math.max(6, jobs * 2) };
  }
  if (ft.type === "park") {
    return { fee, cap: 0, jobs: 0, sales: 0, upkeep: Math.max(5, Math.round(area * 0.1)) };
  }
  if (ft.type === "hospital" || ft.type === "school") {
    const jobs = clamp(Math.floor(area / 15), 3, 35);
    return { fee, cap: 0, jobs, sales: 0, upkeep: Math.max(18, jobs * 5) };
  }
  const jobs = clamp(Math.floor(area / 12), 3, 60);
  return { fee, cap: 0, jobs, sales: Math.round(jobs * 3.5), upkeep: Math.max(15, jobs * 4) };
}

function countBuiltBlocks(dim, fp, gy) {
  const sx = fp.x2 - fp.x1 + 1, sz = fp.z2 - fp.z1 + 1;
  const step = Math.max(1, Math.ceil(Math.max(sx, sz) / 10));
  let hits = 0;
  for (let x = fp.x1; x <= fp.x2; x += step) {
    for (let z = fp.z1; z <= fp.z2; z += step) {
      for (let y = gy + 1; y <= gy + 3; y++) {
        const b = dim.getBlock({ x, y, z });
        if (b && !b.isAir && !PASS.has(b.typeId)) { hits++; if (hits >= 4) return hits; }
      }
    }
  }
  return hits;
}

// ---------- 範囲選択セッション（コンパス統合） ----------
const sessions = new Map();
const showZonesUntil = new Map(); // teamId -> { playerId, until }

function curBox(s, p) {
  const px = Math.floor(p.location.x), pz = Math.floor(p.location.z);
  const a = s.corner ?? { x: px, z: pz };
  return { x1: Math.min(a.x, px), x2: Math.max(a.x, px), z1: Math.min(a.z, pz), z2: Math.max(a.z, pz) };
}
function drawRect(dim, fp, y, particle) {
  const span = Math.max(fp.x2 - fp.x1 + 1, fp.z2 - fp.z1 + 1);
  const step = Math.max(1, Math.ceil(span / 16));
  const dot = (x, z) => { try { dim.spawnParticle(particle, { x, y, z }); } catch {} };
  for (let x = fp.x1; x <= fp.x2 + 1; x += step) { dot(x, fp.z1); dot(x, fp.z2 + 1); }
  for (let z = fp.z1; z <= fp.z2 + 1; z += step) { dot(fp.x1, z); dot(fp.x2 + 1, z); }
}

system.runInterval(() => {
  const dim = world.getDimension("overworld");
  for (const [pid, s] of sessions) {
    const p = world.getAllPlayers().find((x) => x.id === pid);
    if (!p || !p.isValid) { sessions.delete(pid); continue; }
    if (s.paused) continue;
    const fp = curBox(s, p);
    const sx = fp.x2 - fp.x1 + 1, sz = fp.z2 - fp.z1 + 1;
    const max = s.mode === "free" ? FREE_MAX : ZONE_MAX;
    const min = s.mode === "free" ? FREE_MIN : ZONE_MIN;
    const ok = !s.corner || (sx >= min && sz >= min && sx <= max && sz <= max);
    drawRect(dim, fp, (s.corner ? s.gy : Math.floor(p.location.y) - 1) + 1.2,
      ok ? "minecraft:villager_happy" : "minecraft:villager_angry");
    p.onScreenDisplay.setActionBar(
      !s.corner
        ? `${s.mode === "free" ? "自由建築" : "ゾーン"}：1つ目の角でコンパス ／ しゃがみ＋コンパス：やめる`
        : `${sx}×${sz}マス　コンパス：決定 ／ しゃがみ＋コンパス：やめる`
    );
  }
  const tick = system.currentTick;
  for (const [tid, view] of showZonesUntil) {
    if (tick > view.until) { showZonesUntil.delete(tid); continue; }
    const t = load().teams[tid];
    if (!t?.zones?.length) { showZonesUntil.delete(tid); continue; }
    for (const z of t.zones) {
      drawRect(dim, boxOf(z), z.y + 1.2, ZONE_MAP[z.kind]?.color ?? "minecraft:villager_happy");
    }
  }
}, 8);

// ---------- 自由建築の確定 ----------
async function finishFree(player, s, fp) {
  const sx = fp.x2 - fp.x1 + 1, sz = fp.z2 - fp.z1 + 1, area = sx * sz;
  if (sx < FREE_MIN || sz < FREE_MIN) return player.sendMessage(`狭すぎます（最低${FREE_MIN}×${FREE_MIN}）`);
  if (sx > FREE_MAX || sz > FREE_MAX) return player.sendMessage(`広すぎます（最大${FREE_MAX}×${FREE_MAX}）`);
  const d0 = load(), t0 = d0.teams[s.team];
  if (!t0 || !inOwnedIsland(fp, t0)) return player.sendMessage("自分の島の外です");
  if ((t0.buildings ?? []).some((b) => overlaps(fp, boxOf(b))) ||
      (t0.buildingJobs ?? []).some((j) => overlaps(fp, boxOf(j)))) {
    return player.sendMessage("既存の建物（または建築中）と重なっています");
  }
  if (countBuiltBlocks(world.getDimension("overworld"), fp, s.gy) < 4) {
    return player.sendMessage("建物がほとんどありません（先にブロックを4個以上置いてください）");
  }
  const res = await show(player, new ModalFormData().title("自由建築の登録")
    .dropdown(`用途（広さ ${sx}×${sz}＝${area}マス／国庫 ${t0.money}円）`, FREE_TYPES.map((f) => `${f.name}（${area * f.rate}円）`))
    .textField("建物の名前（空欄なら用途名）", "マイホーム"));
  if (res.canceled) return;

  const ft = FREE_TYPES[res.formValues[0]];
  const stats = calcFreeStats(ft, area);
  const label = String(res.formValues[1] ?? "").trim().slice(0, 12) || `自由・${ft.name}`;
  const d = load(), t = d.teams[s.team];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  if (t.money < stats.fee) return player.sendMessage(`国庫のお金が足りません（${stats.fee}円）`);
  t.money -= stats.fee;
  (t.buildings ??= []).push({
    type: ft.type, x: fp.x1, y: s.gy, z: fp.z1, sx, sz,
    custom: true, label, cap: stats.cap, jobs: stats.jobs, sales: stats.sales, upkeep: stats.upkeep,
  });
  save(d);
  sessions.delete(player.id);
  const detail = stats.cap ? `定員${stats.cap}人` : stats.jobs ? `雇用${stats.jobs}人` : "環境アップ";
  player.sendMessage(`「${label}」を登録しました（-${stats.fee}円／${detail}／維持費${stats.upkeep}円）`);
}

// ---------- ゾーン設定の確定 ----------
async function finishZone(player, s, fp) {
  const sx = fp.x2 - fp.x1 + 1, sz = fp.z2 - fp.z1 + 1, area = sx * sz;
  if (sx < ZONE_MIN || sz < ZONE_MIN) return player.sendMessage(`狭すぎます（最低${ZONE_MIN}×${ZONE_MIN}）`);
  if (sx > ZONE_MAX || sz > ZONE_MAX) return player.sendMessage(`広すぎます（最大${ZONE_MAX}×${ZONE_MAX}）`);
  const d0 = load(), t0 = d0.teams[s.team];
  if (!t0 || !inOwnedIsland(fp, t0)) return player.sendMessage("自分の島の外です");
  if ((t0.zones ?? []).some((z) => overlaps(fp, boxOf(z)))) return player.sendMessage("他のゾーンと重なっています");
  const fee = area * ZONE_FEE_PER_CELL;
  const res = await show(player, new ModalFormData().title("ゾーンの設定")
    .dropdown(`種類（${sx}×${sz}＝${area}マス／登録料 ${fee}円）`, ZONE_TYPES.map((z) => z.name)));
  if (res.canceled) return;
  const zt = ZONE_TYPES[res.formValues[0]];
  const d = load(), t = d.teams[s.team];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  if (t.money < fee) return player.sendMessage(`国庫のお金が足りません（${fee}円）`);
  t.money -= fee;
  const zid = `${system.currentTick.toString(36)}_${Math.floor(Math.random() * 999)}`;
  (t.zones ??= []).push({ id: zid, kind: zt.kind, x: fp.x1, y: s.gy, z: fp.z1, sx, sz });
  save(d);
  sessions.delete(player.id);
  showZonesUntil.set(s.team, { until: system.currentTick + 200 });
  player.sendMessage(`${zt.name}を設定しました（-${fee}円／自動発展で建物が建ちます）`);
}

// main.js から呼ぶ：コンパスを使った時、選択中なら true
export function zoneUse(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  if (s.paused) return true;
  if (player.isSneaking) {
    sessions.delete(player.id);
    player.sendMessage("範囲選択をやめました");
    return true;
  }
  if (!s.corner) {
    s.corner = { x: Math.floor(player.location.x), z: Math.floor(player.location.z) };
    s.gy = Math.floor(player.location.y) - 1;
    player.sendMessage("1つ目の角を決めました。対角に移動してコンパスを押してください");
    return true;
  }
  const fp = curBox(s, player);
  s.paused = true;
  const task = s.mode === "free" ? finishFree(player, s, fp) : finishZone(player, s, fp);
  task.finally(() => { if (sessions.has(player.id)) s.paused = false; });
  return true;
}

// ---------- ゾーンの自動発展 ----------
function canPlaceAt(dim, t, bx, bz, y, w, d) {
  const fp = { x1: bx, x2: bx + w - 1, z1: bz, z2: bz + d - 1 };
  if ((t.buildings ?? []).some((b) => overlaps(fp, boxOf(b)))) return false;
  if ((t.buildingJobs ?? []).some((j) => overlaps(fp, boxOf(j)))) return false;
  for (let x = fp.x1; x <= fp.x2; x++) {
    for (let z = fp.z1; z <= fp.z2; z++) {
      const g = dim.getBlock({ x, y, z });
      if (!g || g.isAir || g.isLiquid) return false;
      const up = dim.getBlock({ x, y: y + 1, z });
      if (!up || (!up.isAir && !PASS.has(up.typeId))) return false;
    }
  }
  return true;
}

system.runInterval(() => {
  const online = new Set(world.getAllPlayers().map((p) => p.id));
  const d = load(), dim = world.getDimension("overworld");
  let changed = false;
  for (const t of Object.values(d.teams)) {
    if (t.collapsed || t.zoneAuto === false || !t.zones?.length) continue;
    if (!Object.keys(t.members).some((m) => online.has(m))) continue;
    let built = false;
    for (const z of t.zones) {
      if (built) break;
      const zt = ZONE_MAP[z.kind];
      if (!zt) continue;
      // 予算内で建てられる候補から選ぶ（住宅区はランダム性あり）
      const affordable = zt.picks.filter((k) => {
        const sp = autoBuildSpec(k);
        return sp && t.money >= sp.cost && z.sx >= sp.w && z.sz >= sp.d;
      });
      if (!affordable.length) continue;
      const kind = affordable[Math.floor(Math.random() * affordable.length)];
      const sp = autoBuildSpec(kind);
      for (let bx = z.x; bx + sp.w - 1 <= z.x + z.sx - 1; bx += 2) {
        for (let bz = z.z; bz + sp.d - 1 <= z.z + z.sz - 1; bz += 2) {
          if (!canPlaceAt(dim, t, bx, bz, z.y, sp.w, sp.d)) continue;
          const ax = bx + (sp.w - 1) - (sp.w >> 1), az = bz;
          const f = { x: 0, z: 1 };
          t.money -= sp.cost;
          (t.buildings ??= []).push({
            type: kind, x: bx, y: z.y, z: bz, sx: sp.w, sz: sp.d, f: [f.x, f.z], zoned: true,
          });
          autoConstruct(kind, ax, az, z.y, f, t.name);
          sayTo(t, `${zt.name}に${sp.name}が建ちました！（-${sp.cost}円）`);
          changed = true; built = true;
          break;
        }
        if (built) break;
      }
    }
  }
  if (changed) save(d);
}, ZONE_CHECK_TICKS);

// ---------- 管理メニュー ----------
async function manageFree(player, id) {
  const t = load().teams[id];
  const list = (t.buildings ?? []).map((b, idx) => ({ b, idx })).filter((x) => x.b.custom);
  if (!list.length) return player.sendMessage("登録された自由建築はありません");
  const form = new ActionFormData().title("自由建築の管理").body("解除する建物を選択してください（ブロックは消えません）");
  list.forEach(({ b }) => form.button(`${b.label}\n${b.sx}×${b.sz}（維持費 ${b.upkeep ?? 0}円）`));
  form.button("閉じる");
  const res = await show(player, form);
  if (res.canceled || res.selection >= list.length) return;
  const target = list[res.selection];
  const d = load(), t2 = d.teams[id];
  if (!t2 || !canBuild(t2, player)) return player.sendMessage("建設の権限がありません");
  t2.buildings = (t2.buildings ?? []).filter((_, i) => i !== target.idx);
  save(d);
  player.sendMessage(`「${target.b.label}」の登録を解除しました`);
}

async function manageZones(player, id) {
  const t = load().teams[id];
  const zones = t.zones ?? [];
  if (!zones.length) return player.sendMessage("設定されたゾーンはありません");
  const form = new ActionFormData().title("ゾーン管理").body("削除するゾーンを選択してください（建った建物は残ります）");
  zones.forEach((z) => form.button(`${ZONE_MAP[z.kind]?.name ?? z.kind}\n${z.sx}×${z.sz}マス`));
  form.button("閉じる");
  const res = await show(player, form);
  if (res.canceled || res.selection >= zones.length) return;
  const zid = zones[res.selection].id;
  const d = load(), t2 = d.teams[id];
  if (!t2 || !canBuild(t2, player)) return player.sendMessage("建設の権限がありません");
  t2.zones = (t2.zones ?? []).filter((z) => z.id !== zid);
  save(d);
  player.sendMessage("ゾーンを削除しました");
}

export async function zoneMenu(player, id) {
  const t = load().teams[id];
  if (!canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const autoOn = t.zoneAuto !== false;
  const res = await show(player, new ActionFormData().title("自由建築・ゾーン")
    .body(`国庫：${t.money}円／ゾーン数：${(t.zones ?? []).length}／自動発展：${autoOn ? "ON" : "OFF"}`)
    .button("自由建築を登録")
    .button("自由建築の登録解除")
    .button("ゾーンを設定（自動発展）")
    .button("ゾーン管理（削除）")
    .button(`ゾーン自動発展を${autoOn ? "OFF" : "ON"}にする`)
    .button("ゾーンの枠を10秒表示"));
  if (res.canceled) return;
  if (res.selection === 0) {
    sessions.set(player.id, { mode: "free", team: id, corner: null, gy: 0, paused: false });
    player.sendMessage("登録したい建物の角に立って、コンパスを押してください");
  } else if (res.selection === 1) {
    manageFree(player, id);
  } else if (res.selection === 2) {
    sessions.set(player.id, { mode: "zone", team: id, corner: null, gy: 0, paused: false });
    player.sendMessage("ゾーンにしたい範囲の角に立って、コンパスを押してください");
  } else if (res.selection === 3) {
    manageZones(player, id);
  } else if (res.selection === 4) {
    const d = load(), t2 = d.teams[id];
    if (!t2) return;
    t2.zoneAuto = t2.zoneAuto === false;
    save(d);
    player.sendMessage(`ゾーン自動発展を ${t2.zoneAuto ? "ON" : "OFF"} にしました`);
  } else if (res.selection === 5) {
    if (!t.zones?.length) return player.sendMessage("表示するゾーンがありません");
    showZonesUntil.set(id, { until: system.currentTick + 200 });
    player.sendMessage("ゾーンの枠を10秒間表示します");
  }
}