import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  define: { "import.meta.env.MOBILE_BUILD": true },
  plugins: [react()],
  build: {
    target: "safari16",
    outDir: "dist/mobile",
    rolldownOptions: {
      input: "src/mobile/main.tsx",
      output: { entryFileNames: "mobile.js", chunkFileNames: "chunks/[hash].js", assetFileNames: "mobile.[ext]" },
    },
  },
});
