import { world, system, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

export const TRADE_TAX = 0.10;     // 取引税（国庫に入る）
export const DELIVERY_FEE = 0.20;  // 配送料（国庫に入る）
const DELIVERY_TICKS = 3 * 60 * 20; // 3分
const SETS = [1, 2, 3, 5, 10];

const PRODUCTS = [
  { name: "パン", id: "minecraft:bread", n: 1, price: 10 },
  { name: "たいまつ（8個）", id: "minecraft:torch", n: 8, price: 15 },
  { name: "木材（16個）", id: "minecraft:oak_planks", n: 16, price: 20 },
  { name: "砂（16個）", id: "minecraft:sand", n: 16, price: 20 },
  { name: "ガラス（8個）", id: "minecraft:glass", n: 8, price: 25 },
  { name: "種セット（小麦8個）", id: "minecraft:wheat_seeds", n: 8, price: 15 },
  { name: "苗木", id: "minecraft:oak_sapling", n: 1, price: 20 },
  { name: "骨粉（8個）", id: "minecraft:bone_meal", n: 8, price: 30 },
];

const load = () => JSON.parse(world.getDynamicProperty("sora:data") ?? '{"next":0,"teams":{}}');
const save = (d) => world.setDynamicProperty("sora:data", JSON.stringify(d));
const getMoney = (p) => p.getDynamicProperty("sora:money") ?? 0;
const addMoney = (p, n) => {
  p.setDynamicProperty("sora:money", getMoney(p) + n);
  p.onScreenDisplay.setActionBar(`${n >= 0 ? "+" : ""}${n}円（所持金 ${getMoney(p)}円）`);
};
const shopsOf = (t) => (t.buildings ?? []).filter((b) => b.type === "shop");
const inShop = (p, t) => p.dimension.id === "minecraft:overworld" && shopsOf(t).some((b) =>
  p.location.x >= b.x && p.location.x < b.x + b.sx &&
  p.location.z >= b.z && p.location.z < b.z + b.sz &&
  p.location.y >= b.y && p.location.y < b.y + 10);

async function show(player, form) {
  for (let i = 0; i < 60; i++) {
    const res = await form.show(player);
    if (res.cancelationReason !== "UserBusy") return res;
    await system.waitTicks(10);
  }
  return { canceled: true };
}

// アイテムを渡す（入りきらない分は足元に落とす）
function give(player, id, count) {
  const inv = player.getComponent("minecraft:inventory").container;
  while (count > 0) {
    const c = Math.min(64, count);
    count -= c;
    const left = inv.addItem(new ItemStack(id, c));
    if (left) player.dimension.spawnItem(left, player.location);
  }
}

// ---------- デリバリーの配達（ワールドを閉じても注文は残る） ----------
const orders = (p) => JSON.parse(p.getDynamicProperty("sora:orders") ?? "[]");
system.runInterval(() => {
  const now = world.getDynamicProperty("sora:time") ?? 0;
  for (const p of world.getAllPlayers()) {
    const list = orders(p);
    if (!list.some((o) => o.due <= now)) continue;
    const rest = [];
    for (const o of list) {
      if (o.due <= now) {
        give(p, o.id, o.count);
        p.sendMessage(`デリバリーが届きました：${o.name}`);
      } else rest.push(o);
    }
    p.setDynamicProperty("sora:orders", JSON.stringify(rest));
  }
}, 100);

// ---------- 買い物 ----------
function purchase(player, tid, p, sets, delivery) {
  const d = load(), t = d.teams[tid];
  if (!t || !t.members[player.id]) return;
  if (delivery ? !shopsOf(t).length : !inShop(player, t))
    return player.sendMessage("今は買えません（商店が必要です）");
  const base = p.price * sets;
  const tax = Math.ceil(base * TRADE_TAX);
  const fee = delivery ? Math.ceil(base * DELIVERY_FEE) : 0;
  const total = base + tax + fee;
  if (getMoney(player) < total) return player.sendMessage(`お金が足りません（${total}円）`);
  t.money += tax + fee; // 税と配送料は国庫へ（商品代は店の仕入れとして消える）
  save(d);
  addMoney(player, -total);
  const count = p.n * sets;
  if (delivery) {
    const list = orders(player);
    list.push({ id: p.id, count, name: `${p.name} ×${sets}`,
      due: (world.getDynamicProperty("sora:time") ?? 0) + DELIVERY_TICKS });
    player.setDynamicProperty("sora:orders", JSON.stringify(list));
    player.sendMessage(`${p.name} ×${sets} を注文しました（${total}円）。3分後に届きます`);
  } else {
    give(player, p.id, count);
    player.sendMessage(`${p.name} ×${sets} を買いました（${total}円、うち税${tax}円）`);
  }
}

async function productList(player, tid, delivery) {
  const mult = 1 + TRADE_TAX + (delivery ? DELIVERY_FEE : 0);
  const form = new ActionFormData().title(delivery ? "デリバリー" : "店頭")
    .body(`所持金: ${getMoney(player)}円\n（値段は1セットの目安です）`);
  PRODUCTS.forEach((p) => form.button(`${p.name}\n約${Math.ceil(p.price * mult)}円`));
  const res = await show(player, form);
  if (res.canceled) return;
  const p = PRODUCTS[res.selection];
  const q = await show(player, new ModalFormData().title(p.name)
    .dropdown("セット数", SETS.map((n) => `${n}セット`)));
  if (q.canceled) return;
  purchase(player, tid, p, SETS[q.formValues[0]], delivery);
}

// main.js から呼ぶ
export async function shopMenu(player, tid) {
  const t = load().teams[tid];
  if (!shopsOf(t).length) return player.sendMessage("この国には商店がありません。先に商店を建ててください");
  const here = inShop(player, t);
  const res = await show(player, new ActionFormData().title("商店")
    .body(`所持金: ${getMoney(player)}円`)
    .button(`店頭で買う\n${here ? "（この店で買えます）" : "（商店の敷地の中で）"}`)
    .button(`デリバリーで買う\n（+${Math.round(DELIVERY_FEE * 100)}%・3分後に届く）`));
  if (res.canceled) return;
  if (res.selection === 0 && !here) return player.sendMessage("商店の敷地の中に入ってください");
  productList(player, tid, res.selection === 1);
}

// 商店の中にいるかどうか／店頭の商品一覧を開く（main.js から使う）
export const atShop = (player, tid) => {
  const t = load().teams[tid];
  return !!t && inShop(player, t);
};
export const storefront = (player, tid) => productList(player, tid, false);