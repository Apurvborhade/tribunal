// Says, for one person looking at one agreement: what is going on, whose turn it is, and what they can do.
// Pure: no React, no clock of its own. Mirrors the rules in EscrowVault.sol; the contract has the last word.
import { dayTime, duration, other, split, usdc } from './format';
import type { CaseRound, Role, State, Summary } from './types';

export type ActionId =
  | 'deliver' | 'release' | 'dispute' | 'claimAfterReview' | 'refundUndelivered'
  | 'ready' | 'timeoutSplit' | 'settleRuling' | 'readRuling';

export interface Action { id: ActionId; label: string; quiet?: boolean; confirm?: string }
export interface Step {
  heading: string;
  body: string;
  turn: 'you' | 'them' | 'both' | 'tribunal' | 'done';
  actions: Action[];
  /** Both sides can add files right now. */
  evidence: 'open' | 'delivery' | 'closed';
}

export interface Windows { reviewSeconds: number; appealSeconds: number; deadlineGraceSeconds: number }

export function nextStep(
  a: Summary, names: Record<Role, string>, w: Windows, round: CaseRound | null, now: number,
): Step {
  const me = a.role;
  const them = names[other(me)];
  const amount = usdc(a.amount);
  const isClient = me === 'client';
  const closed = { evidence: 'closed' as const };

  const release: Action = {
    id: 'release', label: `Release ${amount}`,
    confirm: `${names.provider} gets ${amount} straight away. You can't undo this.`,
  };
  const dispute: Action = {
    id: 'dispute', label: 'Something is wrong', quiet: true,
    confirm: 'This opens a dispute. The money stays held while you both add evidence, then AI judges decide how to split it. You can’t go back to releasing it yourself.',
  };

  switch (a.state) {
    case 'Funded': {
      const refundAt = a.deadline + w.deadlineGraceSeconds;
      const late = now > a.deadline;
      const refundable = now > refundAt;
      if (!isClient) {
        const deliver: Action = { id: 'deliver', label: 'Mark as delivered', confirm: `${them} then has ${duration(w.reviewSeconds)} to check the work.` };
        if (!late) return { ...closed, turn: 'you', heading: 'The money is in. Do the work', actions: [deliver], body: `${them} has paid in ${amount}. Mark the work as delivered by ${dayTime(a.deadline)}.` };
        return {
          ...closed, turn: 'you', heading: 'The deadline has passed', actions: [deliver],
          body: refundable
            ? `${them} can take the money back at any moment. You can still mark the work as delivered if they haven't.`
            : `Deliver now. ${them} can open a dispute, and can take the money back after ${dayTime(refundAt)}.`,
        };
      }
      if (!late) return { ...closed, turn: 'them', heading: `${them} is working on it`, actions: [{ ...release, label: 'Pay early', quiet: true }], body: `Your ${amount} is held until the work is delivered, due ${dayTime(a.deadline)}. If it never arrives, you can take the money back.` };
      if (!refundable) return { ...closed, turn: 'you', heading: `${them} missed the deadline`, actions: [dispute, { ...release, quiet: true }], body: `You can wait, or open a dispute. If nothing is delivered by ${dayTime(refundAt)}, you can take all of the money back.` };
      return {
        ...closed, turn: 'you', heading: 'You can take your money back',
        body: `Nothing was delivered in time. Take back your ${amount}, or open a dispute if you want the judges to decide.`,
        actions: [{ id: 'refundUndelivered', label: `Take back ${amount}`, confirm: 'This ends the agreement.' }, dispute],
      };
    }

    case 'Delivered': {
      const until = a.stateAt + w.reviewSeconds;
      const over = now > until;
      if (isClient) {
        return over
          ? { ...closed, turn: 'tribunal', heading: 'Your time to check has ended', actions: [release], body: `You didn't release or dispute by ${dayTime(until)}, so ${them} can now be paid.` }
          : { ...closed, turn: 'you', heading: `${them} says the work is done`, actions: [release, dispute], body: `Check it against the terms. If it matches, release the money. If you do nothing, ${them} can be paid after ${dayTime(until)}.` };
      }
      return over
        ? { evidence: 'closed', turn: 'you', heading: 'You can be paid now', actions: [{ id: 'claimAfterReview', label: `Get ${amount}` }], body: `${them} didn't respond in time. The payment goes out by itself, or you can send it now.` }
        : { evidence: 'delivery', turn: 'them', heading: `${them} is checking the work`, actions: [], body: `Add the finished files below so ${them} can see them. If they do nothing, you can be paid after ${dayTime(until)}.` };
    }

    case 'Disputed': {
      if (!round) return { ...closed, turn: 'tribunal', heading: 'Opening the case', body: 'This takes a minute or two. You can add evidence as soon as it’s ready.', actions: [] };
      const timedOut = now > Date.parse(round.rulingDeadline) / 1000;
      if (timedOut) {
        const s = split(a.amount, 50);
        return { ...closed, turn: 'both', heading: 'No ruling was made in time', body: 'The contract now splits the money in half. It goes out by itself, or either of you can send it now.', actions: [{ id: 'timeoutSplit', label: 'Split the money in half', confirm: `${names.client} gets ${usdc(s.client)} and ${names.provider} gets ${usdc(s.provider)}. This ends the agreement.` }] };
      }
      // Once both have finished, the judges pick the case up within seconds: nobody is being waited for.
      const bothReady = round.ready.client && round.ready.provider;
      if (round.stage === 'collecting_evidence' && !bothReady) {
        const until = dayTime(round.evidenceDeadline);
        if (round.ready[me]) return { ...closed, turn: 'them', heading: `Waiting for ${them}`, body: `You have nothing more to add. The judges start when ${them} finishes too, or at ${until}.`, actions: [] };
        return {
          evidence: 'open', turn: 'both', heading: isClient ? 'Show what went wrong' : 'Show that you did the work',
          body: `Add files or write your side before ${until}. ${them} and the judges can read everything you add.${round.ready[other(me)] ? ` ${them} has finished.` : ''}`,
          actions: [{ id: 'ready', label: 'I have nothing more to add', quiet: true, confirm: 'You won’t be able to add anything after this.' }],
        };
      }
      if (round.stage === 'under_review') return { ...closed, turn: 'tribunal', heading: 'The ruling is delayed', body: `Someone at Tribunal is looking into it. If there is no ruling by ${dayTime(round.rulingDeadline)}, the money is split in half.`, actions: [] };
      return { ...closed, turn: 'tribunal', heading: round.stage === 'submitting_ruling' ? 'The ruling is being published' : 'The judges are reading the case', body: round.expectedRulingBy ? `Expect a ruling by about ${dayTime(round.expectedRulingBy)}. There is nothing you need to do.` : 'There is nothing you need to do.', actions: [] };
    }

    case 'Ruled': {
      const until = a.stateAt + w.appealSeconds;
      const s = split(a.amount, a.clientPct ?? 0);
      const read: Action = { id: 'readRuling', label: 'Read the ruling' };
      if (now > until) return { ...closed, turn: 'tribunal', heading: 'The ruling is final', body: 'The money goes out by itself, or you can send it now.', actions: [{ id: 'settleRuling', label: 'Pay out now', confirm: `${names.client} gets ${usdc(s.client)} and ${names.provider} gets ${usdc(s.provider)}.` }, { ...read, quiet: true }] };
      return { ...closed, turn: 'tribunal', heading: `You are to receive ${usdc(s[me])}`, body: `The money goes out after ${dayTime(until)}, unless one of you appeals before then. This app can't file an appeal yet.`, actions: [read] };
    }

    case 'Appealed': {
      const timedOut = round?.round === 2 && now > Date.parse(round.rulingDeadline) / 1000;
      return {
        ...closed, turn: 'tribunal', heading: 'The ruling was appealed',
        body: timedOut ? 'There was no second ruling in time, so the first one stands. The money goes out by itself, or you can send it now.' : 'A larger panel of judges is looking at the case again. Their ruling is final, and the money goes out with it.',
        actions: [...(timedOut ? [{ id: 'timeoutSplit' as const, label: 'Pay out now', confirm: 'The first ruling decides the split. This ends the agreement.' }] : []), { id: 'readRuling', label: 'Read the first ruling', quiet: true }],
      };
    }

    case 'Resolved': {
      const mine = BigInt((isClient ? a.toClient : a.toProvider) ?? 0);
      const ruled = a.settleReason === 'Ruling' || a.settleReason === 'AppealRuling';
      const why: Record<string, string> = {
        Released: isClient ? 'You released the payment.' : `${them} released the payment.`,
        ReviewElapsed: 'The time to check the work ended without a dispute.',
        Undelivered: 'The work was not delivered in time.',
        Ruling: 'The judges decided the split.',
        AppealRuling: 'The judges decided the split on appeal.',
        Timeout: 'There was no ruling in time.',
      };
      return {
        ...closed, turn: 'done',
        heading: mine === 0n ? (isClient ? `${names.provider} was paid` : `${names.client} got the money back`) : `You ${isClient ? 'got back' : 'were paid'} ${usdc(mine)}`,
        body: `${why[a.settleReason ?? ''] ?? ''} This agreement is finished.`.trim(),
        actions: ruled ? [{ id: 'readRuling', label: 'Read the ruling', quiet: true }] : [],
      };
    }
  }
}

