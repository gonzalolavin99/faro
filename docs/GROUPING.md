# Grouping — fingerprint algorithm v1

Source of truth: [`packages/grouping`](../packages/grouping/src). Corpus: [`packages/grouping/test/grouping-corpus.ts`](../packages/grouping/test/grouping-corpus.ts).

Every event gets a **fingerprint**; events with the same fingerprint in the same project belong to the same **issue**. The goal: one bug = one issue, even when line numbers, deploy paths, bundle hashes, ids in messages or browsers differ.

## Pipeline

1. **Frames.** Use `exception.stack`; if it is empty and `rawStack` is present, parse it with `parseStack` (V8, SpiderMonkey, JavaScriptCore formats).
2. **Normalize each frame** (`normalizeFrame`) — line and column are dropped:
   - file: remove URL origin, query string and hash; strip `webpack://…/` and `file://` prefixes; `\` → `/`; strip the project roots; drop everything before `node_modules/`; remove cache-busting hashes from the basename (`app.3f9a1c.js` → `app.js`, `chunk-ABCD1234.js` → `chunk.js`).
   - function: remove `async ` / `async*` / `new ` markers, V8 aliases (`[as x]`), Firefox nested markers (`/<`), receivers `Object.`, `Module.`, `exports.`; anonymous placeholders become “no function”.
   - in-app: the SDK's `inApp` flag wins; otherwise a frame is in-app unless it is under `node_modules/`, a runtime internal (`node:`, `internal/`, `[native code]`) or a browser extension.
3. **Pick the first rule that applies:**

| # | Rule | Canonical input |
|---|---|---|
| 1 | Custom fingerprint (`event.fingerprint`). `{{ default }}` expands to the default (rules 2–5) | `v1\|custom\|part\|…` |
| 2 | At least one in-app frame | `v1\|in-app-frames\|<type>\|<file>:<function>\|…` (top 5 in-app frames) |
| 3 | Non-empty normalized message | `v1\|message\|<type>\|<normalized message>` |
| 4 | Any frame with a file or function | `v1\|any-frames\|<type>\|<file>:<function>\|…` (top 5) |
| 5 | Nothing else | `v1\|type\|<type>` |

`<type>` is the exception type, or `<message>` for `captureMessage` events. A frame key uses `module` when present, else the normalized file; missing parts are `?`. `|` and `\` inside parts are escaped.

4. **Hash.** `fingerprint = sha256(canonical input)` → first 32 hex chars. The canonical input is stored on the issue (`fingerprint_input`) so any grouping decision can be explained.

## Message normalization

`normalizeMessage` replaces variable parts, in this order: emails `<email>`, URLs `<url>`, UUIDs `<uuid>`, ISO dates `<date>`, IPv4 (+port) `<ip>`, `0x…` `<hex>`, long alphanumeric ids with digits `<id>`, quoted strings `<str>`, numbers (also glued to units: `30s`, `512MB`) `<num>`. Numbers inside words (`HTTP2`, `utf8`) are kept. Whitespace is collapsed. Only the first 1 024 characters are used.

Different placeholder kinds do not merge: `Order 1234 not found` and `Order <a uuid> not found` are different issues. In practice an app uses one id format per message.

## Known trade-offs

- **Top 5 frames only:** two bugs that differ only below the 5th in-app frame are merged (use a custom fingerprint or raise `frameCount`).
- **Call path matters:** the same failing function reached from two different callers is two issues (corpus group g4). Merge them in the UI if you consider them one bug.
- **Top-level exception only:** `cause` chains do not affect grouping in v1.
- **Anonymous functions** in the same file and with the same type collapse into one frame key; source maps usually restore names.
- **Message-based grouping** (no in-app frames) merges messages that only differ in quoted strings, e.g. `Cannot find module 'a'` and `'b'`.

## Changing the algorithm

The corpus test freezes every fingerprint with a snapshot. If a change alters any existing fingerprint:

1. bump `FINGERPRINT_VERSION`;
2. update this document and the snapshot;
3. the server keeps existing issues and their stored fingerprints; new events are grouped with the new version, and a documented migration explains how old and new issues relate (merge aliases in `issue_fingerprints`).

Add a corpus case for every grouping bug before fixing it. The test prints precision and recall; both must be 100 %.
