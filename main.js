import { world, system, ItemStack } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { load, save } from "./storage.js";
import { buildMenu, placingUse } from "./build.js";
import { shopMenu, atShop, storefront } from "./shop.js";
import { infoMenu, taxMenu, annexMenu, hasAnnexOffer } from "./economy.js";
import { landMenu, landUse } from "./land.js";
import { zoneMenu, zoneUse } from "./zone.js";

const ORES = { // 鉱石: [報酬, 必要なツルハシの段階]
  coal_ore: [3, 1], copper_ore: [3, 2], iron_ore: [5, 2], lapis_ore: [8, 2],
  redstone_ore: [5, 3], lit_redstone_ore: [5, 3], gold_ore: [10, 3],
  emerald_ore: [40, 3], diamond_ore: [50, 3],
};
const PICKS = { wooden: 1, golden: 1, stone: 2, copper: 2, iron: 3, diamond: 4, netherite: 4 };
const CROPS = ["minecraft:wheat", "minecraft:carrots", "minecraft:potatoes", "minecraft:beetroot"];
const SHAPES = ["丸型", "四角型", "でこぼこ型"];
const CYCLE = 20 * 60 * 20; // 20分

// ---------- データ ----------
const teamOf = (d, p) => Object.keys(d.teams).find((id) => d.teams[id].members[p.id]);
const getMoney = (p) => p.getDynamicProperty("sora:money") ?? 0;
const addMoney = (p, n) => {
  p.setDynamicProperty("sora:money", getMoney(p) + n);
  p.onScreenDisplay.setActionBar(`${n >= 0 ? "+" : ""}${n}円（所持金 ${getMoney(p)}円）`);
};
const slotPrice = (t) => Math.round((5000 * 1.5 ** (t.slots - 5)) / 100) * 100;
system.runInterval(() => {
  world.setDynamicProperty("sora:time", (world.getDynamicProperty("sora:time") ?? 0) + 100);
}, 100);

// ---------- 稼ぐ ----------
world.afterEvents.playerBreakBlock.subscribe((ev) => {
  const { player, brokenBlockPermutation: block, itemStackBeforeBreak: tool } = ev;
  if (player.getGameMode() === "Creative") return;
  const id = block.type.id;
  if (CROPS.includes(id)) {
    if (block.getState("growth") !== 7) return;
    const now = world.getDynamicProperty("sora:time") ?? 0;
    let h = JSON.parse(player.getDynamicProperty("sora:harvest") ?? '{"start":0,"sum":0}');
    if (now - h.start >= CYCLE) h = { start: now, sum: 0 };
    if (h.sum >= 200) return player.onScreenDisplay.setActionBar("収穫の報酬は上限です");
    h.sum += 2;
    player.setDynamicProperty("sora:harvest", JSON.stringify(h));
    return addMoney(player, 2);
  }
  const ore = ORES[id.replace("minecraft:", "").replace("deepslate_", "")];
  if (!ore || !tool?.typeId.endsWith("_pickaxe")) return;
  if ((PICKS[tool.typeId.replace("minecraft:", "").split("_")[0]] ?? 0) < ore[1]) return;
  if (tool.getComponent("minecraft:enchantable")?.hasEnchantment("silk_touch")) return;
  addMoney(player, ore[0]);
});

world.afterEvents.entityDie.subscribe((ev) => {
  const killer = ev.damageSource.damagingEntity;
  if (killer?.typeId !== "minecraft:player" || killer.getGameMode() === "Creative") return;
  try {
    if (ev.deadEntity.matches({ families: ["monster"] })) addMoney(killer, 5);
  } catch {}
});

// ---------- 画面の共通部品 ----------
async function show(player, form) {
  for (let i = 0; i < 60; i++) {
    const res = await form.show(player);
    if (res.cancelationReason !== "UserBusy") return res;
    await system.waitTicks(10);
  }
  return { canceled: true };
}
async function menu(player, title, body, buttons) {
  const form = new ActionFormData().title(title).body(body);
  buttons.forEach(([label]) => form.button(label));
  const res = await show(player, form);
  if (!res.canceled) buttons[res.selection][1]();
}
async function askAmount(player, title) {
  const res = await show(player, new ModalFormData().title(title).textField("金額", "100"));
  if (res.canceled) return;
  const n = Number(res.formValues[0]);
  if (Number.isSafeInteger(n) && n > 0) return n;
  player.sendMessage("正しい金額を入力してください");
}

