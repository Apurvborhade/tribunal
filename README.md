# Tribunal

Escrow for freelance work. The client pays in first, a contract holds the money, and it goes out when the work is done. If the two can't agree, AI judges read both sides and decide the split.

Test version on Base Sepolia. The money isn't real.

| Folder | What it is |
|---|---|
| `apps/web` | The website |
| `apps/api` | Sign-in, offers, agreements and evidence |
| `apps/indexer` | Copies contract events into the database |
| `apps/worker` | Signs rulings, sends transactions, pays out when time is up |
| `apps/judge` | Runs the panel of judges |
| `packages/contracts` | The contracts. To deploy, see [DEPLOY.md](packages/contracts/DEPLOY.md) |
| `packages/db` | Database tables and migrations |
| `packages/{config,shared,signer,storage}` | Code the apps share |

## Run it

Needs Node 24, pnpm and Postgres. Copy `.env.example` to `.env` and fill it in, then:

```bash
pnpm install
pnpm db:migrate
pnpm --filter indexer dev     # each of these in its own terminal
pnpm --filter api start
pnpm --filter worker start
pnpm --filter judge start
pnpm --filter web dev         # http://localhost:3000
```

Check everything with `pnpm check-types`, `pnpm lint` and `pnpm test`. The end-to-end scripts are in [apps/api/scripts](apps/api/scripts/README.md).
