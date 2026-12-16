/** @type {import('next').NextConfig} */
const nextConfig = {
  // These workspace packages ship TypeScript source.
  transpilePackages: ['@repo/contracts', '@repo/shared'],
  poweredByHeader: false,
  devIndicators: { position: 'bottom-right' },   // the default spot covers the test network note
  async headers() {
    // Nobody may frame the app: a hidden frame could trick someone into releasing money.
    return [{
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      ],
    }];
  },
};

export default nextConfig;
