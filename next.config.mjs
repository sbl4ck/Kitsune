/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  compress: true,
  serverExternalPackages: ["wreq-js"],
  experimental: {
    // Tree-shake icon/date libraries down to the parts actually imported.
    optimizePackageImports: ["lucide-react", "date-fns", "@radix-ui/react-icons"],
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**",
      },
    ],
  },
};

export default nextConfig;