// ---------- 参加と建国 ----------
const CELLS = [];
for (let gx = -3; gx <= 3; gx++) for (let gz = -3; gz <= 3; gz++) if (gx || gz) CELLS.push([gx, gz]);
CELLS.sort((a, b) =>
  Math.max(Math.abs(a[0]), Math.abs(a[1])) - Math.max(Math.abs(b[0]), Math.abs(b[1])) ||
  Math.hypot(...a) - Math.hypot(...b));
const islandCenter = (n) => {
  const [gx, gz] = CELLS[n % CELLS.length];
  return { x: 1000 + gx * 10000, y: 120, z: 1000 + gz * 10000 };
};

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn) return;
  const inv = player.getComponent("minecraft:inventory").container;
  let has = false;
  for (let i = 0; i < inv.size; i++) if (inv.getItem(i)?.typeId === "minecraft:compass") has = true;
  if (!has) inv.addItem(new ItemStack("minecraft:compass"));
  if (!teamOf(load(), player)) system.run(() => joinMenu(player));
});

world.afterEvents.itemUse.subscribe(({ itemStack, source }) => {
  if (itemStack.typeId !== "minecraft:compass") return;
  if (placingUse(source) || landUse(source) || zoneUse(source)) return;
  system.run(() => (teamOf(load(), source) ? mainMenu(source) : joinMenu(source)));
});

function joinMenu(player) {
  const teams = Object.entries(load().teams);
  menu(player, "チーム一覧", "あなたはどのチームの人ですか？", [
    ...teams.map(([id, t]) => [t.name, () => {
      const d = load();
      if (teamOf(d, player)) return;
      d.teams[id].requests[player.id] = player.name;
      save(d);
      player.sendMessage(`${t.name} に参加申請しました。市長の承認を待ってください`);
    }]),
    ["＋チームを追加", () => createTeam(player)],
  ]);
}

const creating = new Set();
async function createTeam(player) {
  const res = await show(player, new ModalFormData()
    .title("チームを追加").textField("チーム名", "空の国").dropdown("島の形", SHAPES));
  if (res.canceled || creating.has(player.id) || teamOf(load(), player)) return;
  const name = String(res.formValues[0]).trim().slice(0, 16);
  const shape = res.formValues[1];
  if (!name || Object.values(load().teams).some((t) => t.name === name))
    return player.sendMessage("その名前は使えません");

  const d = load();
  const n = d.next++;
  save(d);
  const center = islandCenter(n);
  creating.add(player.id);
  player.sendMessage("島を作っています…");
  try {
    await buildIsland(center, shape, `sora_island_${n}`);
    const d2 = load();
    d2.teams[n] = {
      name, center, money: 0, slots: 5, requests: {},
      members: { [player.id]: { name: player.name, role: "市長" } },
    };
    save(d2);
    goHome(player, center);
    world.sendMessage(`新しい国「${name}」ができました！`);
  } catch (e) {
    player.sendMessage(`島の作成に失敗しました: ${e}`);
  } finally {
    creating.delete(player.id);
  }
}
const goHome = (p, c) => p.teleport(
  { x: c.x + 0.5, y: c.y + 1, z: c.z + 0.5 },
  { dimension: world.getDimension("overworld") });

function islandTeleportMenu(player, t) {
  const islands = [
    [t.name, t.center],
    ...(t.annexed ?? []).map((a) => [`${a.name}（併合島）`, a.center]),
  ];
  menu(player, "島へ移動", "どの島へ移動しますか？", islands.map(([label, c]) => [label, () => goHome(player, c)]));
}

// ---------- 島の形 ----------
const ISLAND_ORES = [ // [ブロック, 出る確率(%)]
  ["minecraft:coal_ore", 2], ["minecraft:iron_ore", 1], ["minecraft:copper_ore", 0.8],
  ["minecraft:gold_ore", 0.2], ["minecraft:diamond_ore", 0.05],
];
function randomStone() {
  let r = Math.random() * 100;
  for (const [type, rate] of ISLAND_ORES) if ((r -= rate) < 0) return type;
  return "minecraft:stone";
}

