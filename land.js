import { world, system, EasingType, InputPermissionCategory as IP } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

const LIMIT = 3000;        // 島の中心から広げられる距離（マス）
const CORE = 12;           // 中心からこの距離は削れない
const BASE_PRICE = 3;      // 土地1マスの基準価格
const SHAVE_REFUND = 0.5;  // 土地を削る時の返金割合（半額）
const ROAD_PRICE = 2;      // 道路1マスの価格
const START_AREA = 2300;   // 最初の島のだいたいの面積
const MAX_ROUND = 50;      // 丸ブラシの半径上限
const MAX_SIDE = 100;      // 四角ブラシの一辺上限
const MAX_ROAD_LEN = 120;  // 1回に引ける道路の長さ上限

const SHAPES = ["丸（半径1〜50）", "四角（一辺1〜100）", "四角（角と角を決める）"];
const ROAD_MODES = ["直線（始点→終点）", "カーブ（始点→曲げ点→終点）"];
const ROAD_WIDTHS = [3, 5, 7];
const ROAD_MATS = [
  { name: "アスファルト（灰色コンクリ）", id: "minecraft:gray_concrete", fancy: true },
  { name: "石レンガ道", id: "minecraft:stone_bricks", fancy: false },
  { name: "磨かれた安山岩", id: "minecraft:polished_andesite", fancy: false },
];
const HEIGHTS = [30, 50, 80, 120, 160];
const GRASS_CLEAR = new Set(["minecraft:short_grass", "minecraft:tall_grass", "minecraft:fern",
  "minecraft:large_fern", "minecraft:snow_layer", "minecraft:dandelion", "minecraft:poppy", "minecraft:azure_bluet"]);
const ISLAND_ORES = [
  ["minecraft:coal_ore", 2], ["minecraft:iron_ore", 1], ["minecraft:copper_ore", 0.8],
  ["minecraft:gold_ore", 0.2], ["minecraft:diamond_ore", 0.05],
];
const LOCKS = [IP.MoveForward, IP.MoveBackward, IP.MoveLeft, IP.MoveRight, IP.Jump];

const load = () => JSON.parse(world.getDynamicProperty("sora:data") ?? '{"next":0,"teams":{}}');
const save = (d) => world.setDynamicProperty("sora:data", JSON.stringify(d));
const canBuild = (t, p) => {
  const m = t.members[p.id];
  if (!m) return false;
  if (m.role === "市長") return true;
  return !m.temp && !!(t.roles?.[m.role]?.build ?? m.role === "建設担当");
};
const clampInt = (n, min, max, fallback) => {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
};
const moveToFront = (arr, cur) => [cur, ...arr.filter((x) => x !== cur)];
const isInsideBox = (x, z, b) => x >= b.x && x < b.x + b.sx && z >= b.z && z < b.z + b.sz;
const onBuilding = (x, z, t) =>
  (t.buildings ?? []).some((b) => isInsideBox(x, z, b)) ||
  (t.buildingJobs ?? []).some((j) => isInsideBox(x, z, j));

// プレイヤーに一番近い所有島（本島 or 併合島）を選ぶ
function nearestIsland(t, pos) {
  let best = { idx: -1, center: t.center, name: t.name, reach: t.reach ?? 36 };
  let bestDist = Math.hypot(pos.x - t.center.x, pos.z - t.center.z);
  (t.annexed ?? []).forEach((a, idx) => {
    const d = Math.hypot(pos.x - a.center.x, pos.z - a.center.z);
    if (d < bestDist) {
      bestDist = d;
      best = { idx, center: a.center, name: a.name, reach: a.reach ?? 36 };
    }
  });
  return best;
}

function stoneType() {
  let r = Math.random() * 100;
  for (const [type, rate] of ISLAND_ORES) if ((r -= rate) < 0) return type;
  return "minecraft:stone";
}
async function show(player, form) {
  for (let i = 0; i < 60; i++) {
    const res = await form.show(player);
    if (res.cancelationReason !== "UserBusy") return res;
    await system.waitTicks(10);
  }
  return { canceled: true };
}

