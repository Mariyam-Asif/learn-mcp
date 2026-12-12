import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";
import type { InlineConfig } from "vite";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Build options for one widget folder.
 *
 * A widget is bundled into a single HTML file because an MCP App runs in a
 * sandboxed iframe: a separate .js or .css request would be blocked, so the
 * script and styles have to be inlined. `scripts/build-widgets.ts` runs one
 * build per widget, because inlining and several entries in one build is where
 * this plugin usually breaks.
 */
export function widgetBuildConfig(widget: string): InlineConfig {
  return {
    root: path.join(projectRoot, "widgets", widget),
    configFile: false,
    publicDir: false,
    plugins: [react(), viteSingleFile()],
    build: {
      target: "es2022",
      minify: true,
      outDir: path.join(projectRoot, "widgets", "dist"),
      // The script empties this folder once, before the first build. Letting
      // Vite empty it per widget would delete the widgets built before it.
      emptyOutDir: false,
      rollupOptions: {
        input: path.join(projectRoot, "widgets", widget, "index.html"),
      },
    },
  };
}