async function buildIsland(c, shape, areaId) {
  const dim = world.getDimension("overworld");
  await world.tickingAreaManager.createTickingArea(areaId, {
    dimension: dim,
    from: { x: c.x - 34, y: c.y, z: c.z - 34 },
    to: { x: c.x + 34, y: c.y, z: c.z + 34 },
  });
  const p1 = Math.random() * 6.28, p2 = Math.random() * 6.28;
  const put = (x, y, z, type) => dim.setBlockType({ x: c.x + x, y: c.y + y, z: c.z + z }, type);
  try {
    await new Promise((resolve, reject) => {
      system.runJob((function* () {
        try {
          for (let x = -34; x <= 34; x++) {
            for (let z = -34; z <= 34; z++) {
              let t;
              if (shape === 1) t = Math.max(Math.abs(x), Math.abs(z)) / 24;
              else {
                const a = Math.atan2(z, x);
                const r = shape === 0 ? 27 : 27 * (1 + 0.12 * Math.sin(3 * a + p1) + 0.08 * Math.sin(5 * a + p2));
                t = Math.hypot(x, z) / r;
              }
              if (t > 1) continue;
              const depth = 3 + Math.floor((1 - t) * 12 + Math.random() * 2);
              for (let y = 0; y < depth; y++) {
                put(x, -y, z, y === 0 ? "minecraft:grass_block" : y < 3 ? "minecraft:dirt" : randomStone());
                yield;
              }
            }
          }
          for (const [tx, tz] of [[-14, -12], [15, 8], [-9, 16]]) {
            for (let x = -1; x <= 1; x++)
              for (let z = -1; z <= 1; z++)
                for (let y = 4; y <= 5; y++) put(tx + x, y, tz + z, "minecraft:oak_leaves");
            for (let y = 1; y <= 4; y++) put(tx, y, tz, "minecraft:oak_log");
          }
          for (let x = -3; x <= 3; x++)
            for (let z = -3; z <= 3; z++) {
              put(x, 0, z, "minecraft:oak_planks");
              put(x, 4, z, "minecraft:spruce_planks");
              if (Math.abs(x) !== 3 && Math.abs(z) !== 3) continue;
              const door = z === 3 && x === 0;
              for (let y = 1; y <= 3; y++)
                if (!(door && y <= 2)) put(x, y, z, "minecraft:oak_planks");
            }
          put(-2, 1, -2, "minecraft:crafting_table");
          put(-1, 1, -2, "minecraft:furnace");
          put(2, 1, -2, "minecraft:chest");
          put(2, 1, 2, "minecraft:lantern");
          for (const [dz, head] of [[0, false], [1, true]])
            dim.runCommand(`setblock ${c.x - 2} ${c.y + 1} ${c.z + dz} bed ["direction"=0,"head_piece_bit"=${head}]`);
          const chest = dim.getBlock({ x: c.x + 2, y: c.y + 1, z: c.z - 2 })
            .getComponent("minecraft:inventory").container;
          for (const [item, count] of [
            ["minecraft:water_bucket", 1], ["minecraft:water_bucket", 1],
            ["minecraft:lava_bucket", 1],
            ["minecraft:wheat_seeds", 16], ["minecraft:beetroot_seeds", 8],
            ["minecraft:carrot", 4], ["minecraft:potato", 4],
          ]) chest.addItem(new ItemStack(item, count));
          resolve();
        } catch (e) { reject(e); }
      })());
    });
  } finally {
    world.tickingAreaManager.removeTickingArea(areaId);
  }
}

// ---------- メインメニュー ----------
const PERMS = { withdraw: "国庫の出金", slot: "メンバー枠の購入", member: "参加承認と正式・仮の変更", build: "建設（建物の設置）", tax: "税率の変更" };
const rolesOf = (t) => (t.roles ??= {
  財務担当: { withdraw: true, slot: true, tax: true },
  建設担当: { build: true }, 貿易担当: {}, 防衛担当: {}, メンバー: {},
});
const isMayor = (t, p) => t.members[p.id]?.role === "市長";
const can = (t, p, perm) => isMayor(t, p) ||
  (!!t.members[p.id] && !t.members[p.id].temp && !!rolesOf(t)[t.members[p.id].role]?.[perm]);
