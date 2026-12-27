import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";
import { load, save } from "./storage.js";

const CYCLE = 10 * 60 * 20;          // 1サイクル＝10分（テスト中は 60 * 20 に）
const STEP = 200;                    // 10秒ごとに確認
const BASE_CAP = 3;                  // 仮拠点の定員
const RANGE = 25;                    // 「近く」の距離（マス）
const FOOD_PER_FARM = 20;            // 農場1つで養える人数
const START_AREA = 2300;             // 最初の島のだいたいの面積
const COLLAPSE_TICKS = 2 * 60 * 20;  // 国家崩壊中、2分ごとに島の外側が1マス崩れる
const CORE = 12;                     // 中心からこの距離までは崩れない
const LAND_BASE_PRICE = 3;           // land.js の BASE_PRICE と合わせる
const ANNEX_LAND_DISCOUNT = 0.5;     // 救済合併の土地代（半額）

const STATS = {                      // 定員(cap)、雇用(jobs)、売上(sales)
  house: { cap: 4 }, apartment: { cap: 10 }, mansion: { cap: 30 }, complex: { cap: 60 },
  shop: { jobs: 5, sales: 20 }, farm: { jobs: 5, sales: 15 }, park: {},
  bigshop: { jobs: 15, sales: 60 }, bigpark: {}, hospital: { jobs: 10 }, school: { jobs: 8 },
  factory_s: { jobs: 10, sales: 30 }, factory_l: { jobs: 30, sales: 100 },
};
const NAMES = {
  house: "一軒家", apartment: "アパート", mansion: "マンション", complex: "団地",
  shop: "商店", farm: "農場", park: "公園", bigshop: "大型店", bigpark: "大公園",
  hospital: "病院", school: "学校", factory_s: "小型工場", factory_l: "大型工場",
};
const UPKEEP = {                     // 建物の維持費（1サイクル）
  house: 5, apartment: 10, mansion: 40, complex: 100, shop: 15, farm: 10,
  park: 8, hospital: 60, school: 50, factory_s: 40, factory_l: 120, bigshop: 40, bigpark: 25,
};
const POLLUTION_SRC = {
  factory_s: { r: 20, peak: 45 },
  factory_l: { r: 32, peak: 80 },
};
const PARK_CLEAN = {
  park: { r: 22, power: 12 },
  bigpark: { r: 30, power: 25 },
};
const ROAD_BLOCKS = new Set([
  "minecraft:gray_concrete", "minecraft:stone_bricks", "minecraft:polished_andesite",
  "minecraft:white_concrete", "minecraft:cobblestone", "minecraft:smooth_stone",
]);
const RATES = [0, 50, 80, 100, 120, 150, 200];
const TRADE_RATES = [0, 5, 10, 15, 20, 30, 50];
const WORKER_TAX = 5, IDLE_TAX = 2;
const METERS = ["環境", "空気", "ゆとり", "食料", "買い物", "医療・教育", "経済"];
const HINTS = [
  "公園を住宅の近くに建てましょう（工場は離して）",
  "工場が近すぎます。工場を離すか公園を増やしましょう",
  "住宅の入口の前に道路をつなげると「ゆとり」が上がります",
  "農場が足りません。農場を建てましょう",
  "住宅の近くに商店を建てましょう",
  "病院や学校を建てましょう",
  "仕事が足りないか、税率が高めです。商店や農場を建てましょう",
];

const canTax = (t, p) => {
  const m = t.members[p.id];
  if (!m) return false;
  if (m.role === "市長") return true;
  return !m.temp && !!(t.roles?.[m.role]?.tax ?? m.role === "財務担当");
};
const isMayor = (t, p) => t?.members?.[p.id]?.role === "市長";
const regulars = (t) => Object.values(t.members ?? {}).filter((m) => !m.temp).length;

async function show(player, form) {
  for (let i = 0; i < 60; i++) {
    const res = await form.show(player);
    if (res.cancelationReason !== "UserBusy") return res;
    await system.waitTicks(10);
  }
  return { canceled: true };
}

