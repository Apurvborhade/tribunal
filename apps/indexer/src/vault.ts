import { ponder } from "ponder:registry";
import schema from "ponder:schema";

const settleReasons = [
  "Released",
  "ReviewElapsed",
  "Undelivered",
  "Ruling",
  "AppealRuling",
  "Timeout",
] as const;

ponder.on("EscrowVault:AgreementCreated", async ({ event, context }) => {
  await context.db.insert(schema.agreement).values({
    id: event.args.id,
    client: event.args.client,
    provider: event.args.provider,
    amount: event.args.amount,
    deadline: Number(event.args.deadline),
    termsHash: event.args.termsHash,
    state: "Funded",
    stateAt: Number(event.block.timestamp),
    createdBlock: event.block.number,
    createdTx: event.transaction.hash,
  });
});

ponder.on("EscrowVault:Delivered", async ({ event, context }) => {
  await context.db.update(schema.agreement, { id: event.args.id }).set({
    state: "Delivered",
    stateAt: Number(event.block.timestamp),
  });
});

ponder.on("EscrowVault:DisputeOpened", async ({ event, context }) => {
  await context.db.update(schema.agreement, { id: event.args.id }).set({
    state: "Disputed",
    stateAt: Number(event.block.timestamp),
  });
});

ponder.on("EscrowVault:RulingRecorded", async ({ event, context }) => {
  const { id, round, clientPct, reasoningHash } = event.args;
  await context.db.insert(schema.ruling).values({
    id: `${id}:${round}`,
    agreementId: id,
    round: Number(round),
    clientPct: Number(clientPct),
    reasoningHash,
    at: Number(event.block.timestamp),
    tx: event.transaction.hash,
  });
  await context.db.update(schema.agreement, { id }).set({
    state: "Ruled",
    stateAt: Number(event.block.timestamp),
    clientPct: Number(clientPct),
  });
});

ponder.on("EscrowVault:AppealFiled", async ({ event, context }) => {
  await context.db.update(schema.agreement, { id: event.args.id }).set({
    state: "Appealed",
    stateAt: Number(event.block.timestamp),
  });
});

ponder.on("EscrowVault:Settled", async ({ event, context }) => {
  const reasonIndex = Number(event.args.reason);
  const settleReason = settleReasons[reasonIndex];
  if (settleReason === undefined) {
    throw new Error(`Unknown escrow settlement reason: ${event.args.reason}`);
  }

  await context.db.update(schema.agreement, { id: event.args.id }).set((row) => {
    const clientPct =
      reasonIndex === 0 || reasonIndex === 1
        ? 0
        : reasonIndex === 2
          ? 100
          : reasonIndex === 5
            ? (row.clientPct ?? 50)
            : row.clientPct;

    return {
      state: "Resolved",
      stateAt: Number(event.block.timestamp),
      clientPct,
      settleReason,
      toClient: event.args.toClient,
      toProvider: event.args.toProvider,
    };
  });
});