// ---------- ブラシ範囲計算（拡張・削る） ----------
const sessions = new Map();

function boundsOf(s) {
  const cx = Math.floor(s.x), cz = Math.floor(s.z);
  if (s.mode === 1) {
    const len = clampInt(s.size, 1, MAX_SIDE, 5);
    const half = Math.floor(len / 2);
    return { x1: cx - half, x2: cx - half + len - 1, z1: cz - half, z2: cz - half + len - 1 };
  }
  const a = s.corner ?? { x: cx, z: cz };
  return { x1: Math.min(a.x, cx), x2: Math.max(a.x, cx), z1: Math.min(a.z, cz), z2: Math.max(a.z, cz) };
}

function cellsOf(s) {
  const cells = [], cx = Math.floor(s.x), cz = Math.floor(s.z);
  if (s.mode === 0) {
    const r = clampInt(s.size, 1, MAX_ROUND, 3);
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++)
      if (dx * dx + dz * dz <= r * r + r * 0.5) cells.push([cx + dx, cz + dz]);
    return cells;
  }
  const { x1, x2, z1, z2 } = boundsOf(s);
  if (x2 - x1 + 1 > MAX_SIDE || z2 - z1 + 1 > MAX_SIDE) return null;
  for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) cells.push([x, z]);
  return cells;
}

// ---------- 道路の曲線（2次ベジェ曲線） ----------
function bezierAt(p0, p1, p2, t) {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    z: u * u * p0.z + 2 * u * t * p1.z + t * t * p2.z,
  };
}

function roadSamples(p0, p1, p2) {
  const approxLen = Math.hypot(p1.x - p0.x, p1.z - p0.z) + Math.hypot(p2.x - p1.x, p2.z - p1.z);
  if (approxLen > MAX_ROAD_LEN) return { err: `長すぎます（最大${MAX_ROAD_LEN}マス）`, pts: [] };
  const steps = Math.max(8, Math.ceil(approxLen * 2));
  const pts = [];
  for (let i = 0; i <= steps; i++) pts.push({ ...bezierAt(p0, p1, p2, i / steps), seg: i });
  return { err: null, pts, approxLen };
}

function buildRoadCells(s, cur) {
  const p0 = s.pts[0];
  let p1, p2;
  if (s.roadMode === 0) {
    p2 = cur;
    p1 = { x: (p0.x + p2.x) / 2, z: (p0.z + p2.z) / 2 };
  } else {
    p1 = s.pts[1];
    p2 = cur;
  }
  const samp = roadSamples(p0, p1, p2);
  if (samp.err) return { err: samp.err, cells: [], center: [] };
  const halfW = (s.roadWidth - 1) / 2;
  const map = new Map();
  for (const sp of samp.pts) {
    const minX = Math.floor(sp.x - halfW), maxX = Math.ceil(sp.x + halfW);
    const minZ = Math.floor(sp.z - halfW), maxZ = Math.ceil(sp.z + halfW);
    for (let x = minX; x <= maxX; x++) {
      for (let z = minZ; z <= maxZ; z++) {
        const d = Math.hypot(x + 0.5 - (sp.x + 0.5), z + 0.5 - (sp.z + 0.5));
        if (d > halfW + 0.35) continue;
        const k = `${x},${z}`;
        const prev = map.get(k);
        if (!prev || d < prev.d) map.set(k, { x, z, d, seg: sp.seg });
      }
    }
  }
  return { err: null, cells: [...map.values()], center: samp.pts, halfW };
}

