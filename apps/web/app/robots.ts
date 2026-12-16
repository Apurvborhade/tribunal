import type { MetadataRoute } from 'next';
import { SITE_URL } from '../lib/site';

// Nothing is blocked here on purpose: private pages say "noindex" themselves, and a crawler has to read a page to see that.
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: '*', allow: '/' }, sitemap: new URL('/sitemap.xml', SITE_URL).href };
}
