/** `@panodash/core/storage` falls back to localStorage outside the extension. */
export function memoryLocalStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
    key: (index: number) => [...items.keys()][index] ?? null,
    keys: () => [...items.keys()],
    get length() {
      return items.size;
    },
  };
}

/** Stands in for `chrome.storage.session`. */
export function memorySessionArea() {
  const items = new Map<string, unknown>();
  return {
    items,
    get: async (key: string) => (items.has(key) ? { [key]: items.get(key) } : {}),
    set: async (entries: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(entries)) items.set(key, structuredClone(value));
    },
    remove: async (key: string) => void items.delete(key),
  };
}
