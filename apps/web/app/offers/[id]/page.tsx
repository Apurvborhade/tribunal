import type { Metadata } from 'next';
import { OfferView } from '../../../views/offer';

export const metadata: Metadata = {
  title: 'Offer',
  description: 'Read what’s included, the price and the deadline. If you accept, your payment is held until the work is done.',
  // What a chat app shows for the link. Never the terms: the link may be pasted anywhere.
  openGraph: { type: 'website', siteName: 'Tribunal', images: '/opengraph-image', title: 'You’ve been sent an offer', description: 'Read what’s included, the price and the deadline. If you accept, your payment is held until the work is done.' },
};
export default function Page() { return <OfferView />; }
