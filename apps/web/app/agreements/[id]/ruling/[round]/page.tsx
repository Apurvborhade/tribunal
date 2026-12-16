import type { Metadata } from 'next';
import { RulingView } from '../../../../../views/ruling';

export const metadata: Metadata = { title: 'Ruling', description: 'How the money is split, and why.' };
export default function Page() { return <RulingView />; }
