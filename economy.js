import { world, system } from "@minecraft/server";
import { ActionFormData, ModalFormData } from "@minecraft/server-ui";

const CYCLE = 10 * 60 * 20;          // 1サイクル＝10分（テスト中は 60 * 20 に）
const STEP = 200;                    // 10秒ごとに確認
const BASE_CAP = 3;                  // 仮拠点の定員
const RANGE = 25;                    // 「近く」の距離（マス）
const FOOD_PER_FARM = 20;            // 農場1つで養える人数
const START_AREA = 2300;             // 最初の島のだいたいの面積
const COLLAPSE_TICKS = 2 * 60 * 20;  // 国家崩壊中、2分ごとに島の外側が1マス崩れる
const CORE = 12;                     // 中心からこの距離までは崩れない
const LAND_BASE_PRICE = 3;           // 土地1マスの基準価格（land.jsと同じ）
const ANNEX_LAND_DISCOUNT = 0.5;     // 併合時の土地代は半額
const ROAD_BLOCKS = new Set([
  "minecraft:stone_bricks", "minecraft:polished_andesite", "minecraft:cobblestone",
  "minecraft:gravel", "minecraft:grass_path", "minecraft:dirt_path",
  "minecraft:smooth_stone", "minecraft:gray_concrete", "minecraft:black_concrete",
  "minecraft:stone_brick_slab",
]);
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
const RATES = [0, 50, 80, 100, 120, 150, 200];
const WORKER_TAX = 5, IDLE_TAX = 2;
const METERS = ["環境", "空気", "ゆとり", "食料", "買い物", "医療・教育", "経済"];
const HINTS = [
  "公園を住宅の近くに建てましょう（公園で挟むとボーナス！）",
  "工場が住宅に近すぎます。離すか公園を増やして汚染を下げましょう",
  "住宅の玄関前に道（石レンガ・砂利など）を引くと「ゆとり」が上がります",
  "農場が足りません。農場を建てましょう",
  "住宅の近くに商店を建てましょう",
  "病院や学校を建てましょう",
  "仕事が足りないか、税率が高めです。商店や農場を建てましょう",
];

const load = () => JSON.parse(world.getDynamicProperty("sora:data") ?? '{"next":0,"teams":{}}');
const save = (d) => world.setDynamicProperty("sora:data", JSON.stringify(d));
const isMayor = (t, p) => t.members[p.id]?.role === "市長";
const canTax = (t, p) => {
  const m = t.members[p.id];
  if (!m) return false;
  if (m.role === "市長") return true;
  return !m.temp && !!(t.roles?.[m.role]?.tax ?? m.role === "財務担当");
};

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
const outOfRing = (b, c, r) => [b.x, b.x + b.sx - 1].some((x) =>
  [b.z, b.z + b.sz - 1].some((z) => Math.hypot(x - c.x, z - c.z) > r));
