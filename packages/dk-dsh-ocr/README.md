# dk-dsh-ocr

Standalone DeepSeek Harness (DSH) plugin and factory for DeepSeek document recognition (`/v1/tools/ocr`, exposed as the `read_document` tool).

## Features

- **Standalone DSH plugin** (`name = 'dk-dsh-ocr'`, `inject = ['tools']`): registers `read_document` on `ctx.tools` with automatic fiber-scoped cleanup and abort handling.
- **Injectable credential isolation**: resolves `DEEPSEEK_API_KEY` solely through an explicit `resolveKey` / `credentials` resolver or `ctx.get('credentials')`. When an isolated credential resolver or store is supplied, it never falls back to host `ctx.credentials`, `process.env`, `DEEPSEEK_BASE_URL`, or host model routes.
- **Strict transport guardrails**: posts multipart requests directly to `https://api.deepseek.com/v1/tools/ocr` with `redirect: 'error'` so bearer tokens never leave the official origin, and translates upstream failures to fixed phrases so response bodies never echo secrets.
- **Bounded inputs & pages**: enforces configurable byte limits on workspace files, uploaded images, and streamed attachments (`100 MiB` default), bounded response reads (`16 MiB` default), and page-count upper bounds (`1000` pages default).
- **Spill-file containment**: long recognition outputs (`> 8000` chars by default) spill via `ctx.spillStore` or isolated private `<workDir>/.ocr/<ownerId>/<sessionId>/<uuid>-<name>.ocr.txt` storage with symlink/path-traversal containment and no shared fallback for private callers.

## Exports

- `.` (`./index.js`): Cordis DSH plugin (`name`, `inject`, `apply`) plus re-exports from `./ocr`.
- `./ocr` (`./src/ocr.js`): `createOcrTool`, `createOcrClient`, `createCredentialResolver`, `OcrError`, and OCR constants.
- `./package.json`: Package manifest.

## Usage

### As a DSH Cordis plugin

Install as a DSH bundle via `cordis.patch.yml`:

```yaml
- insert:
    - id: dk-dsh-ocr
      name: dk-dsh-ocr
      config: {}
```

Optional config keys:

- `enabled` (`boolean`, default `true`)
- `keyRef` (`string`, default `'DEEPSEEK_API_KEY'`)
- `origin` (`string`, default `'https://api.deepseek.com'`)
- `timeoutMs` (`number`, default `175000`)
- `maxBytes` (`number`, default `104857600`)
- `maxResponseBytes` (`number`, default `16777216`)
- `maxPages` (`number`, default `1000`)
- `inlineMaxChars` (`number`, default `8000`)

### As a factory in a host plugin

```js
import { createOcrClient, createOcrTool } from 'dk-dsh-ocr'

const client = createOcrClient({
  credentials: isolatedCredentials,
})

const readDocumentTool = createOcrTool({
  ctx,
  client,
  isEnabled: () => prefs.ocr === true,
  authorize: exec => (isAllowed(exec) ? undefined : 'Not permitted'),
  inData: path => isProtectedDataPath(path),
  resolveSpillPolicy: exec => ({
    isPrivate: isPrivateCaller(exec),
    ownerId: callerId(exec),
    workDir: callerWorkDir(exec),
  }),
})
```

## Testing

```sh
node --test test/*.test.js
```
