/** No PII or secrets in logs (Section 3A.4): the redaction safety net catches the common fields. */
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS } from './logger.js';

describe('log redaction', () => {
  it('redacts phones, emails, passwords, codes, tokens and auth headers', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink);

    log.info(
      {
        phone: '+2348031234567',
        password: 'hunter2-hunter2',
        details: { email: 'tolu@example.com', code: '123456', refreshToken: 'rt-secret' },
        req: { headers: { authorization: 'Bearer eyJ-secret', cookie: 'sns_rt=cookie-secret' } },
      },
      'test entry',
    );

    const output = lines.join('');
    expect(output).toContain('test entry');
    expect(output).toContain('[REDACTED]');
    for (const secret of [
      '2348031234567',
      'hunter2',
      'tolu@example.com',
      '123456',
      'rt-secret',
      'eyJ-secret',
      'cookie-secret',
    ]) {
      expect(output).not.toContain(secret);
    }
  });
});
