import type { Metadata } from 'next';
import { AgreementView } from '../../../views/agreement';

export const metadata: Metadata = { title: 'Agreement', description: 'Where this agreement stands and what happens next.' };
export default function Page() { return <AgreementView />; }
