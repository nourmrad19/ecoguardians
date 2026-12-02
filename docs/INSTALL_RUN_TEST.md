# EcoGuardians — Install, Run and Test

This guide runs the full solution on one PC (Windows, macOS or Linux) and checks it step by step.

## 1. Prerequisites

| Tool | Version | Used for |
|---|---|---|
| Git | recent | cloning the repo |
| Node.js + npm | 20 LTS (20.17+) or newer | trading API, AI gateways. Node 18.12 crashes at start (`diagChan.tracingChannel is not a function`): the Hedera SDK needs 18.19+ |
| Docker Desktop | recent | PostgreSQL (or a local PostgreSQL 12+) |
| Python + pandas | 3.10+ | only to rebuild the meter data file (optional) |
| Hedera testnet account | free | https://portal.hedera.com — note the Account ID and the **ECDSA (hex)** private key |

## 2. Ports

| Service | Port |
|---|---|
| Trading API (REST + WebSocket) | **3001** (what the app expects) |
| PostgreSQL (Docker) | 5433 |

Watch out: without `PORT` in `.env`, the API listens on 3000. Set `PORT=3001`.

## 3. Install

```bash
git clone https://github.com/nourmrad19/ecoguardians.git
cd ecoguardians
```

### 3.1 Database

```bash
cd blockchain/hedera-energy-trading
docker compose up -d          # PostgreSQL 16 on port 5433
```

Tables are created automatically on the first API call (otherwise: `psql -h localhost -p 5433 -U postgres -d ecoguardians -f schema.sql`).

### 3.2 Trading API

```bash
cp .env.example .env          # Windows PowerShell: Copy-Item .env.example .env
```

Edit `.env`:

```env
MY_ACCOUNT_ID=0.0.xxxxxxx          # your testnet account
MY_PRIVATE_KEY=0x...               # your ECDSA key
TREASURY_ACCOUNT_ID=0.0.xxxxxxx    # same account (collects the platform fee)
TEC_TOKEN_ID=                      # filled in at the next step
PLATFORM_FEE_PERCENT=1             # fee built into the token
MAX_PRICE_PER_KWH=0.35             # price cap = grid reference price (set it from a STEG bill)
MIN_PRICE_PER_KWH=0.05
DEFAULT_PRICE_PER_KWH=0.25
FACTORY_INITIAL_HBAR=1
PORT=3001
DB_HOST=localhost
DB_PORT=5433
DB_NAME=ecoguardians
DB_USER=postgres
DB_PASSWORD=postgres
```

```bash
npm install
npm run init        # creates the TEC token with the 1 % fee and prints TEC_TOKEN_ID=0.0.xxxxx
```

Copy the printed value into `TEC_TOKEN_ID` in `.env`, then:

```bash
npm start           # dashboard + API on http://localhost:3001, WebSocket on ws://localhost:3001
```

A TEC token created before this version has no fee and can never get one: run `npm run init` again to create a new token.

**Without Hedera credentials** you can leave `TEC_TOKEN_ID` empty: the API runs in *database-only* mode. Everything works the same, but nothing goes on-chain and the fee is simulated. This is a good backup for the demo.

### 3.3 Market dashboard

Open **http://localhost:3001** in a browser. It shows:

- platform revenue (fees collected), trades, volumes and TEC in circulation;
- the **offer board**: post an offer (open to everyone or for one buyer), buy it as any factory, cancel it;
- **completed trades** with the fee and a HashScan link for each payment;
- one **wallet** per factory: energy (and how much is reserved in offers), TEC balance, Hedera account; buttons to report a surplus, deposit, withdraw, and see details (history and the on-chain balance read from Hedera).

The page refreshes every 5 seconds.

### 3.4 Factory portal

Open **http://localhost:3001/factory.html** and log in with a factory ID and password. A factory sees only its own data: energy in stock, wallet, live meter, market (offers it can buy), its offers, completed trades and history, with live notifications when it sells or receives an offer.

