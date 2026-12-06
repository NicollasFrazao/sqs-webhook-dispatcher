import { describe, expect, it, vi } from 'vitest';

import { type WebhookJob, deliver, parseJob } from '../src/domain/delivery.js';
import { verify } from '../src/domain/signature.js';

const job: WebhookJob = {
  deliveryId: 'd-1',
  url: 'https://receiver.example/hooks',
  event: 'order.paid',
  payload: { total: 42 },
  createdAt: '2026-12-06T12:00:00Z',
};

/** The same job as it is written on the queue. */
const queued = {
  delivery_id: 'd-1',
  url: 'https://receiver.example/hooks',
  event: 'order.paid',
  created_at: '2026-12-06T12:00:00Z',
  payload: { total: 42 },
};

const respond = (
  status: number,
  headers: Record<string, string> = {},
) =>
  vi.fn<typeof fetch>().mockResolvedValue(new Response(
    null,
    {
      status,
      headers,
    },
  ));

const deps = (fetch: typeof globalThis.fetch) => ({
  fetch,
  signingSecrets: ['s3cret'] as const,
  timeoutMs: 1000,
  nowSeconds: () => 1_800_000_000,
});

describe('parseJob', () => {
  it('maps a snake_case job to the camelCase of the code', () => {
    expect(parseJob(JSON.stringify(queued))).toEqual(job);
  });

  it('accepts a fraction of a second in created_at', () => {
    expect(parseJob(JSON.stringify({
      ...queued,
      created_at: '2026-12-06T12:00:00.123Z',
    })).createdAt).toBe('2026-12-06T12:00:00.123Z');
  });

  it('rejects missing fields', () => {
    expect(() => parseJob(JSON.stringify({ url: job.url }))).toThrow(TypeError);
  });

  it('rejects a job in the old camelCase shape, naming what it lacks', () => {
    expect(() => parseJob(JSON.stringify(job))).toThrow('missing or not a string: delivery_id, created_at');
  });

  it('rejects a body that is not a JSON object', () => {
    expect(() => parseJob('[]')).toThrow('job must be a JSON object');
  });

  it.each([
    '2026-12-06T12:00:00+00:00',
    '2026-12-06 12:00:00Z',
    '2026-13-45T12:00:00Z',
    'yesterday',
  ])('rejects a created_at that is not RFC 3339 in UTC (%s)', (createdAt) => {
    expect(() => parseJob(JSON.stringify({
      ...queued,
      created_at: createdAt,
    }))).toThrow(/created_at must be RFC 3339 in UTC/);
  });

  it('rejects plain http URLs', () => {
    expect(() => parseJob(JSON.stringify({
      ...queued,
      url: 'http://receiver.example',
    }))).toThrow(/https/);
  });

  it('rejects invalid JSON', () => {
    expect(() => parseJob('{')).toThrow(SyntaxError);
  });
});

describe('deliver', () => {
  it('reports 2xx as delivered', async () => {
    expect(await deliver(
      job,
      1,
      deps(respond(204)),
    )).toEqual({
      kind: 'delivered',
      status: 204,
    });
  });

  it('retries 5xx, 408 and 429', async () => {
    for (const status of [
      500,
      503,
      408,
      429,
    ]) {
      expect((await deliver(
        job,
        1,
        deps(respond(status)),
      )).kind).toBe('retry');
    }
  });

  it('honours a Retry-After in seconds', async () => {
    const outcome = await deliver(
      job,
      1,
      deps(respond(
        429,
        { 'Retry-After': '120' },
      )),
    );

    expect(outcome).toEqual({
      kind: 'retry',
      reason: 'HTTP 429',
      retryAfterSeconds: 120,
    });
  });

  it('does not retry other 4xx', async () => {
    expect(await deliver(
      job,
      1,
      deps(respond(404)),
    )).toEqual({
      kind: 'rejected',
      reason: 'HTTP 404',
    });
  });

  it('treats a 3xx as rejected instead of following it', async () => {
    expect((await deliver(
      job,
      1,
      deps(respond(301)),
    )).kind).toBe('rejected');
  });

  it('retries network errors and timeouts', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new DOMException(
      'timed out',
      'TimeoutError',
    ));

    expect(await deliver(
      job,
      1,
      deps(fetch),
    )).toEqual({
      kind: 'retry',
      reason: 'TimeoutError: timed out',
    });
  });

  it('sends a signed request the receiver can verify', async () => {
    const fetch = respond(200);

    await deliver(
      job,
      3,
      deps(fetch),
    );

    const [
      url,
      init,
    ] = fetch.mock.calls.at(0) ?? [];

    const headers = init?.headers as Record<string, string>;

    expect(url).toBe(job.url);
    expect(headers['X-Webhook-Id']).toBe('d-1');
    expect(headers['X-Webhook-Attempt']).toBe('3');

    expect(verify(
      's3cret',
      init?.body as string,
      headers['X-Webhook-Signature'] ?? '',
      { nowSeconds: 1_800_000_000 },
    )).toBe(true);
  });

  it('sends id, event, created_at and data in the body', async () => {
    const fetch = respond(200);

    await deliver(
      job,
      1,
      deps(fetch),
    );

    const init = fetch.mock.calls.at(0)?.at(1) as RequestInit;

    expect(init.body).toBe(JSON.stringify({
      id: 'd-1',
      event: 'order.paid',
      created_at: '2026-12-06T12:00:00Z',
      data: { total: 42 },
    }));
  });

  it('signs with one entry per secret, each verifiable on its own, while a previous secret is set', async () => {
    const fetch = respond(200);

    await deliver(
      job,
      1,
      {
        ...deps(fetch),
        signingSecrets: [
          'current',
          'previous',
        ],
      },
    );

    const init = fetch.mock.calls.at(0)?.at(1) as RequestInit;
    const header = (init.headers as Record<string, string>)['X-Webhook-Signature'] ?? '';

    const [
      timestamp,
      ...entries
    ] = header.split(',');

    expect(entries).toHaveLength(2);

    const verifiesAlone = (
      secret: string,
      index: number,
    ) => verify(
      secret,
      init.body as string,
      `${timestamp},${entries[index]}`,
      { nowSeconds: 1_800_000_000 },
    );

    expect([
      verifiesAlone(
        'current',
        0,
      ),
      verifiesAlone(
        'previous',
        1,
      ),
    ]).toEqual([
      true,
      true,
    ]);
  });

  it('signs with a single entry without a previous secret', async () => {
    const fetch = respond(200);

    await deliver(
      job,
      1,
      deps(fetch),
    );

    const init = fetch.mock.calls.at(0)?.at(1) as RequestInit;
    const headers = init.headers as Record<string, string>;

    expect(headers['X-Webhook-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
  });
});
