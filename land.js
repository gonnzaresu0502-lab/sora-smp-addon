import { world, system, EasingType, InputPermissionCategory as IP } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { load, save } from "./storage.js";

const LIMIT = 3000;          // 島の中心から広げられる距離（マス）
const BASE_PRICE = 3;        // 1マスの値段（島が広いと上がる）
const ROAD_PRICE = 2;        // 道路1マスの値段
const START_AREA = 2300;     // 最初の島のだいたいの面積
const CORE = 12;             // 削れない中心半径
const MAX_ROUND = 50;        // 丸ブラシの最大半径
const MAX_SIDE = 100;        // 四角ブラシの一辺の上限
const MAX_ROAD_LEN = 120;    // 1回の道路の最大長さ
const HEIGHTS = [30, 50, 80, 120, 160];
const ROAD_WIDTHS = [3, 5, 7];
const ROAD_MATS = [
  { name: "アスファルト（灰コンク）", id: "minecraft:gray_concrete", curb: true },
  { name: "石レンガ道", id: "minecraft:stone_bricks", curb: false },
  { name: "磨かれた安山岩道", id: "minecraft:polished_andesite", curb: false },
];
const BRUSHES = [
  { name: "丸（半径1）", r: 1 }, { name: "丸（半径2）", r: 2 }, { name: "丸（半径3）", r: 3 },
  { name: "丸（半径5）", r: 5 }, { name: "丸（半径8）", r: 8 }, { name: "丸（半径15）", r: 15 },
  { name: "丸（半径指定…）", r: -1 },
  { name: "四角（角と角を決める）", r: 0 },
];
const ISLAND_ORES = [
  ["minecraft:coal_ore", 2], ["minecraft:iron_ore", 1], ["minecraft:copper_ore", 0.8],
  ["minecraft:gold_ore", 0.2], ["minecraft:diamond_ore", 0.05],
];
const LOCKS = [IP.MoveForward, IP.MoveBackward, IP.MoveLeft, IP.MoveRight, IP.Jump];

const canBuild = (t, p) => {
  const m = t.members[p.id];
  if (!m) return false;
  if (m.role === "市長") return true;
  return !m.temp && !!(t.roles?.[m.role]?.build ?? m.role === "建設担当");
};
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
function nearestIsland(t, loc) {
  const list = [
    { key: "home", name: t.name, center: t.center },
    ...(t.annexed ?? []).map((a, i) => ({ key: `a${i}`, name: a.name, center: a.center })),
  ];
  let best = list[0], bd = Infinity;
  for (const isl of list) {
    const d = Math.hypot(loc.x - isl.center.x, loc.z - isl.center.z);
    if (d < bd) { bd = d; best = isl; }
  }
  return best;
}
const inAnyBuilding = (t, x, z) => (t.buildings ?? []).some((b) =>
  x >= b.x && x < b.x + b.sx && z >= b.z && z < b.z + b.sz);

// ---------- 範囲・道路の計算 ----------
const sessions = new Map();

function brushCells(s) {
  const cells = [], cx = Math.floor(s.x), cz = Math.floor(s.z);
  if (s.brush.r > 0) {
    const r = s.brush.r;
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++)
      if (dx * dx + dz * dz <= r * r + r * 0.5) cells.push([cx + dx, cz + dz]);
  } else {
    const a = s.corner ?? { x: cx, z: cz };
    const x1 = Math.min(a.x, cx), x2 = Math.max(a.x, cx), z1 = Math.min(a.z, cz), z2 = Math.max(a.z, cz);
    if (x2 - x1 >= MAX_SIDE || z2 - z1 >= MAX_SIDE) return null;
    for (let x = x1; x <= x2; x++) for (let z = z1; z <= z2; z++) cells.push([x, z]);
  }
  return cells;
}