### 3.5 Live meters (real solar data)

The platform replays real half-hourly production and consumption measured at 10 Sydney homes with rooftop solar ([Ausgrid Solar home electricity data](https://data.gov.au/data/dataset/nsw-solar-home-electricty-data), 1 Jul 2012 to 30 Jun 2013, CC BY 3.0 AU), multiplied by a scale (default 10) to size each home like a small factory. The data file is `data/ausgrid-sites.json` (see `data/README.md`).

In the dashboard's **Live meters** panel: link each factory to a data site, then **Start**. Each step plays 30 minutes of data (default: one step every 5 s, so 1 day = 4 min; up to real time):

| Each step | Effect |
|---|---|
| Production > consumption | Surplus added to the factory's energy stock, ready to sell |
| Consumption > production | Taken from the factory's free stock (not locked in offers), then from the grid |
| End of a data day | One history line per factory: solar surplus, stock used |

Energy bought on the market goes into the buyer's stock, so it replaces grid power during its next deficits.

## 4. Test

There are no automated tests yet (`npm test` is not set up).
The steps below were run in database-only mode (PostgreSQL 16, Node 20) and gave the expected results; the Hedera steps need a testnet account. The scenario below checks the whole chain. The `curl` commands work on macOS/Linux and in Git Bash; in PowerShell, use `curl.exe`.

### 4.1 Health

```bash
curl http://localhost:3001/api/health
```

Expected: a JSON response saying the server is running.

### 4.2 Full trade scenario

The same scenario can be done by clicking in the dashboard.

```bash
# 1. Two factories, each with an initial deposit (TND -> TEC, 1:1)
curl -X POST http://localhost:3001/api/factory/register -H "Content-Type: application/json" \
  -d '{"factoryId":"factoryA","name":"Solar factory A","password":"secret123","energyType":"solar","currencyBalance":100}'
curl -X POST http://localhost:3001/api/factory/register -H "Content-Type: application/json" \
  -d '{"factoryId":"factoryB","name":"Factory B","password":"secret123","energyType":"wind","currencyBalance":200}'

# 2. Factory A reports a 50 kWh surplus (credits kWh only, no TEC)
curl -X POST http://localhost:3001/api/energy/mint -H "Content-Type: application/json" \
  -d '{"factoryId":"factoryA","amount":50}'

# 3. Factory A posts an open offer: 20 kWh at 0.25 TEC per kWh
curl -X POST http://localhost:3001/api/offers -H "Content-Type: application/json" \
  -d '{"tradeId":"T1","sellerId":"factoryA","amount":20,"pricePerUnit":0.25}'

# 4. Everyone can see it; factory B buys it (TEC payment on Hedera)
curl http://localhost:3001/api/offers
curl -X POST http://localhost:3001/api/offers/T1/accept -H "Content-Type: application/json" \
  -d '{"buyerId":"factoryB"}'

# 5. Checks
curl http://localhost:3001/api/factory/factoryA/wallet
curl http://localhost:3001/api/factory/factoryB/wallet
curl http://localhost:3001/api/platform
```

| Step | Expected result |
|---|---|
| 1 | Each factory has a `hederaAccountId` (format `0.0.x`) and 100 / 200 TEC |
| 2 | A's energy balance = 50 kWh, TEC unchanged |
| 3 | `status: "open"`, `estimatedFee: 0.05`, `sellerWillReceive: 4.95` |
| 4 | `status: "completed"`, `platformFee: 0.05`, `sellerReceived: 4.95` and a `hederaTransactionId` |
| 5 | A: 30 kWh, 104.95 TEC; B: 20 kWh, 195.00 TEC; platform revenue 0.05 TEC |
| Hedera | The `hashscanUrl` shows 5 TEC leaving B, 4.95 reaching A and 0.05 reaching the treasury |

Bookkeeping check: TEC deposited − TEC withdrawn − fees = TEC in factory wallets (all on `/api/platform`).

### 4.3 Error cases to check

| Test | Expected |
|---|---|
| Register `factoryA` a second time | "already exists" |
| Password shorter than 6 characters | HTTP 400 |
| Offer larger than the seller's free energy (kWh not already in offers) | "insufficient free energy" |
| Accept an open offer without `buyerId` | "buyerId is required" |
| Seller buys its own offer | "cannot buy its own offer" |
| Buyer with too little TEC | "insufficient TEC… Deposit TEC first" |
| Accept `T1` a second time (or twice at once) | "Trade already completed" — only one succeeds |
| Cancel an offer as another factory | HTTP 403 |
| Withdraw more TEC than the balance | "Insufficient TEC balance" |
| Offer worth no more than the fee (e.g. 0.2 kWh at 0.05 TEC) | "Offer too small" |
| Offer above `MAX_PRICE_PER_KWH` (e.g. 0.50) | "Price too high: the maximum is 0.35 TEC/kWh" |
| Offer below `MIN_PRICE_PER_KWH` (e.g. 0.01) | "Price too low: the minimum is 0.05" |
| Log in with a wrong password | HTTP 401 |
| `GET /api/factories` | contains no `passwordHash` or private key |

### 4.4 Wallet operations

```bash
curl -X POST http://localhost:3001/api/wallet/deposit  -H "Content-Type: application/json" -d '{"factoryId":"factoryB","amount":50}'
curl -X POST http://localhost:3001/api/wallet/withdraw -H "Content-Type: application/json" -d '{"factoryId":"factoryA","amount":20}'
curl "http://localhost:3001/api/factory/factoryA/wallet?onChain=true"   # compares the ledger with the Hedera balance
```

### 4.5 Factory portal and live meters

1. Dashboard → **Live meters**: link factoryA to *Big producer · home #157* and factoryB to *Heavy consumer · home #96* (scale 10), then **Start**. The server console shows `✓ Meter replay ready: 10 data sites` at start-up.
2. Open http://localhost:3001/factory.html as factoryA, and in a private window as factoryB.
3. Expected: the **Live meter** panel updates every step (production, consumption, result, 24 h curve, today's totals). Between 09:00 and 15:00 data time, A has a surplus and its stock grows; at night A uses its stock and B takes most of its deficit from the grid.
4. A posts an offer (e.g. 20 kWh at 0.25); B buys it. Expected: the buy window shows "You pay 5.00 · same energy from the grid 7.00 · you save 2.00"; A gets a live notification and +4.95 TEC; B's next deficits come "from your stock".
5. API checks: `curl http://localhost:3001/api/replay` (clock, links) and `curl http://localhost:3001/api/factory/factoryA/meter` (live reading, 24 h curve).

Pause the meters while checking balances: each step changes the energy stock.

## 5. Troubleshooting

| Problem | Fix |
|---|---|
| `ECONNREFUSED 127.0.0.1:5433` | `docker compose ps`; check `DB_PORT` in `.env` |
| `INVALID_SIGNATURE` on sign-up | the key in `.env` must be the account's **ECDSA** key (hex) |
| `INSUFFICIENT_PAYER_BALANCE` | top up the testnet account on portal.hedera.com |
| Port 3001 already in use | another program uses it: stop it, or set another `PORT` in `.env` |
| Reset the data | `node clean-database.js`; to inspect: `node view-database.js` |
| `diagChan.tracingChannel is not a function` at start | Node older than 18.19: install Node 20 LTS, delete `node_modules`, `npm install` |
| `BadKeyError` on `npm run init` | `.env` still has the placeholders (or the key went into `.env.example`): put the ECDSA hex key in `.env` |
| Live meters panel: "Replay unavailable" / `/api/replay` 404 | The server was started before the update: restart it |