const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)));
const stageOf = (t, s) => (t.collapsed ? "国家崩壊" : t.money < 0 ? "借金" : t.money < s.upkeep * 3 ? "財政危機" : "通常");
const weightedScore = (vals) => {
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const low = Math.min(...vals);
  return Math.round(avg * 0.65 + low * 0.35);
};
function isSandwiched(hx, hz, list) {
  if (list.length < 2) return false;
  for (let i = 0; i < list.length; i++) {
    const ax = list[i].x - hx, az = list[i].z - hz;
    const al = Math.hypot(ax, az) || 1;
    for (let j = i + 1; j < list.length; j++) {
      const bx = list[j].x - hx, bz = list[j].z - hz;
      const bl = Math.hypot(bx, bz) || 1;
      if ((ax * bx + az * bz) / (al * bl) < -0.25) return true;
    }
  }
  return false;
}
function checkRoadScore(dim, b, center) {
  let sawUnloaded = false;
  let best = 0;
  const test = (x, y, z, d) => {
    const blk = dim.getBlock({ x, y, z });
    if (!blk) { sawUnloaded = true; return false; }
    if (ROAD_BLOCKS.has(blk.typeId)) {
      if (d === 1) { best = 100; return true; }
      best = Math.max(best, 75);
    }
    return false;
  };
  if (!b) {
    // 仮拠点（入口は +z 側）
    for (let d = 1; d <= 3; d++) {
      for (let x = center.x - 2; x <= center.x + 2; x += 2) {
        if (test(x, center.y, center.z + 3 + d, d)) return { score: 100, tag: "道路あり" };
      }
    }
  } else if (b.f) {
    // 入口は向きベクトル f の逆側（-f 方向）
    const ox = -b.f[0], oz = -b.f[1];
    for (let d = 1; d <= 3; d++) {
      if (ox !== 0) {
        const rx = ox > 0 ? b.x + b.sx - 1 + d : b.x - d;
        for (let z = b.z; z < b.z + b.sz; z += 2) {
          if (test(rx, b.y, z, d)) return { score: 100, tag: "道路あり" };
        }
      } else {
        const rz = oz > 0 ? b.z + b.sz - 1 + d : b.z - d;
        for (let x = b.x; x < b.x + b.sx; x += 2) {
          if (test(x, b.y, rz, d)) return { score: 100, tag: "道路あり" };
        }
      }
    }
  } else {
    // 向き未記録の建物・自由建築は4辺をチェック
    for (let d = 1; d <= 2; d++) {
      for (let x = b.x; x < b.x + b.sx; x += 2) {
        if (test(x, b.y, b.z - d, d) || test(x, b.y, b.z + b.sz - 1 + d, d)) return { score: 100, tag: "道路あり" };
      }
      for (let z = b.z; z < b.z + b.sz; z += 2) {
        if (test(b.x - d, b.y, z, d) || test(b.x + b.sx - 1 + d, b.y, z, d)) return { score: 100, tag: "道路あり" };
      }
    }
  }
  if (best > 0) return { score: best, tag: "道が近い" };
  if (sawUnloaded) return { score: 65, tag: null };
  return { score: 40, tag: "道路なし" };
}

function annexQuote(target) {
  const debt = Math.max(0, -(target.money ?? 0));
  const area = target.area ?? START_AREA;
  const unit = LAND_BASE_PRICE * Math.max(1, area / 2500);
  const landFee = Math.ceil(area * unit * ANNEX_LAND_DISCOUNT);
  return { debt, area, landFee, total: debt + landFee };
}

