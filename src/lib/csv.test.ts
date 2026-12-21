/** CSV parsing and formula-injection-safe writing. */
import { describe, expect, it } from 'vitest';
import { CsvError, csvCell, parseCsv, toCsv } from './csv.js';

const limits = { maxRows: 10 };

describe('parseCsv', () => {
  it('handles quotes, commas and line breaks inside quotes, CRLF, BOM and blank lines', () => {
    const text = '\uFEFFname,notes\r\n"Obi, Ada","said ""hi""\nthen left"\r\n\r\nTolu,\r\n';
    expect(parseCsv(text, limits)).toEqual([
      ['name', 'notes'],
      ['Obi, Ada', 'said "hi"\nthen left'],
      ['Tolu', ''],
    ]);
  });

  it.each([';', '\t'])('detects %j as the separator', (separator) => {
    expect(parseCsv(`name${separator}phone\nAda${separator}0803`, limits)).toEqual([
      ['name', 'phone'],
      ['Ada', '0803'],
    ]);
  });

  it('refuses files that are too long or broken', () => {
    expect(() => parseCsv('a\n'.repeat(12), limits)).toThrow(CsvError);
    expect(() => parseCsv('name\n"Ada', limits)).toThrow(CsvError);
  });
});

describe('toCsv', () => {
  it.each(['=HYPERLINK("http://evil.com","Win")', '+cmd|calc', '-2+3+cmd', '@SUM(A1)', '\t=1'])(
    'never lets %j run as a formula in a spreadsheet',
    (name) => {
      expect(csvCell(name).replace(/^"/, '').startsWith("'")).toBe(true);
    },
  );

  it('keeps phone numbers readable and round-trips', () => {
    expect(csvCell('+234 803 123 4567')).toBe('+234 803 123 4567');
    const csv = toCsv(
      ['name', 'spent'],
      [
        ['Obi, "Ada"', 5000],
        [null, undefined],
      ],
    );
    expect(parseCsv(csv, limits)).toEqual([
      ['name', 'spent'],
      ['Obi, "Ada"', '5000'],
    ]);
  });
});
