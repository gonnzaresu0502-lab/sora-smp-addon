import { world, system } from "@minecraft/server";
import { ActionFormData } from "@minecraft/server-ui";

const AIR = "minecraft:air";
const PASS = new Set(["minecraft:short_grass", "minecraft:tall_grass", "minecraft:fern",
  "minecraft:large_fern", "minecraft:snow_layer", "minecraft:dandelion", "minecraft:poppy"]);
const BUILD_TIME_SCALE = 1; // テスト中は 0.1 などにすると建築が早くなります

// 素材定義（[アイテムID, 必要数, 表示名]）※一軒家と商店はガラスなし
const MAT_HOUSE = [["minecraft:cobblestone", 16, "丸石"], ["minecraft:oak_planks", 16, "オークの木材"]];
const MAT_APT = [["minecraft:cobblestone", 32, "丸石"], ["minecraft:oak_planks", 24, "オークの木材"], ["minecraft:glass", 8, "ガラス"]];
const MAT_MANSION = [["minecraft:stone", 48, "石"], ["minecraft:iron_ingot", 8, "鉄インゴット"], ["minecraft:glass", 16, "ガラス"]];
const MAT_COMPLEX = [["minecraft:stone", 96, "石"], ["minecraft:iron_ingot", 16, "鉄インゴット"], ["minecraft:glass", 32, "ガラス"]];
const MAT_SHOP = [["minecraft:cobblestone", 24, "丸石"], ["minecraft:oak_planks", 16, "オークの木材"]];
const MAT_BIGSHOP = [["minecraft:stone", 48, "石"], ["minecraft:oak_planks", 32, "オークの木材"], ["minecraft:glass", 16, "ガラス"]];
const MAT_FARM = [["minecraft:dirt", 16, "土"], ["minecraft:oak_planks", 16, "オークの木材"], ["minecraft:wheat_seeds", 8, "小麦の種"]];
const MAT_PARK = [["minecraft:oak_planks", 12, "オークの木材"], ["minecraft:oak_log", 8, "オークの原木"]];
const MAT_BIGPARK = [["minecraft:oak_planks", 24, "オークの木材"], ["minecraft:oak_log", 16, "オークの原木"], ["minecraft:cobblestone", 24, "丸石"]];
const MAT_HOSPITAL = [["minecraft:stone", 40, "石"], ["minecraft:iron_ingot", 8, "鉄インゴット"], ["minecraft:glass", 12, "ガラス"]];
const MAT_SCHOOL = [["minecraft:cobblestone", 40, "丸石"], ["minecraft:oak_planks", 24, "オークの木材"], ["minecraft:glass", 12, "ガラス"]];
const MAT_FAC_S = [["minecraft:stone", 32, "石"], ["minecraft:iron_ingot", 12, "鉄インゴット"]];
const MAT_FAC_L = [["minecraft:stone", 80, "石"], ["minecraft:iron_ingot", 32, "鉄インゴット"]];

const HOMES_SET = new Set(["house", "apartment", "mansion", "complex"]);

const load = () => JSON.parse(world.getDynamicProperty("sora:data") ?? '{"next":0,"teams":{}}');
const save = (d) => world.setDynamicProperty("sora:data", JSON.stringify(d));
const nowTicks = () => world.getDynamicProperty("sora:time") ?? 0;
const canBuild = (t, p) => {
  const m = t.members[p.id];
  if (!m) return false;
  if (m.role === "市長") return true;
  return !m.temp && !!(t.roles?.[m.role]?.build ?? m.role === "建設担当");
};
const sayTo = (t, msg) => {
  for (const p of world.getAllPlayers()) if (t.members[p.id]) p.sendMessage(`【${t.name}】${msg}`);
};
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
const overlaps = (a, b) => a.x1 <= b.x2 && a.x2 >= b.x1 && a.z1 <= b.z2 && a.z2 >= b.z1;

// ---------- 素材チェック・消費 ----------
function missingMats(player, mats) {
  if (player.getGameMode() === "Creative") return [];
  const inv = player.getComponent("minecraft:inventory").container;
  const counts = {};
  for (let i = 0; i < inv.size; i++) {
    const it = inv.getItem(i);
    if (it) counts[it.typeId] = (counts[it.typeId] ?? 0) + it.amount;
  }
  return mats.filter(([id, need]) => (counts[id] ?? 0) < need)
    .map(([id, need, label]) => `${label} あと${need - (counts[id] ?? 0)}個`);
}
function takeMats(player, mats) {
  if (player.getGameMode() === "Creative") return;
  const inv = player.getComponent("minecraft:inventory").container;
  for (const [id, need] of mats) {
    let left = need;
    for (let i = 0; i < inv.size && left > 0; i++) {
      const it = inv.getItem(i);
      if (!it || it.typeId !== id) continue;
      if (it.amount > left) { it.amount -= left; inv.setItem(i, it); left = 0; }
      else { left -= it.amount; inv.setItem(i, undefined); }
    }
  }
}
const matText = (mats) => mats.map(([, n, label]) => `${label}×${n}`).join(" ");

// ---------- 設計図（向きは「入口が +z 側」で作る） ----------
function blueprint(w, d, h, make) {
  const o = new Map();
  const set = (x, y, z, b) => o.set(`${x},${y},${z}`, [x, y, z, b]);
  const box = (x1, y1, z1, x2, y2, z2, b) => {
    for (let x = x1; x <= x2; x++)
      for (let y = y1; y <= y2; y++)
        for (let z = z1; z <= z2; z++) set(x, y, z, b);
  };
  make(set, box);
  return { w, d, h, blocks: [...o.values()] };
}

