import Link from 'next/link';
import { Label } from '../components/ui';
import { IS_TESTNET } from '../lib/env';
import { TERMS } from '../lib/site';

// Rendered on the server: people and search engines get the whole page without waiting for a sign-in check.
export function Landing() {
  return (
    <div className="landing">
      <section className="hero">
        <div>
          <h1>Tribunal holds the payment until the work is done</h1>
          <p className="lead">For freelancers and the people who hire them. The client pays in first. If you can’t agree on the result, AI judges read both sides and decide the split.</p>
          <div className="row-actions"><Link className="btn" href="/new">Write an offer</Link><a className="btn quiet" href="#how">See how it works</a></div>
        </div>
        <Example />
      </section>

      <section className="band" id="how">
        <h2>How it works</h2>
        <ol className="how">
          <li><span className="mono">Provider</span><h3>Writes the offer</h3><p>The work, the price and the deadline, signed and sent as a link.</p></li>
          <li><span className="mono">Client</span><h3>Pays in</h3><p>A contract, a small program on the Base network, holds the money.</p></li>
          <li><span className="mono">Provider</span><h3>Delivers</h3><p>The client then has {TERMS.REVIEW} to check the work.</p></li>
          <li><span className="mono">Client</span><h3>Releases or disputes</h3><p>Releasing pays the provider straight away.</p></li>
        </ol>
      </section>

      <section className="band two">
        <h2>Neither of you has to trust the other to go first</h2>
        <p>The money leaves the client before work starts, but the provider can’t touch it until the work is delivered. Tribunal can’t take it either: the contract only ever pays it to the two of you.</p>
        <div className="side-facts">
          <h3>If you do the work</h3>
          <ul>
            <li>See the money paid in before you start</li>
            <li>Client goes quiet for {TERMS.REVIEW} after you deliver? You can be paid</li>
            <li>The terms you both agreed can’t be changed later</li>
            <li>Writing and sending an offer is free</li>
          </ul>
        </div>
        <div className="side-facts">
          <h3>If you pay for the work</h3>
          <ul>
            <li>Check the work before the money goes out</li>
            <li>Nothing delivered {TERMS.GRACE} after the deadline? Take the full price back</li>
            <li>Something wrong? Open a dispute while you’re checking</li>
            <li>The fee is {TERMS.FEE} of the price, paid when you pay in</li>
          </ul>
        </div>
      </section>

      <section className="band two">
        <h2>When you can’t agree, you get reasons, not just a number</h2>
        <div>
          <p>You both add files and write what happened. Everything gets a label, like C2 or P4. A panel of AI judges reads the terms and the evidence, decides how to split the money, and points to the labels it relied on.</p>
          <p>The money goes out {TERMS.APPEAL} after the ruling. If no ruling comes within {TERMS.NO_RULING}, the contract splits the money in half, so it isn’t stuck waiting.</p>
          <p><b>The catch, said plainly:</b> the judges are AI and can be wrong, and you can’t file an appeal from this app yet.{IS_TESTNET ? ' This is also a test version: the money isn’t real, and rulings are only for trying it out.' : ''}</p>
        </div>
      </section>

      <section className="band" id="questions">
        <h2>Questions</h2>
        <div className="faq">
          <Q q="Do I need to know about crypto?">Not much. You need a wallet, an app such as MetaMask that holds your money and signs for you. Payments are in USDC, a digital currency made to stay at one US dollar. Tribunal tells you what each step does before you approve it.</Q>
          <Q q="What does it cost?">The client pays {TERMS.FEE} on top of the price, so 400 USDC costs 400.80. The provider gets the full price. The network also charges a small fee, in ETH, each time you pay in, deliver or release.</Q>
          <Q q="Is the Tribunal fee refunded if the work never arrives?">No. The client gets the whole price back, but not the {TERMS.FEE} fee.</Q>
          <Q q="What if the client never replies?">Once the provider marks the work as delivered, the client has {TERMS.REVIEW} to release the money or open a dispute. After that, the provider can be paid without them.</Q>
          <Q q="Who can see our agreement?">Your files, and the page for your agreement, are only for the two of you and the judges. Anyone with an offer link can read that offer. Amounts and wallet addresses are public on the network, as with every payment there.</Q>
          <Q q="Is a ruling legally binding?">Don’t treat it as a court decision. It decides how the contract splits the money it holds, and nothing more.</Q>
        </div>
      </section>

      <section className="band close">
        <h2>Start with the work you’re about to agree on</h2>
        <div className="row-actions"><Link className="btn" href="/new">Write an offer</Link><Link className="btn quiet" href="/account">I’m hiring someone</Link></div>
      </section>
    </div>
  );
}

function Q({ q, children }: { q: string; children: React.ReactNode }) {
  return <details><summary>{q}</summary><p>{children}</p></details>;
}

/** What a finished case looks like. Marked as an example, because it is one. */
function Example() {
  return (
    <figure className="example" aria-label="Example of a ruling">
      <figcaption className="mono">Example ruling</figcaption>
      <p className="ex-title">Logo and brand guide</p>
      <div className="split-bar" aria-hidden="true"><span className="client" style={{ flexGrow: 30 }} /><span className="provider" style={{ flexGrow: 70 }} /></div>
      <dl className="split-key">
        <div><dt>Client gets back</dt><dd>120 USDC</dd></div>
        <div><dt>Provider is paid</dt><dd>280 USDC</dd></div>
      </dl>
      <ul>
        <li><span><Label side="provider">P3</Label></span><p>The logo was delivered on time, in the formats agreed.</p></li>
        <li><span><Label side="client">C2</Label></span><p>The brand guide was promised in the terms and never sent.</p></li>
      </ul>
    </figure>
  );
}
