/**
 * Offline backtest for the lunch-poll model.
 *
 * Reads every day of votes from the Worker, then for each day from the eighth
 * onward predicts Classic's share from earlier days only. Prints hit rate, log
 * loss and a calibration table. Nothing is tuned: the defaults are fixed, and
 * the point is to see whether the model beats a coin flip at all.
 *
 * Usage:
 *   node scripts/backtest-votes.mjs [worker-url]
 *
 * The feature is the only thing the menu gives us that is not the vote itself:
 * for each side, the past vote share of the dishes it served that day. A dish
 * that keeps appearing on the winning side pulls its side's expectation up.
 */

const API = (process.argv[2] || 'https://hilltoppers-menu-ratings.amos-donn.workers.dev').replace(/\/$/, '');

const MIN_DAYS = 8; // enough earlier days for the dish history to mean something
const LEARNING_RATE = 0.15;
const EPOCHS = 600;
const L2 = 0.01;

const get = async (path) => {
  const res = await fetch(API + path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
};

const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const clamp = (p) => Math.min(0.98, Math.max(0.02, p));

/** The dishes each side served that day, from the school's menu record. */
async function lineup(date) {
  const menu = await get(`/api/menu/day?date=${encodeURIComponent(date)}`);
  const days = (menu && menu.days) || {};
  const meals = days[date] || {};
  const lunch = meals.lunch || {};
  const out = { classicKitchen: [], globalFare: [] };
  const hasLunch = ["classicKitchen", "globalFare"].some((side) => (lunch[side] || []).length);
  for (const side of ["classicKitchen", "globalFare"]) {
    if (hasLunch) {
      out[side] = (lunch[side] || []).slice();
    } else {
      for (const meal of Object.values(meals)) {
        for (const name of meal[side] || []) if (!out[side].includes(name)) out[side].push(name);
      }
    }
  }
  return out;
}

/**
 * Each dish's record before a given day: the mean share its side took on the
 * days it was served, weighted by how many votes that day carried.
 */
function dishHistory(days, lineups, before) {
  const stat = new Map();
  for (const day of days) {
    if (day.date >= before) break;
    const menu = lineups.get(day.date);
    if (!menu) continue;
    for (const side of ["classicKitchen", "globalFare"]) {
      const share = side === "classicKitchen" ? day.shares.classicKitchen : day.shares.globalFare;
      for (const name of menu[side]) {
        const entry = stat.get(name) || { wins: 0, weight: 0 };
        entry.wins += share * day.total;
        entry.weight += day.total;
        stat.set(name, entry);
      }
    }
  }
  return stat;
}

function features(menu, history) {
  const side = (names) => {
    let sum = 0;
    let weight = 0;
    for (const name of names) {
      const entry = history.get(name);
      if (!entry || !entry.weight) continue;
      const prior = 3; // a dish needs a few votes before it speaks
      const w = entry.weight / (entry.weight + prior);
      sum += ((entry.wins + prior * 0.5) / (entry.weight + prior)) * w;
      weight += w;
    }
    return weight ? { value: sum / weight, weight } : { value: 0.5, weight: 0 };
  };
  const classic = side(menu.classicKitchen);
  const global = side(menu.globalFare);
  const lift = Math.log((classic.value + 0.01) / (global.value + 0.01));
  return {
    x: [lift, classic.weight - global.weight, Math.log(1 + menu.classicKitchen.length) - Math.log(1 + menu.globalFare.length)],
    observed: null
  };
}

function train(rows) {
  const w = [0, 0, 0];
  const b = 0;
  for (let epoch = 0; epoch < EPOCHS; epoch++) {
    const grads = [0, 0, 0];
    let gradB = 0;
    for (const row of rows) {
      const p = sigmoid(b + row.x.reduce((sum, value, i) => sum + value * w[i], 0));
      const error = p - row.y;
      for (let i = 0; i < w.length; i++) grads[i] += error * row.x[i];
      gradB += error;
    }
    for (let i = 0; i < w.length; i++) w[i] -= LEARNING_RATE * (grads[i] / rows.length + L2 * w[i]);
  }
  return { w, b };
}

async function main() {
  const history = await get('/api/votes/history');
  const days = (history.days || []).filter((day) => day.total > 0);
  console.log(`worker: ${API}`);
  console.log(`days with votes: ${days.length}`);

  if (days.length < MIN_DAYS + 1) {
    console.log('Not enough days of votes to backtest anything. The page shows the live split only.');
    return;
  }

  const lineups = new Map();
  for (const day of days) {
    try {
      lineups.set(day.date, await lineup(day.date));
    } catch (error) {
      lineups.set(day.date, null);
    }
  }

  const rows = [];
  for (let i = 0; i < days.length; i++) {
    const day = days[i];
    const menu = lineups.get(day.date);
    if (!day.shares || day.total < 1) continue;
    if (!menu) continue;
    const stat = dishHistory(days.slice(0, i), lineups, day.date);
    const { x } = features(menu, stat);
    rows.push({ date: day.date, x, y: day.shares.classicKitchen, total: day.total });
  }

  if (rows.length < MIN_DAYS) {
    console.log(`Only ${rows.length} days can be scored. That is too few to claim anything.`);
    return;
  }

  // Predict each day from the days before it: refit, then score.
  const scored = [];
  for (let i = MIN_DAYS; i < rows.length; i++) {
    const model = train(rows.slice(0, i));
    const row = rows[i];
    const p = clamp(sigmoid(model.b + row.x.reduce((sum, value, k) => sum + value * model.w[k], 0)));
    scored.push({ date: row.date, p, y: row.y, total: row.total });
  }

  let hits = 0;
  let logLoss = 0;
  for (const s of scored) {
    const truth = s.y >= 0.5 ? 1 : 0;
    if ((s.p >= 0.5 ? 1 : 0) === truth) hits += 1;
    logLoss += -(truth ? Math.log(s.p) : Math.log(1 - s.p));
  }
  const n = scored.length;

  console.log(`days scored: ${n}`);
  console.log(`hit rate: ${(hits / n).toFixed(3)} (${hits}/${n}); coin flip is 0.500`);
  console.log(`log loss: ${(logLoss / n).toFixed(3)}; coin flip is ${Math.LN2.toFixed(3)}`);

  // Calibration: does a 60% call land on 60%?
  const bins = [
    [0.0, 0.4],
    [0.4, 0.5],
    [0.5, 0.6],
    [0.6, 1.01],
  ];
  console.log('calibration (predicted range → mean predicted, mean observed, days):');
  for (const [low, high] of bins) {
    const inside = scored.filter((s) => s.p >= low && s.p < high);
    if (!inside.length) {
      console.log(`  ${low.toFixed(2)}–${high.toFixed(2)}: no days`);
      continue;
    }
    const meanP = inside.reduce((sum, s) => sum + s.p, 0) / inside.length;
    const meanY = inside.reduce((sum, s) => sum + s.y, 0) / inside.length;
    console.log(`  ${low.toFixed(2)}–${high.toFixed(2)}: ${meanP.toFixed(2)} → ${meanY.toFixed(2)} on ${inside.length}`);
  }

  console.log('days:');
  for (const s of scored) {
    console.log(`  ${s.date}  predicted Classic ${(s.p * 100).toFixed(0)}%  observed ${(s.y * 100).toFixed(0)}%  (${s.total} votes)`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
