/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**',
      },
      {
        protocol: 'http',
        hostname: '**',
      },
    ],
  },
  async rewrites() {
    return [
      {
        source: '/guildford',
        destination: '/api/guildford-proxy',
      },
      {
        source: '/guildford/:path*',
        destination: '/api/guildford-proxy/:path*',
      },
    ];
  },
};

export default nextConfig;