// ---------- アパート（11×8、2階建て） ----------
const apartment = blueprint(11, 8, 9, (set, box) => {
  const WALL = "minecraft:white_concrete", LOG = "minecraft:stripped_dark_oak_log";
  const PANE = "minecraft:glass_pane", PLANK = "minecraft:oak_planks", SLAB = "minecraft:stone_brick_slab";
  box(0, 1, 0, 10, 9, 7, AIR);
  box(0, 0, 0, 10, 0, 7, "minecraft:stone_bricks");
  for (const f of [0, 4]) {
    box(0, 1 + f, 0, 10, 3 + f, 6, WALL);
    box(1, 1 + f, 1, 9, 3 + f, 5, AIR);
  }
  box(0, 4, 0, 10, 4, 6, "minecraft:dark_oak_planks");
  box(1, 4, 1, 9, 4, 5, PLANK);
  box(3, 4, 1, 6, 4, 1, AIR);
  for (let k = 1; k <= 8; k++) {
    const n = k >> 1;
    box(k, 1, 1, k, n, 1, PLANK);
    if (k % 2) set(k, n + 1, 1, "minecraft:oak_slab");
  }
  for (const [x, z] of [[0, 0], [10, 0], [0, 6], [10, 6]]) box(x, 1, z, x, 7, z, LOG);
  box(0, 8, 0, 10, 8, 6, "minecraft:stone_bricks");
  box(0, 9, 0, 10, 9, 6, SLAB);
  box(1, 9, 1, 9, 9, 5, AIR);
  box(5, 1, 6, 5, 2, 6, AIR);
  box(5, 5, 6, 5, 6, 6, AIR);
  for (const x of [1, 2, 8, 9]) {
    for (const y of [2, 3, 6, 7]) set(x, y, 6, PANE);
    set(x, 2, 7, SLAB); set(x, 6, 7, SLAB);
  }
  for (const y of [2, 3, 6, 7]) { set(0, y, 3, PANE); set(10, y, 3, PANE); }
  box(3, 4, 7, 7, 4, 7, PLANK);
  box(3, 5, 7, 7, 5, 7, "minecraft:oak_fence");
  box(3, 1, 7, 3, 3, 7, "minecraft:dark_oak_fence");
  box(7, 1, 7, 7, 3, 7, "minecraft:dark_oak_fence");
  for (const [x, y] of [[2, 1], [8, 1], [2, 5], [8, 5]]) set(x, y, 5, "minecraft:lantern");
});

// ---------- 商店（9×7） ----------
const shop = blueprint(9, 7, 6, (set, box) => {
  const WOOD = "minecraft:dark_oak_planks", LOG = "minecraft:dark_oak_log";
  box(0, 1, 0, 8, 6, 6, AIR);
  box(0, 0, 0, 8, 0, 6, "minecraft:smooth_stone");
  box(0, 0, 6, 8, 0, 6, "minecraft:stone_bricks");
  box(0, 1, 0, 8, 4, 5, "minecraft:brick_block");
  box(1, 1, 1, 7, 4, 4, AIR);
  box(0, 5, 0, 8, 5, 5, WOOD);
  box(0, 6, 0, 8, 6, 5, "minecraft:brick_slab");
  box(1, 6, 1, 7, 6, 4, AIR);
  box(0, 1, 5, 0, 4, 5, LOG); box(8, 1, 5, 8, 4, 5, LOG);
  box(3, 1, 5, 3, 3, 5, WOOD); box(5, 1, 5, 5, 3, 5, WOOD);
  set(4, 3, 5, WOOD);
  box(4, 1, 5, 4, 2, 5, AIR);
  for (const x of [1, 2, 6, 7]) { set(x, 2, 5, "minecraft:glass"); set(x, 3, 5, "minecraft:glass"); }
  for (let x = 0; x <= 8; x++) set(x, 4, 6, x % 2 ? "minecraft:white_wool" : "minecraft:red_wool");
  box(0, 1, 6, 0, 3, 6, "minecraft:oak_fence"); box(8, 1, 6, 8, 3, 6, "minecraft:oak_fence");
  box(2, 5, 6, 6, 5, 6, "minecraft:spruce_planks");
  box(2, 1, 3, 6, 1, 3, WOOD);
  box(1, 1, 1, 7, 2, 1, "minecraft:bookshelf");
  set(7, 1, 3, "minecraft:barrel");
  set(2, 4, 2, "minecraft:glowstone"); set(6, 4, 2, "minecraft:glowstone");
});

// ---------- 大型店（17×11、2階建てデパート風） ----------
const bigshop = blueprint(17, 11, 11, (set, box) => {
  const WALL = "minecraft:white_concrete", TRIM = "minecraft:brick_block";
  const PLANK = "minecraft:oak_planks", WOOD = "minecraft:dark_oak_planks";
  box(0, 1, 0, 16, 11, 10, AIR);
  box(0, 0, 0, 16, 0, 8, "minecraft:smooth_stone");
  box(0, 0, 9, 16, 0, 10, "minecraft:polished_andesite"); // 入口前の広場
  box(0, 1, 0, 16, 8, 8, WALL);
  box(1, 1, 1, 15, 8, 7, AIR);
  // 2階の床＋階段吹き抜け
  box(0, 5, 0, 16, 5, 8, WOOD);
  box(1, 5, 1, 15, 5, 7, PLANK);
  box(2, 5, 1, 6, 5, 1, AIR);
  for (let k = 1; k <= 5; k++) {
    box(k + 1, 1, 1, k + 1, k, 1, PLANK);
  }
  // 柱と屋上
  for (const [x, z] of [[0, 0], [16, 0], [0, 8], [16, 8]]) box(x, 1, z, x, 9, z, TRIM);
  box(0, 9, 0, 16, 9, 8, TRIM);
  box(0, 10, 0, 16, 10, 8, "minecraft:stone_brick_slab");
  box(1, 10, 1, 15, 10, 7, AIR);
  // 大きな入口＆ショーウィンドウ
  box(7, 1, 8, 9, 3, 8, AIR);
  for (const x of [2, 3, 4, 5, 11, 12, 13, 14]) {
    for (const y of [2, 3, 6, 7]) set(x, y, 8, "minecraft:glass");
  }
  for (const y of [6, 7]) for (const x of [7, 8, 9]) set(x, y, 8, "minecraft:glass");
  for (const z of [2, 4, 6]) for (const y of [2, 3, 6, 7]) {
    set(0, y, z, "minecraft:glass_pane"); set(16, y, z, "minecraft:glass_pane");
  }
  // 正面の日よけ・看板
  for (let x = 0; x <= 16; x++) set(x, 4, 9, x % 2 ? "minecraft:white_wool" : "minecraft:red_wool");
  box(0, 1, 9, 0, 3, 9, "minecraft:oak_fence"); box(16, 1, 9, 16, 3, 9, "minecraft:oak_fence");
  box(4, 9, 9, 12, 9, 9, WOOD);
  set(4, 10, 9, "minecraft:lantern"); set(12, 10, 9, "minecraft:lantern");
  // 1階・2階の内装
  box(5, 1, 5, 11, 1, 5, WOOD);                      // レジカウンター
  box(1, 1, 1, 1, 2, 6, "minecraft:bookshelf");      // 棚
  box(15, 1, 1, 15, 2, 6, "minecraft:bookshelf");
  box(9, 1, 2, 13, 2, 2, "minecraft:bookshelf");
  set(13, 1, 5, "minecraft:barrel"); set(14, 1, 5, "minecraft:barrel");
  box(1, 6, 1, 15, 7, 1, "minecraft:bookshelf");     // 2階商品棚
  for (const x of [4, 8, 12]) {
    set(x, 4, 4, "minecraft:sea_lantern");
    set(x, 8, 4, "minecraft:sea_lantern");
  }
});