const regulars = (t) => Object.values(t.members).filter((m) => !m.temp).length;

function update(player, id, perm, change) {
  const d = load(), t = d.teams[id];
  if (perm === "mayor" ? !isMayor(t, player) : perm && !can(t, player, perm))
    return player.sendMessage("権限がありません");
  rolesOf(t);
  const error = change(t, d);
  if (error) return player.sendMessage(error);
  save(d);
  player.sendMessage("完了しました");
}

function mainMenu(player) {
  const d = load(), id = teamOf(d, player), t = d.teams[id];
  const me = t.members[player.id];
  menu(player, t.name, `役職: ${me.role}${me.temp ? "（仮）" : ""}`, [
    ...(hasAnnexOffer(id) ? [["§e【合併提案】確認する", () => annexMenu(player, id)]] : []),
    ...(atShop(player, id) ? [["【商店】アイテム購入", () => storefront(player, id)]] : []),
    ["お金", () => moneyMenu(player, id)],
    ["役職", () => roleMenu(player, id)],
    ["建設", () => buildMenu(player, id)],
    ["土地・道路の整備", () => landMenu(player, id)],
    ["自作建物・区画", () => zoneMenu(player, id)],
    ["商店", () => shopMenu(player, id)],
    ["国の情報", () => infoMenu(player, id)],
    ["税率の設定", () => taxMenu(player, id)],
    ["合併・併合", () => annexMenu(player, id)],
    ["島へ移動", () => (t.annexed?.length ? islandTeleportMenu(player, t) : goHome(player, t.center))],
    ["国のランキング", () => player.sendMessage(Object.values(load().teams)
      .sort((a, b) => b.money - a.money)
      .map((x, i) => `${i + 1}位 ${x.name}：${x.money}円`).join("\n"))],
  ]);
}

// ---------- お金 ----------
function moneyMenu(player, id) {
  const t = load().teams[id];
  const buttons = [["国庫へ入金", () => treasury(player, id, true)]];
  if (can(t, player, "withdraw")) buttons.push(["国庫から出金", () => treasury(player, id, false)]);
  buttons.push(["送金", () => transfer(player, false)]);
  if (can(t, player, "slot")) buttons.push([`メンバー枠の購入（${slotPrice(t)}円）`, () =>
    update(player, id, "slot", (x) => {
      const price = slotPrice(x);
      if (x.money < price) return "国庫のお金が足りません";
      x.money -= price;
      x.slots++;
    })]);
  buttons.push(["もらえるお金の表", () => rewardTable(player)]);
  if (player.hasTag("admin")) buttons.push(["【管理】お金を増減", () => transfer(player, true)]);
  menu(player, "お金", `所持金: ${getMoney(player)}円\n国庫: ${t.money}円`, buttons);
}

function rewardTable(player) {
  const names = {
    coal_ore: "石炭", copper_ore: "銅", iron_ore: "鉄", lapis_ore: "ラピス",
    redstone_ore: "レッドストーン", gold_ore: "金", emerald_ore: "エメラルド", diamond_ore: "ダイヤ",
  };
  const ores = Object.entries(names).map(([k, n]) => `${n}鉱石: ${ORES[k][0]}円`).join("\n");
  menu(player, "もらえるお金の表",
    `${ores}\n（適正なツルハシ、シルクタッチなし）\n\n育った作物: 2円（20分で200円まで）\n敵モブ討伐: 5円`,
    [["閉じる", () => {}]]);
}

async function treasury(player, id, deposit) {
  const n = await askAmount(player, deposit ? "国庫へ入金" : "国庫から出金");
  if (!n) return;
  update(player, id, deposit ? null : "withdraw", (t) => {
    if (n > (deposit ? getMoney(player) : t.money)) return "お金が足りません";
    t.money += deposit ? n : -n;
    addMoney(player, deposit ? -n : n);
  });
}

