import { evidenceColumns } from '../shared/evidence'
import type { EvidenceRow } from '../shared/evidence'
import type { SummaryFieldKey, SummaryFields } from '../shared/projects'
import { createZip, xmlText } from './zip'

export interface EvidenceExport {
  heading: string
  columns: SummaryFieldKey[]
  rows: (EvidenceRow & { fields: SummaryFields })[]
  confirmedOnly: boolean
}

export const unconfirmedMark = '[Not confirmed]'
const unconfirmedNote = `${unconfirmedMark} marks a value that Claude suggested from the paper and nobody has confirmed. Check it before use.`
export const abstractMark = '[Abstract only]'
const abstractNote = `${abstractMark} marks a value Claude read from the abstract, not the full paper.`
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const relationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
const officeRelationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const contentTypes = (overrides: [string, string][]) => declaration +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  overrides.map(([part, type]) => `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join('') +
  '</Types>'
const relations = (items: [string, string][]) => declaration + `<Relationships xmlns="${relationships}">` +
  items.map(([type, target], index) => `<Relationship Id="rId${index + 1}" Type="${officeRelationship}/${type}" Target="${target}"/>`).join('') +
  '</Relationships>'

/** The value to print, with a mark when nobody has confirmed it, and one when it comes from the abstract only. */
function printed(row: EvidenceRow, key: SummaryFieldKey, confirmedOnly: boolean) {
  const cell = row.cells[key]
  if (!cell || (confirmedOnly && cell.status !== 'confirmed')) return { text: '', unconfirmed: false, abstract: false }
  return { text: cell.text, unconfirmed: cell.status !== 'confirmed', abstract: cell.source === 'abstract' }
}

const marked = ({ text, unconfirmed, abstract }: ReturnType<typeof printed>) =>
  [unconfirmed ? unconfirmedMark : '', abstract ? abstractMark : '', text].filter(Boolean).join(' ')

const columnName = (index: number): string =>
  (index >= 26 ? columnName(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + (index % 26))

type Cell = { value: string | number | null; style?: number }

function sheetXml(header: string[], widths: number[], rows: Cell[][], frozenColumns: number) {
  const line = (cells: Cell[], rowNumber: number) => `<row r="${rowNumber}">` + cells.map(({ value, style = 1 }, index) => {
    const position = `r="${columnName(index)}${rowNumber}" s="${style}"`
    if (value === null || value === '') return `<c ${position}/>`
    // Inline strings stay text, so a value such as "=1+1" or "1-3" is never a formula or a date.
    return typeof value === 'number' ? `<c ${position}><v>${value}</v></c>`
      : `<c ${position} t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`
  }).join('') + '</row>'
  const corner = `${columnName(frozenColumns)}2`
  const pane = frozenColumns
    ? `<pane xSplit="${frozenColumns}" ySplit="1" topLeftCell="${corner}" activePane="bottomRight" state="frozen"/>`
    : `<pane ySplit="1" topLeftCell="${corner}" activePane="bottomLeft" state="frozen"/>`
  return declaration + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
    `<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>` +
    `<cols>${widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>` +
    `<sheetData>${[header.map((value): Cell => ({ value, style: 2 })), ...rows].map((cells, index) => line(cells, index + 1)).join('')}</sheetData>` +
    `<autoFilter ref="A1:${columnName(header.length - 1)}${rows.length + 1}"/>` +
    '<pageSetup orientation="landscape" fitToHeight="0"/></worksheet>'
}

const columnWidths: Partial<Record<SummaryFieldKey, number>> = { studyDesign: 30, sampleSize: 30, effect: 55, adjustment: 45 }

export function evidenceWorkbook({ columns, rows, confirmedOnly }: EvidenceExport) {
  const table = sheetXml(
    ['Study', 'Title', 'Journal', 'Year', 'DOI', ...columns.map((key) => evidenceColumns[key])],
    [24, 40, 24, 8, 26, ...columns.map((key) => columnWidths[key] ?? 36)],
    rows.map((row) => [
      { value: row.study }, { value: row.title }, { value: row.journal }, { value: row.year }, { value: row.doi },
      ...columns.map((key): Cell => {
        const value = printed(row, key, confirmedOnly)
        return { value: value.text && marked(value), ...(value.unconfirmed ? { style: 3 } : {}) }
      }),
    ]), 1)
  const sources = rows.flatMap((row) => columns.flatMap((key): Cell[][] => {
    const { text, unconfirmed } = printed(row, key, confirmedOnly)
    if (!text) return []
    const field = row.fields[key]
    const quotes = field?.evidence?.length ? field.evidence : [{ quote: '', pageNumber: field?.pageNumber ?? null }]
    // A quote from the abstract has no page.
    return quotes.map(({ quote, pageNumber }) => [
      { value: row.study }, { value: row.title }, { value: evidenceColumns[key] }, { value: unconfirmed ? 'Not confirmed' : 'Confirmed', style: unconfirmed ? 3 : 1 },
      { value: pageNumber ?? (field?.source === 'abstract' ? 'Abstract' : null) }, { value: quote }, { value: unconfirmed ? field?.warning ?? '' : '' },
    ])
  }))
  const font = (extra = '') => `<font>${extra}<sz val="11"/><name val="Calibri"/></font>`
  const alignment = '<alignment vertical="top" wrapText="1"/>'
  const styles = declaration + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<fonts count="3">${font()}${font('<b/>')}<font><sz val="11"/><color rgb="FF8A4B00"/><name val="Calibri"/></font></fonts>` +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EDF4"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">${alignment}</xf>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">${alignment}</xf>` +
    `<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1">${alignment}</xf>` +
    '</cellXfs></styleSheet>'
  return createZip([
    { name: '[Content_Types].xml', data: contentTypes([
      ['/xl/workbook.xml', 'spreadsheetml.sheet.main'], ['/xl/worksheets/sheet1.xml', 'spreadsheetml.worksheet'],
      ['/xl/worksheets/sheet2.xml', 'spreadsheetml.worksheet'], ['/xl/styles.xml', 'spreadsheetml.styles'],
    ]) },
    { name: '_rels/.rels', data: relations([['officeDocument', 'xl/workbook.xml']]) },
    { name: 'xl/workbook.xml', data: declaration +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${officeRelationship}"><sheets>` +
      '<sheet name="Evidence table" sheetId="1" r:id="rId1"/><sheet name="Sources" sheetId="2" r:id="rId2"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: relations([
      ['worksheet', 'worksheets/sheet1.xml'], ['worksheet', 'worksheets/sheet2.xml'], ['styles', 'styles.xml'],
    ]) },
    { name: 'xl/styles.xml', data: styles },
    { name: 'xl/worksheets/sheet1.xml', data: table },
    { name: 'xl/worksheets/sheet2.xml', data: sheetXml(
      ['Study', 'Title', 'Column', 'Status', 'Page', 'Quote from the paper', 'What to check'], [24, 40, 18, 16, 8, 80, 50], sources, 0) },
  ])
}

