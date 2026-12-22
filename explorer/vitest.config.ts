/// <reference types="vitest/config" />
import { getViteConfig } from "astro/config";

// Astro's Vite config lets tests render .astro components. The dev toolbar is
// off because it writes absolute file paths into the rendered HTML.
export default getViteConfig(
  {
    test: {
      environment: "node",
    },
  },
  { devToolbar: { enabled: false } },
);
