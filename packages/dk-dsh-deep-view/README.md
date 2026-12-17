# dk-dsh-deep-view

Standalone Deep View plugin for DeepSeek Harness (DSH): declarative generative-UI runtime, `deepui-lang` compiler & streaming parser, React UI components, CSP-sandboxed inline HTML frame & lazy rich component bundle, and optional `show_view` tool registration.

## Package Exports

- `dk-dsh-deep-view` — Cordis DSH plugin (`name`, `inject`, `provide`, `apply`), `createDeepViewService`, and `createShowViewTool`.
- `dk-dsh-deep-view/core` — Full Deep View validator, formula engine, `deepui-lang` compiler, reply helpers, and `@dagrejs/dagre` Flow auto-layout.
- `dk-dsh-deep-view/core-lite` — Zero-external-dependency core entry point (without `@dagrejs/dagre`).
- `dk-dsh-deep-view/fence-languages` — Zero-dependency Markdown fence language identifiers (`deepui`, `deep-view`, `deepui-html`, etc.).
- `dk-dsh-deep-view/react` — React renderers (`WidgetView`, `DeepViewFence`, `DeepViewHtmlFence`, `InlineHtmlCard`, `HtmlFrame`, `WidgetChart`, `DEEP_VIEW_CSS`, etc.).
- `dk-dsh-deep-view/assets` — Standalone HTTP route handlers for `/api/deep-view/deep-view-rich.js` and `/api/deep-view/deep-view-html-frame.html`.

## Cordis Plugin Integration

Add `dk-dsh-deep-view` via `cordis.patch.yml` (shipped in this package):

```yaml
- insert:
    - id: dk-dsh-deep-view
      name: dk-dsh-deep-view
      config:
        registerRoutes: true
        registerTool: true
```

### Configuration

| Key | Default | Description |
| --- | --- | --- |
| `registerRoutes` | `true` | Mount `GET /api/deep-view/deep-view-rich.js` and `GET /api/deep-view/deep-view-html-frame.html` when `ctx.connection` is available. |
| `registerTool` | `true` | Register the standalone `show_view` tool when `ctx.tools` is available. |
| `richRoute` | `'api/deep-view/deep-view-rich.js'` | Custom path below `/` for the lazy rich Flow/Math/Map bundle. |
| `htmlFrameRoute` | `'api/deep-view/deep-view-html-frame.html'` | Custom path below `/` for the CSP-sandboxed inline HTML frame document. |
| `maxSnapshots` | `256` | Maximum number of per-session `view_id` revision snapshots retained in memory. |

### Host Service (`ctx.deepView`)

When mounted, the plugin provides `ctx.deepView` with:
- Pure validation, formula evaluation, `deepui-lang` parsing/merging, and reply helpers (`resolveViewInput`, `checkShownView`, `validateViewAnswer`, `viewReply`, `viewCardText`, `compileDeepUi`, `parseDeepUi`).
- Route & CSP builders (`routes`, `cspPolicy`, `createDeepViewRichRoute`, `createDeepViewHtmlFrameRoute`, `getStaticHtmlFrameDocument`).
- Standalone interactive card/snapshot API (`getSnapshot`, `listSnapshots`, `getPending`, `dismiss`, `submitAnswer`, `clearSession`, `createShowViewTool`).

## Security & CSP

- Inline HTML frames serve `Content-Security-Policy`: `default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'` with `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`.
- Static HTML frame output is invariant and never interpolates request query parameters.

## Verification

```bash
npm run build   # rebuild assets/deep-view-rich.js
npm run check   # verify assets/deep-view-rich.js is up to date
npm test        # run standalone node:test suite
```
