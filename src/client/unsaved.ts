const prefix = "reader-unsaved:";

/** Text the reader typed but has not saved. It stays in this browser until it is saved or discarded. */
export function readUnsaved<Value>(key: string): Value | null {
  try {
    return JSON.parse(localStorage.getItem(prefix + key) ?? "null") as Value | null;
  } catch {
    return null;
  }
}

/** The keys in use that begin in this way. */
export function unsavedKeys(start: string) {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix + start)).map((key) => key.slice(prefix.length));
  } catch {
    return [];
  }
}

export function writeUnsaved(key: string, value: object | string | null) {
  try {
    const empty = value === null || value === "" || (typeof value === "object" && Object.keys(value).length === 0);
    if (empty) localStorage.removeItem(prefix + key);
    else localStorage.setItem(prefix + key, JSON.stringify(value));
  } catch {
    // Storage can be full or turned off. Typing must still work.
  }
}