function status(t) {
  const dim = world.getDimension("overworld");
  const buildings = t.buildings ?? [];
  let cap = BASE_CAP, jobs = 0, sales = 0, farms = 0;
  for (const b of buildings) {
    const s = STATS[b.type] ?? {};
    cap += b.cap ?? s.cap ?? 0;
    jobs += b.jobs ?? s.jobs ?? 0;
    sales += b.sales ?? s.sales ?? 0;
    if (b.type === "farm") farms++;
  }
  const pop = t.pop ?? BASE_CAP;
  const employed = Math.min(pop, jobs);
  const pr = t.tax?.pop ?? 100, cr = t.tax?.corp ?? 100;
  const popTax = Math.round((employed * WORKER_TAX + (pop - employed) * IDLE_TAX) * pr / 100);
  const corpTax = Math.round(sales * cr / 100);
  const area = t.area ?? START_AREA;
  const upkeep = Math.round(Math.max(0, area - START_AREA) * 0.01 * Math.sqrt(area / START_AREA)) +
    buildings.reduce((a, b) => a + (b.upkeep ?? UPKEEP[b.type] ?? 0), 0);

  // ---- 住宅ごとの満足度＆人口割り当て（快適な家から順に入居） ----
  const near = (h, types, r = RANGE) => buildings.some((b) =>
    types.includes(b.type) && Math.hypot(mid(b).x - h.x, mid(b).z - h.z) <= r);
  const factories = buildings.filter((b) => b.type === "factory_s" || b.type === "factory_l")
    .map((b) => ({ ...mid(b), type: b.type }));
  const parks = buildings.filter((b) => b.type === "park" || b.type === "bigpark")
    .map((b) => ({ ...mid(b), type: b.type }));

  const homeRows = [{ name: "仮拠点", x: t.center.x, z: t.center.z, cap: BASE_CAP, occ: 0, order: 0, b: null }];
  buildings.forEach((b, i) => {
    if (HOMES.includes(b.type)) {
      const m = mid(b);
      homeRows.push({
        name: b.label ?? NAMES[b.type] ?? b.type,
        x: m.x, z: m.z, cap: b.cap ?? STATS[b.type].cap, occ: 0, order: i + 1, b,
      });
    }
  });
  for (const h of homeRows) {
    const tags = [];
    // A: 工場の距離減衰 / B: 大気汚染を別枠化
    let env = 50, pollution = 0;
    const nearFactories = [];
    for (const f of factories) {
      const dist = Math.hypot(f.x - h.x, f.z - h.z);
      const maxR = f.type === "factory_l" ? 32 : 20;
      const peak = f.type === "factory_l" ? 80 : 45;
      if (dist <= maxR) {
        nearFactories.push(f);
        pollution += peak * Math.pow(1 - dist / maxR, 1.3);
        if (dist <= (f.type === "factory_l" ? 16 : 10)) env -= f.type === "factory_l" ? 20 : 10;
      }
    }
    const nearParks = [];
    let hasBigPark = false, hasPark = false;
    for (const pk of parks) {
      const dist = Math.hypot(pk.x - h.x, pk.z - h.z);
      const maxR = pk.type === "bigpark" ? 30 : 22;
      if (dist <= maxR) {
        nearParks.push(pk);
        if (pk.type === "bigpark") { hasBigPark = true; pollution -= 25 * (1 - dist / maxR); }
        else { hasPark = true; pollution -= 12 * (1 - dist / maxR); }
      }
    }
    if (hasBigPark) env += 35;
    else if (hasPark) env += 25;

    // 挟まれボーナス／ペナルティ
    if (isSandwiched(h.x, h.z, nearFactories)) {
      pollution += 20; env -= 15; tags.push("工場挟まれ");
    }
    if (isSandwiched(h.x, h.z, nearParks)) {
      pollution -= 10; env += 15; tags.push("公園囲まれ");
    }

    h.env = clamp(env);
    h.pollution = clamp(pollution);
    h.air = 100 - h.pollution;
    const road = checkRoadScore(dim, h.b, t.center);
    h.comfort = road.score;
    if (road.tag) tags.push(road.tag);
    h.shop = near(h, ["shop", "bigshop"]) ? 100 : 30;
    h.med = 30 + (near(h, ["hospital"]) ? 35 : 0) + (near(h, ["school"]) ? 35 : 0);
    h.score = weightedScore([h.env, h.air, h.comfort, h.shop, h.med]);
    h.tags = tags;
  }

  let leftPop = Math.min(Math.max(0, pop), cap);
  const sortedHomes = [...homeRows].sort((a, b) => b.score - a.score || a.order - b.order);
  for (const h of sortedHomes) {
    const take = Math.min(h.cap, leftPop);
    h.occ = take;
    leftPop -= take;
  }

  // 実際の入居人数で重みづけ（人口0の時は定員で重みづけ）
  const useOcc = homeRows.some((h) => h.occ > 0);
  const sum = [0, 0, 0, 0, 0, 0, 0]; let wsum = 0, polSum = 0;
  for (const h of homeRows) {
    const w = useOcc ? h.occ : h.cap;
    sum[0] += h.env * w;
    sum[1] += h.air * w;
    sum[2] += h.comfort * w;
    sum[4] += h.shop * w;
    sum[5] += h.med * w;
    polSum += h.pollution * w;
    wsum += w;
  }
  const meters = sum.map((v) => (wsum > 0 ? Math.round(v / wsum) : 30));
  meters[3] = clamp(30 + 70 * Math.min(1, (farms * FOOD_PER_FARM) / Math.max(pop, 1)));
  const rate = pop > 0 ? employed / pop : 1;
  meters[6] = clamp(40 + 60 * rate * 0.6 + (100 - pr) * 0.3);
  const pollutionAvg = wsum > 0 ? Math.round(polSum / wsum) : 0;
  // C: 一番低いメーターを重く反映
  const sat = weightedScore(meters);

  // ---- 職場ごとの雇用割り当て（最大剰余法でぴったり配分） ----
  const jobRows = buildings
    .filter((b) => (b.jobs ?? STATS[b.type]?.jobs ?? 0) > 0)
    .map((b) => ({ name: b.label ?? NAMES[b.type] ?? b.type, jobs: b.jobs ?? STATS[b.type].jobs, occ: 0 }));
  if (jobs > 0 && employed > 0) {
    const remainders = jobRows.map((row, idx) => {
      const exact = (row.jobs / jobs) * employed;
      row.occ = Math.floor(exact);
      return { idx, rem: exact - row.occ };
    });
    let leftJobs = employed - jobRows.reduce((a, r) => a + r.occ, 0);
    remainders.sort((a, b) => b.rem - a.rem);
    for (const { idx } of remainders) {
      if (leftJobs <= 0) break;
      if (jobRows[idx].occ < jobRows[idx].jobs) { jobRows[idx].occ++; leftJobs--; }
    }
  }

  return { cap, jobs, pop, employed, idle: pop - employed, pr, cr, popTax, corpTax, upkeep, area, meters, sat, pollutionAvg, homeRows, jobRows };
}
const growth = (sat) => (sat >= 70 ? 3 : sat >= 50 ? 2 : sat >= 30 ? 1 : 0);