const HOMES = ["house", "apartment", "mansion", "complex"];
const mid = (b) => ({ x: b.x + b.sx / 2, z: b.z + b.sz / 2 });
const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)));
const stageOf = (t, s) => (t.collapsed ? "国家崩壊" : t.money < 0 ? "借金" : t.money < s.upkeep * 3 ? "財政危機" : "通常");
const sayTo = (t, msg) => {
  for (const p of world.getAllPlayers()) if (t.members[p.id]) p.sendMessage(`【${t.name}】${msg}`);
};

const bCap = (b) => b.cap ?? STATS[b.type]?.cap ?? 0;
const bJobs = (b) => b.jobs ?? STATS[b.type]?.jobs ?? 0;
const bSales = (b) => b.sales ?? STATS[b.type]?.sales ?? 0;
const bUpkeep = (b) => b.upkeep ?? UPKEEP[b.type] ?? 0;
const bLabel = (b) => b.label ?? NAMES[b.type] ?? b.type;

// 2つ以上に挟まれているか（方向ベクトルの内積 < -0.25）
function isSandwiched(h, sources) {
  for (let i = 0; i < sources.length; i++) {
    const a = sources[i];
    const ax = a.x - h.x, az = a.z - h.z, al = Math.hypot(ax, az);
    if (al < 0.01) continue;
    for (let j = i + 1; j < sources.length; j++) {
      const b = sources[j];
      const bx = b.x - h.x, bz = b.z - h.z, bl = Math.hypot(bx, bz);
      if (bl < 0.01) continue;
      if ((ax * bx + az * bz) / (al * bl) < -0.25) return true;
    }
  }
  return false;
}

// 建物の入口(-f側)に実際の道路ブロックがあるか
function checkRoadScore(b) {
  if (!b) return 65;
  const f = b.f ?? [0, 1];
  const dx = -f[0], dz = -f[1];
  if (!dx && !dz) return 65;
  const dim = world.getDimension("overworld");
  const y = b.y;
  const cx = Math.floor(b.x + b.sx / 2), cz = Math.floor(b.z + b.sz / 2);
  let startX = cx, startZ = cz;
  if (dx > 0) startX = b.x + b.sx - 1;
  else if (dx < 0) startX = b.x;
  if (dz > 0) startZ = b.z + b.sz - 1;
  else if (dz < 0) startZ = b.z;
  const perp = dx !== 0 ? [0, 1] : [1, 0];

  let unloaded = false;
  for (let dist = 1; dist <= 5; dist++) {
    for (let side = -2; side <= 2; side++) {
      const x = startX + dx * dist + perp[0] * side;
      const z = startZ + dz * dist + perp[1] * side;
      const blk = dim.getBlock({ x, y, z });
      if (!blk) { unloaded = true; continue; }
      if (ROAD_BLOCKS.has(blk.typeId)) return dist <= 2 ? 100 : 80;
    }
  }
  return unloaded ? 65 : 45;
}

