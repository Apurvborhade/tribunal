/** Two bars: solid for the client, outlined for the provider. */
export function Mark({ size = 26 }: { size?: number }) {
  return <svg className="mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true"><path className="m1" d="M0 0h32v32H0z" /><path className="m2" d="M7 7h8v18H7z" /><path className="m3" d="M18 8h6v16h-6z" /></svg>;
}
