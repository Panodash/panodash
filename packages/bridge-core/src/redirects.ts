/**
 * Which extension auth windows the bridge will send an OAuth result to.
 * Anything else would make the bridge an open redirector, and would let
 * an unrelated extension run OAuth through the operator's provider apps.
 */

const SAFE_PATH = /^\/[\w\-./?=&%]*$/;
const ANY_CHROME_EXTENSION = /^https:\/\/[a-p]{32}\.chromiumapp\.org$/;
const LOCALHOST = /^http:\/\/localhost(:\d{1,5})?$/;

function parse(url: string): { origin: string; rest: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.hash) return null;
  const rest = url.slice(parsed.origin.length);
  // Compare against what was sent, not a normalized form, so nothing the
  // parser would rewrite (backslashes, control characters) slips through.
  if (!url.startsWith(parsed.origin) || !SAFE_PATH.test(rest)) return null;
  return { origin: parsed.origin, rest };
}

/** The default policy: any Chrome extension's identity redirect, and
 * localhost during development. */
export function isAllowedExtensionRedirect(url: string): boolean {
  const parsed = parse(url);
  return !!parsed && (ANY_CHROME_EXTENSION.test(parsed.origin) || LOCALHOST.test(parsed.origin));
}

/**
 * Build the redirect check for a bridge. With `allowed` set, only those
 * exact origins pass — one per published extension build, for example
 * `https://<extension-id>.chromiumapp.org` — and localhost is refused
 * unless it is listed. Throws on an entry that is not a bare origin.
 */
export function createRedirectPolicy(allowed?: readonly string[]): (url: string) => boolean {
  if (!allowed) return isAllowedExtensionRedirect;
  const origins = new Set<string>();
  for (const entry of allowed) {
    let origin: string;
    try {
      origin = new URL(entry).origin;
    } catch {
      throw new Error(`Allowed extension redirect '${entry}' is not a URL`);
    }
    const bare = entry.replace(/\/+$/, '');
    if (origin === 'null' || bare !== origin) {
      throw new Error(`Allowed extension redirect '${entry}' must be an origin such as https://<id>.chromiumapp.org`);
    }
    if (!origin.startsWith('https://') && !LOCALHOST.test(origin)) {
      throw new Error(`Allowed extension redirect '${entry}' must use https (or http://localhost)`);
    }
    origins.add(origin);
  }
  return (url) => {
    const parsed = parse(url);
    return !!parsed && origins.has(parsed.origin);
  };
}
