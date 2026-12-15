import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { widgetBuildConfig } from "../vite.widgets.config";

/**
 * Build every folder under widgets/ into one self-contained HTML file per
 * widget, in widgets/dist/<name>.html. The Worker imports those files as text
 * (imported with Vite's ?raw suffix), so the bundle carries them: a Worker has
 * no filesystem at runtime.
 *
 * Add a widget by creating widgets/<name>/index.html; nothing here needs to
 * change. Run it with `npm run build:widgets`, which `dev`, `typecheck`,
 * `test` and `deploy` all run first.
 */

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const widgetsDir = path.join(projectRoot, "widgets");
const outDir = path.join(widgetsDir, "dist");

// Not widgets: the shared components and the build output itself.
const NOT_WIDGETS = new Set(["shared", "dist"]);

async function widgetNames(): Promise<string[]> {
  const entries = await readdir(widgetsDir, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || NOT_WIDGETS.has(entry.name)) continue;
    const entryPoint = path.join(widgetsDir, entry.name, "index.html");
    const found = await stat(entryPoint).catch(() => null);
    if (!found?.isFile()) {
      throw new Error(`widgets/${entry.name} has no index.html entry point`);
    }
    names.push(entry.name);
  }
  if (names.length === 0) {
    throw new Error("No widget folders found under widgets/");
  }
  return names.sort();
}

async function main(): Promise<void> {
  const names = await widgetNames();
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  for (const name of names) {
    await build(widgetBuildConfig(name));
    // Vite names the output after the entry file, so every widget would be
    // index.html. Rename it to match the folder and the ui:// URI.
    await rename(path.join(outDir, "index.html"), path.join(outDir, `${name}.html`));
    const size = (await stat(path.join(outDir, `${name}.html`))).size;
    console.log(`built widgets/dist/${name}.html (${Math.round(size / 1024)} KB)`);
  }

  // One HTML file per widget is the whole point. Anything else is an asset the
  // sandboxed iframe could not load, so fail here rather than in the client.
  const expected = names.map((name) => `${name}.html`);
  const extra = (await readdir(outDir)).filter((file) => !expected.includes(file));
  if (extra.length > 0) {
    throw new Error(
      `Widgets must be self-contained, but the build also wrote: ${extra.join(", ")}`,
    );
  }
}

await main();
