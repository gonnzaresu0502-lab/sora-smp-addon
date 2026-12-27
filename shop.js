import { world, system, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

export const TRADE_TAX = 0.10;      // 取引税（国庫に入る）
export const DELIVERY_FEE = 0.20;   // 配送料（国庫に入る）
const DELIVERY_TICKS = 3 * 60 * 20; // 3分
const SETS = [1, 2, 3, 5, 10];
const CUSTOM_KEY = "sora:shopItems";

// tier: "small"（小商店＋大型店）/ "big"（大型店のみ）
const BASE_PRODUCTS = [
  // 小商店でも買える基本品
  { name: "パン", id: "minecraft:bread", n: 1, price: 10, tier: "small" },
  { name: "たいまつ（8個）", id: "minecraft:torch", n: 8, price: 15, tier: "small" },
  { name: "木材（16個）", id: "minecraft:oak_planks", n: 16, price: 20, tier: "small" },
  { name: "砂（16個）", id: "minecraft:sand", n: 16, price: 20, tier: "small" },
  { name: "ガラス（8個）", id: "minecraft:glass", n: 8, price: 25, tier: "small" },
  { name: "種セット（小麦8個）", id: "minecraft:wheat_seeds", n: 8, price: 15, tier: "small" },
  { name: "苗木", id: "minecraft:oak_sapling", n: 1, price: 20, tier: "small" },
  { name: "骨粉（8個）", id: "minecraft:bone_meal", n: 8, price: 30, tier: "small" },
  // 大型店専用
  { name: "丸石（32個）", id: "minecraft:cobblestone", n: 32, price: 30, tier: "big" },
  { name: "石（32個）", id: "minecraft:stone", n: 32, price: 45, tier: "big" },
  { name: "土（32個）", id: "minecraft:dirt", n: 32, price: 25, tier: "big" },
  { name: "石炭（16個）", id: "minecraft:coal", n: 16, price: 40, tier: "big" },
  { name: "鉄インゴット（8個）", id: "minecraft:iron_ingot", n: 8, price: 90, tier: "big" },
  { name: "金インゴット（4個）", id: "minecraft:gold_ingot", n: 4, price: 100, tier: "big" },
  { name: "レッドストーン（16個）", id: "minecraft:redstone", n: 16, price: 80, tier: "big" },
  { name: "革（8個）", id: "minecraft:leather", n: 8, price: 60, tier: "big" },
];

const load = () => JSON.parse(world.getDynamicProperty("sora:data") ?? '{"next":0,"teams":{}}');
const save = (d) => world.setDynamicProperty("sora:data", JSON.stringify(d));
const loadCustom = () => JSON.parse(world.getDynamicProperty(CUSTOM_KEY) ?? "[]");
const saveCustom = (list) => world.setDynamicProperty(CUSTOM_KEY, JSON.stringify(list));
const getMoney = (p) => p.getDynamicProperty("sora:money") ?? 0;
const addMoney = (p, n) => {
  p.setDynamicProperty("sora:money", getMoney(p) + n);
  p.onScreenDisplay.setActionBar(`${n >= 0 ? "+" : ""}${n}円（所持金 ${getMoney(p)}円）`);
};

const shopsOf = (t) => (t.buildings ?? []).filter((b) => b.type === "shop" || b.type === "bigshop");
const hasBigShop = (t) => (t.buildings ?? []).some((b) => b.type === "bigshop");
const insideBox = (p, b) =>
  p.location.x >= b.x && p.location.x < b.x + b.sx &&
  p.location.z >= b.z && p.location.z < b.z + b.sz &&
  p.location.y >= b.y && p.location.y < b.y + 12;
const shopAt = (p, t) => {
  if (p.dimension.id !== "minecraft:overworld") return null;
  const hit = shopsOf(t).filter((b) => insideBox(p, b));
  if (!hit.length) return null;
  return hit.some((b) => b.type === "bigshop") ? "big" : "small";
};
const productsFor = (isBig) => {
  const all = [...BASE_PRODUCTS, ...loadCustom()];
  return isBig ? all : all.filter((p) => p.tier !== "big");
};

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
  const isBig = delivery ? hasBigShop(t) : shopAt(player, t) === "big";
  const okHere = delivery ? shopsOf(t).length > 0 : shopAt(player, t) !== null;
  if (!okHere) return player.sendMessage("今は買えません（商店・大型店が必要です）");
  if (p.tier === "big" && !isBig) return player.sendMessage("この商品は大型店でのみ買えます");

  const base = p.price * sets;
  const tax = Math.ceil(base * TRADE_TAX);
  const fee = delivery ? Math.ceil(base * DELIVERY_FEE) : 0;
  const total = base + tax + fee;
  if (getMoney(player) < total) return player.sendMessage(`お金が足りません（${total}円）`);
  t.money += tax + fee;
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
  const t = load().teams[tid];
  if (!t) return;
  const isBig = delivery ? hasBigShop(t) : shopAt(player, t) === "big";
  const items = productsFor(isBig);
  const mult = 1 + TRADE_TAX + (delivery ? DELIVERY_FEE : 0);
  const title = `${delivery ? "デリバリー" : "店頭"}（${isBig ? "大型店" : "小商店"}）`;
  const note = isBig
    ? `所持金: ${getMoney(player)}円\n大型店のフル品揃えです`
    : `所持金: ${getMoney(player)}円\n大型店を建てると商品がさらに増えます`;
  const form = new ActionFormData().title(title).body(note);
  items.forEach((p) => {
    const tag = p.tier === "big" ? " [大型]" : "";
    form.button(`${p.name}${tag}\n約${Math.ceil(p.price * mult)}円`);
  });
  const res = await show(player, form);
  if (res.canceled) return;
  const p = items[res.selection];
  const q = await show(player, new ModalFormData().title(p.name)
    .dropdown("セット数", SETS.map((n) => `${n}セット`)));
  if (q.canceled) return;
  purchase(player, tid, p, SETS[q.formValues[0]], delivery);
}