// ---------- 公園（11×11、改良版：滑り台＋枠つき噴水） ----------
const park = blueprint(11, 11, 6, (set, box) => {
  const FENCE = "minecraft:oak_fence", SLAB = "minecraft:oak_slab", SLIDE = "minecraft:light_gray_concrete";
  const tree = (x, z) => {
    box(x - 1, 4, z - 1, x + 1, 5, z + 1, "minecraft:oak_leaves");
    set(x, 6, z, "minecraft:oak_leaves");
    box(x, 1, z, x, 5, z, "minecraft:oak_log");
  };
  box(0, 1, 0, 10, 6, 10, AIR);
  box(0, 0, 0, 10, 0, 10, "minecraft:grass_block");
  box(5, 0, 7, 7, 0, 10, "minecraft:stone_bricks");    // 入口の広場と道
  for (let i = 0; i <= 10; i++) {
    set(i, 1, 0, FENCE); set(0, 1, i, FENCE); set(10, 1, i, FENCE);
    if (i < 5 || i > 7) set(i, 1, 10, FENCE);
  }
  set(4, 2, 10, "minecraft:lantern"); set(8, 2, 10, "minecraft:lantern");
  // 砂場
  box(1, 0, 1, 4, 0, 4, "minecraft:sand");
  for (let i = 1; i <= 4; i++) for (let j = 1; j <= 4; j++)
    if (i === 1 || i === 4 || j === 1 || j === 4) set(i, 1, j, SLAB);
  // 滑り台（改良版：やぐら＋段差＋手すり）
  box(7, 1, 1, 9, 2, 1, FENCE);
  box(7, 3, 1, 9, 3, 1, "minecraft:oak_planks");
  set(7, 4, 1, FENCE); set(9, 4, 1, FENCE);
  set(8, 2, 2, SLIDE); set(8, 1, 3, SLIDE);
  set(7, 2, 2, FENCE); set(9, 2, 2, FENCE);
  set(7, 1, 3, FENCE); set(9, 1, 3, FENCE);
  set(8, 0, 4, "minecraft:sand");                      // 着地の砂場
  // ブランコ
  box(1, 1, 7, 1, 3, 7, FENCE); box(4, 1, 7, 4, 3, 7, FENCE);
  box(1, 4, 7, 4, 4, 7, "minecraft:oak_log");
  for (const x of [2, 3]) { box(x, 2, 7, x, 3, 7, "minecraft:iron_bars"); set(x, 1, 7, SLAB); }
  // 噴水（枠つきで水が外に流れない構造）
  box(5, 0, 4, 7, 0, 6, "minecraft:stone_bricks");
  box(5, 1, 4, 7, 1, 6, "minecraft:stone_bricks");
  set(6, 1, 5, "minecraft:water");
  set(5, 2, 4, "minecraft:lantern"); set(7, 2, 6, "minecraft:lantern");
  // ベンチと花壇
  set(5, 1, 8, SLAB); set(7, 1, 8, SLAB);
  const F = ["minecraft:poppy", "minecraft:dandelion", "minecraft:azure_bluet"];
  [1, 2, 3, 8, 9].forEach((x, i) => set(x, 1, 9, F[i % 3]));
  tree(9, 6); tree(1, 5);
});

// ---------- 大公園（21×17、中央大噴水・東屋・滑り台・散歩道・木4本） ----------
const bigpark = blueprint(21, 17, 9, (set, box) => {
  const FENCE = "minecraft:oak_fence", SLAB = "minecraft:oak_slab", BRICK = "minecraft:stone_bricks";
  const SLIDE = "minecraft:light_gray_concrete";
  const tree = (x, z) => {
    box(x - 1, 4, z - 1, x + 1, 5, z + 1, "minecraft:oak_leaves");
    set(x, 6, z, "minecraft:oak_leaves");
    box(x, 1, z, x, 5, z, "minecraft:oak_log");
  };
  box(0, 1, 0, 20, 9, 16, AIR);
  box(0, 0, 0, 20, 0, 16, "minecraft:grass_block");
  // 十字の散歩道
  box(9, 0, 1, 11, 0, 16, BRICK);
  box(1, 0, 7, 19, 0, 9, BRICK);
  // 外柵と入口
  for (let x = 0; x <= 20; x++) {
    set(x, 1, 0, FENCE);
    if (x < 9 || x > 11) set(x, 1, 16, FENCE);
  }
  for (let z = 0; z <= 16; z++) { set(0, 1, z, FENCE); set(20, 1, z, FENCE); }
  set(8, 2, 16, "minecraft:lantern"); set(12, 2, 16, "minecraft:lantern");
  // 中央の大噴水（石枠で水を完全囲い込み）
  box(8, 0, 6, 12, 0, 10, BRICK);
  box(8, 1, 6, 12, 1, 10, BRICK);
  box(9, 1, 7, 11, 1, 9, "minecraft:water");
  box(10, 1, 8, 10, 2, 8, "minecraft:quartz_block");
  set(10, 3, 8, "minecraft:sea_lantern");
  for (const [lx, lz] of [[8, 6], [12, 6], [8, 10], [12, 10]]) set(lx, 2, lz, "minecraft:lantern");
  // 東屋（左上）
  box(2, 0, 2, 6, 0, 6, "minecraft:oak_planks");
  for (const [px, pz] of [[2, 2], [6, 2], [2, 6], [6, 6]]) box(px, 1, pz, px, 3, pz, "minecraft:oak_log");
  box(1, 4, 1, 7, 4, 7, "minecraft:spruce_planks");
  box(2, 5, 2, 6, 5, 6, "minecraft:spruce_planks");
  box(3, 6, 3, 5, 6, 5, SLAB);
  set(4, 3, 4, "minecraft:lantern");
  box(3, 1, 2, 5, 1, 2, SLAB); box(3, 1, 6, 5, 1, 6, SLAB);
  // 遊具エリア（右上：砂場＋大型滑り台）
  box(14, 0, 2, 18, 0, 5, "minecraft:sand");
  box(15, 1, 2, 17, 2, 2, FENCE);
  box(15, 3, 2, 17, 3, 2, "minecraft:oak_planks");
  set(15, 4, 2, FENCE); set(17, 4, 2, FENCE);
  set(16, 2, 3, SLIDE); set(16, 1, 4, SLIDE);
  set(15, 2, 3, FENCE); set(17, 2, 3, FENCE);
  set(15, 1, 4, FENCE); set(17, 1, 4, FENCE);
  // ベンチと花壇
  for (const [bx, bz] of [[6, 11], [14, 11], [6, 5], [14, 5]]) set(bx, 1, bz, SLAB);
  const F = ["minecraft:poppy", "minecraft:dandelion", "minecraft:azure_bluet"];
  [2, 3, 4, 5, 6, 14, 15, 16, 17, 18].forEach((x, i) => {
    set(x, 1, 14, F[i % 3]);
    set(x, 1, 12, F[(i + 1) % 3]);
  });
  // 木4本
  tree(3, 11); tree(17, 11); tree(2, 14); tree(18, 14);
});

