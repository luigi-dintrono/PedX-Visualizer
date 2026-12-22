/** @type {import('next').NextConfig} */
const nextConfig = {
  // Lint is not part of `next build` since Next 16; run `npm run lint` (CI does).
  // Cesium is loaded from /public/cesium, which scripts/copy-cesium-assets.js fills on
  // postinstall. It is never bundled, so no bundler configuration is needed here.
};

export default nextConfig;
