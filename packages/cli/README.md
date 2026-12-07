# faro-cli

Creates releases and uploads source maps to a faro server from CI. No dependencies.

```sh
export FARO_URL=https://faro.example.com
export FARO_PROJECT=3
export FARO_TOKEN=fat_…        # secret API token: releases:write + sourcemaps:write

faro-cli releases new "web@$(git rev-parse --short HEAD)"
faro-cli sourcemaps upload --release "web@$(git rev-parse --short HEAD)" --url-prefix '~/assets' ./dist/assets
```

Create the token in the dashboard (project settings → tokens) or with the API (`POST /api/v1/projects/:id/tokens`). **Never** use the public ingest key from the DSN: it is refused.

## How files are matched

Every `.js` / `.mjs` / `.cjs` under the directories is paired with its map through its `//# sourceMappingURL=` comment (inline `data:` maps work too), so map file names do not matter. The map is uploaded under the URL the browser loads the file from: `--url-prefix` + the path relative to the directory.

| Build output | `--url-prefix` | Uploaded as | Matches frames from |
|---|---|---|---|
| `dist/assets/app-3f9a.js` | `~/assets` | `~/assets/app-3f9a.js` | `https://<any host>/assets/app-3f9a.js` |
| `dist/app.js` | `https://cdn.example.com/v2` | `https://cdn.example.com/v2/app.js` | that exact URL |

Query strings in frame URLs are ignored.

## Output and exit codes

- Warnings for `.js` files without a map, comments pointing to missing maps, and `.map` files no `.js` refers to (usually a wrong directory or a stale build). `--strict` turns them into a failure.
- `--dry-run` lists what would be uploaded, without credentials.
- Uploads are gzip-compressed and retried on network errors, `429` (honouring `Retry-After`) and `5xx`. Re-uploading replaces a map.
- Exit codes: `0` success, `1` upload failed (or warnings with `--strict`), `2` usage or configuration error.

Upload maps **before** deploying the release: events are grouped when first processed, with the source maps available then. Maps uploaded later still fix the stack traces of the last 24 hours.