// ---------- 解析（拡張・削る・道路） ----------
function analyzeExpand(s, t) {
  const dim = world.getDimension("overworld"), y = s.c.y, memo = new Map();
  const isLand = (x, z) => {
    const k = `${x},${z}`;
    if (!memo.has(k)) { const b = dim.getBlock({ x, y, z }); memo.set(k, b === undefined ? null : !b.isAir); }
    return memo.get(k);
  };
  const cells = cellsOf(s);
  if (!cells) return { err: `広すぎます（一辺${MAX_SIDE}マスまで）`, fresh: [], price: 0, isLand };
  const fresh = [];
  let touch = false, err = null;
  for (const [x, z] of cells) {
    if (Math.abs(x - s.c.x) > LIMIT || Math.abs(z - s.c.z) > LIMIT) { err = `島から遠すぎます（${LIMIT}マスまで）`; break; }
    const L = isLand(x, z);
    if (L === null) { err = "まだ読み込まれていません"; break; }
    if (L) touch = true; else fresh.push([x, z]);
  }
  if (!err) {
    if (!touch) touch = fresh.some(([x, z]) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => isLand(x + dx, z + dz) === true));
    if (!fresh.length) err = "すでに地面です";
    else if (!touch) err = "島とつながっていません";
  }
  const unit = BASE_PRICE * Math.max(1, (t.area ?? START_AREA) / 2500);
  return { err, fresh, price: Math.ceil(fresh.length * unit), isLand };
}

function analyzeShave(s, t) {
  const dim = world.getDimension("overworld"), y = s.c.y;
  const cells = cellsOf(s);
  if (!cells) return { err: `広すぎます（一辺${MAX_SIDE}マスまで）`, target: [], refund: 0 };
  const target = [];
  let err = null;
  for (const [x, z] of cells) {
    if (Math.hypot(x - s.c.x, z - s.c.z) <= CORE) { err = `中心${CORE}マスは削れません`; break; }
    if (onBuilding(x, z, t)) { err = "建物がある場所は削れません"; break; }
    const b = dim.getBlock({ x, y, z });
    if (!b) { err = "まだ読み込まれていません"; break; }
    if (!b.isAir) target.push([x, z]);
  }
  if (!err && !target.length) err = "削れる地面がありません";
  return { err, target, refund: Math.floor(target.length * BASE_PRICE * SHAVE_REFUND) };
}

function analyzeRoad(s, t) {
  const needPts = s.roadMode === 0 ? 1 : 2;
  if (s.pts.length < needPts) return { waiting: true, err: null, cells: [], center: [], price: 0 };
  const cur = { x: Math.floor(s.x), z: Math.floor(s.z) };
  const rc = buildRoadCells(s, cur);
  if (rc.err) return { waiting: false, err: rc.err, cells: [], center: [], price: 0 };
  const dim = world.getDimension("overworld"), y = s.c.y;
  let err = null;
  for (const cell of rc.cells) {
    if (onBuilding(cell.x, cell.z, t)) { err = "建物の上には引けません"; break; }
    const b = dim.getBlock({ x: cell.x, y, z: cell.z });
    if (!b) { err = "まだ読み込まれていません"; break; }
    if (b.isAir) { err = "地面がない場所には引けません"; break; }
  }
  if (!err && !rc.cells.length) err = "道路の範囲がありません";
  return { waiting: false, err, cells: rc.cells, center: rc.center, halfW: rc.halfW, price: rc.cells.length * ROAD_PRICE };
}

// ---------- 確定処理 ----------
function applyExpand(player, s) {
  const d = load(), t = d.teams[s.id];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const a = analyzeExpand(s, t);
  if (a.err) return player.sendMessage(`広げられません：${a.err}`);
  if (t.money < a.price) return player.sendMessage(`国庫のお金が足りません（${a.price}円）`);
  t.money -= a.price;
  t.area = (t.area ?? START_AREA) + a.fresh.length;
  const maxR = a.fresh.reduce((m, [x, z]) => Math.max(m, Math.ceil(Math.hypot(x - s.c.x, z - s.c.z))), 0);
  if (s.islandIdx >= 0 && t.annexed?.[s.islandIdx]) {
    t.annexed[s.islandIdx].reach = Math.max(t.annexed[s.islandIdx].reach ?? 36, maxR);
  } else {
    t.reach = Math.max(t.reach ?? 36, maxR);
  }
  save(d);
  const fresh = new Set(a.fresh.map(([x, z]) => `${x},${z}`));
  const has = (x, z) => fresh.has(`${x},${z}`) || a.isLand(x, z) === true;
  const dim = world.getDimension("overworld"), top = s.c.y;
  system.runJob((function* () {
    let n = 0;
    for (const [x, z] of a.fresh) {
      let near = 0;
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if ((dx || dz) && has(x + dx, z + dz)) near++;
      const depth = 3 + Math.floor(near / 3) + (Math.random() < 0.5 ? 1 : 0);
      for (let k = 0; k < depth; k++) {
        const type = k === 0 ? "minecraft:grass_block" : k < 3 ? "minecraft:dirt" : stoneType();
        try { dim.setBlockType({ x, y: top - k, z }, type); } catch {}
        if (++n % 60 === 0) yield;
      }
    }
  })());
  s.corner = null;
  s.key = "";
  player.sendMessage(`土地を${a.fresh.length}マス広げました（-${a.price}円）`);
}

