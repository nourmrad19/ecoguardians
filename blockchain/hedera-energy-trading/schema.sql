-- PostgreSQL schema for the energy trading database
-- The API creates and migrates these tables automatically on start (database.js);
-- this file is for manual setup or inspection.

CREATE TABLE IF NOT EXISTS factories (
    factoryId TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    passwordHash TEXT NOT NULL,
    hederaAccountId TEXT,
    hederaPrivateKey TEXT,            -- plain text: use a key vault in production
    energyType TEXT NOT NULL,
    energyBalance REAL DEFAULT 0,     -- kWh
    currencyBalance REAL DEFAULT 0,   -- TEC (1 TEC = 1 TND)
    dailyConsumption REAL DEFAULT 0,
    availableEnergy REAL DEFAULT 0,
    createdAt BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
    updatedAt BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
);

-- An offer and, once accepted, the trade.
-- status: open (any buyer, buyerId NULL) | pending (reserved for buyerId)
--         | executing | completed | cancelled | needs_review
CREATE TABLE IF NOT EXISTS trades (
    tradeId TEXT PRIMARY KEY,
    sellerId TEXT NOT NULL,
    buyerId TEXT,
    amount REAL NOT NULL,             -- kWh
    pricePerUnit REAL NOT NULL,       -- TEC per kWh
    totalPrice REAL NOT NULL,         -- TEC paid by the buyer
    status TEXT DEFAULT 'pending',
    hederaTransactionId TEXT,
    feeAmount REAL DEFAULT 0,         -- TEC kept by the platform
    sellerReceived REAL,              -- TEC received by the seller
    executedAt BIGINT,
    timestamp BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
    FOREIGN KEY (sellerId) REFERENCES factories(factoryId),
    FOREIGN KEY (buyerId) REFERENCES factories(factoryId)
);

CREATE TABLE IF NOT EXISTS transaction_history (
    id SERIAL PRIMARY KEY,
    factoryId TEXT NOT NULL,
    transactionType TEXT NOT NULL,    -- REGISTER, SURPLUS, DEPOSIT, WITHDRAW, TRADE_BUY, TRADE_SELL, TRANSFER_IN, TRANSFER_OUT
    amount REAL NOT NULL,
    unit TEXT,                        -- kWh or TEC
    relatedFactoryId TEXT,
    hederaTransactionId TEXT,
    timestamp BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
    FOREIGN KEY (factoryId) REFERENCES factories(factoryId)
);

CREATE INDEX IF NOT EXISTS idx_trades_seller ON trades(sellerId);
CREATE INDEX IF NOT EXISTS idx_trades_buyer ON trades(buyerId);
CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status);
CREATE INDEX IF NOT EXISTS idx_history_factory ON transaction_history(factoryId);
