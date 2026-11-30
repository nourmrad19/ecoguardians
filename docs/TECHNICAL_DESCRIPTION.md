# EcoGuardians — Technical Description

Blockchain & Energy project, follow-up to the iDER project
Team: Amina, Zoubair, Nour, Rim, Chaima

---

## 1. Problem

With iDER, installed capacity grows, and so does decentralised generation (DER). Factories in an industrial zone become *prosumers*: they sometimes produce more than they consume. EcoGuardians lets them **sell that surplus to a neighbouring factory**, with automatic payment and a public record of every trade, with no supplier in the middle.

The blockchain does not carry the energy: electrons still flow through the existing physical grid. The platform records **who sells, who buys, how much and at what price**, and settles the payment.

## 2. Overview

| Component | Role | Folder |
|---|---|---|
| Trading platform | REST + WebSocket API, market logic, payments on Hedera | `blockchain/hedera-energy-trading/` |
| Mobile / web app | Factory interface: login, balances, offers, purchases, history | `flutter_application_1/` |
| AI models | NILM disaggregation, demand forecasting, predictive maintenance, worker safety | `AI-models/` |
| IoT interfaces | Wind turbine orientation (Arduino + servo) from live wind data (OpenWeather) | `other-interfaces/Arduino-code+interfaces/` |
| First implementation | Early Hedera prototype (ECoin token), kept for reference | `blockchain/files/` |

## 3. Architecture

Diagram: `docs/architecture.png` (and `docs/architecture.html`).

```
 ┌───────────────────────────────────────────────┐
 │  Flutter app (layer 5 · Application)          │
 └──────────────┬───────────────────┬────────────┘
       REST + WebSocket (:3001)     │ REST (:3002 / :3003)
 ┌──────────────▼──────────────┐ ┌──▼─────────────────────────┐
 │ Node.js / Express API       │ │ Express → Flask gateways   │
 │ (layer 4 · market rules)    │ │ NILM · predictive maint.   │
 └───────┬──────────────┬──────┘ └────────────────────────────┘
         │              │ @hashgraph/sdk
 ┌───────▼──────┐ ┌─────▼──────────────────────────────┐
 │ PostgreSQL   │ │ Hedera Hashgraph testnet (layer 3) │
 │ factories,   │ │ TEC token (HTS), 1 account/factory │
 │ trades, hist.│ └────────────────────────────────────┘
 └──────────────┘
 Layers 1–2 (physical / data): solar, wind, sensors;
 in the demo, readings are entered through the API (simulated).
```

### Mapping to the 5-layer architecture (Part 2)

| Layer | In EcoGuardians |
|---|---|
| 1. Physical | Solar / wind factories, Arduino + servo, sensors. For the demo: real measured solar production and consumption (Ausgrid dataset) replayed as live meters |
| 2. Data / oracle | `meter-replay.js` (live meters, one reading per 30 min of data), `POST /api/energy/mint`: the API acts as a trusted oracle |
| 3. Blockchain | Hedera Hashgraph (testnet), Hedera Token Service |
| 4. Market rules | `energy-trading.js`: offer creation, balance checks, execution, history |
| 5. Application | Flutter app (Android, iOS, web, desktop) |

## 4. Technologies

| Area | Technology | Version / detail |
|---|---|---|
| Blockchain | Hedera Hashgraph testnet, Hedera Token Service (HTS) | `@hashgraph/sdk` ^2.54.2 |
| Backend | Node.js, Express, `ws` (WebSocket), `bcrypt` | express ^4.21, ws ^8.16, bcrypt ^5.1 |
| Database | PostgreSQL 16 (Docker) | `pg` ^8.13 |
| App | Flutter / Dart, `provider`, `fl_chart`, `http`, WebSocket | see `pubspec.yaml` |
| AI | Python, PyTorch, TensorFlow/Keras, scikit-learn, Ultralytics YOLO, Flask | see each model's `requirements.txt` |
| IoT | Arduino (MG995 servo), Python, OpenWeather API | `other-interfaces/` |
| Meter data | Ausgrid *Solar home electricity data*: half-hourly solar production and consumption, 10 homes, Jul 2012 – Jun 2013, CC BY 3.0 AU | `blockchain/hedera-energy-trading/data/` |

