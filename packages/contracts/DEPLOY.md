# Deploying to Base Sepolia

Test network only: fake money, and (for now) fake judges. Run everything from the repo root unless a step says otherwise.

## 1. Accounts

| Role | What it does | Key lives in |
|---|---|---|
| Deployer | Sends the three deploy transactions, then has no powers | Foundry keystore (`cast wallet list`) |
| Owner | Pauses the vault, changes limits, replaces the verdict signer | your wallet |
| Treasury | Receives fees and lost appeal bonds. Fixed on the vault forever | your wallet |
| Verdict signer | Signs rulings. Whoever holds this key decides disputes | `.env` on testnet, AWS KMS on mainnet |
| Relayer | Pays gas for rulings and settlements, nothing else | `.env` |

On testnet the deployer, owner and treasury can be one wallet. Make **two new** keys for the signer and relayer
(run this twice; it prints an address and a key):

```bash
cast wallet new
```

Get test ETH from a Base Sepolia faucet: about 0.001 for the deployer (a deploy used about 0.0001) and 0.02 for the relayer
(it alerts below 0.01). Get test USDC for trying out agreements from <https://faucet.circle.com>.

## 2. Deploy settings

```bash
cp packages/contracts/.env.example packages/contracts/.env
```

Fill in `OWNER`, `TREASURY` and `VERDICT_SIGNER`. These are addresses, never keys.

## 3. Dry run, then deploy

In `packages/contracts`. Replace `base_sepolia` with your keystore account; forge asks for its password.

```bash
forge script script/Deploy.s.sol --rpc-url base_sepolia --account base_sepolia
```

The same with `--broadcast` deploys for real. Keep `--slow`: without it forge can record the wrong transaction
hash next to a contract.

```bash
forge script script/Deploy.s.sol --rpc-url base_sepolia --account base_sepolia --broadcast --slow
```

With `BASESCAN_KEY` set, add `--verify` to publish the source code on the explorer.

## 4. Check it

```bash
pnpm --filter @repo/contracts check-deploy
```

It reads the contracts back from the chain and compares them with your settings. If every check passes, it writes
`deployments/84532.json` and prints lines for the root `.env`. Commit that file and `broadcast/Deploy.s.sol/84532/run-latest.json`.
If a check fails, do not use the deployment: fix the setting and deploy again.

## 5. Database

Use a separate database. The local test database holds cases for agreements 1, 2, 3..., which would be mixed up with
the testnet agreements of the same number. Port 5433 avoids any other Postgres on this machine.

```bash
docker run -d --name tribunal-sepolia-db -p 127.0.0.1:5433:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=tribunal -v tribunal-sepolia:/var/lib/postgresql postgres
```

```bash
DATABASE_URL=postgres://postgres:postgres@localhost:5433/tribunal pnpm --filter @repo/db db:migrate
```

## 6. Root `.env`

Start from `.env.example`, paste the lines from step 4, and set:

```
NODE_ENV=development        # production refuses the fake judge and a local signer key
DATABASE_URL=postgres://postgres:postgres@localhost:5433/tribunal
RPC_URL=                    # your own endpoint (Alchemy, QuickNode...); the public one is rate limited
EVIDENCE_MASTER_KEY=        # generate: see .env.example. Losing it makes stored evidence unreadable
VERDICT_SIGNER=local
VERDICT_SIGNER_KEY=         # key of the VERDICT_SIGNER address from step 2
RELAYER_KEY=
JUDGE_PROVIDER=fake         # rulings are made up; testnet only
EVIDENCE_WINDOW_HOURS=1     # optional: shorter disputes while testing
```

The review (7 days), appeal (48 hours) and timeout (14 days) windows are fixed in the contract and run in real time.

## 7. Start the services

Each in its own terminal:

```bash
pnpm --filter indexer dev
```

```bash
pnpm --filter api start
```

```bash
pnpm --filter worker start
```

```bash
pnpm --filter judge start
```

`http://localhost:4000/ready` turns healthy once the indexer has caught up.
