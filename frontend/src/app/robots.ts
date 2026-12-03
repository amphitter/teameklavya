import type { MetadataRoute } from "next";
import { SITE_URL } from "@/config/urls";

/**
 * Replaces the static public/robots.txt, which had to hard-code the sitemap
 * host (and shipped a relative `Sitemap: /sitemap.xml`, which crawlers ignore).
 * Generating it means the new domain is picked up from NEXT_PUBLIC_SITE_URL.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
