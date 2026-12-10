import type { MetadataRoute } from "next";

/** Private portal: ask every crawler to stay out (pages also send noindex). */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", disallow: "/" } };
}