/** One line for a list, from the summary alone. */
export function listStatus(a: Summary, w: Windows, now: number): { text: string; yours: boolean } {
  const isClient = a.role === 'client';
  const by: Record<State, () => { text: string; yours: boolean }> = {
    Funded: () => isClient
      ? now > a.deadline ? { text: 'Deadline missed', yours: true } : { text: 'Waiting for delivery', yours: false }
      : { text: 'Your turn: deliver', yours: true },
    Delivered: () => {
      const left = a.stateAt + w.reviewSeconds - now;
      if (left <= 0) return { text: 'Payment due', yours: !isClient };
      return isClient ? { text: `Your turn: ${duration(left)} left`, yours: true } : { text: 'Waiting for the client', yours: false };
    },
    Disputed: () => ({ text: 'In dispute', yours: true }),
    Ruled: () => ({ text: 'Ruling made', yours: false }),
    Appealed: () => ({ text: 'Being appealed', yours: false }),
    Resolved: () => ({ text: a.clientPct === 0 ? 'Paid' : a.clientPct === 100 ? 'Refunded' : 'Split', yours: false }),
  };
  return by[a.state]();
}

/** How far along: 1 paid in, 2 delivered or in dispute, 3 ruled, 4 finished. An offer nobody has paid is 0. */
export const progress = (s: State): number => ({ Funded: 1, Delivered: 2, Disputed: 2, Ruled: 3, Appealed: 3, Resolved: 4 })[s];

/** The next date that matters, for a list. */
export function nextDate(a: Summary, w: Windows): { label: string; at: number } | null {
  switch (a.state) {
    case 'Funded': return { label: 'Due', at: a.deadline };
    case 'Delivered': return { label: 'Check by', at: a.stateAt + w.reviewSeconds };
    case 'Ruled': return { label: 'Pays out', at: a.stateAt + w.appealSeconds };
    case 'Resolved': return { label: 'Finished', at: a.stateAt };
    default: return null;
  }
}

/** Money on the dashboard, from this person's side. Held means still in the contract. */
export function totals(list: Summary[]) {
  const t = { heldForYou: 0n, heldByYou: 0n, received: 0n };
  for (const a of list) {
    if (a.state !== 'Resolved') { if (a.role === 'provider') t.heldForYou += BigInt(a.amount); else t.heldByYou += BigInt(a.amount); }
    else if (a.role === 'provider') t.received += BigInt(a.toProvider ?? 0);
  }
  return t;
}
