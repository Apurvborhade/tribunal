import type { Metadata } from 'next';
import { DashboardView } from '../../views/dashboard';

export const metadata: Metadata = { title: 'Agreements', description: 'Your offers and agreements, and which ones need you.' };
export default function Page() { return <DashboardView />; }
