import type { JournalEntryData } from "@/components/journal/JournalEntry";

/**
 * What the user writes in an entry's editor, as opposed to what the app adds
 * (a dream reflection, analysis, a new time). An edit begun on one version is
 * saved over a newer one when only the app's parts differ, and as a copy when
 * the user's parts do.
 */
function editableParts(entry: JournalEntryData): unknown[] {
  if (entry.type === "note") return [entry.title || "", entry.body || "", entry.tags || []];
  const isDream = entry.type === "dream";
  return [
    entry.title || "",
    entry.body || "",
    entry.tags || [],
    entry.images || [],
    entry.date ? new Date(entry.date).getTime() : null,
    isDream,
    isDream ? sortKeys(entry.dream ?? { feelings: [] }) : [entry.mood || "okay", entry.activities || []],
  ];
}

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
};

/** True when the user's parts of two versions of an entry are the same. */
export function sameEditableContent(a: JournalEntryData, b: JournalEntryData): boolean {
  if ((a.type === "note") !== (b.type === "note")) return false;
  return JSON.stringify(editableParts(a)) === JSON.stringify(editableParts(b));
}

// Two independent 53-bit string hashes (cyrb53).
function cyrb53(text: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * A short fingerprint of the user's parts of an entry, kept with a draft so
 * that, when the draft comes back, the entry can be checked for changes made
 * elsewhere meanwhile. Stored only inside the draft, encrypted with it.
 */
export function editableSignature(entry: JournalEntryData): string {
  const text = (entry.type === "note" ? "n" : "j") + JSON.stringify(editableParts(entry));
  return `${cyrb53(text, 1)}.${cyrb53(text, 2)}`;
}
