# Tribunal web app

Next.js. Talks to the API for records and files, and to the contracts through the person's own wallet. It holds no keys.

```bash
cp .env.example .env.local    # once
pnpm --filter web dev         # http://localhost:3000, needs the API on :4000
pnpm --filter web test
```

The API only accepts sign-ins from the address in its `WEB_ORIGIN` and `SIWE_DOMAIN`, so use `localhost:3000`, not `127.0.0.1`.

- `app/`: routes only. `views/`: one file per screen. `components/`: shared pieces.
- `lib/next-step.ts`: what each person can do in each state, with tests. Change the rules here, not in a screen.
- `lib/exhibits.ts`: C1/P1 numbering. Both people must get the same labels.
- `PRODUCT.md`, `DESIGN.md`: who it is for and how it looks.

`NEXT_PUBLIC_DEV_WALLETS=1` adds two pretend wallets for a local Anvil chain. Never set it on a deployed site.

Not here yet: filing an appeal.
