/**
 * TEC Token Initialization
 * Creates the TEC (Tunisian Energy Coin) token on Hedera.
 *
 * Business model:
 *  - 1 TEC = 1 TND. TEC is only created when a factory deposits dinars
 *    (mint) and destroyed when it withdraws (burn), so the initial supply is 0.
 *  - A fractional custom fee (PLATFORM_FEE_PERCENT, default 1 %) is charged on
 *    every TEC transfer between factories. Hedera deducts it from the amount
 *    the receiver gets and sends it to the treasury: that is the platform's
 *    revenue. The treasury itself is exempt, so deposits and withdrawals are free.
 */

const {
  TokenCreateTransaction,
  TokenType,
  TokenSupplyType,
  TokenInfoQuery,
  CustomFractionalFee,
  AccountId
} = require("@hashgraph/sdk");
const { initializeHederaClient, hashscanTokenUrl } = require("./hedera-client");

function buildPlatformFee(treasuryId) {
  const percent = Number(process.env.PLATFORM_FEE_PERCENT || 1);
  if (!(percent > 0)) return null;

  // Express the percentage as a fraction: 1 % = 100 / 10000, 1.5 % = 150 / 10000
  const numerator = Math.round(percent * 100);
  const denominator = 10000;
  const minUnits = Number(process.env.PLATFORM_FEE_MIN_UNITS || 1); // 0.01 TEC
  const maxUnits = Number(process.env.PLATFORM_FEE_MAX_UNITS || 0); // 0 = no ceiling

  const fee = new CustomFractionalFee()
    .setNumerator(numerator)
    .setDenominator(denominator)
    .setMin(minUnits)
    .setFeeCollectorAccountId(AccountId.fromString(treasuryId));
  if (maxUnits > 0) fee.setMax(maxUnits);

  return { fee, percent, minUnits, maxUnits };
}

async function createTECToken() {
  console.log("========================================");
  console.log("  TEC Token Creation");
  console.log("========================================");

  const { client, operatorKey, treasuryId } = initializeHederaClient();

  try {
    const platformFee = buildPlatformFee(treasuryId);

    let tx = new TokenCreateTransaction()
      .setTokenName("Tunisian Energy Coin")
      .setTokenSymbol("TEC")
      .setTokenType(TokenType.FungibleCommon)
      .setDecimals(2)
      .setInitialSupply(0)
      .setTreasuryAccountId(treasuryId)
      .setSupplyType(TokenSupplyType.Infinite)
      .setSupplyKey(operatorKey)
      .setAdminKey(operatorKey)
      .setFeeScheduleKey(operatorKey);

    if (platformFee) {
      tx = tx.setCustomFees([platformFee.fee]);
    }

    const signedTx = await tx.freezeWith(client).sign(operatorKey);
    const txResponse = await signedTx.execute(client);
    const receipt = await txResponse.getReceipt(client);
    const tokenId = receipt.tokenId;

    const tokenInfo = await new TokenInfoQuery().setTokenId(tokenId).execute(client);

    console.log(`✓ TEC token created: ${tokenId}`);
    console.log(`  Name / symbol:   Tunisian Energy Coin / TEC`);
    console.log(`  Decimals:        2 (1 unit = 0.01 TEC)`);
    console.log(`  Initial supply:  0 (minted on deposit, burned on withdrawal)`);
    console.log(`  Treasury:        ${tokenInfo.treasuryAccountId}`);
    if (platformFee) {
      console.log(`  Platform fee:    ${platformFee.percent} % per transfer, min ${platformFee.minUnits / 100} TEC` +
        (platformFee.maxUnits ? `, max ${platformFee.maxUnits / 100} TEC` : '') +
        `, collected by ${treasuryId}`);
    } else {
      console.log(`  Platform fee:    none`);
    }

    console.log("\n========================================");
    console.log("Add this to your .env file, then restart the API:");
    console.log(`TEC_TOKEN_ID=${tokenId}`);
    console.log("========================================");
    console.log(`\nExplorer: ${hashscanTokenUrl(tokenId.toString())}`);

    return tokenId;
  } catch (error) {
    console.error("Error creating TEC token:", error);
    throw error;
  } finally {
    client.close();
  }
}

if (require.main === module) {
  createTECToken()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}

module.exports = { createTECToken };