// ---------- 一軒家（9×9） ----------
const house = blueprint(9, 9, 8, (set, box) => {
  const FENCE = "minecraft:oak_fence", PANE = "minecraft:glass_pane";
  box(0, 1, 0, 8, 8, 8, AIR);
  box(0, 0, 0, 8, 0, 8, "minecraft:grass_block");
  box(1, 0, 0, 7, 0, 5, "minecraft:oak_planks");
  box(1, 1, 0, 7, 3, 5, "minecraft:white_concrete");
  box(2, 1, 1, 6, 3, 4, AIR);
  for (const [x, z] of [[1, 0], [7, 0], [1, 5], [7, 5]]) box(x, 1, z, x, 3, z, "minecraft:stripped_oak_log");
  box(0, 4, 0, 8, 4, 6, "minecraft:red_terracotta");
  box(1, 5, 1, 7, 5, 5, "minecraft:red_terracotta");
  box(2, 6, 2, 6, 6, 4, "minecraft:red_terracotta");
  box(3, 7, 3, 5, 7, 3, "minecraft:red_terracotta");
  box(6, 5, 1, 6, 8, 1, "minecraft:brick_block");
  box(4, 1, 5, 4, 2, 5, AIR);
  set(2, 2, 5, PANE); set(6, 2, 5, PANE);
  set(1, 2, 3, PANE); set(7, 2, 3, PANE); set(4, 2, 0, PANE);
  box(4, 0, 6, 4, 0, 8, "minecraft:stone_bricks");
  for (let z = 6; z <= 8; z++) { set(0, 1, z, FENCE); set(8, 1, z, FENCE); }
  for (let x = 0; x <= 8; x++) if (x !== 4) set(x, 1, 8, FENCE);
  set(5, 1, 8, FENCE); set(5, 2, 8, "minecraft:red_concrete");
  set(2, 1, 6, "minecraft:poppy"); set(6, 1, 6, "minecraft:dandelion");
  set(2, 1, 7, "minecraft:azure_bluet"); set(6, 1, 7, "minecraft:poppy");
  set(2, 1, 1, "minecraft:crafting_table"); set(6, 1, 2, "minecraft:lantern");
});

// ---------- 農場（15×11） ----------
const farm = blueprint(15, 11, 5, (set, box) => {
  const FENCE = "minecraft:oak_fence";
  box(0, 1, 0, 14, 5, 10, AIR);
  box(0, 0, 0, 14, 0, 10, "minecraft:grass_block");
  box(1, 0, 1, 9, 0, 5, "minecraft:farmland");
  box(1, 0, 3, 9, 0, 3, "minecraft:water");
  box(1, 1, 1, 9, 1, 1, "minecraft:wheat");
  box(1, 1, 2, 9, 1, 2, "minecraft:carrots");
  box(1, 1, 4, 9, 1, 4, "minecraft:potatoes");
  box(1, 1, 5, 9, 1, 5, "minecraft:beetroot");
  set(5, 1, 3, FENCE); set(5, 2, 3, "minecraft:hay_block"); set(5, 3, 3, "minecraft:carved_pumpkin");
  for (let i = 0; i <= 10; i++) {
    set(i, 1, 0, FENCE); if (i !== 5) set(i, 1, 6, FENCE);
  }
  for (let z = 0; z <= 6; z++) { set(0, 1, z, FENCE); set(10, 1, z, FENCE); }
  set(0, 2, 6, "minecraft:lantern"); set(10, 2, 6, "minecraft:lantern");
  box(5, 0, 6, 5, 0, 10, "minecraft:coarse_dirt");
  box(11, 0, 1, 14, 0, 4, "minecraft:oak_planks");
  box(11, 1, 1, 14, 3, 4, "minecraft:oak_planks");
  box(12, 1, 2, 13, 3, 3, AIR);
  box(11, 4, 1, 14, 4, 4, "minecraft:spruce_planks");
  box(12, 1, 4, 12, 2, 4, AIR);
  set(11, 2, 2, "minecraft:glass_pane"); set(14, 2, 2, "minecraft:glass_pane");
  set(13, 1, 2, "minecraft:barrel");
  set(11, 1, 6, "minecraft:composter"); set(12, 1, 6, "minecraft:barrel");
  set(13, 1, 6, "minecraft:hay_block"); set(14, 1, 6, "minecraft:hay_block");
});

// ---------- マンション（13×10、5階建て） ----------
const mansion = blueprint(13, 10, 21, (set, box) => {
  const WALL = "minecraft:light_gray_concrete", DARK = "minecraft:gray_concrete";
  const PANE = "minecraft:glass_pane", STONE = "minecraft:smooth_stone";
  box(0, 1, 0, 12, 21, 9, AIR);
  box(0, 0, 0, 12, 0, 7, "minecraft:stone_bricks");
  box(3, 0, 8, 9, 0, 9, "minecraft:polished_andesite");
  box(0, 1, 0, 12, 19, 7, WALL);
  box(1, 1, 1, 11, 19, 6, AIR);
  for (const x of [0, 3, 9, 12]) box(x, 1, 7, x, 19, 7, DARK);
  box(0, 1, 0, 0, 19, 0, DARK); box(12, 1, 0, 12, 19, 0, DARK);
  for (let f = 0; f < 5; f++) {
    const base = 1 + 4 * f;
    if (f < 4) {
      const y = 4 * f + 4;
      box(0, y, 0, 12, y, 7, DARK);
      box(1, y, 1, 11, y, 6, STONE);
    }
    for (const x of f === 0 ? [1, 2, 10, 11] : [1, 2, 4, 5, 7, 8, 10, 11])
      for (const dy of [1, 2]) set(x, base + dy, 7, PANE);
    for (const x of [2, 4, 6, 8, 10]) for (const dy of [1, 2]) set(x, base + dy, 0, PANE);
    for (const z of [2, 5]) for (const dy of [1, 2]) { set(0, base + dy, z, PANE); set(12, base + dy, z, PANE); }
    if (f >= 1) {
      box(3, 4 * f, 8, 9, 4 * f, 9, STONE);
      box(3, base, 9, 9, base, 9, "minecraft:iron_bars");
      set(3, base, 8, "minecraft:iron_bars"); set(9, base, 8, "minecraft:iron_bars");
      box(6, base, 7, 6, base + 1, 7, AIR);
    }
  }
  for (let f = 0; f < 4; f++) {
    const base = 1 + 4 * f;
    for (let k = 1; k <= 4; k++) set(1, base + k - 1, k, "minecraft:oak_planks");
    box(1, 4 * f + 4, 1, 1, 4 * f + 4, 3, AIR);
  }
  box(5, 1, 7, 7, 2, 7, AIR);
  box(3, 1, 9, 3, 3, 9, "minecraft:stone_brick_wall"); box(9, 1, 9, 9, 3, 9, "minecraft:stone_brick_wall");
  set(4, 3, 8, "minecraft:lantern"); set(8, 3, 8, "minecraft:lantern");
  box(0, 20, 0, 12, 20, 7, STONE);
  box(0, 21, 0, 12, 21, 7, "minecraft:stone_brick_slab");
  box(1, 21, 1, 11, 21, 6, AIR);
});

