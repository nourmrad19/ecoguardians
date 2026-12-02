/**
 * Energy Trading Operations on Hedera
 *
 * Business model:
 *  - Energy (kWh) is tracked in PostgreSQL. Reporting a surplus credits kWh only.
 *  - TEC is the means of payment, pegged 1 TEC = 1 TND. It enters the system
 *    when a factory deposits dinars (mint + transfer from the treasury) and
 *    leaves when it withdraws (transfer to the treasury + burn).
 *  - Each trade pays quantity x price in TEC from the buyer to the seller.
 *    The token's custom fee (default 1 %) is deducted by Hedera and sent to the
 *    treasury: that is the platform's revenue.
 */

const bcrypt = require('bcrypt');
const {
  TopicCreateTransaction,
  TopicMessageSubmitTransaction
} = require("@hashgraph/sdk");
const {
  initializeHederaClient,
  createFactoryAccount,
  associateTokenWithAccount,
  transferTokensBetweenAccounts,
  transferFromTreasury,
  mintTECTokens,
  burnTECTokens,
  getTokenFractionalFee,
  getMirrorBalances,
  hashscanTransactionUrl,
  hashscanAccountUrl,
  hashscanTokenUrl
} = require("./hedera-client");
const { getDatabase, dbRun, dbGet, dbAll, withTransaction } = require("./database");

const TEC_TOKEN_ID = process.env.TEC_TOKEN_ID || '';
const OPEN_MARKER = 'OPEN';

/**
 * Price limits per kWh, in TEC (= TND). The maximum is the grid reference
 * price (what a factory pays STEG): a kWh bought here is never dearer than
 * the grid. Set both from a real STEG bill in .env.
 */
function getPriceLimits() {
  const min = Number(process.env.MIN_PRICE_PER_KWH || 0.05);
  const max = Number(process.env.MAX_PRICE_PER_KWH || 0.35);
  const def = Number(process.env.DEFAULT_PRICE_PER_KWH || 0.25);
  return {
    minPerKwh: min,
    maxPerKwh: max,
    defaultPerKwh: Math.min(Math.max(def, min), max),
    gridReferencePerKwh: max,
    currency: 'TEC (1 TEC = 1 TND)'
  };
}

// TEC has 2 decimal places: 1 TEC = 100 units
const TEC_DECIMAL_MULTIPLIER = 100;
const toUnits = (tec) => Math.round(Number(tec) * TEC_DECIMAL_MULTIPLIER);
const fromUnits = (units) => units / TEC_DECIMAL_MULTIPLIER;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

