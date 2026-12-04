import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";
import mdx from "@astrojs/mdx";
import remarkYoutube from "./src/plugins/remark-youtube.mjs";

export default defineConfig({
  site: "https://kanwarpannu.com",

  vite: {
    plugins: [tailwindcss()],
  },

  // A YouTube link on its own line becomes an embedded player
  // (in .md and .mdx files; MDX inherits these Markdown settings).
  markdown: {
    remarkPlugins: [remarkYoutube],
  },

  // .mdx files: Markdown that can also contain <Gallery> and <YouTube>
  integrations: [mdx()],
});