// ---------- 団地（27×15、3棟＋広場） ----------
const complex = blueprint(27, 15, 14, (set, box) => {
  const WALL = "minecraft:white_concrete", DARK = "minecraft:gray_concrete", PANE = "minecraft:glass_pane";
  const BRICK = "minecraft:stone_bricks";
  const tree = (x, z) => {
    box(x - 1, 4, z - 1, x + 1, 5, z + 1, "minecraft:oak_leaves");
    set(x, 6, z, "minecraft:oak_leaves");
    box(x, 1, z, x, 5, z, "minecraft:oak_log");
  };
  box(0, 1, 0, 26, 14, 14, AIR);
  box(0, 0, 0, 26, 0, 14, "minecraft:polished_andesite");
  for (const ox of [0, 10, 20]) {
    box(ox, 0, 0, ox + 6, 0, 6, BRICK);
    box(ox, 1, 0, ox + 6, 11, 6, WALL);
    box(ox + 1, 1, 1, ox + 5, 11, 5, AIR);
    box(ox, 1, 6, ox, 11, 6, DARK); box(ox + 6, 1, 6, ox + 6, 11, 6, DARK);
    for (const y of [4, 8]) { box(ox, y, 0, ox + 6, y, 6, DARK); box(ox + 1, y, 1, ox + 5, y, 5, "minecraft:smooth_stone"); }
    box(ox, 12, 0, ox + 6, 12, 6, "minecraft:red_concrete");
    box(ox, 13, 0, ox + 6, 13, 6, "minecraft:brick_slab");
    box(ox + 1, 13, 1, ox + 5, 13, 5, AIR);
    for (let f = 0; f < 3; f++) {
      const base = 1 + 4 * f;
      for (const x of [1, 5]) for (const dy of [1, 2]) set(ox + x, base + dy, 6, PANE);
      for (const dy of [1, 2]) set(ox + 3, base + dy, 0, PANE);
      box(ox + 3, base, 6, ox + 3, base + 1, 6, AIR);
      if (f >= 1) {
        box(ox + 1, 4 * f, 7, ox + 5, 4 * f, 7, "minecraft:smooth_stone");
        box(ox + 1, base, 7, ox + 5, base, 7, "minecraft:iron_bars");
        set(ox + 3, base, 7, AIR);
      }
    }
    for (let f = 0; f < 2; f++) {
      const base = 1 + 4 * f;
      for (let k = 1; k <= 4; k++) set(ox + 1, base + k - 1, k, "minecraft:oak_planks");
      box(ox + 1, 4 * f + 4, 1, ox + 1, 4 * f + 4, 3, AIR);
    }
  }
  box(11, 0, 9, 15, 0, 13, BRICK);
  box(12, 0, 10, 14, 0, 12, "minecraft:water");
  for (const x of [8, 18]) {
    box(x, 1, 8, x, 3, 8, "minecraft:oak_fence"); set(x, 4, 8, "minecraft:lantern");
    set(x, 1, 11, "minecraft:oak_slab");
  }
  tree(4, 11); tree(22, 11);
});

// ---------- 病院（13×10） ----------
const hospital = blueprint(13, 10, 8, (set, box) => {
  const WALL = "minecraft:white_concrete", RED = "minecraft:red_concrete", PANE = "minecraft:glass_pane";
  box(0, 1, 0, 12, 8, 9, AIR);
  box(0, 0, 0, 12, 0, 8, "minecraft:smooth_stone");
  box(0, 0, 9, 12, 0, 9, "minecraft:stone_bricks");
  box(0, 1, 0, 12, 5, 8, WALL);
  box(1, 1, 1, 11, 5, 7, AIR);
  box(0, 6, 0, 12, 6, 8, "minecraft:smooth_stone");
  box(0, 7, 0, 12, 7, 8, "minecraft:stone_brick_slab");
  box(1, 7, 1, 11, 7, 7, AIR);
  box(5, 1, 8, 7, 3, 8, AIR);
  box(4, 1, 9, 4, 3, 9, "minecraft:quartz_block");
  box(8, 1, 9, 8, 3, 9, "minecraft:quartz_block");
  box(4, 4, 9, 8, 4, 9, "minecraft:quartz_block");
  for (const cx of [2, 10]) {
    box(cx, 2, 8, cx, 4, 8, RED);
    set(cx - 1, 3, 8, RED); set(cx + 1, 3, 8, RED);
  }
  for (const z of [2, 5]) for (const y of [2, 3]) { set(0, y, z, PANE); set(12, y, z, PANE); }
  for (const x of [3, 6, 9]) for (const y of [2, 3]) set(x, y, 0, PANE);
  for (const [x, z] of [[2, 2], [2, 4], [10, 2], [10, 4]]) {
    set(x, 1, z, "minecraft:white_wool"); set(x + 1, 1, z, "minecraft:white_wool");
  }
  box(5, 1, 6, 7, 1, 6, "minecraft:quartz_block");
  set(9, 1, 6, "minecraft:chest");
  set(3, 5, 4, "minecraft:sea_lantern"); set(9, 5, 4, "minecraft:sea_lantern");
});