function status(t) {
  const list = t.buildings ?? [];
  let cap = BASE_CAP, jobs = 0, sales = 0, farms = 0;
  for (const b of list) {
    cap += bCap(b); jobs += bJobs(b); sales += bSales(b);
    if (b.type === "farm") farms++;
  }
  const pop = t.pop ?? BASE_CAP;
  const employed = Math.min(pop, jobs);
  const pr = t.tax?.pop ?? 100, cr = t.tax?.corp ?? 100, tr = t.tax?.trade ?? 10;
  const popTax = Math.round((employed * WORKER_TAX + (pop - employed) * IDLE_TAX) * pr / 100);
  const corpTax = Math.round(sales * cr / 100);
  const area = t.area ?? START_AREA;
  const upkeep = Math.round(Math.max(0, area - START_AREA) * 0.01 * Math.sqrt(area / START_AREA)) +
    list.reduce((a, b) => a + bUpkeep(b), 0);

  const foodM = clamp(30 + 70 * Math.min(1, (farms * FOOD_PER_FARM) / Math.max(pop, 1)));
  const rate = pop > 0 ? employed / pop : 1;
  const econM = clamp(40 + 60 * rate * 0.6 + (100 - pr) * 0.3);

  // 住宅ごとの環境・汚染・ゆとり・買い物・医療教育
  const homes = [{ x: t.center.x, z: t.center.z, w: BASE_CAP, name: "仮拠点", b: null }];
  for (const b of list) {
    if (HOMES.includes(b.type)) homes.push({ ...mid(b), w: Math.max(1, bCap(b)), name: bLabel(b), b });
  }
  const near = (h, types, r = RANGE) => list.some((b) =>
    types.includes(b.type) && Math.hypot(mid(b).x - h.x, mid(b).z - h.z) <= r);
  const facs = list.filter((b) => POLLUTION_SRC[b.type]).map((b) => ({ ...mid(b), ...POLLUTION_SRC[b.type] }));
  const parks = list.filter((b) => PARK_CLEAN[b.type]).map((b) => ({ ...mid(b), ...PARK_CLEAN[b.type] }));

  for (const h of homes) {
    const nearFacs = facs.filter((f) => Math.hypot(f.x - h.x, f.z - h.z) <= f.r);
    const nearParks = parks.filter((pk) => Math.hypot(pk.x - h.x, pk.z - h.z) <= pk.r);

    let pol = 0;
    for (const f of nearFacs) {
      const dist = Math.hypot(f.x - h.x, f.z - h.z);
      pol += f.peak * Math.pow(1 - dist / f.r, 1.3);
    }
    for (const pk of nearParks) {
      const dist = Math.hypot(pk.x - h.x, pk.z - h.z);
      pol -= pk.power * (1 - dist / pk.r);
    }

    let env = 50 + (nearParks.length ? 35 : 0);
    const facSand = nearFacs.length >= 2 && isSandwiched(h, nearFacs);
    const parkSand = nearParks.length >= 2 && isSandwiched(h, nearParks);
    const tags = [];
    if (facSand) { pol += 20; env -= 15; tags.push("工場挟み"); }
    if (parkSand) { pol -= 10; env += 15; tags.push("公園囲み"); }

    const pollution = clamp(pol);
    const airS = clamp(100 - pollution);
    const envS = clamp(env);
    const roadS = h.b ? checkRoadScore(h.b) : 65;
    const shopS = near(h, ["shop", "bigshop"]) ? 100 : 30;
    const medS = 30 + (near(h, ["hospital"]) ? 35 : 0) + (near(h, ["school"]) ? 35 : 0);

    const arr = [envS, airS, roadS, foodM, shopS, medS, econM];
    const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
    const low = Math.min(...arr);
    h.pollution = pollution;
    h.tags = tags;
    h.meters = arr;
    h.score = Math.round(avg * 0.65 + low * 0.35);
    h.res = 0;
  }

  // 住宅への人口割り当て（スコアの高い順に入居）
  const sortedHomes = [...homes].sort((a, b) => b.score - a.score);
  let leftPop = pop;
  for (const h of sortedHomes) {
    const take = Math.min(leftPop, h.w);
    h.res = take;
    leftPop -= take;
  }

  // 職場への人口割り当て（最大剰余法）
  const workplaces = list.filter((b) => bJobs(b) > 0).map((b) => ({
    name: bLabel(b), cap: bJobs(b), workers: 0, frac: 0,
  }));
  if (jobs > 0 && employed > 0) {
    let used = 0;
    for (const wp of workplaces) {
      const exact = employed * (wp.cap / jobs);
      wp.workers = Math.min(wp.cap, Math.floor(exact));
      wp.frac = exact - Math.floor(exact);
      used += wp.workers;
    }
    const remain = employed - used;
    const byFrac = [...workplaces].sort((a, b) => b.frac - a.frac);
    for (let i = 0; i < remain; i++) {
      const wp = byFrac[i % byFrac.length];
      if (wp && wp.workers < wp.cap) wp.workers++;
    }
  }

  const sum = [0, 0, 0, 0, 0, 0, 0];
  let wsum = 0, polSum = 0;
  for (const h of homes) {
    const wt = h.w;
    h.meters.forEach((v, i) => { sum[i] += v * wt; });
    polSum += h.pollution * wt;
    wsum += wt;
  }
  const meters = sum.map((v) => Math.round(v / wsum));
  meters[3] = foodM;
  meters[6] = econM;
  const avgM = meters.reduce((a, b) => a + b, 0) / meters.length;
  const lowM = Math.min(...meters);
  const sat = Math.round(avgM * 0.65 + lowM * 0.35);
  const avgPollution = Math.round(polSum / wsum);

  return {
    cap, jobs, pop, employed, idle: pop - employed,
    pr, cr, tr, popTax, corpTax, upkeep, area,
    meters, sat, avgPollution, homes, workplaces,
  };
}
const growth = (sat) => (sat >= 70 ? 3 : sat >= 50 ? 2 : sat >= 30 ? 1 : 0);

