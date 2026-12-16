import { ImageResponse } from 'next/og';

export const alt = 'Tribunal holds the payment until the work is done';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

/** The picture shown when a link is shared. An offer link shows this too, so it must never include anyone's terms. */
export default function Image() {
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', background: '#fff', color: '#0e0e0e', padding: 72 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 20, fontSize: 34 }}>
          <svg width="56" height="56" viewBox="0 0 32 32"><path fill="#0e0e0e" d="M0 0h32v32H0z" /><path fill="#fff" d="M7 7h8v18H7z" /><path fill="none" stroke="#fff" strokeWidth="2" d="M18 8h6v16h-6z" /></svg>
          Tribunal
        </div>
        <div style={{ display: 'flex', fontSize: 88, lineHeight: 1.04, letterSpacing: -4, maxWidth: 820 }}>Tribunal holds the payment until the work is done</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div style={{ display: 'flex', gap: 8, height: 26 }}>
            <div style={{ display: 'flex', width: 350, background: '#0e0e0e' }} />
            <div style={{ display: 'flex', flexGrow: 1, border: '2px solid #0e0e0e' }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 30, color: '#666' }}><span>Client</span><span>Provider</span></div>
        </div>
      </div>
    ),
    size,
  );
}
