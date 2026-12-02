# EcoGuardians — Reproducing the Work

This guide explains how to rebuild the project from scratch, in the order the team built it, and how to regenerate the results (token, transactions, meter data). To simply run the existing solution, see `INSTALL_RUN_TEST.md`.

## Step 0 — Research (Parts 1 to 4)

Sources, in the project folder:

| Part | Sources |
|---|---|
| 1. P2P and blockchain | IRENA (2019); Digital Grid 2026, part 1 |
| 2. Platforms | IRENA (2019); Digital Grid 2026 |
| 3. Business models | PwC (2017) |
| 4. Lessons from pilots | *Blockchain by regulator*; *Blockchain in emerging markets* |

Outcome: the 5-layer architecture and the selection criteria (frugal, fast chain; consortium-style governance; utility as platform). These criteria led to choosing Hedera.

## Step 1 — Hedera account and network

1. Create an account at https://portal.hedera.com on **testnet**.
2. Note the Account ID (`0.0.x`) and the ECDSA private key. Testnet gives free HBAR.
3. This account is both the operator (pays fees) and the treasury (holds TEC, plays the utility's role).

## Step 2 — TEC token

```bash
cd blockchain/hedera-energy-trading
npm install
npm run init
```

`init-token.js` runs a `TokenCreateTransaction`: name "Tunisian Energy Coin", symbol TEC, fungible, 2 decimals, initial supply 0 (TEC is minted when a factory deposits dinars and burned when it withdraws), infinite supply, and a 1 % fractional custom fee collected by the treasury on every transfer between factories. The script prints the `TEC_TOKEN_ID` and the token's HashScan link. Each run creates a **new** token: your ID will differ from the team's, which is expected.

## Step 3 — Database and market logic

1. `docker compose up -d` starts PostgreSQL 16 (port 5433).
2. `schema.sql` defines `factories`, `trades`, `transaction_history`.
3. `hedera-client.js`: testnet client, account creation, token association, TEC transfer, mint and burn, fee and mirror-node reads.
4. `energy-trading.js`: sign-up, deposit and withdrawal, surplus, offers (with price limits), execution. Key rule: the Hedera transfer happens **before** the database update, so a failure never leaves inconsistent balances.
5. `server.js`: REST API, WebSocket, and the web pages in `public/`.
6. `meter-replay.js`: live meters that replay the data file built in Step 5.

Start with `npm start` once `.env` is filled in (template in `INSTALL_RUN_TEST.md`, § 3.2).

## Step 4 — Reproduce a trade and its proof

Run the scenario in `INSTALL_RUN_TEST.md`, § 4.2 (two factories, surplus, offer, execution). Reproducible result: a `hederaTransactionId` whose HashScan page shows 5 TEC leaving factory B, 4.95 TEC reaching factory A and 0.05 TEC reaching the treasury as the platform fee. That is the public proof of the trade.

## Step 5 — Meter data

The live meters replay `blockchain/hedera-energy-trading/data/ausgrid-sites.json`, built from Ausgrid's *Solar home electricity data* (CC BY 3.0 AU). Ausgrid no longer hosts the files; an archive copy is at https://pierreh.eu/downloads/Ausgrid_solar_home_data.zip.

```bash
cd blockchain/hedera-energy-trading/data
python prepare-ausgrid.py "path/to/Solar home 2012-2013.csv"
```

The script keeps 10 homes (list `SITES`), adds general consumption and controlled load, and writes 17,520 half-hours of production and consumption per home. Rebuilding with the same list gives the same file.

## What cannot be reproduced exactly

- Hedera identifiers (accounts, token, transactions) are new on every install.
- Meter readings come from a public dataset (homes in Sydney, 2012-13, scaled ×10), not from meters at the factories.