function applyShave(player, s) {
  const d = load(), t = d.teams[s.id];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const a = analyzeShave(s, t);
  if (a.err) return player.sendMessage(`削れません：${a.err}`);
  t.money += a.refund;
  t.area = Math.max(0, (t.area ?? START_AREA) - a.target.length);
  save(d);
  const dim = world.getDimension("overworld"), top = s.c.y;
  system.runJob((function* () {
    let n = 0;
    for (const [x, z] of a.target) {
      for (let y = top + 15; y >= top - 20; y--) {
        const b = dim.getBlock({ x, y, z });
        if (b && !b.isAir) {
          try { dim.setBlockType({ x, y, z }, "minecraft:air"); } catch {}
          if (++n % 50 === 0) yield;
        }
      }
    }
  })());
  s.corner = null;
  s.key = "";
  player.sendMessage(`土地を${a.target.length}マス削りました（+${a.refund}円 返金）`);
}

function applyRoad(player, s) {
  const d = load(), t = d.teams[s.id];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const a = analyzeRoad(s, t);
  if (a.err) return player.sendMessage(`引けません：${a.err}`);
  if (t.money < a.price) return player.sendMessage(`国庫のお金が足りません（${a.price}円）`);
  t.money -= a.price;
  save(d);
  const mat = ROAD_MATS[s.roadMat];
  const dim = world.getDimension("overworld"), y = s.c.y;
  const drawLines = mat.fancy && s.roadWidth >= 5;
  system.runJob((function* () {
    let n = 0;
    for (const cell of a.cells) {
      let block = mat.id;
      if (drawLines) {
        if (cell.d >= a.halfW - 0.5) block = "minecraft:stone_bricks"; // 両端の歩道
        else if (cell.d <= 0.45 && Math.floor(cell.seg / 6) % 2 === 0) block = "minecraft:white_concrete"; // 白線
      }
      try {
        dim.setBlockType({ x: cell.x, y, z: cell.z }, block);
        const up = dim.getBlock({ x: cell.x, y: y + 1, z: cell.z });
        if (up && GRASS_CLEAR.has(up.typeId)) dim.setBlockType({ x: cell.x, y: y + 1, z: cell.z }, "minecraft:air");
      } catch {}
      if (++n % 60 === 0) yield;
    }
  })());
  s.pts = [];
  s.key = "";
  player.sendMessage(`道路を${a.cells.length}マス舗装しました（-${a.price}円）`);
}

// ---------- 上空視点・設定 ----------
function unlock(p) {
  try { LOCKS.forEach((c) => p.inputPermissions.setPermissionCategory(c, true)); } catch {}
}
function stop(p, msg) {
  sessions.delete(p.id);
  try { p.camera.clear(); } catch {}
  unlock(p);
  if (msg) p.sendMessage(msg);
}
const camera = (p, s, ease) => p.camera.setCamera("minecraft:free", {
  location: { x: s.x, y: s.c.y + s.height, z: s.z },
  rotation: { x: 90, y: 0 },
  easeOptions: { easeTime: ease, easeType: EasingType.Linear },
});