function buildRoadMap(pts, width, matObj) {
  const map = new Map();
  const half = (width - 1) / 2;
  const samples = [];
  if (pts.length === 2) {
    const [p0, p1] = pts;
    const len = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    if (len > MAX_ROAD_LEN) return { err: `長すぎます（${MAX_ROAD_LEN}マスまで）` };
    const steps = Math.max(1, Math.ceil(len * 3));
    const tx = (p1.x - p0.x) / (len || 1), tz = (p1.z - p0.z) / (len || 1);
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      samples.push({ x: p0.x + (p1.x - p0.x) * u, z: p0.z + (p1.z - p0.z) * u, tx, tz, dist: len * u });
    }
  } else if (pts.length === 3) {
    const [p0, p1, p2] = pts;
    const approx = Math.hypot(p1.x - p0.x, p1.z - p0.z) + Math.hypot(p2.x - p1.x, p2.z - p1.z);
    if (approx > MAX_ROAD_LEN * 1.3) return { err: `カーブが長すぎます` };
    const steps = Math.max(10, Math.ceil(approx * 3));
    let arc = 0, px = p0.x, pz = p0.z;
    for (let i = 0; i <= steps; i++) {
      const u = i / steps, v = 1 - u;
      const x = v * v * p0.x + 2 * v * u * p1.x + u * u * p2.x;
      const z = v * v * p0.z + 2 * v * u * p1.z + u * u * p2.z;
      const dx = 2 * v * (p1.x - p0.x) + 2 * u * (p2.x - p1.x);
      const dz = 2 * v * (p1.z - p0.z) + 2 * u * (p2.z - p1.z);
      const l = Math.hypot(dx, dz) || 1;
      arc += Math.hypot(x - px, z - pz);
      px = x; pz = z;
      samples.push({ x, z, tx: dx / l, tz: dz / l, dist: arc });
    }
  }
  // 優先度: 3=白線/縁石以外の上書きなし, 2=アスファルト本線, 1=縁石
  const put = (x, z, block, pri) => {
    const k = `${x},${z}`;
    const prev = map.get(k);
    if (!prev || pri >= prev.pri) map.set(k, { x, z, block, pri });
  };
  const dash = matObj.curb && width >= 5;
  for (const sp of samples) {
    const nx = -sp.tz, nz = sp.tx;
    for (let o = -half; o <= half; o += 0.45) {
      const bx = Math.round(sp.x + nx * o), bz = Math.round(sp.z + nz * o);
      const absO = Math.abs(o);
      if (matObj.curb && width >= 5 && absO >= half - 0.55) {
        put(bx, bz, "minecraft:stone_bricks", 1);
      } else if (dash && absO < 0.45 && Math.floor(sp.dist / 3) % 2 === 0) {
        put(bx, bz, "minecraft:white_concrete", 3);
      } else {
        put(bx, bz, matObj.id, 2);
      }
    }
  }
  return { err: null, tiles: [...map.values()] };
}

function analyze(s, t) {
  const dim = world.getDimension("overworld"), y = s.c.y, memo = new Map();
  const isLand = (x, z) => {
    const k = `${x},${z}`;
    if (!memo.has(k)) { const b = dim.getBlock({ x, y, z }); memo.set(k, b === undefined ? null : !b.isAir); }
    return memo.get(k);
  };
  const unit = BASE_PRICE * Math.max(1, (t.area ?? START_AREA) / 2500);

  if (s.tool === "road") {
    const cur = { x: Math.floor(s.x), z: Math.floor(s.z) };
    const pts = s.roadMode === "curve"
      ? (s.pts.length === 0 ? [cur, cur, cur] : s.pts.length === 1 ? [s.pts[0], cur] : [s.pts[0], s.pts[1], cur])
      : (s.pts.length === 0 ? [cur, cur] : [s.pts[0], cur]);
    if (s.pts.length === 0) return { err: null, tiles: [], price: 0, isLand, msg: "始点を選んでください" };
    if (s.roadMode === "curve" && s.pts.length === 1) {
      const r = buildRoadMap([s.pts[0], cur], s.roadWidth, s.roadMat);
      return { err: r.err, tiles: r.tiles ?? [], price: 0, isLand, msg: "曲がる点（真ん中）を選んでください" };
    }
    const r = buildRoadMap(pts, s.roadWidth, s.roadMat);
    if (r.err) return { err: r.err, tiles: [], price: 0, isLand };
    let err = null;
    for (const tile of r.tiles) {
      if (Math.abs(tile.x - s.c.x) > LIMIT || Math.abs(tile.z - s.c.z) > LIMIT) { err = `島から遠すぎます（${LIMIT}マスまで）`; break; }
      const L = isLand(tile.x, tile.z);
      if (L === null) { err = "まだ読み込まれていません"; break; }
      if (!L) { err = "地面がない場所には敷けません"; break; }
      if (inAnyBuilding(t, tile.x, tile.z)) { err = "建物と重なっています"; break; }
    }
    return { err, tiles: r.tiles, price: r.tiles.length * ROAD_PRICE, isLand };
  }

  const cells = brushCells(s);
  if (!cells) return { err: `広すぎます（一辺${MAX_SIDE}マスまで）`, fresh: [], price: 0, isLand };

  if (s.tool === "shave") {
    const targets = [];
    let err = null;
    for (const [x, z] of cells) {
      const L = isLand(x, z);
      if (L === null) { err = "まだ読み込まれていません"; break; }
      if (!L) continue;
      if (Math.hypot(x - s.c.x, z - s.c.z) <= CORE) { err = `中心${CORE}マスは削れません`; break; }
      if (inAnyBuilding(t, x, z)) { err = "建物がある場所は削れません"; break; }
      targets.push([x, z]);
    }
    if (!err && !targets.length) err = "削れる地面がありません";
    const refund = Math.floor(targets.length * unit * 0.5);
    return { err, fresh: targets, price: refund, isLand };
  }

  // expand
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
  return { err, fresh, price: Math.ceil(fresh.length * unit), isLand };
}

