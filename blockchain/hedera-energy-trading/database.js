/**
 * Database Manager for Energy Trading
 * Manages factories, trades (offers) and history in PostgreSQL.
 *
 * SECURITY WARNING: factory private keys are stored in plain text.
 * For production use, store them in a key vault (AWS KMS, Azure Key Vault,
 * HashiCorp Vault) or encrypt them before saving.
 */

const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 5433,
  database: process.env.DB_NAME || 'ecoguardians',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres'
});

console.log(`📊 Database: ${process.env.DB_USER || 'postgres'}@${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 5433}/${process.env.DB_NAME || 'ecoguardians'}`);

pool.on('error', (err) => {
  console.error('❌ Unexpected error on idle client', err);
});

/**
 * PostgreSQL folds unquoted column names to lower case (factoryId -> factoryid).
 * The code uses camelCase, so rows are mapped back to these names.
 */
const CAMEL_COLUMNS = [
  'factoryId', 'passwordHash', 'hederaAccountId', 'hederaPrivateKey', 'energyType',
  'energyBalance', 'currencyBalance', 'dailyConsumption', 'availableEnergy',
  'createdAt', 'updatedAt', 'tradeId', 'sellerId', 'buyerId', 'pricePerUnit',
  'totalPrice', 'hederaTransactionId', 'transactionType', 'relatedFactoryId',
  'feeAmount', 'sellerReceived', 'executedAt'
];
const COLUMN_MAP = Object.fromEntries(CAMEL_COLUMNS.map((c) => [c.toLowerCase(), c]));

const NUMERIC_COLUMNS = new Set(['timestamp', 'createdAt', 'updatedAt', 'executedAt']);

function mapRow(row) {
  if (!row) return row;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    const name = COLUMN_MAP[key] || key;
    // BIGINT columns come back as strings; timestamps fit safely in a JS number
    out[name] = NUMERIC_COLUMNS.has(name) && value !== null ? Number(value) : value;
  }
  return out;
}

/**
 * Create tables and apply migrations. Safe to run on every start.
 */
async function initDatabase() {
  const client = await pool.connect().catch((err) => {
    console.error('❌ Database connection failed:', err.message);
    throw err;
  });
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS factories (
        factoryId TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        passwordHash TEXT NOT NULL,
        hederaAccountId TEXT,
        hederaPrivateKey TEXT,
        energyType TEXT NOT NULL,
        energyBalance REAL DEFAULT 0,
        currencyBalance REAL DEFAULT 0,
        dailyConsumption REAL DEFAULT 0,
        availableEnergy REAL DEFAULT 0,
        createdAt BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
        updatedAt BIGINT DEFAULT EXTRACT(EPOCH FROM NOW())
      )
    `);

    // buyerId is NULL while an offer is open to every factory
    await client.query(`
      CREATE TABLE IF NOT EXISTS trades (
        tradeId TEXT PRIMARY KEY,
        sellerId TEXT NOT NULL,
        buyerId TEXT,
        amount REAL NOT NULL,
        pricePerUnit REAL NOT NULL,
        totalPrice REAL NOT NULL,
        status TEXT DEFAULT 'pending',
        hederaTransactionId TEXT,
        feeAmount REAL DEFAULT 0,
        sellerReceived REAL,
        executedAt BIGINT,
        timestamp BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
        FOREIGN KEY (sellerId) REFERENCES factories(factoryId),
        FOREIGN KEY (buyerId) REFERENCES factories(factoryId)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS transaction_history (
        id SERIAL PRIMARY KEY,
        factoryId TEXT NOT NULL,
        transactionType TEXT NOT NULL,
        amount REAL NOT NULL,
        unit TEXT,
        relatedFactoryId TEXT,
        hederaTransactionId TEXT,
        timestamp BIGINT DEFAULT EXTRACT(EPOCH FROM NOW()),
        FOREIGN KEY (factoryId) REFERENCES factories(factoryId)
      )
    `);

    // Migrations for databases created by earlier versions
    await client.query(`ALTER TABLE trades ALTER COLUMN buyerId DROP NOT NULL`);
    await client.query(`ALTER TABLE trades ADD COLUMN IF NOT EXISTS feeAmount REAL DEFAULT 0`);
    await client.query(`ALTER TABLE trades ADD COLUMN IF NOT EXISTS sellerReceived REAL`);
    await client.query(`ALTER TABLE trades ADD COLUMN IF NOT EXISTS executedAt BIGINT`);
    await client.query(`ALTER TABLE transaction_history ADD COLUMN IF NOT EXISTS unit TEXT`);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_trades_seller ON trades(sellerId)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_trades_buyer ON trades(buyerId)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_history_factory ON transaction_history(factoryId)`);

    console.log('✓ Database initialized');
  } finally {
    client.release();
  }
}

function getDatabase() {
  return pool;
}

/** Run a query. `db` is the pool or a client inside a transaction. */
async function dbRun(db, query, params = []) {
  const result = await db.query(query, params);
  result.rows = result.rows.map(mapRow);
  return result;
}

/** First row, with camelCase column names. */
async function dbGet(db, query, params = []) {
  const result = await db.query(query, params);
  return mapRow(result.rows[0]);
}

/** All rows, with camelCase column names. */
async function dbAll(db, query, params = []) {
  const result = await db.query(query, params);
  return result.rows.map(mapRow);
}

/**
 * Run `work(client)` inside a database transaction (all or nothing).
 */
async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function closeDatabase() {
  return Promise.resolve();
}

module.exports = {
  initDatabase,
  getDatabase,
  dbRun,
  dbGet,
  dbAll,
  withTransaction,
  closeDatabase
};