async function askBrushConfig(player, title, info, cur = { mode: 0, size: 3, height: 50 }) {
  const modeList = moveToFront([0, 1, 2], cur.mode);
  const heightList = moveToFront(HEIGHTS, cur.height);
  const res = await show(player, new ModalFormData().title(title)
    .dropdown(info, modeList.map((i) => SHAPES[i]))
    .textField(`サイズ（今 ${cur.size}／丸は半径1〜50、四角は一辺1〜100）`, String(cur.size))
    .dropdown(`カメラの高さ（今 ${cur.height}マス）`, heightList.map((h) => `${h}マス`)));
  if (res.canceled) return null;
  const mode = modeList[res.formValues[0]];
  const raw = String(res.formValues[1] ?? "").trim();
  const max = mode === 0 ? MAX_ROUND : MAX_SIDE;
  const size = raw === "" ? Math.min(cur.size, max) : clampInt(raw, 1, max, Math.min(cur.size, max));
  const height = heightList[res.formValues[2]];
  return { mode, size, height };
}

async function askRoadConfig(player, money, cur = { roadMode: 0, roadWidth: 5, roadMat: 0, height: 50 }) {
  const mList = moveToFront([0, 1], cur.roadMode);
  const wList = moveToFront(ROAD_WIDTHS, cur.roadWidth);
  const matList = moveToFront([0, 1, 2], cur.roadMat);
  const hList = moveToFront(HEIGHTS, cur.height);
  const res = await show(player, new ModalFormData().title("道路の設定")
    .dropdown(`形（1マス${ROAD_PRICE}円／国庫 ${money}円）`, mList.map((i) => ROAD_MODES[i]))
    .dropdown(`道路の幅（今 ${cur.roadWidth}マス）`, wList.map((w) => `${w}マス`))
    .dropdown("舗装の種類", matList.map((i) => ROAD_MATS[i].name))
    .dropdown(`カメラの高さ（今 ${cur.height}マス）`, hList.map((h) => `${h}マス`)));
  if (res.canceled) return null;
  return {
    roadMode: mList[res.formValues[0]],
    roadWidth: wList[res.formValues[1]],
    roadMat: matList[res.formValues[2]],
    height: hList[res.formValues[3]],
  };
}

async function landSettings(player, s) {
  s.paused = true;
  try {
    const t = load().teams[s.id];
    if (!t) return stop(player);
    const label = s.tool === "road"
      ? `道路／${ROAD_MODES[s.roadMode]}・幅${s.roadWidth}`
      : `${s.tool === "shave" ? "土地を削る" : "土地を広げる"}／${SHAPES[s.mode]}・サイズ${s.size}`;
    const form = new ActionFormData().title("上空モード設定")
      .body(`${s.islandName}\n${label}／高さ ${s.height}マス`)
      .button("設定を変える");
    const hasReset = s.tool === "road" ? s.pts.length > 0 : !!s.corner;
    if (hasReset) form.button("選んだ点をリセット");
    form.button("ツールを切り替える（拡張／削る／道路）");
    form.button("上空視点をやめる（元の視点に戻る）");
    form.button("続ける");
    const res = await show(player, form);
    if (res.canceled) return;
    let idx = res.selection;
    if (idx === 0) {
      if (s.tool === "road") {
        const cfg = await askRoadConfig(player, t.money, s);
        if (cfg) { Object.assign(s, cfg); s.pts = []; s.key = ""; camera(player, s, 0.5); }
      } else {
        const info = s.tool === "shave" ? "削る形（半額返金）" : `ブラシの形（1マス${BASE_PRICE}円〜／国庫 ${t.money}円）`;
        const cfg = await askBrushConfig(player, s.tool === "shave" ? "土地を削る設定" : "土地拡張の設定", info, s);
        if (cfg) {
          if (cfg.mode !== s.mode) s.corner = null;
          Object.assign(s, cfg); s.key = ""; camera(player, s, 0.5);
        }
      }
      s.until = system.currentTick + 20 * 300;
      return;
    }
    if (hasReset) {
      if (idx === 1) { s.corner = null; s.pts = []; s.key = ""; player.sendMessage("選んだ点をリセットしました"); return; }
      idx--;
    }
    if (idx === 1) {
      const sw = await show(player, new ActionFormData().title("ツール切り替え")
        .button("土地を広げる")
        .button("土地を削る（半額返金）")
        .button("道路を引く（直線・カーブ）"));
      if (sw.canceled) return;
      s.tool = ["expand", "shave", "road"][sw.selection];
      s.corner = null; s.pts = []; s.key = "";
      s.until = system.currentTick + 20 * 300;
      return;
    }
    if (idx === 2) stop(player, "元の視点に戻りました");
  } finally {
    if (sessions.has(player.id)) s.paused = false;
  }
}

