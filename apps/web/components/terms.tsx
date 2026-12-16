import type { TermsDoc } from '../lib/types';

/** The terms exactly as signed. Plain text: whatever the provider typed is never treated as markup. */
export function Terms({ terms }: { terms: TermsDoc }) {
  return (
    <div className="terms">
      <h3>The work</h3>
      <p className="pre">{terms.description}</p>
      {!!terms.deliverables?.length && <><h3>What will be handed over</h3><ul>{terms.deliverables.map((d, i) => <li key={i}>{d}</li>)}</ul></>}
      {terms.acceptanceCriteria && <><h3>How to tell it’s done</h3><p className="pre">{terms.acceptanceCriteria}</p></>}
    </div>
  );
}
