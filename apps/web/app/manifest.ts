import type { MetadataRoute } from 'next';
import { DESCRIPTION } from '../lib/site';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Tribunal', short_name: 'Tribunal', description: DESCRIPTION, start_url: '/agreements', display: 'browser',
    background_color: '#ffffff', theme_color: '#ffffff',
    icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }],
  };
}
