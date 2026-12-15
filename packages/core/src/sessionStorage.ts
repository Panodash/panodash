/**
 * Key-value storage that lasts only for the browser session:
 * `chrome.storage.session`, which Chrome keeps in memory, never writes to
 * disk, and clears when the browser closes. Every tab and the service
 * worker share it.
 *
 * Outside the extension (`npm run dev` in a plain tab, tests) it falls back
 * to a map in this module, which is per page and equally short-lived.
 */

const memory = new Map<string, unknown>();

function area(): chrome.storage.StorageArea | undefined {
  return typeof chrome !== 'undefined' ? chrome.storage?.session : undefined;
}

export async function sessionGet<T>(key: string): Promise<T | undefined> {
  const session = area();
  if (session) return (await session.get(key))[key] as T | undefined;
  return memory.get(key) as T | undefined;
}

export async function sessionSet(key: string, value: unknown): Promise<void> {
  const session = area();
  if (session) await session.set({ [key]: value });
  else memory.set(key, value);
}

export async function sessionRemove(key: string): Promise<void> {
  const session = area();
  if (session) await session.remove(key);
  else memory.delete(key);
}
