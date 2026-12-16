# API test scripts

Setup: `cp .env.example .env` at the repo root and fill in `EVIDENCE_MASTER_KEY` (the API, worker, indexer and
drizzle-kit all read that one file). Then from the root: `pnpm db:migrate`, `pnpm check-types`, `pnpm test`
(unit, golden-vector and forge tests, cached by turbo). With the local stack up, `pnpm --filter api e2e` runs every script below.

| Script | Needs | What it checks |
|---|---|---|
| `smoke-auth.ts` | API | SIWE login, replay, CSRF, logout |
| `smoke-offers.ts` | API | terms hashing, offer signature checks |
| `e2e-agreements.ts` | full local stack | list/detail, `assertParty`, evidence visibility |
| `e2e-evidence.ts` | full local stack | upload, encryption at rest, type checks, quota, download, audit, tamper detection |
| `e2e-feed.ts` | full local stack + worker | offers become funded, evidence becomes committed, confirmations, identical offers |
| `e2e-cases.ts` | **fresh** local stack + worker | dispute/appeal open cases, rulings close them, timeout makes them obsolete, foreign rulings alert. Warps chain time 14 days: run it alone, last. |
| `apps/worker/scripts/e2e-ops.ts` | full local stack + worker, fresh chain; run from `apps/worker` with the API's `BLOB_DIR` and `EVIDENCE_MASTER_KEY` | `GET /agreements/:id/case` through every stage, both-parties-ready closes the window; forced failure pages through a webhook (retried after a webhook failure, not repeated), `ops retry` + audit, stale/slow/relayer-low alerts and resolution; worker `/metrics` and `/health` |
| `apps/worker/scripts/e2e-appeal.ts` | full local stack + worker, fresh chain; run from `apps/worker` with the API's `BLOB_DIR` and `EVIDENCE_MASTER_KEY` | appeal: bond posted, statements API rules, 5-judge panel sees the prior opinion and both statements, round 2 settles at once; bond refunded (split changed) or to treasury (upheld); undecided appeal times out to the round-1 split with the bond refunded |
| `apps/worker/scripts/e2e-relayer.ts` | full local stack + worker, fresh chain; run from `apps/worker` with the API's `BLOB_DIR` and `EVIDENCE_MASTER_KEY` | relayer: confirmations, crash before broadcast (same tx rebroadcast), expired verdict re-signed, dropped tx requeued, one relayer per account; keeper: all four settlements queued once and settled; worker process signs, relays, confirms |
| `apps/worker/scripts/e2e-verdicts.ts` | full local stack + worker, fresh chain; run from `apps/worker` with the API's `BLOB_DIR` and `EVIDENCE_MASTER_KEY` | verdict signer: unauthorised key signs nothing; local and KMS (high-s) signatures accepted on chain; tampered opinion refused; already-ruled chain skipped; worker process signs |
| `apps/judge/scripts/e2e-judge.ts` | full local stack + worker, fresh chain; run from `apps/judge` with the API's `BLOB_DIR` and `EVIDENCE_MASTER_KEY` | judge service with fake judges: panel disagreement, no quorum with backoff, lease takeover, opinion stored and verified, clean shutdown |
| `apps/judge/scripts/e2e-case.ts` | full local stack + worker; run from `apps/judge` with the API's `BLOB_DIR` and `EVIDENCE_MASTER_KEY` | case builder: only committed, on-time, intact evidence; zip contents; manifest hash stable; appeal gets the round-1 opinion |
| `e2e-opinions.ts` | full local stack | real ruling via VerdictExecutor; opinion served only if it hashes to the on-chain reasoningHash |

OpenAPI: after changing any route run `npx tsx scripts/export-openapi.ts` and commit `apps/api/openapi.json`
(no DB or chain needed). Live docs at `http://localhost:4000/docs` in development.

Unit tests: `cd packages/shared && npx tsx --test src/*.test.ts`, `cd packages/contracts && forge test && npx tsx --test ts/*.test.ts`.

## Full local stack (Anvil + contracts + Ponder + API)

Anvil runs with Base Sepolia's chain id so no config changes are needed. Run each block in its own terminal.

```bash
# 1. chain
anvil --chain-id 84532
```

```bash
# 2. contracts (anvil account 0 deploys; its key is public and only valid locally)
cd packages/contracts
PK=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
USDC=$(forge create test/mocks/MockUSDC.sol:MockUSDC --rpc-url http://localhost:8545 --private-key $PK --broadcast | awk '/Deployed to/{print $3}')
USDC=$USDC OWNER=$(cast wallet address $PK) TREASURY=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 VERDICT_SIGNER=$(cast wallet address $PK) \
  forge script script/Deploy.s.sol --rpc-url http://localhost:8545 --private-key $PK --broadcast
rm broadcast/Deploy.s.sol/84532/run-*.json   # local deploy: do not commit, it looks like a Base Sepolia deploy
echo "USDC=$USDC"
```
On a fresh Anvil the addresses are always: executor `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512`,
court `0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0`, vault `0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9`, USDC `0x5FbDB2315678afecb367f032d93F642f64180aa3`.

```bash
# 3. indexer
cd apps/indexer
export $(grep ^DATABASE_URL ../../.env | xargs)
RPC_URL=http://localhost:8545 START_BLOCK=0 \
ESCROW_VAULT_ADDRESS=0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9 \
VERDICT_EXECUTOR_ADDRESS=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512 \
APPEAL_COURT_ADDRESS=0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0 \
  npx ponder dev --schema chain
```

```bash
# 4. API (small quota so e2e-evidence can hit it)
cd apps/api
RPC_URL=http://localhost:8545 ESCROW_VAULT_ADDRESS=0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9 EVIDENCE_MAX_PARTY_BYTES=300000 \
  npx tsx --env-file=../../.env src/server.ts
```

```bash
# 5. change feed worker (run it twice to exercise the lock if you like)
cd apps/worker
RPC_URL=http://localhost:8545 ESCROW_VAULT_ADDRESS=0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9 FEED_CONFIRMATIONS=3 \
  npx tsx --env-file=../../.env src/index.ts
```

```bash
# 6. tests
cd apps/api
export $(grep ^DATABASE_URL ../../.env | xargs)
export RPC_URL=http://localhost:8545 ESCROW_VAULT_ADDRESS=0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9 USDC_ADDRESS=0x5FbDB2315678afecb367f032d93F642f64180aa3
npx tsx scripts/e2e-agreements.ts && npx tsx scripts/e2e-evidence.ts && npx tsx scripts/e2e-feed.ts && npx tsx scripts/e2e-opinions.ts
```

If `docker exec` and the apps seem to see different data, a second Postgres (e.g. Homebrew's) is also on port 5432:
check with `lsof -nP -iTCP:5432 -sTCP:LISTEN`. `localhost` reaches that one, not the container.

For Base Sepolia see [packages/contracts/DEPLOY.md](../../../packages/contracts/DEPLOY.md).

Afterwards, drop the local chain data (and the feed position that points into it) before indexing a real network:
`docker exec drizzle-postgres psql -U postgres -c 'DROP SCHEMA chain CASCADE' -c 'DELETE FROM app.feed_cursor'`.

Stopping: `tsx` and `ponder` start a child `node` process; stop those too, not just the wrapper.
The local deploy uses the script defaults (MAX_ESCROW 1,000 USDC, MAX_TOTAL 100,000 USDC); set `MAX_ESCROW` / `MAX_TOTAL` / `FEE_BPS` to change them.
