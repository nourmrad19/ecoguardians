/**
 * Live meter replay
 *
 * Plays back real half-hourly solar production and consumption measured at
 * homes with rooftop solar (Ausgrid "Solar home electricity data", Sydney,
 * Jul 2012 - Jun 2013) as if the meters of linked factories were reporting live.
 *
 * Each step = 30 minutes of data. For each factory linked to a data site:
 *  - production > consumption: the surplus goes into the factory's energy stock
 *    (energyBalance), ready to sell on the market;
 *  - consumption > production: the deficit is taken from the factory's free
 *    stock (energy produced earlier or bought, minus kWh locked in offers),
 *    and the public grid supplies the rest.
 * Values are multiplied by the link's scale (default 10) to size a home's
 * profile like a small factory.
 *
 * Data: data/ausgrid-sites.json, built by data/prepare-ausgrid.py.
 */

const fs = require('fs');
const path = require('path');
const { getDatabase, dbGet } = require('./database');

const DATA_FILE = path.join(__dirname, 'data', 'ausgrid-sites.json');
const STEPS_PER_DAY = 48;
const SPEEDS = [1, 2, 5, 10, 30, 1800]; // seconds per 30-minute step; 1800 = real time
const DEFAULT_SECONDS = Number(process.env.REPLAY_SECONDS_PER_STEP || 5);
const DEFAULT_SCALE = Number(process.env.REPLAY_DEFAULT_SCALE || 10);
const DEFAULT_START = process.env.REPLAY_START || '2013-01-14T06:00'; // a summer Monday morning

const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

let data = null;
let sitesById = {};
let initPromise = null;
let listener = () => {};
const state = { index: 0, running: false, secondsPerStep: DEFAULT_SECONDS, timer: null, busy: false, last: null };