const sayTo = (t, msg) => {
  for (const p of world.getAllPlayers()) if (t.members[p.id]) p.sendMessage(`【${t.name}】${msg}`);
};

// ---------- 財政（10分ごと） ----------
function runCycle(t) {
  const s = status(t);
  if (t.collapsed) {
    if (t.money < s.upkeep * 3) return sayTo(t, "国家崩壊中です。借金を返して国庫を立て直してください");
    t.collapsed = false;
    t.reach = Math.max(CORE, t.cR ?? t.reach ?? 36);
    delete t.cR; delete t.cacc; delete t.annexOffer;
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

function collapseStep(id, t) {
  if (collapsing.has(id)) return;
  const R = t.cR ?? (t.reach ?? 36) + 2, newR = R - 1;
  if (R <= CORE) return;
  collapsing.add(id);
  const c = t.center, dim = world.getDimension("overworld");
  const areaId = `sora_col_${id}`;

  (async () => {
    let hasArea = false;
    try {
      if (R <= 60) {
        try {
          await world.tickingAreaManager.createTickingArea(areaId, {
            dimension: dim,
            from: { x: c.x - R, y: c.y, z: c.z - R },
            to: { x: c.x + R, y: c.y, z: c.z + R },
          });
          hasArea = true;
        } catch {}
      }

      let removed = 0, unloaded = 0;
      const fxSpots = [];
      await new Promise((resolve) => {
        system.runJob((function* () {
          let n = 0;
          for (let x = -R; x <= R; x++) {
            const zMax = Math.floor(Math.sqrt(R * R - x * x));
            const zMin = Math.abs(x) < newR ? Math.ceil(Math.sqrt(newR * newR - x * x)) : 0;
            for (let z = zMin; z <= zMax; z++) {
              for (const zz of z === 0 ? [0] : [z, -z]) {
                const dd = Math.hypot(x, zz);
                if (dd <= newR || dd > R) continue;
                const wx = c.x + x, wz = c.z + zz;
                const top = dim.getBlock({ x: wx, y: c.y, z: wz });
                if (!top) { unloaded++; continue; }
                let hadBlock = !top.isAir;
                if (hadBlock) removed++;
                for (let y = c.y + 25; y >= c.y - 20; y--) {
                  const b = dim.getBlock({ x: wx, y, z: wz });
                  if (!b) { unloaded++; continue; }
                  if (!b.isAir) {
                    hadBlock = true;
                    try { dim.setBlockType({ x: wx, y, z: wz }, "minecraft:air"); } catch {}
                    if (++n % 40 === 0) yield;
                  }
                }
                if (hadBlock && fxSpots.length < 16 && Math.random() < 0.08) fxSpots.push({ x: wx + 0.5, y: c.y + 0.5, z: wz + 0.5 });
                if (++n % 120 === 0) yield;
              }
            }
          }
          resolve();
        })());
      });

      const d = load(), t2 = d.teams[id];
      if (!t2 || !t2.collapsed) return;
      if (removed > 0) t2.area = Math.max(0, (t2.area ?? START_AREA) - removed);

      if (removed > 0) {
        for (const p of world.getAllPlayers()) {
          if (t2.members[p.id]) {
            try { p.playSound("mob.wither.break_block", { volume: 0.5, pitch: 0.7 }); } catch {}
          }
        }
        for (const pos of fxSpots) {
          try { dim.spawnParticle("minecraft:large_explosion", pos); } catch {}
        }
      }

      if (unloaded > 0) {
        save(d);
        return;
      }

      t2.cR = newR;
      const before = (t2.buildings ?? []).length;
      t2.buildings = (t2.buildings ?? []).filter((b) => !outOfRing(b, t2.center, newR));
      const lost = before - t2.buildings.length;
      save(d);
      const bmsg = lost > 0 ? `（建物${lost}件が崩れました）` : "";
      sayTo(t2, `島が崩れています！中心から${newR}マスより外が崩壊しました${bmsg}`);
    } finally {
      if (hasArea) {
        try { world.tickingAreaManager.removeTickingArea(areaId); } catch {}
      }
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

// ---------- メニュー ----------
const bar = (n) => "■".repeat(Math.round(n / 10)) + "□".repeat(10 - Math.round(n / 10));

async function buildingPopMenu(player, id) {
  const t = load().teams[id];
  if (!t) return;
  const s = status(t);
  const lines = ["【住宅（快適な順に入居）】"];
  s.homeRows.forEach((h, i) => {
    const tagText = h.tags.length ? ` / ${h.tags.join("・")}` : "";
    lines.push(`${i === 0 ? "・" : `#${i} `}${h.name}　${h.occ}/${h.cap}人（快適 ${h.score}${tagText}）`);
  });
  lines.push("", "【職場（雇用配分）】");
  if (s.jobRows.length) {
    s.jobRows.forEach((j, i) => lines.push(`#${i + 1} ${j.name}　${j.occ}/${j.jobs}人`));
  } else {
    lines.push("職場になる建物はまだありません");
  }
  lines.push("", `自宅警備員：${s.idle}人`);
  const res = await show(player, new ActionFormData().title("建物ごとの人口")
    .body(lines.join("\n"))
    .button("戻る")
    .button("閉じる"));
  if (!res.canceled && res.selection === 0) infoMenu(player, id);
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
      ? `§c島崩し中：最小サイズ（中心${CORE}マス）まで崩壊済み。国庫を維持費3回分（${s.upkeep * 3}円）まで立て直そう`
      : `§c島崩し中：半径${curR}マス（中心${CORE}マスは残ります）。国庫を維持費3回分（${s.upkeep * 3}円）まで立て直そう`
    : t.money < 0 ? `§c借金 ${-t.money}円（上限 ${3000 + (s.popTax + s.corpTax) * 10}円）` : "";
  const annexedLine = t.annexed?.length ? `併合した島：${t.annexed.length}か所` : null;
  const res = await show(player, new ActionFormData().title("国の情報")
    .body([
      `人口 ${s.pop}人 / 定員 ${s.cap}人`,
      `就職 ${s.employed}人 / 仕事の枠 ${s.jobs}人　自宅警備員 ${s.idle}人`,
      note, "",
      `満足度 ${s.sat}（${mood}／最低メーター重視）`,
      ...METERS.map((n, i) => i === 1
        ? `${n}　${bar(s.meters[i])} ${s.meters[i]}（汚染${s.pollutionAvg}）`
        : `${n}　${bar(s.meters[i])} ${s.meters[i]}`),
      `ヒント：${HINTS[low]}`, "",
      `税率　人口税 ${s.pr}%／企業税 ${s.cr}%`,
      `次の税収の目安 +${s.popTax + s.corpTax}円（人口税 ${s.popTax}／企業税 ${s.corpTax}）`,
      `維持費 -${s.upkeep}円／サイクル（土地 ${s.area}マス）`,
      annexedLine,
      `財政：${stage}　国庫 ${t.money}円`,
      warn,
    ].filter((l) => l !== null).join("\n"))
    .button("建物ごとの人口を見る")
    .button("閉じる"));
  if (!res.canceled && res.selection === 0) buildingPopMenu(player, id);
}

export async function taxMenu(player, id) {
  const t = load().teams[id];
  if (!canTax(t, player)) return player.sendMessage("税率を変更する権限がありません");
  const s = status(t);
  const list = (cur) => [cur, ...RATES.filter((r) => r !== cur)];
  const a = list(s.pr), b = list(s.cr);
  const res = await show(player, new ModalFormData().title("税率の設定")
    .dropdown(`人口税（今 ${s.pr}%）`, a.map((r) => `${r}%`))
    .dropdown(`企業税（今 ${s.cr}%）`, b.map((r) => `${r}%`)));
  if (res.canceled) return;
  const d = load(), t2 = d.teams[id];
  if (!t2 || !canTax(t2, player)) return;
  t2.tax = { pop: a[res.formValues[0]], corp: b[res.formValues[1]] };
  save(d);
  player.sendMessage(`税率を変更しました（人口税${t2.tax.pop}%／企業税${t2.tax.corp}%）`);
}

// ---------- 外交・併合（借金肩代わり＋土地代半額） ----------
export const hasAnnexOffer = (id) => !!load().teams[id]?.annexOffer;

async function handleOffer(player, id) {
  const d0 = load(), t = d0.teams[id];
  if (!t?.annexOffer) return;
  const buyer = d0.teams[t.annexOffer.from];
  if (!buyer || !t.collapsed) {
    delete t.annexOffer;
    save(d0);
    return player.sendMessage("この併合提案はもう無効です");
  }
  const q = annexQuote(t);
  const form = new ActionFormData().title("併合の提案")
    .body([
      `提案した国：${buyer.name}`,
      `肩代わりする借金：${q.debt}円`,
      `土地代（${q.area}マス・半額）：${q.landFee}円`,
      `支払合計：${q.total}円`, "",
      "承認すると、建物・人口・面積・メンバーが相手国に合流し、島崩しは止まります。",
    ].join("\n"));
  if (isMayor(t, player)) form.button("承認する（併合される）").button("断る（崩壊続行）");
  else form.button("閉じる");
  const res = await show(player, form);
  if (res.canceled || !isMayor(t, player)) return;

  const d = load(), target = d.teams[id];
  if (!target?.annexOffer || !isMayor(target, player)) return;
  const fromId = target.annexOffer.from;
  const winner = d.teams[fromId];
  if (res.selection === 1) {
    delete target.annexOffer;
    save(d);
    if (winner) sayTo(winner, `${target.name} は併合提案を断りました`);
    return sayTo(target, "併合提案を断りました。島崩しは続きます");
  }
  if (!winner || !target.collapsed || winner.collapsed) {
    delete target.annexOffer;
    save(d);
    return player.sendMessage("条件が変わったため併合できませんでした");
  }
  const q2 = annexQuote(target);
  if (winner.money < q2.total) return player.sendMessage(`相手国の国庫が足りません（必要 ${q2.total}円）`);

  const targetName = target.name;
  winner.money -= q2.total;
  winner.area = (winner.area ?? START_AREA) + q2.area;
  winner.pop = (winner.pop ?? BASE_CAP) + (target.pop ?? BASE_CAP);
  winner.buildings = [...(winner.buildings ?? []), ...(target.buildings ?? [])];
  winner.annexed = [
    ...(winner.annexed ?? []),
    { name: targetName, center: target.center, area: q2.area, reach: Math.max(CORE, target.cR ?? target.reach ?? 36) },
    ...(target.annexed ?? []),
  ];
  for (const [pid, m] of Object.entries(target.members)) {
    if (!winner.members[pid]) winner.members[pid] = { name: m.name, role: "メンバー", temp: false };
  }
  const regCount = Object.values(winner.members).filter((m) => !m.temp).length;
  winner.slots = Math.max(winner.slots ?? 5, regCount);
  for (const other of Object.values(d.teams)) {
    for (const pid of Object.keys(target.members)) delete other.requests?.[pid];
    if (other.annexOffer?.from === id) delete other.annexOffer;
  }
  delete d.teams[id];
  save(d);
  world.sendMessage(`「${winner.name}」が「${targetName}」の借金と土地代（合計${q2.total}円）を払い、併合しました！`);
}

async function proposeAnnex(player, id, targetId) {
  const d0 = load(), me = d0.teams[id], target = d0.teams[targetId];
  if (!me || !target || !target.collapsed) return player.sendMessage("その国は現在併合できません");
  if (!isMayor(me, player)) return player.sendMessage("併合の提案は市長のみできます");
  if (me.collapsed) return player.sendMessage("国家崩壊中の国は併合できません");
  const q = annexQuote(target);
  const res = await show(player, new ActionFormData().title(`${target.name} を併合`)
    .body([
      `国庫：${me.money}円`,
      `肩代わりする借金：${q.debt}円`,
      `土地代（${q.area}マス・半額）：${q.landFee}円`,
      `合計：${q.total}円`, "",
      `引き継ぐ建物：${(target.buildings ?? []).length}件`,
      `引き継ぐ人口：${target.pop ?? BASE_CAP}人`,
      `引き継ぐメンバー：${Object.keys(target.members).length}人`, "",
      "※ 相手国の市長が承認した時点で支払われます。",
    ].join("\n"))
    .button(me.money >= q.total ? "併合を提案する" : "お金が足りません")
    .button("やめる"));
  if (res.canceled || res.selection !== 0) return;
  const d = load(), me2 = d.teams[id], target2 = d.teams[targetId];
  if (!me2 || !target2?.collapsed || !isMayor(me2, player)) return;
  const q2 = annexQuote(target2);
  if (me2.money < q2.total) return player.sendMessage(`国庫が足りません（${q2.total}円）`);
  target2.annexOffer = { from: id, fromName: me2.name };
  save(d);
  sayTo(me2, `${target2.name} に併合を提案しました（目安 ${q2.total}円）。承認待ちです`);
  sayTo(target2, `【重要】${me2.name} から併合の提案が届きました！市長は「外交・併合」から確認してください`);
}

export async function annexMenu(player, id) {
  const d = load(), me = d.teams[id];
  if (!me) return;
  const buttons = [];
  const actions = [];
  if (me.annexOffer) {
    buttons.push(`【受信中】${me.annexOffer.fromName} からの併合提案`);
    actions.push(() => handleOffer(player, id));
  }
  for (const [oid, other] of Object.entries(d.teams)) {
    if (oid === id) continue;
    if (other.annexOffer?.from === id) {
      buttons.push(`【提案中】${other.name}（取り下げる）`);
      actions.push(() => {
        const d2 = load();
        if (d2.teams[oid]?.annexOffer?.from === id) {
          delete d2.teams[oid].annexOffer;
          save(d2);
          player.sendMessage(`${other.name} への併合提案を取り下げました`);
        }
      });
    } else if (other.collapsed) {
      const q = annexQuote(other);
      buttons.push(`${other.name}（崩壊中）\n合計 ${q.total}円（借金${q.debt}＋土地${q.landFee}）`);
      actions.push(() => proposeAnnex(player, id, oid));
    }
  }
  const form = new ActionFormData().title("外交・併合")
    .body(buttons.length ? `国庫：${me.money}円\n対象を選んでください` : "現在、併合できる崩壊中の国や届いている提案はありません");
  buttons.forEach((label) => form.button(label));
  form.button("閉じる");
  const res = await show(player, form);
  if (res.canceled || res.selection >= actions.length) return;
  actions[res.selection]();
}
