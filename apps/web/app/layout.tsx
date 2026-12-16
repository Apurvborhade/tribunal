import type { Metadata, Viewport } from 'next';
import { Geist, Geist_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import { Providers } from '../components/providers';
import { Shell } from '../components/shell';
import { DESCRIPTION, SITE_URL, TITLE } from '../lib/site';
import './globals.css';

const sans = Geist({ subsets: ['latin'], variable: '--font-sans', display: 'swap' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-mono', display: 'swap' });

export const metadata: Metadata = {
  metadataBase: SITE_URL,
  applicationName: 'Tribunal',
  title: { default: TITLE, template: '%s | Tribunal' },
  description: DESCRIPTION,
  openGraph: { type: 'website', siteName: 'Tribunal', locale: 'en', title: TITLE, description: DESCRIPTION },
  twitter: { card: 'summary_large_image' },
  // Agreements and offers are private to two people. Only the landing page opts in to search.
  robots: { index: false, follow: false },
};
export const viewport: Viewport = {
  themeColor: [{ media: '(prefers-color-scheme: light)', color: '#ffffff' }, { media: '(prefers-color-scheme: dark)', color: '#0e0e0e' }],
};

// Runs before the first paint, so a dark page never flashes white. The saved choice wins over the system's.
const THEME = `try{var t=localStorage.getItem('theme')}catch(e){}document.documentElement.dataset.theme=t||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME }} /></head>
      <body><Providers><Shell>{children}</Shell></Providers></body>
    </html>
  );
}
