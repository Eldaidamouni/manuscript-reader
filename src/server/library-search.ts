import { sql } from 'drizzle-orm'
import { closestHits, findWords, matchesBeginnings, searchTerms, type PaperMatches } from '../shared/search'
import type { ReaderDatabase } from './database'

/** Quote each word as an FTS literal. Operators and punctuation cannot alter the search. */
export const ftsExpression = (query: string) =>
  searchTerms(query).map((term) => `"${term}"${matchesBeginnings(term) ? '*' : ''}`).join(' AND ')

/** Rejoin a word broken at a line end when the page or the search has the whole word. Otherwise its hyphen may belong to it. */
function readable(text: string, terms: string[]) {
  const words = new Set(text.toLowerCase().match(/\p{L}+/gu) ?? [])
  return text.replace(/(\p{L}+)-[^\S\n]*\n\s*(\p{L}+)/gu, (_, start: string, end: string) =>
    words.has((start + end).toLowerCase()) || findWords(start + end, terms).length > 0 ? start + end : `${start}-${end}`)
    .replace(/\s+/gu, ' ').trim()
}

/** The sentence around the best group of matches, cut at whole words. */
export function excerpt(raw: string, terms: string[]) {
  const text = readable(raw, terms)
  const hits = findWords(text, terms)
  const group = closestHits(hits, 160)
  if (!group.length) return null
  const [first, last] = [group[0].start, group[group.length - 1].end]
  const ends = [...text.slice(Math.max(0, first - 140), first).matchAll(/[.!?][\])”"]?\s+(?=[\p{Lu}\d])/gu)].at(-1)
  let start = ends ? Math.max(0, first - 140) + ends.index + ends[0].length : Math.max(0, first - 90)
  const cutStart = !ends && start > 0
  if (cutStart) start = Math.min(first, text.indexOf(' ', start) + 1 || first)
  const stop = /[.!?](?=\s+[\p{Lu}\d]|$)/u.exec(text.slice(last, last + 140))
  let end = stop ? last + stop.index + 1 : Math.min(text.length, last + 110)
  const cutEnd = !stop && end < text.length
  if (cutEnd) end = Math.max(last, text.lastIndexOf(' ', end))

  const parts: { text: string; hit: boolean }[] = []
  const add = (value: string, hit: boolean) => { if (value) parts.push({ text: value, hit }) }
  let at = start
  if (cutStart) add('…', false)
  for (const hit of hits) {
    if (hit.start < at || hit.end > end) continue
    add(text.slice(at, hit.start), false)
    add(text.slice(hit.start, hit.end), true)
    at = hit.end
  }
  add(text.slice(at, end) + (cutEnd ? '…' : ''), false)
  return { parts, hits: hits.length, exact: group.some(({ exact }) => exact), terms: new Set(group.map(({ term }) => term)).size }
}

interface Row {
  kind: 'paper' | 'page' | 'note'; paperId: string; title: string
  pageNumber: number | null; text: string | null; note: string | null; highlightId: string | null; notePage: number | null
}

/** Where each paper matches, best papers first: in the title, then with the exact words, then on the most pages. */
export function searchPapers(db: ReaderDatabase, query: string): PaperMatches[] {
  const expression = ftsExpression(query)
  if (!expression) return []
  const terms = searchTerms(query)
  const rows = db.all<Row>(sql`
    SELECT f.source_kind AS kind, f.paper_id AS paperId, papers.title AS title, pages.page_number AS pageNumber, pages.text AS text,
      notes.body_md AS note, notes.highlight_id AS highlightId, notes.page_number AS notePage
    FROM library_fts AS f JOIN papers ON papers.id = f.paper_id AND papers.deleted_at IS NULL
    LEFT JOIN pages ON f.source_kind = 'page' AND pages.id = f.source_id
    LEFT JOIN notes ON f.source_kind = 'note' AND notes.id = f.source_id
    WHERE library_fts MATCH ${expression}`)
  const papers = new Map<string, { title: number; found: { place: PaperMatches['places'][number]; rank: number[] }[] }>()
  for (const row of rows) {
    const paper = papers.get(row.paperId) ?? { title: 0, found: [] }
    papers.set(row.paperId, paper)
    if (row.kind === 'paper') { paper.title = findWords(row.title, terms).some(({ exact }) => exact) ? 2 : 1; continue }
    const match = excerpt((row.kind === 'page' ? row.text : row.note) ?? '', terms)
    if (!match) continue
    paper.found.push({
      place: { kind: row.kind, pageNumber: row.kind === 'page' ? row.pageNumber : row.notePage, highlightId: row.highlightId, parts: match.parts },
      rank: [match.terms, Number(match.exact), match.hits],
    })
  }
  const compare = (left: number[], right: number[]) => left.reduce((order, value, index) => order || right[index] - value, 0)
  return [...papers].map(([paperId, { title, found }]) => {
    found.sort((left, right) => compare(left.rank, right.rank) || (left.place.pageNumber ?? 0) - (right.place.pageNumber ?? 0))
    const count = (kind: 'page' | 'note') => found.filter(({ place }) => place.kind === kind).length
    return {
      order: [title, ...(found[0]?.rank.slice(0, 2) ?? [0, 0]), found.length],
      match: { paperId, pages: count('page'), notes: count('note'), places: found.slice(0, 3).map(({ place }) => place) },
    }
  }).sort((left, right) => compare(left.order, right.order)).map(({ match }) => match)
}
