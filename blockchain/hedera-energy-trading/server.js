/**
 * Hedera Energy Trading REST API Server
 * HTTP endpoints for the TEC energy market, a WebSocket for notifications,
 * and the market dashboard (public/index.html) at http://localhost:PORT/
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const WebSocket = require('ws');
const http = require('http');
const path = require('path');
const { initDatabase } = require('./database');
const trading = require('./energy-trading');
const replay = require('./meter-replay');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// { factoryId: [ws, ...] } and pending notifications for offline factories
const connectedClients = {};
const notifications = {};

app.use(cors());
app.use(express.json());

// Only the dashboard folder is public (the source folder holds .env and keys logic)
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

let dbInitPromise = null;
async function ensureDatabase() {
  if (!dbInitPromise) {
    dbInitPromise = initDatabase().catch((error) => {
      dbInitPromise = null;
      throw error;
    });
  }
  await dbInitPromise;
  await replay.init(broadcast);
}

/** Send a message to every connected page (live meter readings). */
function broadcast(message) {
  const text = JSON.stringify(message);
  wss.clients.forEach((c) => { if (c.readyState === WebSocket.OPEN) c.send(text); });
}

/**
 * Wrap a route: make sure the database is ready and turn errors into JSON.
 * Errors raised by bad requests carry a .status (400, 401, 403, 404).
 */
const route = (handler) => async (req, res) => {
  try {
    await ensureDatabase();
    await handler(req, res);
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error(`❌ ${req.method} ${req.path}:`, error.message);
    res.status(status).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// WebSocket notifications
// ---------------------------------------------------------------------------

wss.on('connection', (ws) => {
  ws.on('message', (data) => {
    try {
      const message = JSON.parse(data);
      if (message.type === 'subscribe' && message.factoryId) {
        const factoryId = message.factoryId;
        (connectedClients[factoryId] = connectedClients[factoryId] || []).push(ws);
        (notifications[factoryId] || []).forEach((n) => ws.send(JSON.stringify(n)));
        notifications[factoryId] = [];
        ws.send(JSON.stringify({ type: 'subscribed', message: `Subscribed to notifications for factory ${factoryId}` }));
      }
    } catch (error) {
      console.error('WebSocket message error:', error.message);
    }
  });

  ws.on('close', () => {
    Object.keys(connectedClients).forEach((factoryId) => {
      connectedClients[factoryId] = connectedClients[factoryId].filter((c) => c !== ws);
      if (connectedClients[factoryId].length === 0) delete connectedClients[factoryId];
    });
  });

  ws.on('error', (error) => console.error('WebSocket error:', error.message));
});

function sendNotificationToFactory(factoryId, notification) {
  if (!factoryId) return;
  const clients = (connectedClients[factoryId] || []).filter((c) => c.readyState === WebSocket.OPEN);
  if (clients.length) {
    clients.forEach((c) => c.send(JSON.stringify(notification)));
  } else {
    (notifications[factoryId] = notifications[factoryId] || []).push(notification);
  }
}

function notifyTradeCompleted(result) {
  const base = {
    tradeId: result.tradeId,
    amount: result.amount,
    totalPrice: result.totalPrice,
    hederaTransactionId: result.hederaTransactionId,
    timestamp: new Date().toISOString(),
    status: 'completed'
  };
  sendNotificationToFactory(result.sellerId, {
    ...base,
    type: 'trade_completed',
    message: `${result.buyerId} bought ${result.amount} kWh: you received ${result.sellerReceived} TEC (platform fee ${result.platformFee} TEC)`
  });
  sendNotificationToFactory(result.buyerId, {
    ...base,
    type: 'trade_completed',
    message: `You bought ${result.amount} kWh from ${result.sellerId} for ${result.totalPrice} TEC`
  });
}

// ---------------------------------------------------------------------------
// Health and platform
// ---------------------------------------------------------------------------

app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    message: 'Hedera Energy Trading API is running',
    blockchain: 'Hedera Hashgraph',
    token: 'TEC (Tunisian Energy Coin)',
    mode: process.env.TEC_TOKEN_ID ? 'hedera' : 'database-only',
    timestamp: new Date().toISOString()
  });
});