function badRequest(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// ---------------------------------------------------------------- data and time

function loadData() {
  if (!data) {
    data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    sitesById = Object.fromEntries(data.sites.map((s) => [s.id, s]));
  }
  return data;
}

const stepMs = () => data.stepMinutes * 60000;
const startMs = () => Date.parse(`${data.start}T00:00:00Z`);
const wrap = (i) => ((i % data.steps) + data.steps) % data.steps;

/** Start time of a step, as "YYYY-MM-DDTHH:MM" (local time of the dataset). */
function stepTime(index) {
  return new Date(startMs() + wrap(index) * stepMs()).toISOString().slice(0, 16);
}

/**
 * Step index for "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM". A date outside the
 * dataset (e.g. today) is mapped to the same day and time of the dataset year.
 */
function indexFor(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(String(value || ''));
  if (!m) throw badRequest('Date must look like 2013-01-14 or 2013-01-14T12:30');
  let [, year, month, day, hour = '0', minute = '0'] = m;
  if (month === '02' && day === '29') day = '28'; // the dataset year has no 29 February
  const first = new Date(startMs());
  const inRange = (y) => {
    const t = Date.UTC(y, Number(month) - 1, Number(day), Number(hour), Number(minute));
    return t >= startMs() && t < startMs() + data.steps * stepMs() ? t : null;
  };
  let t = inRange(Number(year));
  if (t === null) {
    // Same month/day in the dataset year (Jul-Dec -> first year, Jan-Jun -> second)
    const y = Number(month) >= first.getUTCMonth() + 1 ? first.getUTCFullYear() : first.getUTCFullYear() + 1;
    t = inRange(y);
  }
  if (t === null) throw badRequest('Date not found in the dataset');
  return Math.floor((t - startMs()) / stepMs());
}

/** kWh of a site's channel ("gen" or "cons") at a step, with the link's scale. */
const kwhAt = (site, channel, index, scale) => (site[channel][wrap(index)] / 1000) * scale;

function windowSum(site, channel, endIndex, count, scale) {
  let total = 0;
  for (let k = 0; k < count; k++) total += kwhAt(site, channel, endIndex - k, scale);
  return total;
}

// ---------------------------------------------------------------- persistence

async function init(onTick) {
  if (onTick) listener = onTick;
  if (!initPromise) {
    initPromise = (async () => {
      loadData();
      const db = getDatabase();
      await db.query(`
        CREATE TABLE IF NOT EXISTS meters (
          factory_id TEXT PRIMARY KEY,
          site_id TEXT NOT NULL,
          scale REAL NOT NULL DEFAULT 10,
          total_gen REAL DEFAULT 0,
          total_cons REAL DEFAULT 0,
          to_stock REAL DEFAULT 0,
          from_stock REAL DEFAULT 0,
          from_grid REAL DEFAULT 0,
          day_to_stock REAL DEFAULT 0,
          day_from_stock REAL DEFAULT 0,
          day_from_grid REAL DEFAULT 0,
          linked_at BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
        )`);
      await db.query(`
        CREATE TABLE IF NOT EXISTS replay_state (
          id INT PRIMARY KEY,
          step_index INT NOT NULL,
          running BOOLEAN NOT NULL,
          seconds_per_step REAL NOT NULL
        )`);
      let row = (await db.query('SELECT * FROM replay_state WHERE id = 1')).rows[0];
      if (!row) {
        row = { step_index: indexFor(DEFAULT_START), running: false, seconds_per_step: DEFAULT_SECONDS };
        await db.query('INSERT INTO replay_state (id, step_index, running, seconds_per_step) VALUES (1, $1, $2, $3)',
          [row.step_index, row.running, row.seconds_per_step]);
      }
      state.index = wrap(Number(row.step_index));
      state.secondsPerStep = Number(row.seconds_per_step);
      console.log(`✓ Meter replay ready: ${data.sites.length} data sites, at ${stepTime(state.index)}`);
      if (row.running) start();
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

function saveState() {
  return getDatabase().query('UPDATE replay_state SET step_index = $1, running = $2, seconds_per_step = $3 WHERE id = 1',
    [state.index, state.running, state.secondsPerStep]);
}

// ---------------------------------------------------------------- one step

/** End of a dataset day: one history line per factory, then reset the day's counters. */
async function closeDay(links) {
  const db = getDatabase();
  for (const link of links) {
    const lines = [['SOLAR_SURPLUS', link.day_to_stock], ['STOCK_USED', link.day_from_stock]];
    for (const [type, amount] of lines) {
      if (Number(amount) > 0.0005) {
        await db.query('INSERT INTO transaction_history (factoryId, transactionType, amount, unit) VALUES ($1, $2, $3, $4)',
          [link.factory_id, type, round3(amount), 'kWh']).catch(() => {});
      }
    }
  }
  await db.query('UPDATE meters SET day_to_stock = 0, day_from_stock = 0, day_from_grid = 0');
}

async function applyStep(link, site, i) {
  const db = getDatabase();
  const id = link.factory_id;
  const scale = Number(link.scale);
  const gen = kwhAt(site, 'gen', i, scale);
  const cons = kwhAt(site, 'cons', i, scale);
  const net = gen - cons;
  const gen24 = windowSum(site, 'gen', i, STEPS_PER_DAY, scale);
  const cons24 = windowSum(site, 'cons', i, STEPS_PER_DAY, scale);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const factory = await dbGet(client, 'SELECT factoryId, energyBalance FROM factories WHERE factoryId = $1 FOR UPDATE', [id]);
    if (!factory) {
      await client.query('DELETE FROM meters WHERE factory_id = $1', [id]);
      await client.query('COMMIT');
      return null;
    }
    const reserved = Number((await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS r FROM trades WHERE sellerId = $1 AND status IN ('open', 'pending', 'executing')`,
      [id])).rows[0].r);

    let toStock = 0;
    let fromStock = 0;
    let fromGrid = 0;
    if (net >= 0) {
      toStock = net;
    } else {
      const free = Math.max(0, Number(factory.energyBalance) - reserved);
      fromStock = Math.min(free, -net);
      fromGrid = -net - fromStock;
    }

    await client.query(`
      UPDATE factories SET energyBalance = energyBalance + $1, availableEnergy = $2, dailyConsumption = $3,
             updatedAt = EXTRACT(EPOCH FROM NOW())
      WHERE factoryId = $4`, [toStock - fromStock, round3(gen24), round3(cons24), id]);
    await client.query(`
      UPDATE meters SET total_gen = total_gen + $1, total_cons = total_cons + $2,
             to_stock = to_stock + $3, from_stock = from_stock + $4, from_grid = from_grid + $5,
             day_to_stock = day_to_stock + $3, day_from_stock = day_from_stock + $4, day_from_grid = day_from_grid + $5
      WHERE factory_id = $6`, [gen, cons, toStock, fromStock, fromGrid, id]);
    await client.query('COMMIT');

    return { gen: round3(gen), cons: round3(cons), net: round3(net), toStock: round3(toStock), fromStock: round3(fromStock), fromGrid: round3(fromGrid) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Play one 30-minute step for every linked factory. */
async function step() {
  if (state.busy) return;
  state.busy = true;
  try {
    const i = state.index;
    const links = (await getDatabase().query('SELECT * FROM meters')).rows;
    if (i % STEPS_PER_DAY === 0) await closeDay(links);

    const readings = {};
    for (const link of links) {
      const site = sitesById[link.site_id];
      if (!site) continue;
      const reading = await applyStep(link, site, i);
      if (reading) readings[link.factory_id] = reading;
    }

    state.last = { index: i, time: stepTime(i), readings };
    state.index = wrap(i + 1);
    await saveState();
    listener({ type: 'meter', time: state.last.time, next: stepTime(state.index), running: state.running, readings });
  } catch (error) {
    console.error('❌ Meter replay step failed:', error.message);
  } finally {
    state.busy = false;
  }
}

// ---------------------------------------------------------------- controls

function start() {
  clearInterval(state.timer);
  state.running = true;
  state.timer = setInterval(step, state.secondsPerStep * 1000);
  return saveState();
}

function pause() {
  clearInterval(state.timer);
  state.timer = null;
  state.running = false;
  return saveState();
}

async function updateSettings({ secondsPerStep, dateTime }) {
  if (secondsPerStep !== undefined) {
    const s = Number(secondsPerStep);
    if (!SPEEDS.includes(s)) throw badRequest(`secondsPerStep must be one of ${SPEEDS.join(', ')}`);
    state.secondsPerStep = s;
    if (state.running) await start();
  }
  if (dateTime) {
    state.index = indexFor(dateTime);
    state.last = null;
    await getDatabase().query('UPDATE meters SET day_to_stock = 0, day_from_stock = 0, day_from_grid = 0');
  }
  await saveState();
  return getStatus();
}

async function link({ factoryId, siteId, scale }) {
  if (!factoryId || !siteId) throw badRequest('factoryId and siteId are required');
  if (!sitesById[siteId]) throw badRequest(`Unknown data site ${siteId}`);
  const s = scale === undefined || scale === '' ? DEFAULT_SCALE : Number(scale);
  if (!(s > 0 && s <= 1000)) throw badRequest('scale must be between 0 and 1000');
  const factory = await dbGet(getDatabase(), 'SELECT factoryId FROM factories WHERE factoryId = $1', [factoryId]);
  if (!factory) throw badRequest(`Factory ${factoryId} not found`, 404);
  await getDatabase().query(`
    INSERT INTO meters (factory_id, site_id, scale) VALUES ($1, $2, $3)
    ON CONFLICT (factory_id) DO UPDATE SET site_id = EXCLUDED.site_id, scale = EXCLUDED.scale`, [factoryId, siteId, s]);
  return { factoryId, siteId, scale: s };
}

async function unlink(factoryId) {
  const result = await getDatabase().query('DELETE FROM meters WHERE factory_id = $1', [factoryId]);
  if (!result.rowCount) throw badRequest(`Factory ${factoryId} has no meter`, 404);
  return { factoryId };
}

// ---------------------------------------------------------------- read

const siteInfo = ({ gen, cons, ...rest }) => rest;

async function getStatus() {
  const rows = (await getDatabase().query(`
    SELECT m.*, f.name FROM meters m LEFT JOIN factories f ON f.factoryId = m.factory_id ORDER BY m.linked_at`)).rows;
  const readings = state.last ? state.last.readings : {};
  return {
    running: state.running,
    secondsPerStep: state.secondsPerStep,
    speeds: SPEEDS,
    stepMinutes: data.stepMinutes,
    lastStep: state.last ? state.last.time : null,
    nextStep: stepTime(state.index),
    defaultScale: DEFAULT_SCALE,
    dataset: {
      source: data.source,
      sourceUrl: data.sourceUrl,
      from: data.start,
      to: stepTime(data.steps - 1).slice(0, 10)
    },
    sites: data.sites.map(siteInfo),
    links: rows.map((r) => ({
      factoryId: r.factory_id,
      name: r.name,
      siteId: r.site_id,
      scale: Number(r.scale),
      now: readings[r.factory_id] || null,
      totals: {
        gen: round3(r.total_gen), cons: round3(r.total_cons),
        toStock: round3(r.to_stock), fromStock: round3(r.from_stock), fromGrid: round3(r.from_grid)
      }
    }))
  };
}

/** Live view for one factory: current reading, last 24 h curve, today's totals. */
async function getFactoryMeter(factoryId) {
  const row = (await getDatabase().query('SELECT * FROM meters WHERE factory_id = $1', [factoryId])).rows[0];
  const base = { running: state.running, secondsPerStep: state.secondsPerStep, nextStep: stepTime(state.index) };
  if (!row || !sitesById[row.site_id]) return { ...base, linked: false };

  const site = sitesById[row.site_id];
  const scale = Number(row.scale);
  const lastIndex = wrap(state.index - 1);
  const reading = state.last && state.last.readings[factoryId];
  const now = reading || {
    gen: round3(kwhAt(site, 'gen', lastIndex, scale)),
    cons: round3(kwhAt(site, 'cons', lastIndex, scale)),
    net: round3(kwhAt(site, 'gen', lastIndex, scale) - kwhAt(site, 'cons', lastIndex, scale))
  };

  const curve = [];
  for (let k = STEPS_PER_DAY - 1; k >= 0; k--) {
    const i = lastIndex - k;
    curve.push({ time: stepTime(i), gen: round3(kwhAt(site, 'gen', i, scale)), cons: round3(kwhAt(site, 'cons', i, scale)) });
  }

  const stepsToday = (lastIndex % STEPS_PER_DAY) + 1;
  return {
    ...base,
    linked: true,
    time: stepTime(lastIndex),
    site: { ...siteInfo(site), scale },
    now,
    curve,
    today: {
      date: stepTime(lastIndex).slice(0, 10),
      gen: round3(windowSum(site, 'gen', lastIndex, stepsToday, scale)),
      cons: round3(windowSum(site, 'cons', lastIndex, stepsToday, scale)),
      toStock: round3(row.day_to_stock),
      fromStock: round3(row.day_from_stock),
      fromGrid: round3(row.day_from_grid)
    },
    totals: {
      gen: round3(row.total_gen), cons: round3(row.total_cons),
      toStock: round3(row.to_stock), fromStock: round3(row.from_stock), fromGrid: round3(row.from_grid)
    }
  };
}

module.exports = { init, start, pause, step, updateSettings, link, unlink, getStatus, getFactoryMeter };
