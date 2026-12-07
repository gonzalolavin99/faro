/** Tiny user-agent parser: name + major version of the browser and OS. Good enough for grouping tags. */
export function parseUserAgent(ua: string): {
  browser?: { name: string; version?: string };
  os?: { name: string; version?: string };
} {
  const out: ReturnType<typeof parseUserAgent> = {};
  const b =
    /(Edg|OPR|SamsungBrowser|FxiOS|CriOS)\/(\d+)/.exec(ua) ??
    /(Firefox|Chrome)\/(\d+)/.exec(ua) ??
    (/Version\/(\d+).*Safari/.exec(ua)
      ? ['', 'Safari', /Version\/(\d+)/.exec(ua)?.[1] ?? '']
      : null);
  if (b) {
    const names: Record<string, string> = {
      Edg: 'Edge',
      OPR: 'Opera',
      SamsungBrowser: 'Samsung Internet',
      FxiOS: 'Firefox',
      CriOS: 'Chrome',
    };
    const name = b[1] ?? '';
    out.browser = { name: names[name] ?? name, version: b[2] ?? '' };
  }
  const os: [RegExp, string][] = [
    [/Windows NT/, 'Windows'],
    [/iPhone|iPad|iPod/, 'iOS'],
    [/Mac OS X/, 'macOS'],
    [/Android/, 'Android'],
    [/CrOS/, 'ChromeOS'],
    [/Linux/, 'Linux'],
  ];
  const found = os.find(([re]) => re.test(ua));
  if (found) out.os = { name: found[1] };
  return out;
}

/** CSS-like description of an element: never its text content (privacy). */
export function describeElement(el: Element | null, depth = 3): string {
  const parts: string[] = [];
  for (
    let node = el, i = 0;
    node && i < depth && node.nodeType === 1 && node.tagName !== 'BODY' && node.tagName !== 'HTML';
    node = node.parentElement, i++
  ) {
    let part = node.tagName.toLowerCase();
    if (node.id) part += `#${node.id}`;
    const classes =
      typeof node.className === 'string' ? node.className.trim().split(/\s+/).slice(0, 3) : [];
    for (const c of classes) if (c) part += `.${c}`;
    for (const attr of ['data-testid', 'name', 'aria-label', 'type']) {
      const v = node.getAttribute(attr);
      if (v) {
        part += `[${attr}="${v.slice(0, 40)}"]`;
        break;
      }
    }
    parts.unshift(part);
  }
  return parts.join(' > ');
}

/** Path + no query/hash: query strings often carry tokens or personal data. */
export function stripQuery(url: string): string {
  const i = url.search(/[?#]/);
  return i === -1 ? url : url.slice(0, i);
}