// ---------- 財政（10分ごと） ----------
function runCycle(t) {
  const s = status(t);
  if (t.collapsed) {
    if (t.money < s.upkeep * 3) return sayTo(t, "国家崩壊中です。借金を返して国庫を立て直してください");
    t.collapsed = false;
    t.reach = t.cR ?? t.reach;
    delete t.cR; delete t.cacc;
    return sayTo(t, "国が立ち直りました！島崩しは止まりました");
  }
  const income = s.popTax + s.corpTax;
  t.money += income - s.upkeep;
  if (t.money < 0) t.money = Math.round(t.money * 1.05); // 借金の利子5%
  if (s.pop > s.cap || s.sat < 15) t.pop = s.pop - 1;
  else t.pop = Math.min(s.cap, s.pop + growth(s.sat));
  t.pop = Math.max(t.pop, 0);
  if (t.money < -(3000 + income * 10)) {
    t.collapsed = true; t.cacc = 0;
    return sayTo(t, `借金が上限を超えました。国家崩壊です！${COLLAPSE_TICKS / 1200}分ごとに島の外側が崩れていきます（中心${CORE}マスは残ります）`);
  }
  sayTo(t, `収入 +${income}円／維持費 -${s.upkeep}円　国庫 ${t.money}円　人口 ${t.pop}/${s.cap}　満足度 ${s.sat}（${stageOf(t, s)}）`);
}

// ---------- 島崩し（国家崩壊中、外側から1マスずつ） ----------
const collapsing = new Set();
const outOfRing = (b, c, r) => [
  [b.x, b.z], [b.x + b.sx - 1, b.z], [b.x, b.z + b.sz - 1], [b.x + b.sx - 1, b.z + b.sz - 1],
].some(([x, z]) => Math.hypot(x - c.x, z - c.z) > r);

function collapseStep(id, t) {
  if (collapsing.has(id)) return;
  const R = t.cR ?? (t.reach ?? 36) + 2, newR = R - 1;
  if (R <= CORE) return;

  collapsing.add(id);
  const c = t.center, dim = world.getDimension("overworld");
  const areaId = `sora_col_${id}`;
  sayTo(t, `島が崩れています！中心から${newR}マスより外は危険です`);
  for (const p of world.getAllPlayers()) {
    if (t.members[p.id]) try { p.playSound("mob.wither.break_block", { volume: 0.6, pitch: 0.8 }); } catch {}
  }

  (async () => {
    let madeArea = false;
    try {
      if (R <= 60) {
        try {
          await world.tickingAreaManager.createTickingArea(areaId, {
            dimension: dim,
            from: { x: c.x - R - 2, y: c.y, z: c.z - R - 2 },
            to: { x: c.x + R + 2, y: c.y, z: c.z + R + 2 },
          });
          madeArea = true;
        } catch {}
      }
      await new Promise((resolve) => {
        system.runJob((function* () {
          let removed = 0, unloaded = 0, n = 0, fxCount = 0;
          for (let x = -R; x <= R; x++) {
            const zMax = Math.floor(Math.sqrt(R * R - x * x));
            const zMin = Math.abs(x) < newR ? Math.ceil(Math.sqrt(newR * newR - x * x)) : 0;
            for (let z = zMin; z <= zMax; z++) {
              for (const zz of z === 0 ? [0] : [z, -z]) {
                const dd = Math.hypot(x, zz);
                if (dd <= newR || dd > R) continue;
                const top = dim.getBlock({ x: c.x + x, y: c.y, z: c.z + zz });
                if (!top) { unloaded++; continue; }
                let hadBlock = !top.isAir;
                if (hadBlock) removed++;
                for (let y = c.y + 22; y >= c.y - 18; y--) {
                  const blk = dim.getBlock({ x: c.x + x, y, z: c.z + zz });
                  if (blk && !blk.isAir) {
                    hadBlock = true;
                    try { dim.setBlockType({ x: c.x + x, y, z: c.z + zz }, "minecraft:air"); } catch {}
                  }
                  if (++n % 80 === 0) yield;
                }
                if (hadBlock && fxCount < 16 && Math.random() < 0.12) {
                  try { dim.spawnParticle("minecraft:large_explosion", { x: c.x + x + 0.5, y: c.y + 1, z: c.z + zz + 0.5 }); } catch {}
                  fxCount++;
                }
              }
            }
          }
          const d = load(), t2 = d.teams[id];
          if (t2) {
            t2.area = Math.max(0, (t2.area ?? START_AREA) - removed);
            if (unloaded === 0) {
              t2.cR = newR;
              t2.buildings = (t2.buildings ?? []).filter((b) => !outOfRing(b, t2.center, newR));
            }
            save(d);
          }
          resolve();
        })());
      });
    } finally {
      if (madeArea) try { world.tickingAreaManager.removeTickingArea(areaId); } catch {}
      collapsing.delete(id);
    }
  })();
}