/** Error caused by the request (HTTP 400/404), not by the server. */
function badRequest(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// ---------------------------------------------------------------------------
// Platform fee
// ---------------------------------------------------------------------------

let feeConfigPromise = null;

/**
 * Fee configuration. With a TEC token, it is read from the token on Hedera so
 * the database always matches what the network actually deducts. Without a
 * token (database-only mode) PLATFORM_FEE_PERCENT is simulated.
 */
async function getFeeConfig() {
  if (!feeConfigPromise) {
    feeConfigPromise = (async () => {
      if (TEC_TOKEN_ID) {
        try {
          const fee = await getTokenFractionalFee(TEC_TOKEN_ID);
          if (!fee) {
            console.warn(`⚠️ Token ${TEC_TOKEN_ID} has no custom fee: the platform earns nothing on trades. Run "npm run init" to create a token with a fee.`);
            return { numerator: 0, denominator: 1, minUnits: 0, maxUnits: 0, source: 'hedera' };
          }
          return { ...fee, source: 'hedera' };
        } catch (error) {
          feeConfigPromise = null; // retry on next call
          throw new Error(`Could not read the TEC token fee from Hedera: ${error.message}`);
        }
      }
      const percent = Number(process.env.PLATFORM_FEE_PERCENT || 1);
      return {
        numerator: Math.round(percent * 100),
        denominator: 10000,
        minUnits: Number(process.env.PLATFORM_FEE_MIN_UNITS || 1),
        maxUnits: Number(process.env.PLATFORM_FEE_MAX_UNITS || 0),
        source: 'simulated'
      };
    })();
  }
  return feeConfigPromise;
}

/** Fee in TEC units for a transfer of `units`, as Hedera computes it. */
function computeFeeUnits(units, cfg) {
  if (!cfg || !cfg.numerator) return 0;
  let fee = Math.floor((units * cfg.numerator) / cfg.denominator);
  if (cfg.minUnits && fee < cfg.minUnits) fee = cfg.minUnits;
  if (cfg.maxUnits && fee > cfg.maxUnits) fee = cfg.maxUnits;
  return Math.min(fee, units);
}

function describeFee(cfg) {
  return {
    percent: cfg.denominator ? (cfg.numerator / cfg.denominator) * 100 : 0,
    minTec: fromUnits(cfg.minUnits || 0),
    maxTec: cfg.maxUnits ? fromUnits(cfg.maxUnits) : null,
    source: cfg.source
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Remove secrets before a factory leaves the server. */
function publicFactory(factory) {
  if (!factory) return factory;
  const { passwordHash, hederaPrivateKey, ...rest } = factory;
  return { ...rest, hashscanUrl: hashscanAccountUrl(factory.hederaAccountId) };
}

function decorateTrade(trade) {
  if (!trade) return trade;
  return { ...trade, hashscanUrl: hashscanTransactionUrl(trade.hederaTransactionId) };
}

async function requireFactory(db, factoryId, label = 'Factory') {
  const factory = await dbGet(db, 'SELECT * FROM factories WHERE factoryId = $1', [factoryId]);
  if (!factory) throw badRequest(`${label} ${factoryId} not found`, 404);
  return factory;
}

/** kWh already promised in this seller's open or pending offers. */
async function reservedEnergy(db, sellerId, excludeTradeId = null) {
  const row = await dbGet(db,
    `SELECT COALESCE(SUM(amount), 0) AS reserved FROM trades
     WHERE sellerId = $1 AND status IN ('open', 'pending', 'executing') AND tradeId <> COALESCE($2, '')`,
    [sellerId, excludeTradeId]);
  return round3(row.reserved);
}

function newTradeId() {
  return `T-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

async function addHistory(db, factoryId, type, amount, unit, relatedFactoryId = null, hederaTxId = null) {
  await dbRun(db, `
    INSERT INTO transaction_history (factoryId, transactionType, amount, unit, relatedFactoryId, hederaTransactionId)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [factoryId, type, amount, unit, relatedFactoryId, hederaTxId]);
}

// ---------------------------------------------------------------------------
// Hedera Consensus Service (optional audit log, not wired yet)
// ---------------------------------------------------------------------------

async function createEnergyTradingTopic() {
  const { client } = initializeHederaClient();
  try {
    const tx = await new TopicCreateTransaction().setTopicMemo("Energy Trading Transaction Log").execute(client);
    const receipt = await tx.getReceipt(client);
    return receipt.topicId;
  } finally {
    client.close();
  }
}

async function logToHederaTopic(topicId, message) {
  const { client } = initializeHederaClient();
  try {
    const tx = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(JSON.stringify(message)).execute(client);
    const receipt = await tx.getReceipt(client);
    return receipt.status.toString();
  } finally {
    client.close();
  }
}

// ---------------------------------------------------------------------------
// Factories and wallets
// ---------------------------------------------------------------------------

/**
 * Register a factory: Hedera account + TEC association, then an optional
 * initial deposit (currencyBalance, in TND) and starting energy (initialBalance, kWh).
 */
async function registerFactory(factoryData) {
  const { factoryId, name, passwordHash, initialBalance, energyType, currencyBalance, dailyConsumption, availableEnergy } = factoryData;
  const db = getDatabase();

  const existing = await dbGet(db, 'SELECT factoryId FROM factories WHERE factoryId = $1', [factoryId]);
  if (existing) throw badRequest(`Factory ${factoryId} already exists`);
  if (factoryId.toUpperCase() === OPEN_MARKER) throw badRequest(`"${OPEN_MARKER}" is reserved`);

  let hederaAccountId = null;
  let hederaPrivateKey = null;

  if (TEC_TOKEN_ID) {
    try {
      const account = await createFactoryAccount();
      hederaAccountId = account.accountId;
      hederaPrivateKey = account.privateKey;
      await associateTokenWithAccount(hederaAccountId, hederaPrivateKey, TEC_TOKEN_ID);
    } catch (error) {
      throw new Error(`Failed to set up the Hedera account: ${error.message}`);
    }
  }

  await dbRun(db, `
    INSERT INTO factories (factoryId, name, passwordHash, hederaAccountId, hederaPrivateKey, energyType,
                           energyBalance, currencyBalance, dailyConsumption, availableEnergy)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9)
  `, [factoryId, name, passwordHash, hederaAccountId, hederaPrivateKey, energyType,
      initialBalance || 0, dailyConsumption || 0, availableEnergy || 0]);

  await addHistory(db, factoryId, 'REGISTER', initialBalance || 0, 'kWh');

  let initialDeposit = null;
  if (currencyBalance && currencyBalance > 0) {
    initialDeposit = await depositTEC(factoryId, currencyBalance);
  }

  const factory = await dbGet(db, 'SELECT * FROM factories WHERE factoryId = $1', [factoryId]);
  return {
    ...publicFactory(factory),
    initialTecTransferTxId: initialDeposit ? initialDeposit.hederaTransactionId : null
  };
}

/**
 * Deposit: the factory pays `amount` TND to the platform (off-chain, simulated)
 * and receives `amount` TEC, minted into the treasury then sent to its account.
 */
async function depositTEC(factoryId, amount) {
  amount = round2(amount);
  if (!(amount > 0)) throw badRequest('Deposit amount must be positive');
  const db = getDatabase();
  const factory = await requireFactory(db, factoryId);

  let mintTxId = null;
  let transferTxId = null;
  if (TEC_TOKEN_ID) {
    if (!factory.hederaAccountId) throw badRequest(`Factory ${factoryId} has no Hedera account`);
    const units = toUnits(amount);
    mintTxId = await mintTECTokens(TEC_TOKEN_ID, units);
    transferTxId = await transferFromTreasury(factory.hederaAccountId, TEC_TOKEN_ID, units);
  }

  await withTransaction(async (tx) => {
    await dbRun(tx, 'UPDATE factories SET currencyBalance = currencyBalance + $1, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $2',
      [amount, factoryId]);
    await addHistory(tx, factoryId, 'DEPOSIT', amount, 'TEC', null, transferTxId);
  });

  const updated = await dbGet(db, 'SELECT currencyBalance FROM factories WHERE factoryId = $1', [factoryId]);
  return {
    factoryId,
    deposited: amount,
    paidTnd: amount,
    currencyBalance: round2(updated.currencyBalance),
    hederaMintTransactionId: mintTxId,
    hederaTransactionId: transferTxId,
    hashscanUrl: hashscanTransactionUrl(transferTxId)
  };
}

/**
 * Withdraw: the factory sends `amount` TEC back to the treasury, which burns it,
 * and the platform pays out `amount` TND (off-chain, simulated).
 */
async function withdrawTEC(factoryId, amount) {
  amount = round2(amount);
  if (!(amount > 0)) throw badRequest('Withdrawal amount must be positive');
  const db = getDatabase();
  const factory = await requireFactory(db, factoryId);

  if (round2(factory.currencyBalance) < amount) {
    throw badRequest(`Insufficient TEC balance: has ${round2(factory.currencyBalance)}, wants to withdraw ${amount}`);
  }

  let transferTxId = null;
  if (TEC_TOKEN_ID) {
    if (!factory.hederaAccountId || !factory.hederaPrivateKey) throw badRequest(`Factory ${factoryId} has no Hedera account`);
    const { treasuryId } = initializeHederaClient();
    const units = toUnits(amount);
    transferTxId = await transferTokensBetweenAccounts(
      factory.hederaAccountId, factory.hederaPrivateKey, treasuryId, TEC_TOKEN_ID, units);
    try {
      await burnTECTokens(TEC_TOKEN_ID, units);
    } catch (error) {
      // The TEC is already back in the treasury; burning can be retried later.
      console.warn(`⚠️ Withdrawal ${factoryId}: TEC returned to treasury but burn failed: ${error.message}`);
    }
  }

  await withTransaction(async (tx) => {
    await dbRun(tx, 'UPDATE factories SET currencyBalance = currencyBalance - $1, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $2',
      [amount, factoryId]);
    await addHistory(tx, factoryId, 'WITHDRAW', amount, 'TEC', null, transferTxId);
  });

  const updated = await dbGet(db, 'SELECT currencyBalance FROM factories WHERE factoryId = $1', [factoryId]);
  return {
    factoryId,
    withdrawn: amount,
    paidOutTnd: amount,
    currencyBalance: round2(updated.currencyBalance),
    hederaTransactionId: transferTxId,
    hashscanUrl: hashscanTransactionUrl(transferTxId)
  };
}

/**
 * Report a generated surplus: credits kWh only. No TEC is created here,
 * otherwise TEC would no longer be backed 1:1 by dinars.
 * (Kept under the old name for API compatibility: POST /api/energy/mint.)
 */
async function mintEnergyTokens(factoryId, amount) {
  amount = round3(amount);
  if (!(amount > 0)) throw badRequest('Amount must be positive');
  const db = getDatabase();
  const factory = await requireFactory(db, factoryId);

  await withTransaction(async (tx) => {
    await dbRun(tx, 'UPDATE factories SET energyBalance = energyBalance + $1, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $2',
      [amount, factoryId]);
    await addHistory(tx, factoryId, 'SURPLUS', amount, 'kWh');
  });

  return {
    factoryId,
    previousBalance: round3(factory.energyBalance),
    newBalance: round3(factory.energyBalance + amount),
    minted: amount,
    currencyBalance: round2(factory.currencyBalance)
  };
}

/**
 * Direct energy transfer (no payment).
 */
async function transferEnergy(fromFactoryId, toFactoryId, amount) {
  amount = round3(amount);
  if (!(amount > 0)) throw badRequest('Amount must be positive');
  const db = getDatabase();
  const fromFactory = await requireFactory(db, fromFactoryId);
  await requireFactory(db, toFactoryId);

  const free = fromFactory.energyBalance - await reservedEnergy(db, fromFactoryId);
  if (free < amount) throw badRequest(`Insufficient free energy: has ${round3(free)} kWh not reserved by offers, needs ${amount}`);

  await withTransaction(async (tx) => {
    await dbRun(tx, 'UPDATE factories SET energyBalance = energyBalance - $1, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $2', [amount, fromFactoryId]);
    await dbRun(tx, 'UPDATE factories SET energyBalance = energyBalance + $1, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $2', [amount, toFactoryId]);
    await addHistory(tx, fromFactoryId, 'TRANSFER_OUT', amount, 'kWh', toFactoryId);
    await addHistory(tx, toFactoryId, 'TRANSFER_IN', amount, 'kWh', fromFactoryId);
  });

  return { fromFactoryId, toFactoryId, amount, success: true };
}

// ---------------------------------------------------------------------------
// Offers and trades
// ---------------------------------------------------------------------------

/**
 * Create an offer. Without a buyer (or buyerId "OPEN") it is open to every
 * factory; with a buyer it is a direct proposal waiting for that buyer.
 */
async function createOffer({ tradeId, sellerId, buyerId, amount, pricePerUnit }) {
  amount = round3(amount);
  pricePerUnit = Number(pricePerUnit);
  if (!sellerId) throw badRequest('sellerId is required');
  if (!(amount > 0)) throw badRequest('amount must be a positive number of kWh');
  if (!(pricePerUnit > 0)) throw badRequest('pricePerUnit must be a positive number of TEC');
  const limits = getPriceLimits();
  if (pricePerUnit > limits.maxPerKwh + 1e-9) {
    throw badRequest(`Price too high: the maximum is ${limits.maxPerKwh} TEC/kWh (the grid reference price), offer asks ${pricePerUnit}`);
  }
  if (pricePerUnit < limits.minPerKwh - 1e-9) {
    throw badRequest(`Price too low: the minimum is ${limits.minPerKwh} TEC/kWh, offer asks ${pricePerUnit}`);
  }

  const db = getDatabase();
  tradeId = tradeId || newTradeId();
  if (await dbGet(db, 'SELECT tradeId FROM trades WHERE tradeId = $1', [tradeId])) {
    throw badRequest(`Trade ${tradeId} already exists`);
  }

  const seller = await requireFactory(db, sellerId, 'Seller factory');
  const isOpen = !buyerId || String(buyerId).toUpperCase() === OPEN_MARKER;
  if (!isOpen) {
    if (buyerId === sellerId) throw badRequest('A factory cannot sell to itself');
    await requireFactory(db, buyerId, 'Buyer factory');
  }

  const free = seller.energyBalance - await reservedEnergy(db, sellerId);
  if (free < amount) {
    throw badRequest(`Seller has insufficient free energy: ${round3(free)} kWh available (not already in offers), offer needs ${amount}`);
  }

  const totalPrice = round2(amount * pricePerUnit);
  const cfg = await getFeeConfig();
  const feeUnits = computeFeeUnits(toUnits(totalPrice), cfg);
  if (toUnits(totalPrice) <= feeUnits) {
    throw badRequest(`Offer too small: the total (${totalPrice} TEC) must be more than the platform fee (${fromUnits(feeUnits)} TEC)`);
  }
  const status = isOpen ? 'open' : 'pending';

  await dbRun(db, `
    INSERT INTO trades (tradeId, sellerId, buyerId, amount, pricePerUnit, totalPrice, status)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [tradeId, sellerId, isOpen ? null : buyerId, amount, pricePerUnit, totalPrice, status]);

  return {
    tradeId,
    sellerId,
    buyerId: isOpen ? null : buyerId,
    amount,
    pricePerUnit,
    totalPrice,
    estimatedFee: fromUnits(feeUnits),
    sellerWillReceive: round2(totalPrice - fromUnits(feeUnits)),
    status
  };
}

/** Kept for API compatibility with POST /api/trade/create. */
async function createEnergyTrade(tradeData) {
  return createOffer(tradeData);
}

/**
 * Execute (accept) an offer: the buyer pays totalPrice in TEC on Hedera,
 * the platform fee goes to the treasury, and the kWh move to the buyer.
 * @param {string} tradeId
 * @param {string} [buyerIdArg] Required for an open offer.
 */
async function executeTrade(tradeId, buyerIdArg) {
  const db = getDatabase();

  // Claim the trade so two requests cannot execute it at the same time
  const claimed = await dbGet(db, `
    UPDATE trades SET status = 'executing'
    WHERE tradeId = $1 AND status IN ('open', 'pending')
    RETURNING *
  `, [tradeId]);

  if (!claimed) {
    const trade = await dbGet(db, 'SELECT * FROM trades WHERE tradeId = $1', [tradeId]);
    if (!trade) throw badRequest(`Trade ${tradeId} not found`, 404);
    if (trade.status === 'completed') throw badRequest('Trade already completed');
    if (trade.status === 'executing') throw badRequest('Trade is already being executed');
    throw badRequest(`Trade is ${trade.status} and cannot be executed`);
  }

  // An offer without a buyer is open; with a buyer it is pending
  const previousStatus = claimed.buyerId ? 'pending' : 'open';
  const release = () => dbRun(db, `UPDATE trades SET status = $1 WHERE tradeId = $2 AND status = 'executing'`, [previousStatus, tradeId]);
  let paidTxId = null;

  try {
    let buyerId = claimed.buyerId;
    if (buyerIdArg && String(buyerIdArg).toUpperCase() !== OPEN_MARKER) {
      if (buyerId && buyerId !== buyerIdArg) throw badRequest(`This offer is reserved for ${buyerId}`);
      buyerId = buyerIdArg;
    }
    if (!buyerId) throw badRequest('This is an open offer: buyerId is required to accept it');
    if (buyerId === claimed.sellerId) throw badRequest('A factory cannot buy its own offer');

    const seller = await requireFactory(db, claimed.sellerId, 'Seller factory');
    const buyer = await requireFactory(db, buyerId, 'Buyer factory');

    if (seller.energyBalance + 1e-9 < claimed.amount) {
      throw badRequest(`Seller no longer has ${claimed.amount} kWh (has ${round3(seller.energyBalance)})`);
    }
    if (round2(buyer.currencyBalance) < claimed.totalPrice) {
      throw badRequest(`Buyer has insufficient TEC: has ${round2(buyer.currencyBalance)}, needs ${claimed.totalPrice}. Deposit TEC first.`);
    }

    const cfg = await getFeeConfig();
    const totalUnits = toUnits(claimed.totalPrice);
    const feeUnits = computeFeeUnits(totalUnits, cfg);
    const fee = fromUnits(feeUnits);
    const sellerReceived = fromUnits(totalUnits - feeUnits);

    let hederaTxId = null;
    if (TEC_TOKEN_ID) {
      if (!buyer.hederaAccountId || !buyer.hederaPrivateKey) throw badRequest(`Buyer ${buyerId} has no Hedera account`);
      if (!seller.hederaAccountId) throw badRequest(`Seller ${seller.factoryId} has no Hedera account`);
      try {
        // Hedera deducts the custom fee from the seller's side and pays it to the treasury
        hederaTxId = await transferTokensBetweenAccounts(
          buyer.hederaAccountId, buyer.hederaPrivateKey, seller.hederaAccountId, TEC_TOKEN_ID, totalUnits);
      } catch (error) {
        throw new Error(`Hedera TEC transfer failed: ${error.message}`);
      }
      paidTxId = hederaTxId;
    }

    // The payment is final on Hedera: record it in one database transaction
    await withTransaction(async (tx) => {
      await dbRun(tx, 'UPDATE factories SET energyBalance = energyBalance - $1, currencyBalance = currencyBalance + $2, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $3',
        [claimed.amount, sellerReceived, seller.factoryId]);
      await dbRun(tx, 'UPDATE factories SET energyBalance = energyBalance + $1, currencyBalance = currencyBalance - $2, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $3',
        [claimed.amount, claimed.totalPrice, buyerId]);
      await dbRun(tx, `
        UPDATE trades SET status = 'completed', buyerId = $1, hederaTransactionId = $2, feeAmount = $3,
               sellerReceived = $4, executedAt = EXTRACT(EPOCH FROM NOW())
        WHERE tradeId = $5
      `, [buyerId, hederaTxId, fee, sellerReceived, tradeId]);
      await addHistory(tx, seller.factoryId, 'TRADE_SELL', claimed.amount, 'kWh', buyerId, hederaTxId);
      await addHistory(tx, buyerId, 'TRADE_BUY', claimed.amount, 'kWh', seller.factoryId, hederaTxId);
    });

    return {
      tradeId,
      status: 'completed',
      sellerId: seller.factoryId,
      buyerId,
      amount: claimed.amount,
      totalPrice: claimed.totalPrice,
      platformFee: fee,
      sellerReceived,
      hederaTransactionId: hederaTxId,
      hashscanUrl: hashscanTransactionUrl(hederaTxId)
    };
  } catch (error) {
    if (paidTxId) {
      // The TEC moved on Hedera but the database update failed: never reopen
      // the offer (it could be paid twice); flag it for manual reconciliation.
      await dbRun(db, `UPDATE trades SET status = 'needs_review', hederaTransactionId = $1 WHERE tradeId = $2`, [paidTxId, tradeId]);
      console.error(`❌ Trade ${tradeId} paid on Hedera (${paidTxId}) but not recorded: ${error.message}`);
    } else {
      await release();
    }
    throw error;
  }
}

/** Cancel an open or pending offer. Only its seller can cancel it. */
async function cancelOffer(tradeId, sellerId) {
  const db = getDatabase();
  const trade = await dbGet(db, 'SELECT * FROM trades WHERE tradeId = $1', [tradeId]);
  if (!trade) throw badRequest(`Trade ${tradeId} not found`, 404);
  if (sellerId && trade.sellerId !== sellerId) throw badRequest('Only the seller can cancel this offer', 403);

  const updated = await dbGet(db, `
    UPDATE trades SET status = 'cancelled' WHERE tradeId = $1 AND status IN ('open', 'pending') RETURNING *
  `, [tradeId]);
  if (!updated) throw badRequest(`Trade is ${trade.status} and cannot be cancelled`);
  return decorateTrade(updated);
}

/**
 * List trades. Filters: status ("open", "pending", "completed", "cancelled",
 * or "active" = open + pending) and factoryId (as seller or buyer).
 */
async function listTrades({ status, factoryId, limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (status === 'active') {
    where.push(`status IN ('open', 'pending')`);
  } else if (status) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (factoryId) {
    params.push(factoryId);
    where.push(`(sellerId = $${params.length} OR buyerId = $${params.length})`);
  }
  params.push(Math.min(Number(limit) || 100, 500));
  const sql = `SELECT * FROM trades ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY COALESCE(executedAt, timestamp) DESC LIMIT $${params.length}`;
  const rows = await dbAll(getDatabase(), sql, params);
  return rows.map(decorateTrade);
}

async function getTrade(tradeId) {
  const trade = await dbGet(getDatabase(), 'SELECT * FROM trades WHERE tradeId = $1', [tradeId]);
  if (!trade) throw badRequest(`Trade ${tradeId} not found`, 404);
  return decorateTrade(trade);
}

/**
 * Everything about one factory's wallet: balances (ledger and, when
 * `onChain` is true, the Hedera balance read from the mirror node),
 * energy reserved by offers, its offers and recent history.
 */
async function getWallet(factoryId, { onChain = false } = {}) {
  const db = getDatabase();
  const factory = await requireFactory(db, factoryId);
  const reserved = await reservedEnergy(db, factoryId);

  const [offers, history] = await Promise.all([
    listTrades({ status: 'active', factoryId }),
    dbAll(db, 'SELECT * FROM transaction_history WHERE factoryId = $1 ORDER BY timestamp DESC, id DESC LIMIT 25', [factoryId])
  ]);

  let chain = null;
  if (onChain && TEC_TOKEN_ID && factory.hederaAccountId) {
    const balances = await getMirrorBalances(factory.hederaAccountId, TEC_TOKEN_ID);
    chain = balances
      ? { hbar: balances.hbar, tec: balances.tokenUnits === null ? null : fromUnits(balances.tokenUnits), source: 'mirror node (may lag a few seconds)' }
      : { error: 'Mirror node unavailable' };
  }

  return {
    factory: publicFactory(factory),
    energy: {
      balance: round3(factory.energyBalance),
      reservedInOffers: reserved,
      freeToSell: round3(factory.energyBalance - reserved)
    },
    tec: {
      balance: round2(factory.currencyBalance),
      valueTnd: round2(factory.currencyBalance),
      onChain: chain
    },
    offersAsSeller: offers.filter((t) => t.sellerId === factoryId),
    offersForMe: offers.filter((t) => t.buyerId === factoryId),
    history: history.map((h) => ({ ...h, hashscanUrl: hashscanTransactionUrl(h.hederaTransactionId) }))
  };
}

/**
 * Platform overview: fee, revenue, volumes, TEC in circulation.
 */
async function getPlatformStats({ onChain = false } = {}) {
  const db = getDatabase();
  const cfg = await getFeeConfig();
  let treasuryId = process.env.TREASURY_ACCOUNT_ID || process.env.MY_ACCOUNT_ID || null;

  const [tradeStats, factoryStats, flows, openOffers] = await Promise.all([
    dbGet(db, `SELECT COUNT(*)::int AS trades, COALESCE(SUM(amount), 0) AS kwh, COALESCE(SUM(totalPrice), 0) AS volume,
                      COALESCE(SUM(feeAmount), 0) AS fees
               FROM trades WHERE status = 'completed'`),
    dbGet(db, `SELECT COUNT(*)::int AS factories, COALESCE(SUM(currencyBalance), 0) AS circulating,
                      COALESCE(SUM(energyBalance), 0) AS energy FROM factories`),
    dbGet(db, `SELECT COALESCE(SUM(CASE WHEN transactionType = 'DEPOSIT' THEN amount END), 0) AS deposits,
                      COALESCE(SUM(CASE WHEN transactionType = 'WITHDRAW' THEN amount END), 0) AS withdrawals
               FROM transaction_history`),
    dbGet(db, `SELECT COUNT(*)::int AS n FROM trades WHERE status IN ('open', 'pending')`)
  ]);

  let treasuryOnChain = null;
  if (onChain && TEC_TOKEN_ID && treasuryId) {
    const balances = await getMirrorBalances(treasuryId, TEC_TOKEN_ID);
    treasuryOnChain = balances
      ? { hbar: balances.hbar, tec: balances.tokenUnits === null ? null : fromUnits(balances.tokenUnits) }
      : { error: 'Mirror node unavailable' };
  }

  return {
    mode: TEC_TOKEN_ID ? 'hedera' : 'database-only',
    network: 'testnet',
    token: TEC_TOKEN_ID ? { id: TEC_TOKEN_ID, symbol: 'TEC', peg: '1 TEC = 1 TND', hashscanUrl: hashscanTokenUrl(TEC_TOKEN_ID) } : null,
    treasury: treasuryId ? { accountId: treasuryId, hashscanUrl: hashscanAccountUrl(treasuryId), onChain: treasuryOnChain } : null,
    fee: describeFee(cfg),
    pricing: getPriceLimits(),
    revenue: { feesCollectedTec: round2(tradeStats.fees), feesCollectedTnd: round2(tradeStats.fees) },
    volume: { completedTrades: tradeStats.trades, energyKwh: round3(tradeStats.kwh), valueTec: round2(tradeStats.volume) },
    tec: {
      deposited: round2(flows.deposits),
      withdrawn: round2(flows.withdrawals),
      inFactoryWallets: round2(factoryStats.circulating)
    },
    factories: factoryStats.factories,
    energyInWalletsKwh: round3(factoryStats.energy),
    activeOffers: openOffers.n
  };
}

async function getFactory(factoryId) {
  return publicFactory(await requireFactory(getDatabase(), factoryId));
}

async function getAllFactories() {
  const rows = await dbAll(getDatabase(), 'SELECT * FROM factories ORDER BY factoryId');
  return rows.map(publicFactory);
}

async function getFactoryHistory(factoryId) {
  const rows = await dbAll(getDatabase(),
    'SELECT * FROM transaction_history WHERE factoryId = $1 ORDER BY timestamp DESC, id DESC', [factoryId]);
  return rows.map((h) => ({ ...h, hashscanUrl: hashscanTransactionUrl(h.hederaTransactionId) }));
}

async function updateAvailableEnergy(factoryId, newAvailableEnergy) {
  if (newAvailableEnergy < 0) throw badRequest('Available energy cannot be negative');
  const db = getDatabase();
  await requireFactory(db, factoryId);
  await dbRun(db, 'UPDATE factories SET availableEnergy = $1, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $2',
    [newAvailableEnergy, factoryId]);
  return { factoryId, availableEnergy: newAvailableEnergy };
}

async function updateDailyConsumption(factoryId, newDailyConsumption) {
  if (newDailyConsumption < 0) throw badRequest('Daily consumption cannot be negative');
  const db = getDatabase();
  await requireFactory(db, factoryId);
  await dbRun(db, 'UPDATE factories SET dailyConsumption = $1, updatedAt = EXTRACT(EPOCH FROM NOW()) WHERE factoryId = $2',
    [newDailyConsumption, factoryId]);
  return { factoryId, dailyConsumption: newDailyConsumption };
}

async function getEnergyStatus(factoryId) {
  const factory = await requireFactory(getDatabase(), factoryId);
  const difference = factory.availableEnergy - factory.dailyConsumption;
  return {
    factoryId: factory.factoryId,
    factoryName: factory.name,
    availableEnergy: factory.availableEnergy,
    dailyConsumption: factory.dailyConsumption,
    difference,
    status: difference > 0 ? 'surplus' : difference < 0 ? 'deficit' : 'balanced'
  };
}

/**
 * Login with factory ID and password.
 */
async function loginFactory(factoryId, password) {
  const db = getDatabase();
  if (!password || typeof password !== 'string') throw badRequest('Password is required and must be a string');

  const factory = await dbGet(db, 'SELECT * FROM factories WHERE factoryId = $1', [factoryId]);
  if (!factory) throw badRequest('Invalid factory ID or password', 401);

  if (!factory.passwordHash) {
    // Legacy rows created without a password: set it from this login
    const passwordHash = await bcrypt.hash(password, 10);
    await dbRun(db, 'UPDATE factories SET passwordHash = $1 WHERE factoryId = $2', [passwordHash, factoryId]);
  } else if (!(await bcrypt.compare(password, factory.passwordHash))) {
    throw badRequest('Invalid factory ID or password', 401);
  }

  return publicFactory(factory);
}

module.exports = {
  OPEN_MARKER,
  createEnergyTradingTopic,
  logToHederaTopic,
  registerFactory,
  depositTEC,
  withdrawTEC,
  mintEnergyTokens,
  transferEnergy,
  createOffer,
  createEnergyTrade,
  executeTrade,
  cancelOffer,
  listTrades,
  getTrade,
  getWallet,
  getPlatformStats,
  getFeeConfig,
  getPriceLimits,
  getFactory,
  getAllFactories,
  getFactoryHistory,
  updateAvailableEnergy,
  updateDailyConsumption,
  getEnergyStatus,
  loginFactory
};