// ---------- 学校（15×11） ----------
const school = blueprint(15, 11, 10, (set, box) => {
  const BRICK = "minecraft:brick_block", PANE = "minecraft:glass_pane", WOOD = "minecraft:dark_oak_planks";
  box(0, 1, 0, 14, 10, 10, AIR);
  box(0, 0, 0, 14, 0, 9, "minecraft:smooth_stone");
  box(0, 0, 10, 14, 0, 10, "minecraft:stone_bricks");
  box(0, 1, 0, 14, 4, 9, BRICK);
  box(1, 1, 1, 13, 4, 8, AIR);
  box(0, 5, 0, 14, 5, 9, WOOD);
  box(0, 6, 0, 14, 6, 9, "minecraft:brick_slab");
  box(1, 6, 1, 13, 6, 8, AIR);
  box(6, 6, 3, 8, 8, 5, BRICK);
  box(6, 9, 3, 8, 9, 5, WOOD);
  set(7, 7, 5, "minecraft:sea_lantern");
  box(6, 1, 9, 8, 2, 9, AIR);
  box(6, 3, 9, 8, 3, 9, WOOD);
  for (const x of [2, 4, 10, 12]) for (const y of [2, 3]) set(x, y, 9, PANE);
  for (const z of [3, 6]) for (const y of [2, 3]) { set(0, y, z, PANE); set(14, y, z, PANE); }
  box(4, 2, 1, 10, 3, 1, "minecraft:black_concrete");
  for (const z of [3, 5]) for (const x of [3, 5, 9, 11]) set(x, 1, z, "minecraft:oak_slab");
  box(1, 1, 10, 1, 5, 10, "minecraft:oak_fence");
  set(2, 5, 10, "minecraft:red_wool");
  set(5, 1, 10, "minecraft:lantern"); set(9, 1, 10, "minecraft:lantern");
});

// ---------- 小型工場（11×9） ----------
const factoryS = blueprint(11, 9, 9, (set, box) => {
  const WALL = "minecraft:light_gray_concrete", PANE = "minecraft:glass_pane";
  box(0, 1, 0, 10, 9, 8, AIR);
  box(0, 0, 0, 10, 0, 8, "minecraft:gray_concrete");
  box(0, 1, 0, 10, 4, 6, WALL);
  box(1, 1, 1, 9, 4, 5, AIR);
  box(0, 5, 0, 10, 5, 6, "minecraft:smooth_stone");
  box(3, 1, 6, 7, 3, 6, AIR);
  box(3, 4, 6, 7, 4, 6, "minecraft:iron_block");
  for (const x of [2, 4, 6, 8]) set(x, 3, 0, PANE);
  for (const z of [2, 4]) { set(0, 3, z, PANE); set(10, 3, z, PANE); }
  box(8, 6, 2, 8, 8, 2, "minecraft:brick_block");
  set(8, 9, 2, "minecraft:campfire");
  box(1, 1, 1, 4, 1, 1, "minecraft:furnace");
  set(6, 1, 1, "minecraft:hopper"); set(8, 1, 1, "minecraft:crafting_table");
  set(6, 1, 3, "minecraft:anvil"); set(2, 1, 4, "minecraft:chest");
  set(3, 4, 3, "minecraft:glowstone"); set(7, 4, 3, "minecraft:glowstone");
  box(8, 1, 7, 9, 2, 7, "minecraft:barrel");
  set(2, 1, 7, "minecraft:barrel");
});

// ---------- 大型工場（21×13） ----------
const factoryL = blueprint(21, 13, 13, (set, box) => {
  const WALL = "minecraft:light_gray_concrete", PANE = "minecraft:glass_pane", FLOOR = "minecraft:smooth_stone";
  box(0, 1, 0, 20, 13, 12, AIR);
  box(0, 0, 0, 20, 0, 12, "minecraft:gray_concrete");
  box(0, 1, 0, 9, 5, 8, WALL);
  box(1, 1, 1, 8, 5, 7, AIR);
  box(0, 6, 0, 9, 6, 8, FLOOR);
  box(11, 1, 0, 20, 6, 8, WALL);
  box(12, 1, 1, 19, 6, 7, AIR);
  box(11, 7, 0, 20, 7, 8, FLOOR);
  box(3, 1, 8, 6, 3, 8, AIR); box(3, 4, 8, 6, 4, 8, "minecraft:iron_block");
  box(14, 1, 8, 17, 4, 8, AIR); box(14, 5, 8, 17, 5, 8, "minecraft:iron_block");
  for (const x of [2, 4, 6]) set(x, 3, 0, PANE);
  for (const x of [12, 14, 16, 18]) set(x, 4, 0, PANE);
  for (const z of [3, 5]) { set(0, 3, z, PANE); set(20, 4, z, PANE); }
  for (const x of [13, 16, 19]) {
    box(x, 8, 2, x, 11, 2, "minecraft:brick_block");
    set(x, 12, 2, "minecraft:campfire");
  }
  box(1, 1, 10, 3, 4, 12, "minecraft:white_concrete");
  box(1, 3, 10, 3, 3, 12, "minecraft:glass");
  box(18, 1, 10, 20, 4, 12, "minecraft:white_concrete");
  box(18, 3, 10, 20, 3, 12, "minecraft:glass");
  box(1, 1, 1, 8, 1, 1, "minecraft:furnace");
  box(12, 1, 1, 19, 1, 1, "minecraft:blast_furnace");
  for (const x of [3, 5]) set(x, 1, 4, "minecraft:hopper");
  set(14, 1, 4, "minecraft:anvil"); set(16, 1, 4, "minecraft:anvil");
  set(5, 1, 6, "minecraft:chest"); set(15, 1, 6, "minecraft:chest");
  set(4, 5, 4, "minecraft:sea_lantern"); set(15, 6, 4, "minecraft:sea_lantern");
});

const BUILDINGS = {
  house: { name: "一軒家", cost: 300, sec: 15, mats: MAT_HOUSE, ...house },
  apartment: { name: "アパート", cost: 500, sec: 30, mats: MAT_APT, ...apartment },
  mansion: { name: "マンション", cost: 1500, sec: 60, mats: MAT_MANSION, ...mansion },
  complex: { name: "団地", cost: 4000, sec: 120, mats: MAT_COMPLEX, ...complex },
  shop: { name: "商店", cost: 1000, sec: 25, mats: MAT_SHOP, ...shop },
  bigshop: { name: "大型店", cost: 3500, sec: 70, mats: MAT_BIGSHOP, ...bigshop },
  farm: { name: "農場", cost: 800, sec: 20, mats: MAT_FARM, ...farm },
  park: { name: "公園", cost: 600, sec: 15, mats: MAT_PARK, ...park },
  bigpark: { name: "大公園", cost: 1800, sec: 45, mats: MAT_BIGPARK, ...bigpark },
  hospital: { name: "病院", cost: 2500, sec: 50, mats: MAT_HOSPITAL, ...hospital },
  school: { name: "学校", cost: 2000, sec: 45, mats: MAT_SCHOOL, ...school },
  factory_s: { name: "小型工場", cost: 2000, sec: 40, mats: MAT_FAC_S, ...factoryS },
  factory_l: { name: "大型工場", cost: 6000, sec: 90, mats: MAT_FAC_L, ...factoryL },
};

