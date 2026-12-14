const key = "reader-opened-from";

/** The list a paper was opened from, so the reader can lead back to it and on to the next paper. */
export interface OpenedFrom { label: string; href: string; papers: { id: string; title: string }[] }

export function rememberList({ label, href, papers }: OpenedFrom) {
  try {
    sessionStorage.setItem(key, JSON.stringify({ label, href, papers: papers.map(({ id, title }) => ({ id, title: title.slice(0, 200) })) }));
  } catch {
    // Moving between papers is a convenience. The library link still works.
  }
}

export function openedFrom(paperId: string): { list: OpenedFrom; at: number } | null {
  try {
    const list = JSON.parse(sessionStorage.getItem(key) ?? "null") as OpenedFrom | null;
    const at = list?.papers.findIndex(({ id }) => id === paperId) ?? -1;
    // The Library was at / before M36.
    if (list?.label === "Library") list.href = list.href.replace(/^\/(?=\?|$)/, "/library");
    return list && at >= 0 ? { list, at } : null;
  } catch {
    return null;
  }
}
