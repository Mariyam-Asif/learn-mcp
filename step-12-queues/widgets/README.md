# Widgets

An MCP App is a normal MCP server that also serves HTML. A tool names a
`ui://` resource in `_meta.ui.resourceUri`, the host fetches that resource and
renders it beside the tool result in a sandboxed iframe, and the iframe talks to
the host over `postMessage`.

These folders hold the React source for those HTML documents. The Worker copies
live in `src/widgets.ts`.

## Layout

```
widgets/
  shared/host.tsx     useToolApp: connects to the host, applies its theme, keeps the tool result
  shared/theme.css    host design tokens with light/dark fallbacks
  orders-table/       one folder per widget: index.html, main.tsx, <Widget>.tsx,
                      format.ts (pure helpers, unit-tested) and <widget>.css
  dist/               build output (git-ignored): orders-table.html
```

## Build

```bash
npm run build:widgets
```

`dev`, `typecheck`, `test` and `deploy` run it for you, so a fresh clone never
needs a separate step. One widget in, one file out: `widgets/dist/<name>.html`,
with the JavaScript and CSS inlined.

The output is not committed. The Worker imports the generated document with
Vite's `?raw` suffix, so `src/widgets.ts` receives its HTML as a string and the
Worker bundle carries the file. A Worker has no filesystem at runtime.

## Add a widget

1. Create `widgets/<name>/index.html` (with `<div id="root"></div>`) and
   `main.tsx` (mounts your component with `createRoot`).
2. Start the component from `useToolApp(...)` in `shared/host.tsx` so it gets
   the host theme and the tool result.
3. Register it in `src/widgets.ts` with `registerAppResource`, and point a tool
   at the URI with `_meta.ui.resourceUri`.

The build script finds the folder on its own.

## Rules that matter

- **Self-contained.** The iframe's Content-Security-Policy blocks external
  requests, so no CDN script, web font or remote image. The build fails if Vite
  emits any file besides the HTML.
- **No company data in the HTML.** The same bytes are served to every company.
  Rows arrive only through the tool result the host forwards, which the server
  already scoped to the caller's company.
- **No client-specific APIs.** Only `@modelcontextprotocol/ext-apps`; nothing
  reads `window.openai`, so the same widget works in Claude and ChatGPT.

## Development loop

The host caches resources, and the Worker dev server does not watch `widgets/`. After
editing a widget, run `npm run build:widgets`, restart the local Worker, then
reconnect the server in the client. Widgets are tested through a real host,
because that is where the iframe sandbox and theming exist.
