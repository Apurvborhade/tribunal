import type { Metadata } from 'next';
import { DESCRIPTION, SITE_URL, TITLE } from '../lib/site';
import { Landing } from '../views/landing';

export const metadata: Metadata = {
  title: { absolute: TITLE }, description: DESCRIPTION,
  alternates: { canonical: '/' },
  robots: { index: true, follow: true },   // the only public page; everything else stays out of search
};

const ABOUT = {
  '@context': 'https://schema.org', '@type': 'WebApplication',
  name: 'Tribunal', url: SITE_URL.href, description: DESCRIPTION, applicationCategory: 'BusinessApplication', operatingSystem: 'Any, in a web browser',
};

export default function Page() {
  return <><script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(ABOUT).replace(/</g, '\\u003c') }} /><Landing /></>;
}
