import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

export interface Artifact {
  /** Minified file on disk. */
  jsPath: string;
  /** Name the map is uploaded under: the URL path the browser loads the file from. */
  name: string;
  /** Map file on disk, or undefined for an inline (data:) map. */
  mapPath?: string;
  /** The map's content. */
  map: Buffer;
}

export interface ScanResult {
  artifacts: Artifact[];
  /** `.js` files with no sourceMappingURL comment. */
  withoutMap: string[];
  /** `.js` files whose sourceMappingURL points to a file that does not exist. */
  missingMap: { jsPath: string; expected: string }[];
  /** `.map` files no `.js` refers to (wrong --url-prefix? stale build?). */
  orphanMaps: string[];
}

const JS = /\.(m|c)?js$/;
// The last sourceMappingURL comment wins (bundlers may leave earlier ones in).
const SOURCE_MAPPING_URL = /\/[/*][#@]\s*sourceMappingURL=([^\s'"*]+)\s*(?:\*\/)?\s*$/gm;

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) await walk(p, out);
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

const exists = (p: string) =>
  stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

/** Join an URL prefix (`~/assets`, `https://cdn.example/app`) and a relative path. */
export function artifactName(urlPrefix: string, relPath: string): string {
  const prefix = urlPrefix.replace(/\/+$/, '');
  const path = relPath.split(sep).join('/');
  return `${prefix}/${path}`;
}

/**
 * Pair every minified file under `root` with its source map, through the `sourceMappingURL`
 * comment (not by file name: bundlers name maps freely).
 */
export async function scan(root: string, urlPrefix: string): Promise<ScanResult> {
  const files = await walk(resolve(root));
  const result: ScanResult = { artifacts: [], withoutMap: [], missingMap: [], orphanMaps: [] };
  const usedMaps = new Set<string>();
  for (const jsPath of files.filter((f) => JS.test(f)).sort()) {
    const code = await readFile(jsPath, 'utf8');
    const url = [...code.matchAll(SOURCE_MAPPING_URL)].at(-1)?.[1];
    const name = artifactName(urlPrefix, relative(resolve(root), jsPath));
    if (!url) {
      result.withoutMap.push(jsPath);
      continue;
    }
    const inline = /^data:application\/json[^,]*;base64,(.+)$/.exec(url);
    if (inline) {
      result.artifacts.push({ jsPath, name, map: Buffer.from(inline[1] ?? '', 'base64') });
      continue;
    }
    if (/^[a-z]+:/i.test(url)) {
      result.missingMap.push({ jsPath, expected: url }); // remote map: not on disk
      continue;
    }
    const mapPath = resolve(dirname(jsPath), decodeURIComponent(url.replace(/[?#].*$/, '')));
    if (!(await exists(mapPath))) {
      result.missingMap.push({ jsPath, expected: mapPath });
      continue;
    }
    usedMaps.add(mapPath);
    result.artifacts.push({ jsPath, name, mapPath, map: await readFile(mapPath) });
  }
  result.orphanMaps = files.filter((f) => f.endsWith('.map') && !usedMaps.has(f)).sort();
  return result;
}