### Why Hedera

Part 2 shows that energy platforms pick **frugal, fast** chains, often governed by a consortium. Hedera fits:

- asynchronous Byzantine fault tolerant (aBFT) hashgraph consensus, no mining: low energy use;
- finality in a few seconds and very low fees (around a thousandth of a dollar per token transfer, per Hedera's fee schedule);
- public network governed by a council of organisations, close to the consortium model;
- native tokens (HTS) without writing a smart contract, and a free testnet.

Note: the Part 2 report suggested Solidity + Hardhat for the demo. The team chose Hedera instead; an earlier Hyperledger Fabric prototype was also replaced by Hedera (see `blockchain/README.md`).

## 5. How it works

### 5.1 Business model and the TEC token

| Rule | How it is implemented |
|---|---|
| **1 TEC = 1 TND** | TEC is minted only when a factory deposits dinars and burned when it withdraws, so every TEC in circulation is backed by a dinar. The dinar payment itself is simulated in this demonstrator. |
| **Energy is not money** | Reporting a surplus credits kWh only; no TEC is created. |
| **Trade value** | quantity (kWh) × price per kWh (TEC), set by the seller. |
| **Price limits** | Every offer must be priced between `MIN_PRICE_PER_KWH` (default 0.05) and `MAX_PRICE_PER_KWH` (default 0.35 TEC/kWh). The maximum is the grid reference price (what a factory pays STEG), so a kWh bought on the platform is never dearer than the grid; the buy window shows the saving. Set the cap from a real STEG medium-voltage bill. |
| **Platform revenue: 1 % per trade** | A *custom fractional fee* on the TEC token (Hedera Token Service). On every transfer between factories, Hedera deducts 1 % (minimum 0.01 TEC) from what the seller receives and sends it to the treasury. The rule lives on the blockchain, so nobody can skip it. |
| **HBAR** | Hedera's own coin, used only by the platform to pay network fees (≈ $0.001 per transfer). Factories never handle it. |

`init-token.js` creates **TEC (Tunisian Energy Coin)**: fungible, 2 decimals, initial supply 0, infinite supply, supply / admin / fee-schedule keys held by the operator, and the fee above (`PLATFORM_FEE_PERCENT`). The treasury (the utility, in Part 3's terms) collects the fees and is exempt from them, so deposits and withdrawals are free.

Example: 20 kWh × 0.25 TEC = 5 TEC paid by the buyer → 4.95 TEC to the seller, 0.05 TEC to the platform. The same 20 kWh from the grid at 0.35 would cost 7 TEC: the buyer saves 2 TEC.

### 5.2 Trade lifecycle

1. **Sign-up** (`POST /api/factory/register`): the API creates a Hedera account for the factory (ED25519 key, 1 HBAR), associates it with TEC and saves the factory (password hashed with bcrypt). An optional initial deposit is processed as in step 2.
2. **Deposit** (`POST /api/wallet/deposit`): the treasury mints the TEC and transfers it to the factory's account. **Withdraw** (`POST /api/wallet/withdraw`) does the reverse: transfer back to the treasury, then burn.
3. **Surplus** (`POST /api/energy/mint`): the generated kWh are credited to the factory.
4. **Offer** (`POST /api/offers`): the seller sets quantity and price. Without a buyer the offer is **open** to every factory; with a buyer it is **pending** for that buyer only. The API checks the seller's *free* energy (balance minus kWh already in other offers).
5. **Purchase** (`POST /api/offers/:id/accept`): the trade is first claimed atomically (status `executing`), so it cannot be bought twice. The API checks the buyer's TEC, then signs a TEC transfer buyer → seller with the buyer's key; Hedera deducts the fee for the treasury. **If the Hedera transfer fails, nothing changes in the database and the offer reopens.** On success, all balance updates are written in one database transaction.
6. **Proof**: each trade stores its Hedera transaction ID and HashScan link; the wallet view can compare the ledger with the on-chain balance (Hedera mirror node).

Clients connected over WebSocket get a notification when they receive an offer and when a trade completes.

### 5.3 Market dashboard

`public/index.html`, served by the API at `http://localhost:3001`: platform revenue and volumes, the offer board (post, buy as any factory, cancel), completed trades with fee and HashScan link, and one wallet per factory (energy, energy in offers, TEC, Hedera account; surplus, deposit, withdraw, details with history and on-chain check).

### 5.3.1 Factory portal

`public/factory.html` at `http://localhost:3001/factory.html`: a factory logs in and sees only its own data: energy in stock, wallet, live meter, offers it can buy, its own offers, completed trades and history, with WebSocket notifications.

### 5.3.2 Live meters

`meter-replay.js` replays real half-hourly data from 10 homes with rooftop solar (Ausgrid dataset, see `data/README.md`), multiplied by a scale (default 10) to size each home like a small factory. The admin links each factory to a data site in the dashboard, then starts, pauses, sets the speed (1 day of data in 48 s up to real time) or jumps to a date. Each step (30 minutes of data):

- production > consumption: the surplus is added to the factory's energy stock, ready to sell;
- consumption > production: the deficit is taken from the factory's free stock (energy produced earlier or bought, not locked in offers), then from the grid;
- end of a data day: one history line per factory (solar surplus, stock used).

So energy bought on the market replaces grid power. Readings are pushed to every open page over the WebSocket.

### 5.4 Data model (`schema.sql`)

- `factories`: ID, name, password hash, Hedera account and key, energy type, energy balance (kWh), TEC balance, daily consumption, available energy.
- `trades`: seller, buyer (empty while open), quantity, unit price, total price, status (`open`, `pending`, `executing`, `completed`, `cancelled`, `needs_review`), platform fee, amount received by the seller, Hedera transaction ID.
- `transaction_history`: operation (REGISTER, SURPLUS, DEPOSIT, WITHDRAW, TRADE_BUY, TRADE_SELL, TRANSFER_IN/OUT), amount, unit (kWh or TEC), related factory, Hedera ID.

- `meters` (created by `meter-replay.js`): factory ↔ data site link, scale, totals (produced, consumed, into stock, from stock, from grid) and the current day's counters.
- `replay_state`: replay clock (step index), running or paused, speed.

Tables and migrations are applied automatically when the API starts.

### 5.5 REST API

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/health` | Server status and mode (Hedera or database-only) |
| GET | `/api/platform` | Fee, revenue, volumes, TEC in circulation |
| POST | `/api/factory/register` | Register a factory |
| POST | `/api/factory/login` | Log in |
| GET | `/api/factory/:id/wallet` | Wallet: balances, energy in offers, offers, history (`?onChain=true` adds the Hedera balance) |
| POST | `/api/wallet/deposit` | Deposit TND, receive TEC |
| POST | `/api/wallet/withdraw` | Return TEC, receive TND |
| POST | `/api/energy/mint` | Report a generated surplus (kWh) |
| POST | `/api/energy/transfer` | Direct energy transfer |
| GET | `/api/offers` | Active offers (open and pending) |
| POST | `/api/offers` | Post an offer (no `buyerId` = open to all) |
| POST | `/api/offers/:id/accept` | Buy an offer (`buyerId`) |
| POST | `/api/offers/:id/cancel` | Cancel an offer (seller only) |
| GET | `/api/trades` | Trades, filterable by status and factory |
| POST | `/api/trade/create` | Create an offer (Flutter app; `buyerId: "OPEN"` = open) |
| POST | `/api/trade/execute` | Execute a trade (Flutter app) |
| GET | `/api/trade/:tradeId` | Trade details |
| GET | `/api/factories` | List factories (no secrets) |
| GET | `/api/factory/:id` | Factory details |
| GET | `/api/factory/:id/balance` | Energy and TEC balances |
| GET / PUT | `/api/factory/:id/available-energy` | Available energy |
| GET | `/api/factory/:id/energy-status` | Energy status |
| PUT | `/api/factory/:id/daily-consumption` | Daily consumption |
| GET | `/api/factory/:id/history` | History |
| GET / DELETE | `/api/notifications/:factoryId` | Notifications |
| GET | `/api/replay` | Live meters: clock, speed, data sites, linked factories with their last reading |
| POST | `/api/replay/start`, `/api/replay/pause`, `/api/replay/step` | Start, pause, or play one 30-minute step |
| PUT | `/api/replay/settings` | `secondsPerStep` and/or `dateTime` (jump) |
| POST | `/api/replay/link`, `/api/replay/unlink` | Link a factory to a data site (`factoryId`, `siteId`, `scale`) or remove it |
| GET | `/api/factory/:id/meter` | Live reading, last 24 h curve, today's totals |

### 5.6 Flutter app

Screens: login, dashboard, "My factory", blockchain (balances, transactions), smart contracts (offers and trades), profile. Services: `api_service.dart` (REST) and `websocket_service.dart` (real-time notifications). API addresses are set with `--dart-define` (`API_BASE_URL`, `NILM_API_BASE_URL`, `MODEL2_API_BASE_URL`).

### 5.7 AI models

| Model | Method | Data | Service |
|---|---|---|---|
| Disaggregation (NILM) | TCN, Attention-TCN, BiLSTM, AMDA augmentation | SIDED (industrial sites), 288-step windows at 5 min | Flask :5001 + Express |
| Demand forecasting | GRU (60-step window) | `Hospital Building Dataset.xlsx` | Notebook, `model.h5` |
| Predictive maintenance | VAE + classifier, 6 failure classes | `predictive_maintenance.csv` | Flask :5002 + Express :3002 |
| Worker safety | YOLO (helmet, vest) | `best2.pt` weights | Flask, webcam or RTSP stream |

## 6. Security

- Passwords hashed with bcrypt; transactions signed with the factory's key.
- Public, immutable audit trail on Hedera; the fee rule is enforced by the network.
- API responses never include password hashes or private keys; only the `public/` folder is served as static files.
- A trade is claimed atomically before payment, so it cannot be paid twice.
- **Known gaps, to fix before any real use:**
  - factory private keys are stored **in plain text** in PostgreSQL (the platform is custodial); use a key vault (KMS, Vault) or let factories sign with their own wallet;
  - a testnet private key was committed in an earlier `.env.example`: it is now a placeholder, but the key must be revoked because it stays in the git history;
  - no session token after login: routes are not authenticated, so the API must stay on a trusted network.

## 7. Limits and next steps

| Current limit | Next step |
|---|---|
| Energy balances tracked off-chain (PostgreSQL); only the TEC payment is on Hedera | Energy (kWh) token on HTS, or a log on Hedera Consensus Service |
| Market logic lives in the API, not in a smart contract | Hedera Smart Contract Service (Solidity / EVM) |
| HCS functions (`createEnergyTradingTopic`, `logToHederaTopic`) exist but are never called | Log every trade to an HCS topic |
| Meter readings are replayed from a public dataset (homes, scaled ×10), not measured on site | Smart meters and a signed IoT gateway |
| Price cap is a placeholder (0.35 TEC/kWh) | Set it from STEG's official medium-voltage tariff, possibly by time of day |
| Factory portal login has no session token | Real authentication (JWT or sessions) on every route |
| Dinar deposits and withdrawals are simulated | Payment provider or bank integration |
| The Flutter app does not list other factories' offers yet | Use `GET /api/offers` and `/wallet` in the app |
| No automated tests | Jest/Supertest tests on the API, Flutter widget tests |
| AI models not connected to the market | Use demand forecasts to propose offers automatically |

## 8. References

- IRENA (2019), *Innovation landscape brief: Blockchain*.
- PwC (2017), *Blockchain – an opportunity for energy producers and consumers?*
- Digital Grid 2026 course, part 1: Transactive Energy platform.
- Hedera documentation: https://docs.hedera.com