system.runInterval(() => {
  const online = new Set(world.getAllPlayers().map((p) => p.id));
  const d = load();
  let changed = false;
  for (const [id, t] of Object.entries(d.teams)) {
    if (!Object.keys(t.members).some((m) => online.has(m))) continue;
    t.acc = (t.acc ?? 0) + STEP;
    changed = true;
    if (t.acc >= CYCLE) { t.acc -= CYCLE; runCycle(t); }
    if (t.collapsed) {
      t.cacc = (t.cacc ?? 0) + STEP;
      if (t.cacc >= COLLAPSE_TICKS) { t.cacc -= COLLAPSE_TICKS; collapseStep(id, t); }
    }
  }
  if (changed) save(d);
}, STEP);

// ---------- 救済合併 ----------
function annexQuote(target) {
  const debt = Math.max(0, -target.money);
  const area = target.area ?? START_AREA;
  const unit = LAND_BASE_PRICE * Math.max(1, area / 2500);
  const landPrice = Math.ceil(area * unit * ANNEX_LAND_DISCOUNT);
  return { debt, area, landPrice, total: debt + landPrice };
}

export const hasAnnexOffer = (id) => !!load().teams[id]?.annexOffer;

async function proposeAnnex(player, myId) {
  const d = load(), me = d.teams[myId];
  if (!isMayor(me, player)) return player.sendMessage("市長だけが合併を提案できます");
  const others = Object.entries(d.teams).filter(([oid]) => oid !== myId);
  if (!others.length) return player.sendMessage("他に国がありません");

  const form = new ActionFormData().title("合併を提案").body("どの国に救済合併を提案しますか？\n（相手の市長の承認が必要です）");
  others.forEach(([, ot]) => {
    const q = annexQuote(ot);
    form.button(`${ot.name}（約${q.total}円）\n借金${q.debt}円＋土地${q.area}マス`);
  });
  const res = await show(player, form);
  if (res.canceled) return;
  const [targetId] = others[res.selection];

  const d2 = load(), me2 = d2.teams[myId], t2 = d2.teams[targetId];
  if (!me2 || !t2 || !isMayor(me2, player)) return;
  if (t2.annexOffer) return player.sendMessage("その国にはすでに別の合併提案が届いています");
  const q = annexQuote(t2);
  if (me2.money < q.total) return player.sendMessage(`国庫が足りません（${q.total}円必要）`);

  t2.annexOffer = { fromId: myId, fromName: me2.name, quote: q.total };
  save(d2);
  sayTo(t2, `${me2.name}から救済合併の提案が届きました！（見積もり ${q.total}円）市長は「合併・併合」から返事してください`);
  player.sendMessage(`${t2.name}に救済合併を提案しました。相手の市長の返事を待ちましょう`);
}

