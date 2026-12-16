import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = { title: 'Page not found' };
export default function NotFound() {
  return <div className="sheet pad problem"><h1>There’s no page here</h1><p>Check that you copied the whole link.</p><Link className="btn" href="/agreements">Go to your agreements</Link></div>;
}
