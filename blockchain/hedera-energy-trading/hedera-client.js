/**
 * Hedera Client
 * Connection to Hedera Testnet and the token operations used by the platform.
 *
 * Roles:
 *  - Operator account (MY_ACCOUNT_ID): pays network fees in HBAR.
 *  - Treasury account (TREASURY_ACCOUNT_ID, normally the same account): holds
 *    unissued TEC, receives the platform fee on every trade, and holds the
 *    supply key used to mint (deposit) and burn (withdraw) TEC.
 */

const {
  Client,
  PrivateKey,
  Hbar,
  AccountCreateTransaction,
  TokenAssociateTransaction,
  TransferTransaction,
  TokenMintTransaction,
  TokenBurnTransaction,
  TokenInfoQuery,
  CustomFractionalFee,
  AccountId,
  TokenId
} = require("@hashgraph/sdk");
require("dotenv").config();

const MIRROR_NODE_URL = process.env.MIRROR_NODE_URL || "https://testnet.mirrornode.hedera.com";
const HASHSCAN_URL = process.env.HASHSCAN_URL || "https://hashscan.io/testnet";

/**
 * Parse the operator key from .env.
 * Keys created in the Hedera portal are ECDSA; a raw hex string is ambiguous,
 * so hex keys are read as ECDSA and DER-encoded keys are auto-detected.
 */
function parseOperatorKey(keyString) {
  const raw = keyString.trim();
  const hex = raw.startsWith("0x") ? raw.slice(2) : raw;
  if (/^[0-9a-fA-F]{64}$/.test(hex)) {
    return PrivateKey.fromStringECDSA(hex);
  }
  return PrivateKey.fromString(raw);
}

let cachedOperatorKey = null;

/**
 * Initialize and configure a Hedera client.
 * @returns {{client: Client, operatorId: string, operatorKey: PrivateKey, treasuryId: string}}
 */
function initializeHederaClient() {
  const myAccountId = process.env.MY_ACCOUNT_ID;
  const myPrivateKey = process.env.MY_PRIVATE_KEY;
  const treasuryId = process.env.TREASURY_ACCOUNT_ID || myAccountId;

  if (!myAccountId || !myPrivateKey) {
    throw new Error("Environment variables MY_ACCOUNT_ID and MY_PRIVATE_KEY must be present");
  }

  if (!cachedOperatorKey) {
    cachedOperatorKey = parseOperatorKey(myPrivateKey);
  }

  const client = Client.forTestnet();
  client.setOperator(myAccountId, cachedOperatorKey);
  client.setDefaultMaxTransactionFee(new Hbar(100));
  client.setDefaultMaxQueryPayment(new Hbar(50));

  return {
    client,
    operatorId: myAccountId,
    operatorKey: cachedOperatorKey,
    treasuryId
  };
}

/**
 * Create a new Hedera account for a factory.
 * The operator pays the network fees of the factory's transactions, so the
 * account only needs a small HBAR balance (FACTORY_INITIAL_HBAR, default 1).
 * @returns {Promise<{accountId: string, privateKey: string}>}
 */
async function createFactoryAccount(initialBalance = Number(process.env.FACTORY_INITIAL_HBAR || 1)) {
  const { client } = initializeHederaClient();

  try {
    const newAccountPrivateKey = PrivateKey.generateED25519();

    const newAccountTx = await new AccountCreateTransaction()
      .setKey(newAccountPrivateKey.publicKey)
      .setInitialBalance(new Hbar(initialBalance))
      .execute(client);

    const receipt = await newAccountTx.getReceipt(client);
    const newAccountId = receipt.accountId;

    console.log(`✓ Created Hedera account: ${newAccountId}`);

    return {
      accountId: newAccountId.toString(),
      privateKey: newAccountPrivateKey.toString()
    };
  } finally {
    client.close();
  }
}

/**
 * Associate a token with a Hedera account (signed by the account's key).
 * @returns {Promise<string>} Transaction ID
 */
async function associateTokenWithAccount(accountId, accountPrivateKey, tokenId) {
  const { client } = initializeHederaClient();

  try {
    const privateKey = PrivateKey.fromString(accountPrivateKey);

    const associateTx = await new TokenAssociateTransaction()
      .setAccountId(AccountId.fromString(accountId))
      .setTokenIds([TokenId.fromString(tokenId)])
      .freezeWith(client);

    const signedTx = await associateTx.sign(privateKey);
    const txResponse = await signedTx.execute(client);
    await txResponse.getReceipt(client);

    console.log(`✓ Token ${tokenId} associated with account ${accountId}`);
    return txResponse.transactionId.toString();
  } finally {
    client.close();
  }
}

/**
 * Transfer tokens between two factory accounts, signed by the sender's key.
 * If the token has a custom fee, Hedera deducts it automatically and sends it
 * to the fee collector (the treasury).
 * @param {number} amount Amount in the token's smallest unit
 * @returns {Promise<string>} Transaction ID
 */
async function transferTokensBetweenAccounts(fromAccountId, fromAccountPrivateKey, toAccountId, tokenId, amount) {
  const { client } = initializeHederaClient();

  try {
    const fromPrivateKey = PrivateKey.fromString(fromAccountPrivateKey);

    const transferTx = await new TransferTransaction()
      .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(fromAccountId), -amount)
      .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(toAccountId), amount)
      .freezeWith(client);

    const signedTx = await transferTx.sign(fromPrivateKey);
    const txResponse = await signedTx.execute(client);
    await txResponse.getReceipt(client);

    console.log(`✓ Transferred ${amount} units of ${tokenId} from ${fromAccountId} to ${toAccountId}`);
    return txResponse.transactionId.toString();
  } finally {
    client.close();
  }
}

