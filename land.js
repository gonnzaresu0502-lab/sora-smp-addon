import { world, system, EasingType, InputPermissionCategory as IP } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

const LIMIT = 3000;        // 島の中心から広げられる距離（マス）
const BASE_PRICE = 3;      // 1マスの値段（島が広いと上がる）
const START_AREA = 2300;   // 最初の島のだいたいの面積
const MAX_ROUND = 50;      // 丸ブラシの半径上限
const MAX_SIDE = 100;      // 四角ブラシの一辺上限
const SHAPES = ["丸（半径1〜50）", "四角（一辺1〜100）", "四角（角と角を決める）"];
const HEIGHTS = [30, 50, 80, 120, 160];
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

// ---------- 範囲の計算 ----------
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

function analyze(s, t) {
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

// ---------- 確定（地面を作る） ----------
function apply(player, s) {
  const d = load(), t = d.teams[s.id];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const a = analyze(s, t);
  if (a.err) return player.sendMessage(`広げられません：${a.err}`);
  if (t.money < a.price) return player.sendMessage(`国庫のお金が足りません（${a.price}円）`);
  t.money -= a.price;
  t.area = (t.area ?? START_AREA) + a.fresh.length;
  t.reach = Math.max(t.reach ?? 36, a.fresh.reduce((m, [x, z]) => Math.max(m, Math.ceil(Math.hypot(x - s.c.x, z - s.c.z))), 0));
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

async function askConfig(player, money, cur = { mode: 0, size: 3, height: 50 }) {
  const modeList = moveToFront([0, 1, 2], cur.mode);
  const heightList = moveToFront(HEIGHTS, cur.height);
  const res = await show(player, new ModalFormData().title("土地拡張の設定")
    .dropdown(`ブラシの形（1マス${BASE_PRICE}円〜／国庫 ${money}円）`, modeList.map((i) => SHAPES[i]))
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

async function landSettings(player, s) {
  s.paused = true;
  try {
    const t = load().teams[s.id];
    if (!t) return stop(player);
    const form = new ActionFormData().title("土地拡張メニュー")
      .body(`${SHAPES[s.mode]}／サイズ ${s.size}／高さ ${s.height}マス`)
      .button("形・サイズ・高さを変える");
    if (s.corner) form.button("1つ目の角をリセット");
    form.button("上空視点をやめる（元の視点に戻る）");
    form.button("続ける");
    const res = await show(player, form);
    if (res.canceled) return;
    let idx = res.selection;
    if (idx === 0) {
      const cfg = await askConfig(player, t.money, s);
      if (cfg) {
        if (cfg.mode !== s.mode) s.corner = null;
        s.mode = cfg.mode; s.size = cfg.size; s.height = cfg.height; s.key = "";
        s.until = system.currentTick + 20 * 300;
        camera(player, s, 0.5);
        player.sendMessage(`設定を変更しました（${SHAPES[s.mode]}・サイズ${s.size}・高さ${s.height}）`);
      }
      return;
    }
    if (s.corner) {
      if (idx === 1) { s.corner = null; s.key = ""; player.sendMessage("1つ目の角をリセットしました"); return; }
      idx--;
    }
    if (idx === 1) stop(player, "元の視点に戻りました");
  } finally {
    if (sessions.has(player.id)) s.paused = false;
  }
}

export async function landMenu(player, id) {
  const t = load().teams[id];
  if (!canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  if (sessions.has(player.id)) return;
  const cfg = await askConfig(player, t.money);
  if (!cfg) return;
  const p = player.location;
  const s = { id, c: t.center, x: p.x, z: p.z, ...cfg, corner: null, paused: false,
    until: system.currentTick + 20 * 300, key: "", a: null };
  sessions.set(player.id, s);
  camera(player, s, 1);
  LOCKS.forEach((c) => player.inputPermissions.setPermissionCategory(c, false));
  player.sendMessage("上空視点：歩く操作で移動、コンパスで確定、しゃがみ＋コンパスで設定・終了");
}

// main.js から呼ぶ：コンパスを使った時、土地の拡張中なら true
export function landUse(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  if (s.paused) return true;
  if (player.isSneaking) {
    landSettings(player, s);
    return true;
  }
  if (s.mode === 2 && !s.corner) {
    s.corner = { x: Math.floor(s.x), z: Math.floor(s.z) };
    s.key = "";
    player.sendMessage("1つ目の角を決めました。もう1つの角に動かして、コンパスで確定します");
  } else apply(player, s);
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
    const key = `${Math.floor(s.x)},${Math.floor(s.z)},${s.mode},${s.size},${s.corner ? 1 : 0}`;
    if (key !== s.key) { s.key = key; s.a = analyze(s, t); }
    const a = s.a, particle = a.err ? "minecraft:villager_angry" : "minecraft:villager_happy";
    const y = s.c.y + 1.2, dim = p.dimension;
    const dot = (x, z) => { try { dim.spawnParticle(particle, { x, y, z }); } catch {} };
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
    const text = s.mode === 2 && !s.corner
      ? "1つ目の角を選択　コンパス：角を決める　しゃがみ＋コンパス：設定／終了"
      : a.err
        ? `§c${a.err}　しゃがみ＋コンパス：設定／終了`
        : `追加 ${a.fresh.length}マス＝${a.price}円（高さ${s.height}）　コンパス：確定　しゃがみ＋コンパス：設定／終了`;
    p.onScreenDisplay.setActionBar(text);
  }
}, 2);