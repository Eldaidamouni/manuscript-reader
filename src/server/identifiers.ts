export function normalizeDoi(doi: string) {
  return doi.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:\s*)/i, '').toLowerCase()
}

export function isDoi(doi: string) {
  return /^10\.\d{4,9}\/[^\s\p{Cc}]+$/u.test(doi)
}

export function normalizePmid(input: string) {
  return input.trim().replace(/^(?:pmid\s*:\s*|https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/)/i, '')
    .replace(/\/$/, '').replace(/^0+(?=\d)/, '')
}

export function isPmid(pmid: string) {
  return /^[1-9]\d{0,11}$/.test(pmid)
}

export function normalizeTitle(title: string) {
  return title.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu)?.join(' ') ?? ''
}
