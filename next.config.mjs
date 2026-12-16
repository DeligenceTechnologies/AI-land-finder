/** @type {import('next').NextConfig} */
const nextConfig = {
  /* config options here */
  reactStrictMode: true,
  devIndicators: false,
  // The city search used to be its own page; it is now a mode of the home page.
  async redirects() {
    return [{ source: "/lands", destination: "/?mode=city", permanent: false }];
  },
};

export default nextConfig;
