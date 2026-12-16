// What the site says about itself. No browser code: used by the landing page, metadata, and image routes.
export const SITE_URL = new URL(
  process.env.NEXT_PUBLIC_SITE_URL
  ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : 'http://localhost:3000'),
);
export const TITLE = 'Tribunal: escrow for freelance work, with AI dispute rulings';
export const DESCRIPTION = 'Hold payment for freelance work in USDC until it’s delivered. If client and provider can’t agree, both show evidence and AI judges decide the split.';

// Fixed when the contract was deployed (constants and immutables in EscrowVault.sol), so safe to state in plain text.
// A new deployment with a different fee must change FEE here too.
export const TERMS = { FEE: '0.2%', REVIEW: '7 days', GRACE: '3 days', APPEAL: '48 hours', NO_RULING: '14 days' } as const;
