import type { Metadata } from 'next';
import { AccountView } from '../../views/account';

export const metadata: Metadata = { title: 'Account', description: 'Your address, your balance, and a link to send someone you want to hire.' };
export default function Page() { return <AccountView />; }