type Run = { text: string; bold?: boolean; italic?: boolean; color?: string; size?: number }

function paragraph(runs: Run[], { after = 0, style = '' } = {}) {
  const properties = `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}<w:spacing w:before="0" w:after="${after}"/></w:pPr>`
  return `<w:p>${properties}${runs.map(({ text, bold, italic, color, size = 18 }) => '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>' +
    (bold ? '<w:b/>' : '') + (italic ? '<w:i/>' : '') + (color ? `<w:color w:val="${color}"/>` : '') +
    `<w:sz w:val="${size}"/></w:rPr>` +
    text.split(/\r?\n/).map((part) => `<w:t xml:space="preserve">${xmlText(part)}</w:t>`).join('<w:br/>') + '</w:r>').join('')}</w:p>`
}

export function evidenceDocument({ heading, columns, rows, confirmedOnly }: EvidenceExport) {
  const usable = 14400
  const weights = [1.3, ...columns.map((key) => key === 'effect' ? 1.8 : key === 'studyDesign' || key === 'sampleSize' ? 1.1 : 1.3)]
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const widths = weights.map((weight) => Math.floor(usable * weight / total))
  const tableCell = (index: number, content: string, shaded = false) =>
    `<w:tc><w:tcPr><w:tcW w:w="${widths[index]}" w:type="dxa"/>${shaded ? '<w:shd w:val="clear" w:color="auto" w:fill="E8EDF4"/>' : ''}</w:tcPr>${content}</w:tc>`
  const header = ['Study', ...columns.map((key) => evidenceColumns[key])]
  let hasUnconfirmed = false
  let hasAbstract = false
  const body = rows.map((row) => {
    const source = [row.title, row.journal].filter(Boolean).join('. ')
    const cells = columns.map((key, index) => {
      const { text, unconfirmed, abstract } = printed(row, key, confirmedOnly)
      hasUnconfirmed ||= unconfirmed
      hasAbstract ||= abstract
      return tableCell(index + 1, paragraph([
        ...(unconfirmed ? [{ text: `${unconfirmedMark} `, bold: true, color: '8A4B00' }] : []),
        ...(abstract ? [{ text: `${abstractMark} `, bold: true, color: '555555' }] : []), { text },
      ]))
    })
    return `<w:tr>${tableCell(0, paragraph([{ text: row.study, bold: true }]) +
      (source && row.title !== row.study ? paragraph([{ text: source, size: 16, color: '555555' }]) : ''))}${cells.join('')}</w:tr>`
  })
  const border = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFC5CE"/>`
  const document = declaration + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraph([{ text: heading, bold: true, size: 28 }], { after: 160, style: 'Heading1' }) +
    `<w:tbl><w:tblPr><w:tblW w:w="${widths.reduce((sum, width) => sum + width, 0)}" w:type="dxa"/>` +
    `<w:tblBorders>${['top', 'bottom', 'insideH'].map(border).join('')}</w:tblBorders><w:tblLayout w:type="fixed"/>` +
    '<w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="90" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr>' +
    `<w:tblGrid>${widths.map((width) => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>` +
    `<w:tr><w:trPr><w:tblHeader/></w:trPr>${header.map((label, index) => tableCell(index, paragraph([{ text: label, bold: true }]), true)).join('')}</w:tr>` +
    body.join('') + '</w:tbl>' +
    paragraph(hasUnconfirmed ? [{ text: unconfirmedNote, italic: true, size: 16 }] : []) +
    (hasAbstract ? paragraph([{ text: abstractNote, italic: true, size: 16 }]) : '') +
    '<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>' +
    '<w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr></w:body></w:document>'
  const styles = declaration + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="18"/></w:rPr></w:rPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style></w:styles>'
  return createZip([
    { name: '[Content_Types].xml', data: contentTypes([
      ['/word/document.xml', 'wordprocessingml.document.main'], ['/word/styles.xml', 'wordprocessingml.styles'],
      ['/word/settings.xml', 'wordprocessingml.settings'],
    ]) },
    { name: '_rels/.rels', data: relations([['officeDocument', 'word/document.xml']]) },
    { name: 'word/document.xml', data: document },
    { name: 'word/_rels/document.xml.rels', data: relations([['styles', 'styles.xml'], ['settings', 'settings.xml']]) },
    { name: 'word/styles.xml', data: styles },
    // Without this setting, Word opens the file in Compatibility Mode.
    { name: 'word/settings.xml', data: declaration + '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:compat>' +
      '<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>' },
  ])
}