// ---------- 配置の計算（プレイヤーの向きで回転） ----------
function makePlacer(bp, ax, az, gy, f) {
  const cx = bp.w >> 1;
  const at = (lx, lz) => ({
    x: ax + (lx - cx) * -f.z + (lz - (bp.d - 1)) * -f.x,
    z: az + (lx - cx) * f.x + (lz - (bp.d - 1)) * -f.z,
  });
  return { f, gy, at, ax, az };
}
function place(bp, p) {
  const v = p.getViewDirection();
  const f = Math.abs(v.x) > Math.abs(v.z) ? { x: Math.sign(v.x), z: 0 } : { x: 0, z: Math.sign(v.z) };
  const gy = Math.floor(p.location.y) - 1;
  const ax = Math.floor(p.location.x) + f.x * 3, az = Math.floor(p.location.z) + f.z * 3;
  return makePlacer(bp, ax, az, gy, f);
}
function footprint(bp, pl) {
  const cs = [[0, 0], [bp.w - 1, 0], [bp.w - 1, bp.d - 1], [0, bp.d - 1]].map(([x, z]) => pl.at(x, z));
  const xs = cs.map((c) => c.x), zs = cs.map((c) => c.z);
  return { x1: Math.min(...xs), x2: Math.max(...xs), z1: Math.min(...zs), z2: Math.max(...zs) };
}

// 建てられない理由を返す（建てられるなら null）
function problem(bp, pl, t) {
  const dim = world.getDimension("overworld");
  const fp = footprint(bp, pl);
  if (!t || !inOwnedIsland(fp, t)) return "自分の島の外です";
  if ((t.buildingJobs ?? []).some((j) => overlaps(fp, { x1: j.x, x2: j.x + j.sx - 1, z1: j.z, z2: j.z + j.sz - 1 })))
    return "ここは今、別の建物を建築中です";
  for (let x = fp.x1; x <= fp.x2; x++)
    for (let z = fp.z1; z <= fp.z2; z++) {
      const g = dim.getBlock({ x, y: pl.gy, z });
      if (!g) return "まだ読み込まれていません";
      if (g.isAir || g.isLiquid) return "足場がありません";
      for (let y = 1; y <= bp.h; y++) {
        const b = dim.getBlock({ x, y: pl.gy + y, z });
        if (!b) return "まだ読み込まれていません";
        if (!b.isAir && !PASS.has(b.typeId)) return "何かとかぶっています";
      }
    }
  return null;
}

// 建てる前の警告・ヒント
function siteWarning(kind, bp, pl, t) {
  const fp = footprint(bp, pl);
  const mx = (fp.x1 + fp.x2 + 1) / 2, mz = (fp.z1 + fp.z2 + 1) / 2;
  const list = t?.buildings ?? [];
  if (HOMES_SET.has(kind)) {
    const nearFac = list.filter((b) =>
      (b.type === "factory_s" || b.type === "factory_l") &&
      Math.hypot(b.x + b.sx / 2 - mx, b.z + b.sz / 2 - mz) <= (b.type === "factory_l" ? 32 : 20));
    if (nearFac.length >= 2) return "§c警告：工場に囲まれて汚染がひどくなります";
    if (nearFac.length === 1) return "§e注意：工場の近くです（空気・満足度が下がります）";
    if (list.some((b) => (b.type === "park" || b.type === "bigpark") &&
      Math.hypot(b.x + b.sx / 2 - mx, b.z + b.sz / 2 - mz) <= (b.type === "bigpark" ? 30 : 22))) {
      return "§a良い場所：公園が近く環境が良くなります";
    }
  } else if (kind === "factory_s" || kind === "factory_l") {
    const r = kind === "factory_l" ? 32 : 20;
    if (list.some((b) => HOMES_SET.has(b.type) && Math.hypot(b.x + b.sx / 2 - mx, b.z + b.sz / 2 - mz) <= r)) {
      return "§e注意：住宅の近くです（周辺が大気汚染になります）";
    }
  } else if (kind === "park" || kind === "bigpark") {
    const r = kind === "bigpark" ? 30 : 22;
    if (list.some((b) => HOMES_SET.has(b.type) && Math.hypot(b.x + b.sx / 2 - mx, b.z + b.sz / 2 - mz) <= r)) {
      return "§a良い場所：周囲の住宅の環境・空気が上がります";
    }
  }
  return null;
}

// ---------- 仮の枠 ----------
const sessions = new Map();

function drawFrame(p, bp, pl, particle) {
  const fp = footprint(bp, pl), dim = p.dimension, y = pl.gy + 1.1;
  const dot = (x, yy, z) => { try { dim.spawnParticle(particle, { x, y: yy, z }); } catch {} };
  for (let x = fp.x1; x <= fp.x2 + 1; x++) { dot(x, y, fp.z1); dot(x, y, fp.z2 + 1); }
  for (let z = fp.z1; z <= fp.z2 + 1; z++) { dot(fp.x1, y, z); dot(fp.x2 + 1, y, z); }
  for (const x of [fp.x1, fp.x2 + 1])
    for (const z of [fp.z1, fp.z2 + 1])
      for (let k = 1; k <= bp.h; k += 2) dot(x, pl.gy + 1 + k, z);
}

system.runInterval(() => {
  for (const [pid, s] of sessions) {
    const p = world.getAllPlayers().find((x) => x.id === pid);
    if (!p) { sessions.delete(pid); continue; }
    const bp = BUILDINGS[s.kind], pl = place(bp, p);
    const key = [pl.ax, pl.az, pl.gy, pl.f.x, pl.f.z].join();
    if (key !== s.key) {
      s.key = key;
      const t = load().teams[s.team];
      s.err = problem(bp, pl, t);
      s.warn = s.err ? null : siteWarning(s.kind, bp, pl, t);
    }
    drawFrame(p, bp, pl, s.err ? "minecraft:villager_angry" : "minecraft:villager_happy");
    p.onScreenDisplay.setActionBar(
      s.err ?? `${s.warn ? `${s.warn}　` : ""}コンパス：建築開始（${Math.max(1, Math.round(bp.sec * BUILD_TIME_SCALE))}秒） ／ しゃがみ＋コンパス：やめる`
    );
  }
}, 8);