async function handleOffer(player, myId) {
  const d = load(), t = d.teams[myId];
  if (!t?.annexOffer) return player.sendMessage("提案はありません");
  if (!isMayor(t, player)) return player.sendMessage("市長だけが返事できます");
  const from = d.teams[t.annexOffer.fromId];
  if (!from) { delete t.annexOffer; save(d); return player.sendMessage("提案元の国が見つからなかったため取り消しました"); }

  const q = annexQuote(t);
  const res = await show(player, new ActionFormData().title("救済合併の提案")
    .body([
      `提案元：${from.name}`,
      `あなたの国の借金：${q.debt}円`,
      `土地の買取（半額）：${q.landPrice}円（${q.area}マス）`,
      `支払合計（現在）：${q.total}円`,
      "",
      "承認すると、領土・人口・建物・メンバーがすべて相手国に合流します。",
      "（前の島は併合島として移動や建設に使えます）",
    ].join("\n"))
    .button("承認して合流する")
    .button("断る"));
  if (res.canceled) return;

  const d2 = load(), me2 = d2.teams[myId], from2 = d2.teams[me2?.annexOffer?.fromId];
  if (!me2 || !isMayor(me2, player)) return;
  if (res.selection === 1) {
    delete me2.annexOffer;
    save(d2);
    if (from2) sayTo(from2, `${me2.name}は合併提案を断りました`);
    return player.sendMessage("合併提案を断りました");
  }
  if (!from2) { delete me2.annexOffer; save(d2); return player.sendMessage("提案元の国が見つかりません"); }

  const liveQ = annexQuote(me2);
  if (from2.money < liveQ.total) {
    return player.sendMessage(`${from2.name}の国庫が足りず承認できませんでした（必要 ${liveQ.total}円）`);
  }

  from2.money -= liveQ.total;
  from2.area = (from2.area ?? START_AREA) + (me2.area ?? START_AREA);
  from2.pop = (from2.pop ?? BASE_CAP) + (me2.pop ?? BASE_CAP);
  from2.buildings = [...(from2.buildings ?? []), ...(me2.buildings ?? [])];
  from2.buildingJobs = [...(from2.buildingJobs ?? []), ...(me2.buildingJobs ?? [])];
  from2.zones = [...(from2.zones ?? []), ...(me2.zones ?? [])];

  (from2.annexed ??= []).push({
    name: me2.name, center: me2.center, reach: me2.cR ?? me2.reach ?? 36,
  });
  if (me2.annexed?.length) from2.annexed.push(...me2.annexed);

  for (const [pid, m] of Object.entries(me2.members ?? {})) {
    if (!from2.members[pid]) from2.members[pid] = { name: m.name, role: "メンバー", temp: !!m.temp };
  }
  from2.slots = Math.max(from2.slots ?? 5, regulars(from2));

  const absorbedName = me2.name;
  delete d2.teams[myId];
  for (const other of Object.values(d2.teams)) {
    if (other.annexOffer?.fromId === myId) delete other.annexOffer;
  }
  save(d2);
  world.sendMessage(`「${from2.name}」が「${absorbedName}」を救済合併しました！（${liveQ.total}円）`);
}

export async function annexMenu(player, id) {
  const t = load().teams[id];
  if (!t) return;
  const form = new ActionFormData().title("合併・併合")
    .body(`併合した島：${(t.annexed ?? []).length}個\n救済合併＝借金＋土地代（半額）を払って相手国を併合します。`);
  const acts = [];
  if (t.annexOffer && isMayor(t, player)) {
    form.button(`§e【要確認】${t.annexOffer.fromName}からの提案`);
    acts.push(() => handleOffer(player, id));
  }
  if (isMayor(t, player)) {
    form.button("他国へ合併を提案する");
    acts.push(() => proposeAnnex(player, id));
  }
  const outgoing = Object.entries(load().teams).filter(([, ot]) => ot.annexOffer?.fromId === id);
  if (isMayor(t, player) && outgoing.length) {
    form.button("送った提案を取り消す");
    acts.push(async () => {
      const f = new ActionFormData().title("提案の取り消し").body("どれを取り消しますか？");
      outgoing.forEach(([, ot]) => f.button(ot.name));
      const r = await show(player, f);
      if (r.canceled) return;
      const d2 = load(), target = d2.teams[outgoing[r.selection][0]];
      if (target?.annexOffer?.fromId === id) { delete target.annexOffer; save(d2); }
      player.sendMessage("提案を取り消しました");
    });
  }
  form.button("閉じる");
  acts.push(() => {});
  const res = await show(player, form);
  if (!res.canceled) acts[res.selection]();
}

// ---------- メニュー ----------
const bar = (n) => "■".repeat(Math.round(n / 10)) + "□".repeat(10 - Math.round(n / 10));

