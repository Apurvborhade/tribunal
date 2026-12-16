# Design

Clean and minimal, modelled on namelien.vercel.app at the owner's request: white page, thin lines, square corners, Geist. It replaced the first version (coloured exhibit tabs, Instrument Sans); don't bring that back.

## Colour
| Token | Light | Dark | Use |
|---|---|---|---|
| `--ground` | `#ffffff` | `#0e0e0e` | page |
| `--ink`, `--soft`, `--muted` | `#0e0e0e`, `#3d3d3d`, `#666666` | `#f4f4f4`, `#c9c9c9`, `#9c9c9c` | headings, body, secondary |
| `--line`, `--field` | `#e6e6e6`, `#8a8a8a` | `#2b2b2b`, `#767676` | rules, input borders |
| `--act` / `--act-text` | `#2f49f5` | `#2f49f5` / `#93a2ff` | "you can act here", and nothing else |
| `--error` | `#b3261e` | `#ff9b92` | errors only, never a verdict on a person |

The two sides are told apart by shape: **solid is the client, outlined is the provider**, in labels (C1, P3) and in the split bar. No colour, so nothing hints at who is right.

Light or dark follows the system until the person picks one with the button in the top bar.

## Type
Geist, weight 500 for headings and 400 for text. Geist Mono for labels, dates, addresses and the brand. Sizes: landing 60px, page title 44px, next step 30px, section 20px, text 15px or 17px, small 13px. Figures are tabular.

## Layout
One 1040px column under a top bar. No cards, shadows or rounded corners: a dark line starts a new subject, a light line separates rows.

- **Landing (`/`):** rendered on the server so search engines see it. The example ruling is the picture, and is always marked as an example. Every number comes from `lib/site.ts` and must match the contract.
- **Forms** sit in a centred 640px column.
- **Dashboard (`/agreements`):** what needs you in a sentence, three amounts, then one list. Rows that need you come first and their status is blue. Four bars show progress: paid in, delivered or in dispute, ruled, finished.
- **Agreement:** what to do now, evidence when it's open, the two sides, the case, the terms.
- Below 720px everything is one column.

## Behaviour
- Offer only actions the contract accepts now. Confirm in place, not in a pop-up, anything that moves money or can't be undone.
- A page waits until our own records show a transaction before it changes.
- Motion only shows a change, and stops under reduced motion.

## Words
Plain and short. Never hint at who is right. "Pay in", "held", "release", not "fund", "escrow", "settle". No claims about the quality of rulings.