// ---------- 建築（完了時にブロックを設置） ----------
function construct(bp, pl, teamName) {
  const dim = world.getDimension("overworld");
  system.runJob((function* () {
    let todo = bp.blocks, err = "";
    for (let round = 0; round < 3 && todo.length; round++) {
      const failed = [];
      let n = 0;
      for (const b of todo) {
        const [lx, ly, lz, type] = b, w = pl.at(lx, lz);
        try { dim.setBlockType({ x: w.x, y: pl.gy + ly, z: w.z }, type); } catch (e) { failed.push(b); err = String(e); }
        if (++n % 40 === 0) yield;
      }
      todo = failed;
      for (let i = 0; i < 20; i++) yield;
    }
    if (todo.length) {
      const c = {};
      for (const b of todo) c[b[3]] = (c[b[3]] ?? 0) + 1;
      world.sendMessage(`【${teamName}】置けなかったブロック：${todo.length}個\n` +
        Object.entries(c).map(([k, v]) => `${k.replace("minecraft:", "")} ×${v}`).join("\n") +
        `\n${err.slice(0, 120)}`);
    }
  })());
}

// 建築中の進行チェック（5秒ごと）
system.runInterval(() => {
  const d = load(), now = nowTicks(), dim = world.getDimension("overworld");
  let changed = false;
  for (const t of Object.values(d.teams)) {
    if (!t.buildingJobs?.length) continue;
    const rest = [];
    for (const job of t.buildingJobs) {
      const bp = BUILDINGS[job.kind];
      if (!bp) { changed = true; continue; }
      if (now < job.finishAt) {
        rest.push(job);
        const y = job.y + 1.5;
        for (const [x, z] of [[job.x, job.z], [job.x + job.sx, job.z], [job.x, job.z + job.sz], [job.x + job.sx, job.z + job.sz]]) {
          try { dim.spawnParticle("minecraft:basic_smoke_particle", { x, y, z }); } catch {}
        }
        continue;
      }
      if (!dim.getBlock({ x: job.ax, y: job.gy, z: job.az })) { rest.push(job); continue; }
      const pl = makePlacer(bp, job.ax, job.az, job.gy, { x: job.f[0], z: job.f[1] });
      (t.buildings ??= []).push({
        type: job.kind, x: job.x, y: job.y, z: job.z, sx: job.sx, sz: job.sz, f: job.f,
      });
      changed = true;
      construct(bp, pl, t.name);
      sayTo(t, `${bp.name}が完成しました！`);
      for (const p of world.getAllPlayers()) {
        if (t.members[p.id]) try { p.playSound("random.levelup", { volume: 0.7, pitch: 1 }); } catch {}
      }
    }
    if (rest.length !== t.buildingJobs.length) {
      t.buildingJobs = rest;
      changed = true;
    }
  }
  if (changed) save(d);
}, 100);

function confirm(player, s) {
  const d = load(), t = d.teams[s.team];
  if (!t || !canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const bp = BUILDINGS[s.kind], pl = place(bp, player);
  const err = problem(bp, pl, t);
  if (err) return player.sendMessage(`ここには建てられません：${err}`);
  if (t.money < bp.cost) return player.sendMessage(`国庫のお金が足りません（${bp.cost}円）`);
  const miss = missingMats(player, bp.mats);
  if (miss.length) return player.sendMessage(`素材が足りません：\n${miss.join("／")}`);

  t.money -= bp.cost;
  takeMats(player, bp.mats);
  const fp = footprint(bp, pl);
  const sec = Math.max(1, Math.round(bp.sec * BUILD_TIME_SCALE));
  (t.buildingJobs ??= []).push({
    kind: s.kind, x: fp.x1, y: pl.gy, z: fp.z1,
    sx: fp.x2 - fp.x1 + 1, sz: fp.z2 - fp.z1 + 1,
    ax: pl.ax, az: pl.az, gy: pl.gy, f: [pl.f.x, pl.f.z],
    finishAt: nowTicks() + sec * 20,
  });
  save(d);
  sessions.delete(player.id);
  player.sendMessage(`${bp.name}の建築を始めました（-${bp.cost}円／あと約${sec}秒で完成）`);
  const wmsg = siteWarning(s.kind, bp, pl, t);
  if (wmsg) player.sendMessage(wmsg);
}

// main.js から呼ぶ：コンパスを使った時、建設中なら true
export function placingUse(player) {
  const s = sessions.get(player.id);
  if (!s) return false;
  if (player.isSneaking) {
    sessions.delete(player.id);
    player.sendMessage("建設をやめました");
  } else confirm(player, s);
  return true;
}

export async function buildMenu(player, id) {
  const t = load().teams[id];
  if (!canBuild(t, player)) return player.sendMessage("建設の権限がありません");
  const keys = Object.keys(BUILDINGS);
  const now = nowTicks();
  const active = (t.buildingJobs ?? []).map((j) =>
    `${BUILDINGS[j.kind]?.name ?? j.kind}（あと約${Math.max(1, Math.ceil((j.finishAt - now) / 20))}秒）`);
  const body = active.length
    ? `国庫: ${t.money}円\n建築中: ${active.join("、")}`
    : `国庫: ${t.money}円\n※ クリエイティブは素材不要`;
  const form = new ActionFormData().title("建設").body(body);
  keys.forEach((k) => {
    const b = BUILDINGS[k];
    const sec = Math.max(1, Math.round(b.sec * BUILD_TIME_SCALE));
    form.button(`${b.name}（${b.cost}円 / ${sec}秒）\n${matText(b.mats)}`);
  });
  const res = await form.show(player);
  if (res.canceled) return;
  const kind = keys[res.selection];
  const bp = BUILDINGS[kind];
  if (t.money < bp.cost) return player.sendMessage(`国庫のお金が足りません（${bp.cost}円）`);
  const miss = missingMats(player, bp.mats);
  if (miss.length) return player.sendMessage(`素材が足りません：\n${miss.join("／")}`);
  sessions.set(player.id, { kind, team: id, center: t.center, key: "" });
  player.sendMessage("建てたい場所に立って、向きを決めてください。入口はあなたの方を向きます");
}

// zone.js から呼ぶ
export function autoBuildSpec(kind) {
  const bp = BUILDINGS[kind];
  return bp ? { w: bp.w, d: bp.d, h: bp.h, cost: bp.cost, name: bp.name } : null;
}
export function autoConstruct(kind, ax, az, gy, f, teamName) {
  const bp = BUILDINGS[kind];
  if (!bp) return false;
  construct(bp, makePlacer(bp, ax, az, gy, f), teamName);
  return true;
}
