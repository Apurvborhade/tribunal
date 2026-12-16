# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Confirmed primary audience: **people new to crypto** who are hiring, or being hired, for a piece of work online.

- The **client** pays for work and wants the money held until it is delivered.
- The **provider** does the work and wants proof the money is really there before starting.

Most arrive because the other person sent them a link. They may have no wallet, no USDC, and no idea what gas is.

## Product Purpose

Tribunal holds the payment for an agreement in a contract on Base. If the two sides agree, the provider is paid. If they don't, both submit evidence and a panel of AI judges rules on how to split the money, with written reasons.

Success is a newcomer finishing an agreement, or a dispute, without needing anyone to explain crypto to them.

## Positioning

The terms are fixed by both sides before any money moves, and a dispute ends in a written ruling that both sides can read, carried out by the contract rather than by a person at the company.

## Operating Context

1. The provider writes the terms, price and deadline, signs them, and sends the client a link.
2. The client reads the terms and funds the agreement in USDC.
3. The provider marks the work delivered. The client has 7 days to release the money or dispute it.
4. In a dispute, both sides add evidence, then the case goes to the judges.
5. The ruling is published. There are 48 hours to appeal, then the money moves.

## Capabilities and Constraints

- First pass covers: sign in, create and share an offer, fund, deliver, release, dispute, upload evidence, follow the case, read the ruling.
- Appeals are supported by the contracts and the API, but are **not in the first pass** of the web app. Where an appeal is possible, the app must say so honestly and not offer a control that does nothing.
- Currency is USDC only. The network is Base Sepolia (test money) until a mainnet launch.
- Limits come from the API (`/config/public`) and must never be hard-coded.
- Sign-in is a signed message, not a password. Smart wallets and ordinary wallets both work.
- Blockchain actions take seconds to confirm, and the API may lag the chain by a few blocks. Screens must show that state.
- Evidence is private to the two parties and the judges.
- The current judge is a stand-in that always returns a fixed answer. No claim may be made about the quality of its rulings.

## Brand Commitments

The name is Tribunal. No logo, palette or typeface exists yet.

## Evidence on Hand

None beyond one completed test agreement on Base Sepolia. No customers, testimonials, volumes, audits or statistics exist, and none may be invented.

## Product Principles

1. Always say where the money is and what happens to it next.
2. Put one clear next step in front of the person, and say whose turn it is.
3. Use everyday words first. Explain a crypto word where it appears, or don't use it.
4. Say what cannot be undone before it is done.
5. Treat both sides evenly. The interface never hints at who is right.