async function transfer(player, asAdmin) {
  const targets = world.getAllPlayers().filter((p) => asAdmin || p.id !== player.id);
  if (!targets.length) return player.sendMessage("送れる相手がいません");
  const res = await show(player, new ModalFormData()
    .title(asAdmin ? "お金を増減" : "送金")
    .dropdown("相手", targets.map((p) => p.name))
    .textField("金額", "100"));
  if (res.canceled) return;
  const target = targets[res.formValues[0]];
  const n = Number(res.formValues[1]);
  if (!target.isValid || !Number.isSafeInteger(n) || n === 0) return player.sendMessage("入力が正しくありません");
  if (!asAdmin) {
    if (n < 0 || n > getMoney(player)) return player.sendMessage("お金が足りないか、金額が不正です");
    addMoney(player, -n);
  }
  addMoney(target, n);
  target.sendMessage(`${player.name} から ${n}円 が届きました`);
}

// ---------- 役職 ----------
function roleMenu(player, id) {
  const t = load().teams[id];
  const buttons = [["役職確認", () => {
    const list = Object.values(t.members)
      .map((m) => `${m.name}：${m.role}${m.temp ? "（仮）" : ""}`).join("\n");
    player.sendMessage(`正式 ${regulars(t)}/${t.slots}人\n${list}`);
  }]];
  if (isMayor(t, player)) buttons.push(
    ["役職の設定（追加）", () => addRole(player, id)],
    ["権限の設定", () => permMenu(player, id)],
    ["役職の変更", () => changeRole(player, id)],
    ["メンバーを追放", () => kickMember(player, id)],
    ["市長を譲る", () => transferMayor(player, id)]);
  if (can(t, player, "member")) buttons.push(
    ["参加申請", () => requests(player, id)],
    ["正式・仮の変更", () => changeStatus(player, id)]);
  buttons.push([isMayor(t, player) ? "§c国を解散する" : "国から脱退する", () => leaveTeam(player, id)]);
  menu(player, "役職", "選んでください", buttons);
}

async function addRole(player, id) {
  const res = await show(player, new ModalFormData().title("役職の追加").textField("役職名", "農業担当"));
  if (res.canceled) return;
  const name = String(res.formValues[0]).trim().slice(0, 12);
  update(player, id, "mayor", (t) => {
    if (!name || name === "市長" || Object.hasOwn(t.roles, name)) return "その名前は使えません";
    t.roles[name] = {};
  });
}

function permMenu(player, id) {
  const roles = Object.keys(rolesOf(load().teams[id]));
  menu(player, "権限の設定", "役職を選んでください", roles.map((role) => [role, async () => {
    const now = rolesOf(load().teams[id])[role];
    const form = new ModalFormData().title(`${role}の権限`);
    for (const [key, label] of Object.entries(PERMS)) form.toggle(label, { defaultValue: !!now[key] });
    const res = await show(player, form);
    if (res.canceled) return;
    update(player, id, "mayor", (t) => {
      Object.keys(PERMS).forEach((key, i) => { t.roles[role][key] = res.formValues[i]; });
    });
  }]));
}

async function changeRole(player, id) {
  const t = load().teams[id];
  const list = Object.entries(t.members).filter(([, m]) => m.role !== "市長");
  if (!list.length) return player.sendMessage("他のメンバーがいません");
  const roles = Object.keys(rolesOf(t));
  const res = await show(player, new ModalFormData().title("役職の変更")
    .dropdown("相手", list.map(([, m]) => m.name)).dropdown("役職", roles));
  if (res.canceled) return;
  update(player, id, "mayor", (x) => {
    x.members[list[res.formValues[0]][0]].role = roles[res.formValues[1]];
  });
}

async function changeStatus(player, id) {
  const list = Object.entries(load().teams[id].members).filter(([, m]) => m.role !== "市長");
  if (!list.length) return player.sendMessage("他のメンバーがいません");
  const res = await show(player, new ModalFormData().title("正式・仮の変更")
    .dropdown("相手", list.map(([, m]) => `${m.name}（${m.temp ? "仮" : "正式"}）`))
    .dropdown("変更先", ["正式メンバー", "仮メンバー"]));
  if (res.canceled) return;
  update(player, id, "member", (t) => {
    const m = t.members[list[res.formValues[0]][0]];
    const temp = res.formValues[1] === 1;
    if (m.temp && !temp && regulars(t) >= t.slots) return "枠が足りません";
    m.temp = temp;
  });
}

