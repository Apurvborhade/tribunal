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

type Ctx = Parameters<Parameters<typeof ponder.on<"EscrowVault:Delivered">>[1]>[0];

/** Appends a row to the agreement timeline. */
async function logEvent(
  { event, context }: Pick<Ctx, "event" | "context">,
  agreementId: bigint,
  kind: string,
  actor: `0x${string}` | null,
  data: Record<string, unknown> | null = null,
) {
  await context.db.insert(schema.agreementEvent).values({
    id: `${event.transaction.hash}:${event.log.logIndex}`,
    agreementId,
    kind,
    actor,
    data,
    blockNumber: event.block.number,
    logIndex: event.log.logIndex,
    at: Number(event.block.timestamp),
    tx: event.transaction.hash,
  }).onConflictDoNothing();
}

ponder.on("EscrowVault:AgreementCreated", async ({ event, context }) => {
  await context.db.insert(schema.agreement).values({
    id: event.args.id,
    client: event.args.client,
    provider: event.args.provider,
    amount: event.args.amount,
    deadline: Number(event.args.deadline),
    termsHash: event.args.termsHash,
    nonce: event.args.nonce,
    state: "Funded",
    stateAt: Number(event.block.timestamp),
    createdBlock: event.block.number,
    createdTx: event.transaction.hash,
  });
  await logEvent({ event, context }, event.args.id, "Created", event.args.client, {
    amount: event.args.amount.toString(),
    deadline: Number(event.args.deadline),
    termsHash: event.args.termsHash,
    nonce: event.args.nonce.toString(),
  });
});

ponder.on("EscrowVault:NonceCancelled", async ({ event, context }) => {
  await context.db.insert(schema.nonceCancel).values({
    id: `${event.args.provider.toLowerCase()}:${event.args.nonce}`,
    provider: event.args.provider,
    nonce: event.args.nonce,
    at: Number(event.block.timestamp),
    blockNumber: event.block.number,
    tx: event.transaction.hash,
  }).onConflictDoNothing();
});

ponder.on("EscrowVault:Delivered", async ({ event, context }) => {
  // Only the provider can call markDelivered (tx.from would be a bundler for smart accounts).
  const row = await context.db.update(schema.agreement, { id: event.args.id }).set({
    state: "Delivered",
    stateAt: Number(event.block.timestamp),
  });
  await logEvent({ event, context }, event.args.id, "Delivered", row.provider);
});

ponder.on("EscrowVault:DisputeOpened", async ({ event, context }) => {
  // Only the client can call openDispute.
  const row = await context.db.update(schema.agreement, { id: event.args.id }).set({
    state: "Disputed",
    stateAt: Number(event.block.timestamp),
  });
  await logEvent({ event, context }, event.args.id, "DisputeOpened", row.client);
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
  await logEvent({ event, context }, id, "RulingRecorded", null, {
    round: Number(round),
    clientPct: Number(clientPct),
    reasoningHash,
  });
});

ponder.on("EscrowVault:AppealFiled", async ({ event, context }) => {
  await context.db.update(schema.agreement, { id: event.args.id }).set({
    state: "Appealed",
    stateAt: Number(event.block.timestamp),
  });
  // Emitted by the vault when AppealCourt forwards the appeal; the appellant is on AppealCourt:Appealed.
  await logEvent({ event, context }, event.args.id, "AppealFiled", null);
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
  await logEvent({ event, context }, event.args.id, "Settled", null, {
    reason: settleReason,
    toClient: event.args.toClient.toString(),
    toProvider: event.args.toProvider.toString(),
  });
});

ponder.on("EscrowVault:EvidenceCommitted", async ({ event, context }) => {
  const { id, party, hash } = event.args;
  await context.db.insert(schema.evidenceCommit).values({
    id: `${event.transaction.hash}:${event.log.logIndex}`,
    agreementId: id,
    party,
    hash,
    at: Number(event.block.timestamp),
    tx: event.transaction.hash,
  }).onConflictDoNothing();
  await logEvent({ event, context }, id, "EvidenceCommitted", party, { hash });
});

// The bond side of an appeal lives in AppealCourt; record who appealed and the bond.
ponder.on("AppealCourt:Appealed", async ({ event, context }) => {
  await logEvent({ event, context }, event.args.id, "Appealed", event.args.appellant, {
    bond: event.args.bond.toString(),
  });
});