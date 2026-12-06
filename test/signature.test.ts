import { describe, expect, it } from 'vitest';

import { sign, verify } from '../src/domain/signature.js';
import fixture from './fixtures/signed-request.json' with { type: 'json' };

const secret = 'test-secret';
const body = '{"id":"d-1","event":"order.paid","data":{"total":42}}';
const now = 1_800_000_000;

describe('sign / verify', () => {
  it('accepts a signature it produced', () => {
    expect(verify(
      secret,
      body,
      sign(
        secret,
        body,
        now,
      ),
      { nowSeconds: now },
    )).toBe(true);
  });

  it('puts the timestamp and the digest in the header', () => {
    expect(sign(
      secret,
      body,
      now,
    )).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
  });

  it('rejects a tampered body', () => {
    const header = sign(
      secret,
      body,
      now,
    );

    expect(verify(
      secret,
      body.replace(
        '42',
        '4200',
      ),
      header,
      { nowSeconds: now },
    )).toBe(false);
  });

  it('rejects a different secret', () => {
    expect(verify(
      'other-secret',
      body,
      sign(
        secret,
        body,
        now,
      ),
      { nowSeconds: now },
    )).toBe(false);
  });

  it('rejects a replay older than the tolerance', () => {
    const header = sign(
      secret,
      body,
      now,
    );

    expect(verify(
      secret,
      body,
      header,
      { nowSeconds: now + 301 },
    )).toBe(false);

    expect(verify(
      secret,
      body,
      header,
      { nowSeconds: now + 299 },
    )).toBe(true);
  });

  it('rejects malformed headers', () => {
    expect(verify(
      secret,
      body,
      'garbage',
      { nowSeconds: now },
    )).toBe(false);

    expect(verify(
      secret,
      body,
      `t=${now}`,
      { nowSeconds: now },
    )).toBe(false);

    expect(verify(
      secret,
      body,
      `t=${now},v1=zz`,
      { nowSeconds: now },
    )).toBe(false);
  });
});

describe('verify during a secret rotation', () => {
  const current = 'current-secret';
  const previous = 'previous-secret';

  const header = sign(
    [
      current,
      previous,
    ],
    body,
    now,
  );

  it('puts one v1 entry per secret, current first', () => {
    const entries = header.split(',');

    expect(entries).toHaveLength(3);

    expect(entries[1]).toBe(sign(
      current,
      body,
      now,
    ).split(',')[1]);

    expect(entries[2]).toBe(sign(
      previous,
      body,
      now,
    ).split(',')[1]);
  });

  it.each([
    current,
    previous,
  ])('accepts a receiver holding either secret (%s)', (receiverSecret) => {
    expect(verify(
      receiverSecret,
      body,
      header,
      { nowSeconds: now },
    )).toBe(true);
  });

  it('refuses a receiver holding a third secret', () => {
    expect(verify(
      'third-secret',
      body,
      header,
      { nowSeconds: now },
    )).toBe(false);
  });

  it('refuses a stale timestamp even when an entry matches', () => {
    expect(verify(
      previous,
      body,
      header,
      { nowSeconds: now + 301 },
    )).toBe(false);
  });

  it('refuses a tampered body under both secrets', () => {
    for (const receiverSecret of [
      current,
      previous,
    ]) {
      expect(verify(
        receiverSecret,
        `${body} `,
        header,
        { nowSeconds: now },
      )).toBe(false);
    }
  });

  it('refuses a header with two timestamps', () => {
    expect(verify(
      current,
      body,
      `t=${now},${header}`,
      { nowSeconds: now },
    )).toBe(false);
  });

  it('keeps a receiver working across a whole rotation', () => {
    const oldSecret = 'secret-2026-06';
    const newSecret = 'secret-2026-12';

    const sentBefore = sign(
      oldSecret,
      body,
      now,
    );

    const sentDuring = sign(
      [
        newSecret,
        oldSecret,
      ],
      body,
      now,
    );

    const sentAfter = sign(
      newSecret,
      body,
      now,
    );

    const accepts = (
      receiverSecret: string,
      received: string,
    ) => verify(
      receiverSecret,
      body,
      received,
      { nowSeconds: now },
    );

    // The receiver moves from the old secret to the new one while both are being sent.
    expect([
      accepts(
        oldSecret,
        sentBefore,
      ),
      accepts(
        oldSecret,
        sentDuring,
      ),
      accepts(
        newSecret,
        sentDuring,
      ),
      accepts(
        newSecret,
        sentAfter,
      ),
    ]).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });
});

describe('the shared signed-request fixture', () => {
  const header = fixture.headers['X-Webhook-Signature'];

  it('is exactly what sign produces with the current and previous secrets', () => {
    expect(sign(
      [
        fixture.secrets.current,
        fixture.secrets.previous,
      ],
      fixture.body,
      fixture.timestamp,
    )).toBe(header);
  });

  it('verifies with either secret and not with an unrelated one', () => {
    const accepts = (receiverSecret: string) => verify(
      receiverSecret,
      fixture.body,
      header,
      { nowSeconds: fixture.timestamp },
    );

    expect([
      accepts(fixture.secrets.current),
      accepts(fixture.secrets.previous),
      accepts(fixture.secrets.unrelated),
    ]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('carries the request body of the webhook conventions', () => {
    expect(Object.keys(JSON.parse(fixture.body) as object)).toEqual([
      'id',
      'event',
      'created_at',
      'data',
    ]);
  });
});