function requests(player, id) {
  const list = Object.entries(load().teams[id].requests);
  if (!list.length) return player.sendMessage("申請はありません");
  menu(player, "参加申請", "承認すると仮メンバーになります", list.map(([pid, name]) => [name, () =>
    update(player, id, "member", (t, d) => {
      if (!Object.values(d.teams).some((x) => x.members[pid]))
        t.members[pid] = { name, role: "メンバー", temp: true };
      for (const x of Object.values(d.teams)) delete x.requests[pid];
    })]));
}

async function kickMember(player, id) {
  const t = load().teams[id];
  const list = Object.entries(t.members).filter(([pid, m]) => pid !== player.id && m.role !== "市長");
  if (!list.length) return player.sendMessage("追放できるメンバーがいません");
  const res = await show(player, new ModalFormData().title("メンバーを追放")
    .dropdown("相手", list.map(([, m]) => `${m.name}（${m.role}${m.temp ? "・仮" : ""}）`)));
  if (res.canceled) return;
  const [targetId, target] = list[res.formValues[0]];
  update(player, id, "mayor", (x) => {
    delete x.members[targetId];
  });
  const tp = world.getAllPlayers().find((p) => p.id === targetId);
  if (tp) tp.sendMessage(`「${t.name}」から追放されました`);
}

async function transferMayor(player, id) {
  const t = load().teams[id];
  const list = Object.entries(t.members).filter(([pid]) => pid !== player.id);
  if (!list.length) return player.sendMessage("他のメンバーがいません");
  const res = await show(player, new ModalFormData().title("市長を譲る")
    .dropdown("新しい市長", list.map(([, m]) => `${m.name}（${m.role}${m.temp ? "・仮" : ""}）`)));
  if (res.canceled) return;
  const [targetId, target] = list[res.formValues[0]];
  update(player, id, "mayor", (x) => {
    if (x.members[targetId].temp && regulars(x) >= x.slots) return "正式メンバー枠が足りません（先に枠を買うか正式にしてください）";
    x.members[targetId].role = "市長";
    x.members[targetId].temp = false;
    x.members[player.id].role = "メンバー";
  });
  const tp = world.getAllPlayers().find((p) => p.id === targetId);
  if (tp) tp.sendMessage(`「${t.name}」の新しい市長になりました！`);
  world.sendMessage(`「${t.name}」の市長が ${target.name} に交代しました`);
}

function leaveTeam(player, id) {
  const t = load().teams[id];
  if (!t || !t.members[player.id]) return;
  if (isMayor(t, player)) {
    if (Object.keys(t.members).length > 1) {
      return player.sendMessage("他のメンバーがいるため脱退できません。先に「市長を譲る」を使ってください");
    }
    return menu(player, "国を解散", `本当に「${t.name}」を解散しますか？\n（島のブロックは残りますが、国のデータは消えます）`, [
      ["§c解散する", () => {
        const d = load(), cur = d.teams[id];
        if (!cur || !isMayor(cur, player) || Object.keys(cur.members).length > 1) return;
        const name = cur.name;
        delete d.teams[id];
        for (const other of Object.values(d.teams)) {
          if (other.annexOffer?.fromId === id) delete other.annexOffer;
        }
        save(d);
        world.sendMessage(`「${name}」が解散しました`);
      }],
      ["やめる", () => {}],
    ]);
  }
  menu(player, "国から脱退", `本当に「${t.name}」から脱退しますか？`, [
    ["脱退する", () => {
      const d = load(), cur = d.teams[id];
      if (!cur || !cur.members[player.id] || isMayor(cur, player)) return;
      delete cur.members[player.id];
      save(d);
      player.sendMessage(`「${cur.name}」から脱退しました`);
    }],
    ["やめる", () => {}],
  ]);
}