function buildingPopMenu(player, s) {
  const lines = ["【住宅ごとの入居とスコア】"];
  for (const h of s.homes) {
    const tag = h.tags.length ? ` [${h.tags.join("/")}]` : "";
    lines.push(`${h.name}：${h.res}/${h.w}人｜満足${h.score}｜汚染${h.pollution}${tag}`);
  }
  lines.push("", "【職場ごとの雇用】");
  if (!s.workplaces.length) lines.push("職場はまだありません");
  for (const wp of s.workplaces) lines.push(`${wp.name}：${wp.workers}/${wp.cap}人`);
  show(player, new ActionFormData().title("建物ごとの人口").body(lines.join("\n")).button("閉じる"));
}

export async function infoMenu(player, id) {
  const t = load().teams[id], s = status(t);
  const left = Math.ceil((CYCLE - (t.acc ?? 0)) / 1200);
  const note = s.pop >= s.cap ? "定員いっぱいです。住宅を建てましょう"
    : `次の入居まで あと約${left}分（+${growth(s.sat)}人）`;
  const low = s.meters.indexOf(Math.min(...s.meters));
  const mood = s.sat >= 70 ? "良い" : s.sat >= 40 ? "普通" : "悪い";
  const stage = stageOf(t, s);
  const curR = t.cR ?? (t.reach ?? 36) + 2;
  const warn = t.collapsed
    ? curR <= CORE
      ? `§c島崩し限界（中心${CORE}マスのみ）。国庫を維持費3回分（${s.upkeep * 3}円）まで立て直そう`
      : `§c島崩し中：半径${curR}マス（中心${CORE}マスは残ります）。国庫を維持費3回分（${s.upkeep * 3}円）まで立て直そう`
    : t.money < 0 ? `§c借金 ${-t.money}円（上限 ${3000 + (s.popTax + s.corpTax) * 10}円）` : "";
  const res = await show(player, new ActionFormData().title("国の情報")
    .body([
      `人口 ${s.pop}人 / 定員 ${s.cap}人`,
      `就職 ${s.employed}人 / 仕事の枠 ${s.jobs}人　自宅警備員 ${s.idle}人`,
      note, "",
      `満足度 ${s.sat}（${mood}）`,
      ...METERS.map((n, i) => `${n}　${bar(s.meters[i])} ${s.meters[i]}${i === 1 ? `（汚染${s.avgPollution}）` : ""}`),
      `ヒント：${HINTS[low]}`, "",
      `税率　人口税 ${s.pr}%／企業税 ${s.cr}%／取引税 ${s.tr}%`,
      `次の税収の目安 +${s.popTax + s.corpTax}円（人口税 ${s.popTax}／企業税 ${s.corpTax}）`,
      `維持費 -${s.upkeep}円／サイクル（土地 ${s.area}マス）`,
      `財政：${stage}　国庫 ${t.money}円`,
      warn,
    ].join("\n"))
    .button("建物ごとの人口を見る")
    .button("閉じる"));
  if (!res.canceled && res.selection === 0) buildingPopMenu(player, s);
}

export async function taxMenu(player, id) {
  const t = load().teams[id];
  if (!canTax(t, player)) return player.sendMessage("税率を変更する権限がありません");
  const s = status(t);
  const moveToFront = (arr, cur) => [cur, ...arr.filter((r) => r !== cur)];
  const a = moveToFront(RATES, s.pr);
  const b = moveToFront(RATES, s.cr);
  const c = moveToFront(TRADE_RATES, s.tr);
  const res = await show(player, new ModalFormData().title("税率の設定")
    .dropdown(`人口税（今 ${s.pr}%）`, a.map((r) => `${r}%`))
    .dropdown(`企業税（今 ${s.cr}%）`, b.map((r) => `${r}%`))
    .dropdown(`取引税（今 ${s.tr}%）`, c.map((r) => `${r}%`)));
  if (res.canceled) return;
  const d = load(), t2 = d.teams[id];
  if (!t2 || !canTax(t2, player)) return;
  t2.tax = { pop: a[res.formValues[0]], corp: b[res.formValues[1]], trade: c[res.formValues[2]] };
  save(d);
  player.sendMessage(`税率を変更しました（人口税${t2.tax.pop}%／企業税${t2.tax.corp}%／取引税${t2.tax.trade}%）`);
}
