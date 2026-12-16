import type { Metadata } from 'next';
import { NewOfferView } from '../../views/new-offer';

export const metadata: Metadata = { title: 'New offer', description: 'Describe the work, set the price and deadline, sign it, and send your client a link.' };
export default function Page() { return <NewOfferView />; }
