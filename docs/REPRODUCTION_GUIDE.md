# EcoGuardians — Reproducing the Work

This guide explains how to rebuild the project from scratch, in the order the team built it, and how to regenerate the results (token, transactions, models). To simply run the existing solution, see `INSTALL_RUN_TEST.md`.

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

`init-token.js` runs a `TokenCreateTransaction`: name "Tunisian Energy Coin", symbol TEC, fungible, 2 decimals, initial supply 1,000,000 units (10,000.00 TEC), infinite supply. The script prints the `TEC_TOKEN_ID` and the token's HashScan link. Each run creates a **new** token: your ID will differ from the team's, which is expected.

## Step 3 — Database and market logic

1. `docker compose up -d` starts PostgreSQL 16 (port 5433).
2. `schema.sql` defines `factories`, `trades`, `transaction_history`.
3. `hedera-client.js`: testnet client, account creation, token association, TEC transfer and minting.
4. `energy-trading.js`: sign-up, generation, offer, execution. Key rule: the Hedera transfer happens **before** the database update, so a failure never leaves inconsistent balances.
5. `server.js`: REST API and WebSocket.

Start with `npm start` once `.env` is filled in (template in `INSTALL_RUN_TEST.md`, § 3.2).

## Step 4 — Reproduce a trade and its proof

Run the scenario in `INSTALL_RUN_TEST.md`, § 4.2 (two factories, surplus, offer, execution). Reproducible result: a `hederaTransactionId` whose HashScan page shows 10 TEC moving from factory B to factory A. That is the public proof of the trade.

## Step 5 — Flutter app

```bash
cd flutter_application_1
flutter pub get
flutter run -d chrome
```

Structure: `models/` (factory, trade, offer), `providers/` (state), `services/` (REST and WebSocket), `screens/`, `widgets/` (cards, gauge).

## Step 6 — AI models

Each model retrains on its own. Results may vary slightly with the random seed and hardware (CPU or GPU).

| Model | How to reproduce | Output |
|---|---|---|
| Predictive maintenance | `cd AI-models/Failure-detection`, then `python training.py` (data: `Dataset/predictive_maintenance.csv`); `python generate_scaler.py` for the scaler | `Models/vae_model.pth`, `classifier_model.pth`, `scaler.pkl`, `label_encoder.pkl`; curves in `Results/` |
| Demand forecasting | run `AI-models/Energy-demand-Model/training.ipynb` (data: `Hospital Building Dataset.xlsx`) | `model.h5` |
| NILM disaggregation | run `AI-models/Desagrigation-model/NILM_SIDED/workspace.ipynb`; download the SIDED data (see the folder's README); `data_augmentation.py` builds the AMDA data | `saved_models/*_best.pth` (not in the repo); MAE, MSE, R² per appliance |
| Worker safety | inference only with `best2.pt`: `python safety_detection.py` | helmet and vest detections |

The demand-forecasting and predictive-maintenance models build on earlier work (TSYP12 challenge, IEEE SUPCOM SB), credited in their READMEs.

## Step 7 — IoT (optional)

`other-interfaces/Arduino-code+interfaces/`: upload `arduino/arduino_code.ino`, set the OpenWeather key and serial port in `config/config.json`, then `python web/app.py`. `demo_mode: true` works without hardware.

## What cannot be reproduced exactly

- Hedera identifiers (accounts, token, transactions) are new on every install.
- Demo energy readings are simulated: they are entered through the API, not read from meters.