// ---------- 確定処理 ----------
function apply(player, s) {
  const d = load(), t = d.teams[s.id];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const a = analyze(s, t);
  if (a.err) return player.sendMessage(`実行できません：${a.err}`);
  const dim = world.getDimension("overworld"), top = s.c.y;

  if (s.tool === "road") {
    if (t.money < a.price) return player.sendMessage(`国庫のお金が足りません（${a.price}円）`);
    t.money -= a.price;
    save(d);
    const tiles = a.tiles;
    system.runJob((function* () {
      let n = 0;
      for (const tile of tiles) {
        try { dim.setBlockType({ x: tile.x, y: top, z: tile.z }, tile.block); } catch {}
        if (++n % 80 === 0) yield;
      }
    })());
    s.pts = [];
    s.key = "";
    return player.sendMessage(`道路を${tiles.length}マス敷きました（-${a.price}円）`);
  }

  if (s.tool === "shave") {
    t.money += a.price;
    t.area = Math.max(0, (t.area ?? START_AREA) - a.fresh.length);
    save(d);
    system.runJob((function* () {
      let n = 0;
      for (const [x, z] of a.fresh) {
        for (let y = top + 20; y >= top - 20; y--) {
          const blk = dim.getBlock({ x, y, z });
          if (blk && !blk.isAir) try { dim.setBlockType({ x, y, z }, "minecraft:air"); } catch {}
          if (++n % 80 === 0) yield;
        }
      }
    })());
    s.corner = null;
    s.key = "";
    return player.sendMessage(`土地を${a.fresh.length}マス削りました（返金 +${a.price}円）`);
  }

  // expand
  if (t.money < a.price) return player.sendMessage(`国庫のお金が足りません（${a.price}円）`);
  t.money -= a.price;
  t.area = (t.area ?? START_AREA) + a.fresh.length;
  const distMax = a.fresh.reduce((m, [x, z]) => Math.max(m, Math.ceil(Math.hypot(x - s.c.x, z - s.c.z))), 0);
  if (s.islKey === "home") t.reach = Math.max(t.reach ?? 36, distMax);
  else {
    const idx = Number(s.islKey.slice(1));
    if (t.annexed?.[idx]) t.annexed[idx].reach = Math.max(t.annexed[idx].reach ?? 36, distMax);
  }
  save(d);
  const fresh = new Set(a.fresh.map(([x, z]) => `${x},${z}`));
  const has = (x, z) => fresh.has(`${x},${z}`) || a.isLand(x, z) === true;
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

async function openSettings(player, s) {
  if (s.inMenu) return;
  s.inMenu = true;
  try {
    const tools = [["expand", "広げる"], ["shave", "削る（半額返金）"], ["road", "道路を敷く"]];
    const tName = tools.find(([k]) => k === s.tool)?.[1] ?? "広げる";
    const res = await show(player, new ActionFormData().title("整備メニュー")
      .body(`島：${s.islName}\n今のツール：${tName}／高さ：${s.height}マス`)
      .button("設定を変える（ツール・形・高さ）")
      .button("選んだ点をリセット")
      .button("このまま続ける")
      .button("終了して戻る"));
    if (res.canceled || res.selection === 2) return;
    if (res.selection === 1) { s.corner = null; s.pts = []; s.key = ""; return player.sendMessage("選択した点をリセットしました"); }
    if (res.selection === 3) return stop(player, "元の視点に戻りました");

    const curToolIdx = Math.max(0, tools.findIndex(([k]) => k === s.tool));
    const curHIdx = Math.max(0, HEIGHTS.indexOf(s.height));
    const curBIdx = Math.max(0, BRUSHES.findIndex((b) => b.name === s.brush.name));
    const curWIdx = Math.max(0, ROAD_WIDTHS.indexOf(s.roadWidth));
    const curMIdx = Math.max(0, ROAD_MATS.findIndex((m) => m.id === s.roadMat.id));
    const move = (arr, idx) => [arr[idx], ...arr.filter((_, i) => i !== idx)];
    const tList = move(tools, curToolIdx);
    const hList = move(HEIGHTS, curHIdx);
    const bList = move(BRUSHES, curBIdx);
    const rModes = s.roadMode === "curve" ? [["curve", "カーブ（3点）"], ["straight", "直線（2点）"]] : [["straight", "直線（2点）"], ["curve", "カーブ（3点）"]];
    const wList = move(ROAD_WIDTHS, curWIdx);
    const mList = move(ROAD_MATS, curMIdx);

    const cfg = await show(player, new ModalFormData().title("土地・道路の設定")
      .dropdown("ツール", tList.map((x) => x[1]))
      .dropdown("カメラの高さ", hList.map((h) => `${h}マス`))
      .dropdown("ブラシの形（広げる・削る用）", bList.map((b) => b.name))
      .textField(`丸半径（指定を選んだ時 1〜${MAX_ROUND}）`, String(s.brush.r > 0 ? s.brush.r : 10))
      .dropdown("道路の形", rModes.map((x) => x[1]))
      .dropdown("道路の幅", wList.map((w) => `${w}マス`))
      .dropdown("道路の素材", mList.map((m) => m.name)));
    if (cfg.canceled) return;

    s.tool = tList[cfg.formValues[0]][0];
    s.height = hList[cfg.formValues[1]];
    let brush = bList[cfg.formValues[2]];
    if (brush.r === -1) {
      const r = Math.max(1, Math.min(MAX_ROUND, Math.floor(Number(cfg.formValues[3]) || 10)));
      brush = { name: "丸（半径指定…）", r };
    }
    s.brush = brush;
    s.roadMode = rModes[cfg.formValues[4]][0];
    s.roadWidth = wList[cfg.formValues[5]];
    s.roadMat = mList[cfg.formValues[6]];
    s.corner = null;
    s.pts = [];
    s.key = "";
    s.until = system.currentTick + 20 * 600;
    camera(player, s, 0.5);
  } finally {
    s.inMenu = false;
  }
}

export async function landMenu(player, id) {
  const t = load().teams[id];
  if (!canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  if (sessions.has(player.id)) return;
  const res = await show(player, new ActionFormData().title("土地・道路の整備")
    .body(`国庫：${t.money}円\n\n上空視点で作業します：\n・歩く操作：カーソル移動\n・コンパス：点を決める／確定\n・しゃがみ＋コンパス：設定／切替／終了`)
    .button("土地を広げる")
    .button("土地を削る（半額返金）")
    .button("道路を敷く（直線）")
    .button("道路を敷く（カーブ）"));
  if (res.canceled) return;

  const isl = nearestIsland(t, player.location);
  const p = player.location;
  const tool = res.selection === 0 ? "expand" : res.selection === 1 ? "shave" : "road";
  const roadMode = res.selection === 3 ? "curve" : "straight";
  const s = {
    id, islKey: isl.key, islName: isl.name, c: isl.center,
    x: p.x, z: p.z, height: 50,
    tool, brush: BRUSHES[2], corner: null,
    roadMode, roadWidth: 5, roadMat: ROAD_MATS[0], pts: [],
    until: system.currentTick + 20 * 600, key: "", a: null, inMenu: false,
  };
  sessions.set(player.id, s);
  camera(player, s, 1);
  LOCKS.forEach((c) => player.inputPermissions.setPermissionCategory(c, false));
  player.sendMessage(`${isl.name} を整備中：コンパス＝確定、しゃがみ＋コンパス＝設定・終了`);
}

// main.js から呼ぶ：コンパスを使った時、土地・道路整備中なら true
export function landUse(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  if (player.isSneaking) {
    system.run(() => openSettings(player, s));
    return true;
  }
  const cur = { x: Math.floor(s.x), z: Math.floor(s.z) };
  if (s.tool === "road") {
    const need = s.roadMode === "curve" ? 2 : 1;
    if (s.pts.length < need) {
      s.pts.push(cur);
      s.key = "";
      player.sendMessage(s.roadMode === "curve" && s.pts.length === 1
        ? "始点を決めました。次は曲がる点（真ん中）に動かしてコンパス"
        : "次の点に動かして、コンパスで確定します");
      return true;
    }
    apply(player, s);
    return true;
  }
  if (s.brush.r === 0 && !s.corner) {
    s.corner = cur;
    s.key = "";
    player.sendMessage("1つ目の角を決めました。もう1つの角に動かしてコンパスで確定します");
  } else apply(player, s);
  return true;
}

world.afterEvents.playerSpawn.subscribe(({ player }) => { if (!sessions.has(player.id)) unlock(player); });

system.runInterval(() => {
  for (const [id, s] of sessions) {
    const p = world.getAllPlayers().find((x) => x.id === id);
    if (!p || !p.isValid) { sessions.delete(id); continue; }
    if (system.currentTick > s.until) { stop(p, "時間切れで戻りました"); continue; }
    const t = load().teams[s.id];
    if (!t) { stop(p); continue; }

    if (!s.inMenu) {
      const v = p.inputInfo.getMovementVector();
      const speed = 0.6 * (s.height / 50);
      s.x -= v.x * speed;
      s.z += v.y * speed;
    }
    if (system.currentTick % 4 === 0) camera(p, s, 0.25);

    const key = `${s.tool},${s.roadMode},${s.roadWidth},${s.roadMat.id},${s.brush.r},${Math.floor(s.x)},${Math.floor(s.z)},${s.corner ? 1 : 0},${s.pts.length}`;
    if (key !== s.key) { s.key = key; s.a = analyze(s, t); }
    const a = s.a;
    const particle = a.err ? "minecraft:villager_angry" : s.tool === "shave" ? "minecraft:basic_smoke_particle" : "minecraft:villager_happy";
    const y = s.c.y + 1.2, dim = p.dimension;
    const dot = (x, z) => { try { dim.spawnParticle(particle, { x, y, z }); } catch {} };

    if (s.tool === "road") {
      if (a.tiles?.length) {
        const step = Math.max(1, Math.floor(a.tiles.length / 40));
        for (let i = 0; i < a.tiles.length; i += step) dot(a.tiles[i].x + 0.5, a.tiles[i].z + 0.5);
      } else {
        dot(Math.floor(s.x) + 0.5, Math.floor(s.z) + 0.5);
      }
      p.onScreenDisplay.setActionBar(
        a.err ? `§c${a.err}` : a.msg ? `${a.msg}　しゃがみ＋コンパス：設定` : `道路 ${a.tiles.length}マス＝${a.price}円　コンパス：確定`
      );
      continue;
    }

    const cells = brushCells(s);
    if (cells && s.brush.r > 0) {
      const r = s.brush.r + 0.5;
      const cnt = Math.min(48, Math.max(12, Math.round(r * 6)));
      for (let i = 0; i < cnt; i++) {
        const th = (i / cnt) * Math.PI * 2;
        dot(Math.floor(s.x) + 0.5 + Math.cos(th) * r, Math.floor(s.z) + 0.5 + Math.sin(th) * r);
      }
    } else if (cells) {
      const xs = cells.map((c) => c[0]), zs = cells.map((c) => c[1]);
      const x1 = Math.min(...xs), x2 = Math.max(...xs) + 1, z1 = Math.min(...zs), z2 = Math.max(...zs) + 1;
      const step = Math.max(2, Math.floor((x2 - x1 + z2 - z1) / 24));
      for (let x = x1; x <= x2; x += step) { dot(x, z1); dot(x, z2); }
      for (let z = z1; z <= z2; z += step) { dot(x1, z); dot(x2, z); }
    }
    const label = s.tool === "shave" ? `削る ${a.fresh.length}マス（返金+${a.price}円）` : `追加 ${a.fresh.length}マス＝${a.price}円`;
    p.onScreenDisplay.setActionBar(a.err ? `§c${a.err}` : `${label}　コンパス：確定　しゃがみ＋コンパス：設定`);
  }
}, 2);