export async function landMenu(player, id) {
  const t = load().teams[id];
  if (!canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  if (sessions.has(player.id)) return;
  const pick = await show(player, new ActionFormData().title("土地・道路")
    .body(`国庫：${t.money}円／土地：${t.area ?? START_AREA}マス`)
    .button("土地を広げる")
    .button("土地を削る（半額返金）")
    .button("道路を引く（直線・カーブ）"));
  if (pick.canceled) return;
  const tool = ["expand", "shave", "road"][pick.selection];
  const island = nearestIsland(t, player.location);
  const base = {
    id, islandIdx: island.idx, islandName: island.name, c: island.center,
    x: player.location.x, z: player.location.z, tool,
    mode: 0, size: 3, corner: null,
    roadMode: 0, roadWidth: 5, roadMat: 0, pts: [],
    height: 50, paused: false, until: system.currentTick + 20 * 300, key: "", a: null,
  };
  if (tool === "road") {
    const cfg = await askRoadConfig(player, t.money, base);
    if (!cfg) return;
    Object.assign(base, cfg);
  } else {
    const info = tool === "shave" ? `削る形（半額返金・中心${CORE}マスは保護）` : `ブラシの形（1マス${BASE_PRICE}円〜／国庫 ${t.money}円）`;
    const cfg = await askBrushConfig(player, tool === "shave" ? "土地を削る設定" : "土地拡張の設定", info, base);
    if (!cfg) return;
    Object.assign(base, cfg);
  }
  sessions.set(player.id, base);
  camera(player, base, 1);
  LOCKS.forEach((c) => player.inputPermissions.setPermissionCategory(c, false));
  player.sendMessage(`【${island.name}】上空視点：歩く操作で移動、コンパスで決定、しゃがみ＋コンパスで設定・終了`);
}

// main.js から呼ぶ：コンパスを使った時、上空モード中なら true
export function landUse(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  if (s.paused) return true;
  if (player.isSneaking) { landSettings(player, s); return true; }

  if (s.tool === "road") {
    const pt = { x: Math.floor(s.x), z: Math.floor(s.z) };
    if (s.roadMode === 0) {
      if (s.pts.length === 0) {
        s.pts.push(pt); s.key = "";
        player.sendMessage("始点を決めました。終点へ動かしてコンパスで確定します");
      } else applyRoad(player, s);
    } else {
      if (s.pts.length === 0) {
        s.pts.push(pt); s.key = "";
        player.sendMessage("始点を決めました。次はカーブの曲げたい側へ動かしてコンパス");
      } else if (s.pts.length === 1) {
        s.pts.push(pt); s.key = "";
        player.sendMessage("曲げ点を決めました。最後に終点へ動かしてコンパスで確定します");
      } else applyRoad(player, s);
    }
    return true;
  }

  if (s.mode === 2 && !s.corner) {
    s.corner = { x: Math.floor(s.x), z: Math.floor(s.z) };
    s.key = "";
    player.sendMessage("1つ目の角を決めました。対角へ動かしてコンパスで確定します");
  } else if (s.tool === "shave") applyShave(player, s);
  else applyExpand(player, s);
  return true;
}

world.afterEvents.playerSpawn.subscribe(({ player }) => { if (!sessions.has(player.id)) unlock(player); });

system.runInterval(() => {
  for (const [id, s] of sessions) {
    const p = world.getAllPlayers().find((x) => x.id === id);
    if (!p || !p.isValid) { sessions.delete(id); continue; }
    if (s.paused) continue;
    if (system.currentTick > s.until) { stop(p, "時間切れで戻りました"); continue; }
    const v = p.inputInfo.getMovementVector();
    const speed = Math.max(0.6, s.height / 60);
    s.x -= v.x * speed; s.z += v.y * speed;
    const t = load().teams[s.id];
    if (!t) { stop(p); continue; }
    if (system.currentTick % 4 === 0) camera(p, s, 0.25);

    const key = `${s.tool},${Math.floor(s.x)},${Math.floor(s.z)},${s.mode},${s.size},${s.roadMode},${s.roadWidth},${s.corner ? 1 : 0},${s.pts.length}`;
    if (key !== s.key) {
      s.key = key;
      s.a = s.tool === "road" ? analyzeRoad(s, t) : s.tool === "shave" ? analyzeShave(s, t) : analyzeExpand(s, t);
    }

    const a = s.a, dim = p.dimension, y = s.c.y + 1.2;
    const dot = (x, z, pt = a.err ? "minecraft:villager_angry" : "minecraft:villager_happy") => {
      try { dim.spawnParticle(pt, { x, y, z }); } catch {}
    };

    if (s.tool === "road") {
      if (a.waiting) {
        dot(Math.floor(s.x) + 0.5, Math.floor(s.z) + 0.5, "minecraft:villager_happy");
        if (s.pts.length === 1) {
          const p0 = s.pts[0], cx = Math.floor(s.x), cz = Math.floor(s.z);
          for (let i = 0; i <= 10; i++) {
            const tt = i / 10;
            dot(p0.x + (cx - p0.x) * tt + 0.5, p0.z + (cz - p0.z) * tt + 0.5, "minecraft:enchanting_table_particle");
          }
        }
        const msg = s.pts.length === 0
          ? "道路：始点を選んでコンパス　しゃがみ＋コンパス：設定／終了"
          : "道路（カーブ）：曲げ点を選んでコンパス　しゃがみ＋コンパス：設定／終了";
        p.onScreenDisplay.setActionBar(msg);
      } else {
        const step = Math.max(1, Math.ceil(a.center.length / 28));
        for (let i = 0; i < a.center.length; i += step) {
          dot(a.center[i].x + 0.5, a.center[i].z + 0.5);
        }
        p.onScreenDisplay.setActionBar(a.err
          ? `§c${a.err}　しゃがみ＋コンパス：設定／終了`
          : `道路 ${a.cells.length}マス＝${a.price}円（幅${s.roadWidth}）　コンパス：舗装　しゃがみ＋コンパス：設定／終了`);
      }
      continue;
    }

    if (s.mode === 0) {
      const r = clampInt(s.size, 1, MAX_ROUND, 3) + 0.5;
      const count = Math.min(48, Math.max(12, Math.round(r * 4)));
      for (let i = 0; i < count; i++) {
        const th = (i / count) * Math.PI * 2;
        dot(Math.floor(s.x) + 0.5 + Math.cos(th) * r, Math.floor(s.z) + 0.5 + Math.sin(th) * r);
      }
    } else {
      const { x1, x2, z1, z2 } = boundsOf(s);
      const step = Math.max(1, Math.ceil(Math.max(x2 - x1 + 1, z2 - z1 + 1) / 16));
      for (let x = x1; x <= x2 + 1; x += step) { dot(x, z1); dot(x, z2 + 1); }
      for (let z = z1; z <= z2 + 1; z += step) { dot(x1, z); dot(x2 + 1, z); }
    }
    const label = s.tool === "shave"
      ? (a.err ? `§c${a.err}　しゃがみ＋コンパス：設定／終了` : `削る ${a.target.length}マス（+${a.refund}円）　コンパス：確定　しゃがみ＋コンパス：設定／終了`)
      : (s.mode === 2 && !s.corner
        ? "1つ目の角を選択　コンパス：角を決める　しゃがみ＋コンパス：設定／終了"
        : a.err
          ? `§c${a.err}　しゃがみ＋コンパス：設定／終了`
          : `追加 ${a.fresh.length}マス＝${a.price}円（高さ${s.height}）　コンパス：確定　しゃがみ＋コンパス：設定／終了`);
    p.onScreenDisplay.setActionBar(label);
  }
}, 2);