/**
 * Transfer tokens from the treasury to an account.
 * The treasury is the operator, so the client signs automatically.
 * @returns {Promise<string>} Transaction ID
 */
async function transferFromTreasury(toAccountId, tokenId, amount) {
  const { client, treasuryId, operatorId, operatorKey } = initializeHederaClient();

  try {
    let tx = new TransferTransaction()
      .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(treasuryId), -amount)
      .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(toAccountId), amount)
      .freezeWith(client);

    if (treasuryId !== operatorId) {
      tx = await tx.sign(operatorKey);
    }

    const txResponse = await tx.execute(client);
    await txResponse.getReceipt(client);

    console.log(`✓ Treasury sent ${amount} units of ${tokenId} to ${toAccountId}`);
    return txResponse.transactionId.toString();
  } finally {
    client.close();
  }
}

/**
 * Mint new units into the treasury (requires the supply key = operator key).
 * @returns {Promise<string>} Transaction ID
 */
async function mintTECTokens(tokenId, amount) {
  const { client, operatorKey } = initializeHederaClient();

  try {
    if (!tokenId) throw new Error('Token ID is required for minting');
    if (amount <= 0) throw new Error('Mint amount must be positive');

    const mintTx = await new TokenMintTransaction()
      .setTokenId(TokenId.fromString(tokenId))
      .setAmount(amount)
      .freezeWith(client);

    const signedTx = await mintTx.sign(operatorKey);
    const txResponse = await signedTx.execute(client);
    const receipt = await txResponse.getReceipt(client);

    console.log(`✓ Minted ${amount} units of ${tokenId} (total supply ${receipt.totalSupply.toString()})`);
    return txResponse.transactionId.toString();
  } catch (error) {
    if (error.message.includes('TOKEN_HAS_NO_SUPPLY_KEY')) {
      throw new Error('Token does not have a supply key configured for minting');
    }
    throw new Error(`Hedera token mint failed: ${error.message}`);
  } finally {
    client.close();
  }
}

/**
 * Burn units held by the treasury (requires the supply key = operator key).
 * @returns {Promise<string>} Transaction ID
 */
async function burnTECTokens(tokenId, amount) {
  const { client, operatorKey } = initializeHederaClient();

  try {
    const burnTx = await new TokenBurnTransaction()
      .setTokenId(TokenId.fromString(tokenId))
      .setAmount(amount)
      .freezeWith(client);

    const signedTx = await burnTx.sign(operatorKey);
    const txResponse = await signedTx.execute(client);
    await txResponse.getReceipt(client);

    console.log(`✓ Burned ${amount} units of ${tokenId}`);
    return txResponse.transactionId.toString();
  } finally {
    client.close();
  }
}

function toNumber(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return value;
  if (typeof value.toNumber === 'function') return value.toNumber();
  return Number(value);
}

/**
 * Read the token's fractional custom fee from the network.
 * @returns {Promise<{numerator:number, denominator:number, minUnits:number, maxUnits:number, collector:string}|null>}
 */
async function getTokenFractionalFee(tokenId) {
  const { client } = initializeHederaClient();

  try {
    const info = await new TokenInfoQuery().setTokenId(TokenId.fromString(tokenId)).execute(client);
    const fee = (info.customFees || []).find((f) => f instanceof CustomFractionalFee);
    if (!fee) return null;

    return {
      numerator: toNumber(fee.numerator),
      denominator: toNumber(fee.denominator),
      minUnits: toNumber(fee.min),
      maxUnits: toNumber(fee.max),
      collector: fee.feeCollectorAccountId ? fee.feeCollectorAccountId.toString() : null
    };
  } finally {
    client.close();
  }
}

/**
 * Read an account's HBAR and token balances from the public mirror node.
 * The mirror node can lag the network by a few seconds.
 * @returns {Promise<{hbar:number, tokenUnits:number|null}|null>}
 */
async function getMirrorBalances(accountId, tokenId) {
  if (!accountId) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(`${MIRROR_NODE_URL}/api/v1/balances?account.id=${encodeURIComponent(accountId)}`, {
      signal: controller.signal
    });
    if (!res.ok) return null;
    const body = await res.json();
    const entry = body.balances && body.balances[0];
    if (!entry) return null;

    const token = tokenId ? (entry.tokens || []).find((t) => t.token_id === tokenId) : null;
    return {
      hbar: entry.balance / 1e8,
      tokenUnits: token ? Number(token.balance) : null
    };
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * HashScan links. Transaction IDs such as "0.0.123@1700000000.123456789"
 * are converted to the "0.0.123-1700000000-123456789" form HashScan uses.
 */
function hashscanTransactionUrl(transactionId) {
  if (!transactionId) return null;
  const [account, time] = transactionId.split('@');
  if (!time) return `${HASHSCAN_URL}/transaction/${encodeURIComponent(transactionId)}`;
  return `${HASHSCAN_URL}/transaction/${account}-${time.replace('.', '-')}`;
}

function hashscanAccountUrl(accountId) {
  return accountId ? `${HASHSCAN_URL}/account/${accountId}` : null;
}

function hashscanTokenUrl(tokenId) {
  return tokenId ? `${HASHSCAN_URL}/token/${tokenId}` : null;
}

module.exports = {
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
};
