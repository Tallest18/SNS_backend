/**
 * CSV reading and writing (RFC 4180), for audience import/export and guest lists.
 *
 * Writing is safe to open in Excel or Google Sheets: a cell that starts with = + - @ (or a tab)
 * would run as a formula there, so it gets a leading apostrophe ("CSV injection"). A guest can type
 * anything as their name; it must never run on the host's laptop.
 */

export class CsvError extends Error {}

/** Splits CSV text into rows of cells. Handles quotes, commas and line breaks inside quotes, and BOMs. */
export function parseCsv(input: string, options: { maxRows: number }): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  const endRow = () => {
    row.push(cell);
    cell = '';
    // Skip blank lines (Excel often leaves some at the end).
    if (row.some((value) => value.trim() !== '')) rows.push(row);
    row = [];
    if (rows.length > options.maxRows) throw new CsvError(`The file has more than ${options.maxRows} rows`);
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (char === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
    } else if (char === delimiter) {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else cell += char;
  }
  if (quoted) throw new CsvError('A quoted value is never closed. Export the file again as CSV.');
  if (cell !== '' || row.length > 0) endRow();
  return rows;
}

/** Comma, semicolon (Excel in some languages) or tab: whichever the header line uses most. */
function detectDelimiter(text: string): string {
  const header = text.slice(0, text.search(/[\r\n]/) === -1 ? undefined : text.search(/[\r\n]/));
  const count = (char: string) => header.split(char).length - 1;
  return [',', ';', '\t'].reduce((best, char) => (count(char) > count(best) ? char : best), ',');
}

const FORMULA_START = /^[=+\-@\t\r]/;
/** "+234 803 123 4567" and "-5" are data, not formulas. */
const PLAIN_NUMBER = /^[+-]?[\d .,()]+$/;

export function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  let text = String(value);
  if (typeof value === 'string' && FORMULA_START.test(text) && !PLAIN_NUMBER.test(text)) text = `'${text}`;
  return /[",;\r\n\t]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

export type CsvValue = string | number | boolean | null | undefined;

/** UTF-8 with a BOM, so Excel shows ₦, emoji and accents correctly. */
export function toCsv(header: string[], rows: CsvValue[][]): string {
  return '\uFEFF' + [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
