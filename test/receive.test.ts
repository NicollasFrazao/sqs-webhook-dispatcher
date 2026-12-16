import { describe, expect, it } from 'vitest';

import { sign } from '../src/domain/signature.js';
import { receive, type ReceivedRequest } from '../smoke/receiver/receive.js';
import fixture from './fixtures/signed-request.json' with { type: 'json' };

const now = fixture.timestamp;
const secret = fixture.secrets.current;

/** The fixture's request on `path`, with its headers lowercased as a function URL delivers them. */
function request(
  path = '/ok',
  headers: Record<string, string | undefined> = {},
): ReceivedRequest {
  const lowercased = Object.fromEntries(Object.entries(fixture.headers).map(([
    name,
    value,
  ]) => [
    name.toLowerCase(),
    value,
  ]));

  return {
    path,
    body: fixture.body,
    headers: {
      ...lowercased,
      ...headers,
    },
  };
}

describe('receive', () => {
  it('accepts the fixture with the current secret at its timestamp', () => {
    const result = receive(
      request(),
      {
        secret: fixture.secrets.current,
        nowSeconds: now,
      },
    );

    expect(result.status).toBe(200);
  });

  it('accepts the fixture with the previous secret at its timestamp', () => {
    const result = receive(
      request(),
      {
        secret: fixture.secrets.previous,
        nowSeconds: now,
      },
    );

    expect(result.status).toBe(200);
  });

  it('refuses the fixture with an unrelated secret and records nothing', () => {
    const result = receive(
      request(),
      {
        secret: fixture.secrets.unrelated,
        nowSeconds: now,
      },
    );

    expect(result).toEqual({ status: 401 });
  });

  it('refuses an unsigned request and records nothing', () => {
    const result = receive(
      request(
        '/ok',
        { 'x-webhook-signature': undefined },
      ),
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result).toEqual({ status: 401 });
  });

  it('refuses an expired signature and records nothing', () => {
    const result = receive(
      request(),
      {
        secret,
        nowSeconds: now + 301,
      },
    );

    expect(result).toEqual({ status: 401 });
  });

  it.each([
    [
      '/ok',
      200,
    ],
    [
      '/flaky',
      503,
    ],
    [
      '/gone',
      410,
    ],
    [
      '/missing',
      404,
    ],
    [
      '/',
      404,
    ],
  ])('answers %s with %i', (
    path,
    status,
  ) => {
    const result = receive(
      request(path),
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result.status).toBe(status);
  });

  it('yields the record to store for a verified request', () => {
    const result = receive(
      request('/flaky'),
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result.record).toEqual({
      deliveryId: fixture.headers['X-Webhook-Id'],
      attempt: 1,
      path: '/flaky',
      status: 503,
      receivedAt: '2026-12-06T12:00:00.000Z',
      expiresAt: now + 86_400,
    });
  });

  it('reads headers whatever their case', () => {
    const result = receive(
      {
        path: '/ok',
        body: fixture.body,
        headers: fixture.headers,
      },
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result.record?.deliveryId).toBe(fixture.headers['X-Webhook-Id']);
  });

  it('records the attempt the header carries', () => {
    const result = receive(
      request(
        '/ok',
        { 'x-webhook-attempt': '3' },
      ),
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result.record?.attempt).toBe(3);
  });

  it.each([
    [
      'no delivery id',
      { 'x-webhook-id': undefined },
    ],
    [
      'an empty delivery id',
      { 'x-webhook-id': '' },
    ],
    [
      'no attempt',
      { 'x-webhook-attempt': undefined },
    ],
    [
      'an attempt that is not a positive whole number',
      { 'x-webhook-attempt': '0' },
    ],
  ])('answers 400 without a record to a verified request with %s', (
    _case,
    headers,
  ) => {
    const result = receive(
      request(
        '/ok',
        headers,
      ),
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result).toEqual({ status: 400 });
  });

  it('verifies the exact body, so a changed body is refused', () => {
    const result = receive(
      {
        ...request(),
        body: `${fixture.body} `,
      },
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result.status).toBe(401);
  });

  it('accepts a request signed by sign with the single current secret', () => {
    const body = '{"id":"d-2"}';

    const result = receive(
      {
        path: '/gone',
        body,
        headers: {
          'x-webhook-signature': sign(
            secret,
            body,
            now,
          ),
          'x-webhook-id': 'd-2',
          'x-webhook-attempt': '2',
        },
      },
      {
        secret,
        nowSeconds: now,
      },
    );

    expect(result.record).toMatchObject({
      deliveryId: 'd-2',
      attempt: 2,
      status: 410,
    });
  });
});