// ---------- 【管理】adminタグ専用：商品追加・削除 ----------
async function addCustomItem(player) {
  if (!player.hasTag("admin")) return;
  const inv = player.getComponent("minecraft:inventory").container;
  const ids = [];
  for (let i = 0; i < inv.size; i++) {
    const it = inv.getItem(i);
    if (it && !ids.includes(it.typeId)) ids.push(it.typeId);
  }
  if (!ids.length) return player.sendMessage("先に追加したいアイテムをインベントリに入れてください");

  const res = await show(player, new ModalFormData().title("【管理】商品を追加")
    .dropdown("インベントリから選択", ids.map((id) => id.replace("minecraft:", "")))
    .textField("表示名（空欄ならID名）", "ダイヤ（1個）")
    .textField("1セットの個数（1〜64）", "1")
    .textField("値段（1円〜）", "100")
    .dropdown("販売する店", ["小商店と大型店", "大型店のみ"]));
  if (res.canceled) return;

  const id = ids[res.formValues[0]];
  const n = Math.floor(Number(res.formValues[2]));
  const price = Math.floor(Number(res.formValues[3]));
  if (!Number.isInteger(n) || n < 1 || n > 64) return player.sendMessage("個数は1〜64で入力してください");
  if (!Number.isSafeInteger(price) || price < 1) return player.sendMessage("値段は1以上の整数で入力してください");
  const rawName = String(res.formValues[1] ?? "").trim().slice(0, 20);
  const name = rawName || `${id.replace("minecraft:", "")}${n > 1 ? `（${n}個）` : ""}`;
  const tier = res.formValues[4] === 1 ? "big" : "small";

  const list = loadCustom();
  list.push({ name, id, n, price, tier, custom: true });
  saveCustom(list);
  player.sendMessage(`商品「${name}」を追加しました（${price}円／${tier === "big" ? "大型店のみ" : "全店舗"}）`);
}

async function removeCustomItem(player) {
  if (!player.hasTag("admin")) return;
  const list = loadCustom();
  if (!list.length) return player.sendMessage("追加されたカスタム商品はありません");
  const form = new ActionFormData().title("【管理】商品を削除").body("削除する商品を選んでください");
  list.forEach((p) => form.button(`${p.name}\n${p.price}円 / ${p.tier === "big" ? "大型店" : "全店舗"}`));
  form.button("閉じる");
  const res = await show(player, form);
  if (res.canceled || res.selection >= list.length) return;
  const removed = list.splice(res.selection, 1)[0];
  saveCustom(list);
  player.sendMessage(`商品「${removed.name}」を削除しました`);
}

// main.js から呼ぶ
export async function shopMenu(player, tid) {
  const t = load().teams[tid];
  const isAdmin = player.hasTag("admin");
  if (!shopsOf(t).length && !isAdmin) {
    return player.sendMessage("この国には商店がありません。先に商店か大型店を建ててください");
  }
  const here = shopAt(player, t);
  const form = new ActionFormData().title("商店")
    .body(`所持金: ${getMoney(player)}円${hasBigShop(t) ? "\n（大型店あり：フル品揃え）" : ""}`)
    .button(`店頭で買う\n${here ? `（${here === "big" ? "大型店" : "小商店"}で買えます）` : "（商店・大型店の敷地の中で）"}`)
    .button(`デリバリーで買う\n（+${Math.round(DELIVERY_FEE * 100)}%・3分後に届く）`);
  if (isAdmin) form.button("【管理】商品を追加（手持ちから）").button("【管理】カスタム商品を削除");

  const res = await show(player, form);
  if (res.canceled) return;
  if (res.selection === 2) return addCustomItem(player);
  if (res.selection === 3) return removeCustomItem(player);
  if (!shopsOf(t).length) return player.sendMessage("先に商店か大型店を建ててください");
  if (res.selection === 0 && !here) return player.sendMessage("商店・大型店の敷地の中に入ってください");
  productList(player, tid, res.selection === 1);
}

export const atShop = (player, tid) => {
  const t = load().teams[tid];
  return !!t && shopAt(player, t) !== null;
};
export const storefront = (player, tid) => productList(player, tid, false);
