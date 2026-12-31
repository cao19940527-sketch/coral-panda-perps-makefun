// Coral Panda Perps — live paper-trading bot for make.fun predicted-perps-week-01.
//
// Crypto perpetuals only (BTC/ETH/SOL-PERP.HYPERLIQUID), long or short.
// Scoring is MPPM(gamma=10) over UTC daily splits of a window that is already
// partly elapsed, so the bot sizes for steady risk-adjusted return, not leverage:
// - Signal per market from Kraken hourly candles: EMA8/36 spread blended with
//   48h return (faster than a week-long race needs, matching the ~2.5 days left).
// - Volatility sizing: ~0.40% daily-vol budget per market, cap 18% equity each.
// - Entry is staged in two tranches (half, then full next cycle) to avoid one
//   bad print deciding the whole position; rebalance every 15 minutes with a
//   0.7%-of-equity band to limit fee churn while still tracking the signal.
// - Profit lock at $101,800 and stop at $98,500 paper equity: flatten and stop,
//   because gamma=10 punishes giving back a locked gain / deepening a loss.
// - Flatten from 2027-01-02T22:00Z, ahead of the 23:48Z deadline.
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
// Env: CT_API_KEY, RACE_COMMIT8 (required), POLL_SEC (900), DRY_RUN=1, ONCE=1,
//      STATE_FILE, FLATTEN_AT, STOP_AT.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC) || 900);
const DRY = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const FLATTEN_AT = Date.parse(process.env.FLATTEN_AT || '2027-01-02T22:00:00Z');
const STOP_AT = Date.parse(process.env.STOP_AT || '2027-01-02T23:48:00Z');
const TAKE_PROFIT = 101800;
const STOP_LOSS = 98500;
const BAND = 0.007;
const MAX_ORDER_FRAC = 0.20;

const MARKETS = [
  { symbol: 'BTC-PERP.HYPERLIQUID', kraken: 'XBTUSD', qtyInc: 0.00001, minQty: 0.00001 },
  { symbol: 'ETH-PERP.HYPERLIQUID', kraken: 'XETHZUSD', qtyInc: 0.0001, minQty: 0.0001 },
  { symbol: 'SOL-PERP.HYPERLIQUID', kraken: 'SOLUSD', qtyInc: 0.01, minQty: 0.01 },
];

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

let state = { seq: Math.floor(Date.now() / 1000), stage: 0, done: false };
if (existsSync(STATE_FILE)) {
  try { state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) }; } catch {}
  state.seq = Math.max(state.seq, Math.floor(Date.now() / 1000));
}
function saveState() {
  try { writeFileSync(STATE_FILE, JSON.stringify({ ...state, at: new Date().toISOString() })); } catch {}
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hourlyCloses(pair) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`, {
        signal: AbortSignal.timeout(20000), headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
      const doc = await res.json();
      const rows = Object.values(doc.result || {}).find(Array.isArray);
      if (!rows || rows.length < 60) throw new Error(`Kraken: too few candles for ${pair}`);
      return rows.map((r) => Number(r[4]));
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function ema(xs, n) {
  const k = 2 / (n + 1);
  let e = xs[0];
  for (const x of xs) e = x * k + e * (1 - k);
  return e;
}

function targetWeight(closes) {
  const px = closes[closes.length - 1];
  const emaSpread = ema(closes, 8) / ema(closes, 36) - 1;
  const ret48 = px / closes[closes.length - 49] - 1;
  const score = 0.65 * Math.tanh(emaSpread / 0.008) + 0.35 * Math.tanh(ret48 / 0.03);
  const rets = [];
  for (let i = closes.length - 48; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const dailyVol = Math.sqrt(rets.reduce((s, r) => s + r * r, 0) / rets.length) * Math.sqrt(24);
  const base = Math.min(0.18, Math.max(0.06, 0.004 / Math.max(dailyVol, 0.005)));
  return { weight: score * base, px, score, dailyVol };
}

function roundQty(qty, inc) {
  const q = Math.floor(Math.abs(qty) / inc + 1e-9) * inc;
  const decimals = Math.max(0, -Math.floor(Math.log10(inc)));
  return q.toFixed(decimals);
}

async function cycle() {
  const now = Date.now();
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items || []).map((p) => [String(p.symbol), Number(p.qty || 0)]));
  const flatten = now >= FLATTEN_AT || equity >= TAKE_PROFIT || equity <= STOP_LOSS || state.done;
  const tranche = state.stage === 0 ? 0.5 : 1;
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} flatten=${flatten} stage=${state.stage} positions=${JSON.stringify(Object.fromEntries(positions))}`);

  let placed = 0;
  for (const m of MARKETS) {
    const closes = await hourlyCloses(m.kraken);
    const t = targetWeight(closes);
    const targetNotional = flatten ? 0 : t.weight * equity * tranche;
    const currentQty = positions.get(m.symbol) || 0;
    const currentNotional = currentQty * t.px;
    let delta = targetNotional - currentNotional;
    console.log(`  ${m.symbol} px=${t.px} score=${t.score.toFixed(3)} dailyVol=${(t.dailyVol * 100).toFixed(2)}% target=$${targetNotional.toFixed(0)} current=$${currentNotional.toFixed(0)}`);
    if (!flatten && Math.abs(delta) < BAND * equity) continue;
    if (flatten && Math.abs(currentQty) < m.minQty) continue;
    const opening = Math.sign(delta) === Math.sign(targetNotional) && Math.abs(targetNotional) > Math.abs(currentNotional);
    // No fresh risk in the last 3 hours before flatten: fees + variance, no time to earn it back.
    if (opening && now >= FLATTEN_AT - 3 * 3600 * 1000) continue;
    if (opening) delta = Math.sign(delta) * Math.min(Math.abs(delta), MAX_ORDER_FRAC * equity);
    const qtyText = flatten
      ? roundQty(Math.abs(currentQty), m.qtyInc)
      : roundQty(Math.abs(delta) / t.px, m.qtyInc);
    if (Number(qtyText) < m.minQty) continue;
    state.seq += 1; saveState();
    const order = {
      client_order_id: `mf1.${COMMIT8}.${state.seq}`,
      symbol: m.symbol,
      asset_class: 'crypto',
      side: delta > 0 ? 'buy' : 'sell',
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
    };
    if (DRY) { console.log('  DRY order', JSON.stringify(order)); placed += 1; continue; }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      placed += 1;
      console.log(`  order ${order.side} ${qtyText} ${m.symbol} id=${order.client_order_id} status=${accepted.order?.status} filled=${accepted.order?.filled_qty}`);
    } catch (err) {
      console.error(`  order refused ${m.symbol}: ${err.message}`);
    }
  }
  if (!flatten && state.stage === 0 && !DRY) { state.stage = 1; saveState(); }
  if (flatten && (equity >= TAKE_PROFIT || equity <= STOP_LOSS)) { state.done = true; saveState(); }
  return flatten;
}

async function main() {
  console.log(`Coral Panda Perps bot starting (commit8=${COMMIT8}, poll=${POLL_SEC}s, dry=${DRY})`);
  while (Date.now() < STOP_AT) {
    try {
      const flatten = await cycle();
      if (flatten && (Date.now() >= FLATTEN_AT || state.done)) {
        await new Promise((r) => setTimeout(r, 60000));
        await cycle().catch((e) => console.error(e.message));
        break;
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
  console.log('bot stopped');
}

main().catch((err) => { console.error(err.message); process.exit(1); });