/** GET /api/platform?onChain=true — fee, revenue, volumes, TEC in circulation */
app.get('/api/platform', route(async (req, res) => {
  const data = await trading.getPlatformStats({ onChain: req.query.onChain === 'true' });
  res.json({ success: true, data });
}));

// ---------------------------------------------------------------------------
// Factories and wallets
// ---------------------------------------------------------------------------

/**
 * POST /api/factory/register
 * Body: { factoryId, name, password, energyType, initialBalance? (kWh), currencyBalance? (initial deposit, TEC), dailyConsumption?, availableEnergy? }
 */
app.post('/api/factory/register', route(async (req, res) => {
  const { factoryId, name, password, initialBalance, energyType, currencyBalance, dailyConsumption, availableEnergy } = req.body;

  if (!factoryId || !name || !password || !energyType) {
    return res.status(400).json({ error: 'Missing required fields: factoryId, name, password, energyType' });
  }
  if (!/^[A-Za-z0-9_-]{2,40}$/.test(factoryId)) {
    return res.status(400).json({ error: 'factoryId must be 2-40 letters, digits, - or _' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters long' });
  }

  const nums = {
    initialBalance: initialBalance === undefined || initialBalance === '' ? 0 : Number(initialBalance),
    currencyBalance: currencyBalance === undefined || currencyBalance === '' ? 0 : Number(currencyBalance),
    dailyConsumption: dailyConsumption === undefined || dailyConsumption === '' ? 0 : Number(dailyConsumption)
  };
  for (const [key, value] of Object.entries(nums)) {
    if (isNaN(value) || value < 0) return res.status(400).json({ error: `${key} must be a non-negative number` });
  }
  const availableNum = availableEnergy === undefined || availableEnergy === '' ? nums.initialBalance : Number(availableEnergy);

  const result = await trading.registerFactory({
    factoryId,
    name,
    passwordHash: await bcrypt.hash(password, 10),
    initialBalance: nums.initialBalance,
    energyType,
    currencyBalance: nums.currencyBalance,
    dailyConsumption: nums.dailyConsumption,
    availableEnergy: availableNum
  });

  res.json({ success: true, message: `Factory ${factoryId} registered successfully`, data: result });
}));

/** POST /api/factory/login  Body: { factoryId, password } */
app.post('/api/factory/login', route(async (req, res) => {
  const { factoryId, password } = req.body;
  if (!factoryId || !password) {
    return res.status(400).json({ error: 'Missing required fields: factoryId, password' });
  }
  const result = await trading.loginFactory(factoryId, password);
  res.json({ success: true, message: `Factory ${factoryId} authenticated successfully`, data: result });
}));

app.get('/api/factories', route(async (req, res) => {
  const factories = await trading.getAllFactories();
  res.json({ success: true, count: factories.length, data: factories });
}));

app.get('/api/factory/:factoryId', route(async (req, res) => {
  res.json({ success: true, data: await trading.getFactory(req.params.factoryId) });
}));

/** GET /api/factory/:factoryId/wallet?onChain=true — balances, offers, history */
app.get('/api/factory/:factoryId/wallet', route(async (req, res) => {
  const data = await trading.getWallet(req.params.factoryId, { onChain: req.query.onChain === 'true' });
  res.json({ success: true, data });
}));

app.get('/api/factory/:factoryId/balance', route(async (req, res) => {
  const factory = await trading.getFactory(req.params.factoryId);
  res.json({
    success: true,
    data: { factoryId: factory.factoryId, energyBalance: factory.energyBalance, currencyBalance: factory.currencyBalance }
  });
}));

app.get('/api/factory/:factoryId/history', route(async (req, res) => {
  res.json({ success: true, data: await trading.getFactoryHistory(req.params.factoryId) });
}));

app.get('/api/factory/:factoryId/available-energy', route(async (req, res) => {
  const factory = await trading.getFactory(req.params.factoryId);
  res.json({ success: true, data: { factoryId: factory.factoryId, availableEnergy: factory.availableEnergy } });
}));

app.get('/api/factory/:factoryId/energy-status', route(async (req, res) => {
  res.json({ success: true, data: await trading.getEnergyStatus(req.params.factoryId) });
}));

app.put('/api/factory/:factoryId/available-energy', route(async (req, res) => {
  const { availableEnergy } = req.body;
  if (availableEnergy === undefined || isNaN(Number(availableEnergy)) || Number(availableEnergy) < 0) {
    return res.status(400).json({ error: 'Invalid availableEnergy value' });
  }
  const result = await trading.updateAvailableEnergy(req.params.factoryId, Number(availableEnergy));
  res.json({ success: true, message: `Available energy updated for ${req.params.factoryId}`, data: result });
}));

app.put('/api/factory/:factoryId/daily-consumption', route(async (req, res) => {
  const { dailyConsumption } = req.body;
  if (dailyConsumption === undefined || isNaN(Number(dailyConsumption)) || Number(dailyConsumption) < 0) {
    return res.status(400).json({ error: 'Invalid dailyConsumption value' });
  }
  const result = await trading.updateDailyConsumption(req.params.factoryId, Number(dailyConsumption));
  res.json({ success: true, message: `Daily consumption updated for ${req.params.factoryId}`, data: result });
}));

/** POST /api/wallet/deposit  Body: { factoryId, amount } — pay TND, receive TEC (1:1) */
app.post('/api/wallet/deposit', route(async (req, res) => {
  const { factoryId, amount } = req.body;
  if (!factoryId || !(Number(amount) > 0)) return res.status(400).json({ error: 'factoryId and a positive amount are required' });
  const result = await trading.depositTEC(factoryId, Number(amount));
  res.json({ success: true, message: `${factoryId} deposited ${result.deposited} TND and received ${result.deposited} TEC`, data: result });
}));

/** POST /api/wallet/withdraw  Body: { factoryId, amount } — return TEC, receive TND (1:1) */
app.post('/api/wallet/withdraw', route(async (req, res) => {
  const { factoryId, amount } = req.body;
  if (!factoryId || !(Number(amount) > 0)) return res.status(400).json({ error: 'factoryId and a positive amount are required' });
  const result = await trading.withdrawTEC(factoryId, Number(amount));
  res.json({ success: true, message: `${factoryId} withdrew ${result.withdrawn} TEC as ${result.withdrawn} TND`, data: result });
}));

// ---------------------------------------------------------------------------
// Energy
// ---------------------------------------------------------------------------

/** POST /api/energy/mint  Body: { factoryId, amount } — report a generated surplus (kWh only) */
app.post('/api/energy/mint', route(async (req, res) => {
  const { factoryId, amount } = req.body;
  if (!factoryId || !(Number(amount) > 0)) return res.status(400).json({ error: 'Invalid factoryId or amount' });
  const result = await trading.mintEnergyTokens(factoryId, Number(amount));
  res.json({ success: true, message: `Credited ${result.minted} kWh of surplus to ${factoryId}`, data: result });
}));

/** POST /api/energy/transfer  Body: { fromFactoryId, toFactoryId, amount } */
app.post('/api/energy/transfer', route(async (req, res) => {
  const { fromFactoryId, toFactoryId, amount } = req.body;
  if (!fromFactoryId || !toFactoryId || !(Number(amount) > 0)) return res.status(400).json({ error: 'Invalid input parameters' });
  const result = await trading.transferEnergy(fromFactoryId, toFactoryId, Number(amount));
  res.json({ success: true, message: `Transferred ${amount} kWh from ${fromFactoryId} to ${toFactoryId}`, data: result });
}));

// ---------------------------------------------------------------------------
// Offers and trades
// ---------------------------------------------------------------------------

/** GET /api/offers?factoryId= — offers that can still be accepted */
app.get('/api/offers', route(async (req, res) => {
  const data = await trading.listTrades({ status: 'active', factoryId: req.query.factoryId });
  res.json({ success: true, count: data.length, data });
}));

/** GET /api/trades?status=&factoryId=&limit= */
app.get('/api/trades', route(async (req, res) => {
  const data = await trading.listTrades({ status: req.query.status, factoryId: req.query.factoryId, limit: req.query.limit });
  res.json({ success: true, count: data.length, data });
}));

/** POST /api/offers  Body: { sellerId, amount, pricePerUnit, buyerId? } — no buyerId = open to everyone */
app.post('/api/offers', route(async (req, res) => {
  const { tradeId, sellerId, buyerId, amount, pricePerUnit } = req.body;
  const result = await trading.createOffer({ tradeId, sellerId, buyerId, amount: Number(amount), pricePerUnit: Number(pricePerUnit) });
  if (result.buyerId) {
    sendNotificationToFactory(result.buyerId, {
      type: 'new_trade_offer',
      tradeId: result.tradeId,
      sellerId: result.sellerId,
      amount: result.amount,
      pricePerUnit: result.pricePerUnit,
      totalPrice: result.totalPrice,
      message: `New energy offer from ${result.sellerId}: ${result.amount} kWh at ${result.pricePerUnit} TEC/kWh (total ${result.totalPrice} TEC)`,
      timestamp: new Date().toISOString(),
      status: 'pending'
    });
  }
  res.json({ success: true, message: `Offer ${result.tradeId} created`, data: result });
}));

/** POST /api/offers/:tradeId/accept  Body: { buyerId } */
app.post('/api/offers/:tradeId/accept', route(async (req, res) => {
  const result = await trading.executeTrade(req.params.tradeId, req.body.buyerId);
  notifyTradeCompleted(result);
  res.json({ success: true, message: `Trade ${result.tradeId} completed`, data: result });
}));

/** POST /api/offers/:tradeId/cancel  Body: { sellerId } */
app.post('/api/offers/:tradeId/cancel', route(async (req, res) => {
  const result = await trading.cancelOffer(req.params.tradeId, req.body.sellerId);
  res.json({ success: true, message: `Offer ${result.tradeId} cancelled`, data: result });
}));

/**
 * POST /api/trade/create (compatibility with the Flutter app)
 * Body: { tradeId, sellerId, buyerId, amount, pricePerUnit } — buyerId "OPEN" = open offer
 */
app.post('/api/trade/create', route(async (req, res) => {
  const { tradeId, sellerId, buyerId, amount, pricePerUnit } = req.body;
  if (!sellerId || !amount || !pricePerUnit) return res.status(400).json({ error: 'Missing required fields' });

  const result = await trading.createEnergyTrade({ tradeId, sellerId, buyerId, amount: Number(amount), pricePerUnit: Number(pricePerUnit) });
  if (result.buyerId) {
    sendNotificationToFactory(result.buyerId, {
      type: 'new_trade_offer',
      tradeId: result.tradeId,
      sellerId: result.sellerId,
      amount: result.amount,
      pricePerUnit: result.pricePerUnit,
      totalPrice: result.totalPrice,
      message: `New energy offer from Factory ${result.sellerId}: ${result.amount} kWh at ${result.pricePerUnit} TEC/kWh (Total: ${result.totalPrice} TEC)`,
      timestamp: new Date().toISOString(),
      status: 'pending'
    });
  }
  res.json({ success: true, message: `Trade ${result.tradeId} created successfully (payment in TEC)`, data: result, notificationSent: !!result.buyerId });
}));

/** POST /api/trade/execute  Body: { tradeId, buyerId? } — buyerId required for open offers */
app.post('/api/trade/execute', route(async (req, res) => {
  const { tradeId, buyerId } = req.body;
  if (!tradeId) return res.status(400).json({ error: 'Trade ID is required' });
  const result = await trading.executeTrade(tradeId, buyerId);
  notifyTradeCompleted(result);
  res.json({ success: true, message: `Trade ${tradeId} executed successfully with TEC payment`, data: result });
}));

app.get('/api/trade/:tradeId', route(async (req, res) => {
  res.json({ success: true, data: await trading.getTrade(req.params.tradeId) });
}));

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

app.get('/api/notifications/:factoryId', (req, res) => {
  const notifs = notifications[req.params.factoryId] || [];
  res.json({ success: true, factoryId: req.params.factoryId, count: notifs.length, notifications: notifs });
});

app.delete('/api/notifications/:factoryId', (req, res) => {
  const count = (notifications[req.params.factoryId] || []).length;
  notifications[req.params.factoryId] = [];
  res.json({ success: true, message: `Cleared ${count} notifications for factory ${req.params.factoryId}` });
});

// ---------------------------------------------------------------------------
// Live meters: replay of real solar production and consumption data
// ---------------------------------------------------------------------------

/** GET /api/replay — replay clock, speed, data sites and linked factories */
app.get('/api/replay', route(async (req, res) => {
  res.json({ success: true, data: await replay.getStatus() });
}));

app.post('/api/replay/start', route(async (req, res) => {
  await replay.start();
  res.json({ success: true, message: 'Live meters started', data: await replay.getStatus() });
}));

app.post('/api/replay/pause', route(async (req, res) => {
  await replay.pause();
  res.json({ success: true, message: 'Live meters paused', data: await replay.getStatus() });
}));

/** POST /api/replay/step — play one 30-minute step now */
app.post('/api/replay/step', route(async (req, res) => {
  await replay.step();
  res.json({ success: true, message: 'Played 30 minutes of data', data: await replay.getStatus() });
}));

/** PUT /api/replay/settings  Body: { secondsPerStep?, dateTime? ("2013-01-14T12:30") } */
app.put('/api/replay/settings', route(async (req, res) => {
  const data = await replay.updateSettings(req.body || {});
  res.json({ success: true, message: 'Replay settings saved', data });
}));

/** POST /api/replay/link  Body: { factoryId, siteId, scale? } */
app.post('/api/replay/link', route(async (req, res) => {
  const data = await replay.link(req.body || {});
  res.json({ success: true, message: `Meter of ${data.factoryId} linked to data site ${data.siteId}`, data });
}));

/** POST /api/replay/unlink  Body: { factoryId } */
app.post('/api/replay/unlink', route(async (req, res) => {
  const data = await replay.unlink((req.body || {}).factoryId);
  res.json({ success: true, message: `Meter of ${data.factoryId} removed`, data });
}));

/** GET /api/factory/:factoryId/meter — live reading, last 24 h, today's totals */
app.get('/api/factory/:factoryId/meter', route(async (req, res) => {
  res.json({ success: true, data: await replay.getFactoryMeter(req.params.factoryId) });
}));

app.use('/api', (req, res) => res.status(404).json({ error: `No route ${req.method} ${req.originalUrl}` }));

app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Internal server error' });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const httpServer = server.listen(PORT, async () => {
  console.log('========================================');
  console.log('   EcoGuardians — Hedera Energy Market');
  console.log('========================================');
  console.log(`Dashboard:  http://localhost:${PORT}/`);
  console.log(`API:        http://localhost:${PORT}/api`);
  console.log(`WebSocket:  ws://localhost:${PORT}`);
  console.log(`Mode:       ${process.env.TEC_TOKEN_ID ? `Hedera testnet, TEC token ${process.env.TEC_TOKEN_ID}` : 'database only (no TEC_TOKEN_ID set)'}`);
  console.log('========================================');

  try {
    await ensureDatabase();
    const fee = await trading.getFeeConfig();
    console.log(`Platform fee: ${fee.denominator ? (fee.numerator / fee.denominator) * 100 : 0} % per trade (${fee.source})`);
  } catch (error) {
    console.error('Startup check failed:', error.message);
  }
});

httpServer.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} already in use. Start the app with a different PORT or stop the process using this port.`);
    process.exit(1);
  }
  console.error('Server error:', err);
  process.exit(1);
});
