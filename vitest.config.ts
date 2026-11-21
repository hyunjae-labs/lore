import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      // Tests that index with the real embedder use the small legacy model so
      // they stay fast and do not download the larger default model.
      LORE_EMBED_MODEL: "e5-small",
    },
  },
});
