import { fetchMock } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RelayEnv } from '../src/types';
import { Sock, alarmRoom, call, clearDirectory, evictRoom, inRoom, join, list, makeRoom, post, waitFreeSlotReleased } from './helpers';

const ON = { MEMBERSHIP: 'on', CREATE_RATE_MAX: '1000' };

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

let seq = 0;
function token(): string {
  return `tok-${++seq}-${Math.random()}`;
}

/** Interceptors are matched on the proof, so a leftover from another test can never answer. */
function patreonFor(tok: string) {
  return fetchMock.get('https://www.patreon.com').intercept({
    method: 'GET',
    path: (p) => p.startsWith('/api/oauth2/v2/identity'),
    headers: { authorization: `Bearer ${tok}` },
  });
}

function patreon(tok: string, body: unknown, status = 200): string {
  patreonFor(tok)
    .reply(status, body as any)
    .persist();
  return tok;
}

function patreonError(tok: string): string {
  patreonFor(tok).replyWithError(new Error('offline')).persist();
  return tok;
}

const SUPABASE_DEVICE = { deviceId: 'udid-1', os: 'android' };

function supabase(id: string, body: unknown, status = 200): string {
  fetchMock
    .get('https://avmqoboauxrlzxduobsy.supabase.co')
    .intercept({
      method: 'POST',
      path: '/functions/v1/subs',
      body: (raw: string) => {
        try {
          const sent = JSON.parse(raw) as Record<string, unknown>;
          return sent.id === id && sent.deviceId === SUPABASE_DEVICE.deviceId && sent.os === SUPABASE_DEVICE.os;
        } catch {
          return false;
        }
      },
    })
    .reply(status, body as any)
    .persist();
  return id;
}

type Pledge = { cadence?: unknown; tiers?: Record<string, number> };

function identity(
  userId: string,
  cents: number | null,
  status = 'active_patron',
  campaign = '11979434',
  { cadence = 1, tiers = {} }: Pledge = {},
): unknown {
  const included: unknown[] = [
    { type: 'campaign', id: campaign, attributes: {} },
    {
      type: 'member',
      id: 'other',
      attributes: { currently_entitled_amount_cents: 999900, patron_status: 'active_patron' },
      relationships: { campaign: { data: { id: '42', type: 'campaign' } } },
    },
  ];
  if (cents != null) {
    included.push({
      type: 'member',
      id: 'me',
      attributes: { currently_entitled_amount_cents: cents, pledge_cadence: cadence, patron_status: status, last_charge_status: 'Paid' },
      relationships: {
        campaign: { data: { id: campaign, type: 'campaign' } },
        currently_entitled_tiers: { data: Object.keys(tiers).map((id) => ({ id, type: 'tier' })) },
      },
    });
    included.push({ type: 'tier', id: 'foreign', attributes: { amount_cents: 999900 } });
    for (const [id, amount] of Object.entries(tiers)) included.push({ type: 'tier', id, attributes: { amount_cents: amount } });
  }
  return { data: { type: 'user', id: userId, attributes: { full_name: 'tester' } }, included };
}

function body(auth: unknown, opts?: unknown): unknown {
  return { pv: 1, name: 'host', did: 'device', auth, opts };
}

function freeAuth(userId: string, isEmailVerified?: boolean): unknown {
  const value = identity(userId, null) as { data: { attributes: Record<string, unknown> } };
  value.data.attributes.is_email_verified = isEmailVerified;
  return { kind: 'patreon', token: patreon(token(), value) };
}

describe('membership: patreon', () => {
  it('requires an accepted auth kind', async () => {
    expect((await post(body(null), ON)).status).toBe(401);
    expect((await post(body({ kind: 'password', password: 'x' }), ON)).status).toBe(401);
    expect((await post(body({ kind: 'patreon' }), ON)).status).toBe(401);
    expect((await post(body({ kind: 'nope', token: 'x' }), ON)).status).toBe(401);
  });

  it('gives the owner the owner tier', async () => {
    const tok = patreon(token(), identity('123565629', null));
    const res = await post(body({ kind: 'patreon', token: tok }), ON);
    expect(res.status).toBe(200);
    expect(res.body.tier).toBe('owner');
    expect(res.body.max).toBe(500);
  });

  it('maps entitled cents to tiers', async () => {
    const cases: [number, string, number][] = [
      [300, 'cutie', 50],
      [500, 'cutie', 50],
      [1000, 'pookie', 100],
      [2500, 'patootie', 200],
    ];
    for (const [cents, tier, max] of cases) {
      const tok = patreon(token(), identity(`u${cents}`, cents));
      const res = await post(body({ kind: 'patreon', token: tok }), ON);
      expect([res.status, res.body.tier, res.body.max]).toEqual([200, tier, max]);
    }
  });

  it('maps the tier price, or the amount per month without a tier', async () => {
    const cases: [number, Pledge, string][] = [
      [3600, { cadence: 12, tiers: { a: 400 } }, 'cutie'],
      [6300, { cadence: '12', tiers: { a: 700 } }, 'pookie'],
      [18000, { cadence: 12, tiers: { a: 2000 } }, 'patootie'],
      [60000, { tiers: { a: 400 } }, 'cutie'],
      [700, { tiers: { free: 0, a: 400, b: 700 } }, 'pookie'],
      [400, { tiers: { free: 0 } }, 'cutie'],
      [3600, { cadence: 12 }, 'cutie'],
      [8400, { cadence: '12' }, 'pookie'],
      [500, { cadence: null }, 'cutie'],
      [999900, {}, 'patootie'],
    ];
    for (const [i, [cents, pledge, tier]] of cases.entries()) {
      const tok = patreon(token(), identity(`p${i}`, cents, 'active_patron', '11979434', pledge));
      const res = await post(body({ kind: 'patreon', token: tok }), ON);
      expect([res.status, res.body.tier]).toEqual([200, tier]);
    }
  });

  it('rejects an inactive patron, a foreign campaign and no membership without free rooms', async () => {
    const cases: unknown[] = [
      identity('u1', 500, 'former_patron'),
      identity('u2', 500, 'active_patron', '999'),
      identity('u3', null),
      identity('u4', 0),
    ];
    for (const value of cases) {
      const tok = patreon(token(), value);
      const res = await post(body({ kind: 'patreon', token: tok }), { ...ON, FREE_ROOMS_MAX: '0' });
      expect([res.status, res.body.error]).toEqual([403, 'membership_invalid']);
    }
  });

  it('maps 401 to membership_invalid and 5xx to upstream', async () => {
    const unauth = await post(body({ kind: 'patreon', token: patreon(token(), { errors: [] }, 401) }), ON);
    expect([unauth.status, unauth.body.error]).toEqual([403, 'membership_invalid']);

    const down = await post(body({ kind: 'patreon', token: patreon(token(), 'oops', 500) }), ON);
    expect([down.status, down.body.error]).toEqual([502, 'upstream']);

    const garbage = await post(body({ kind: 'patreon', token: patreon(token(), '<html>nope</html>') }), ON);
    expect([garbage.status, garbage.body.error]).toEqual([502, 'upstream']);
  });

  it('maps a network failure to upstream', async () => {
    const res = await post(body({ kind: 'patreon', token: patreonError(token()) }), ON);
    expect([res.status, res.body.error]).toEqual([502, 'upstream']);
  });
});

describe('membership: supabase', () => {
  it('accepts a live subscription', async () => {
    const id = supabase('s1', { sub: { id: 's1', usd: 7, available_till: null } });
    const res = await post(body({ kind: 'supabase', id, email: 'a@b.c', ...SUPABASE_DEVICE }), ON);
    expect([res.status, res.body.tier, res.body.max]).toEqual([200, 'pookie', 100]);
  });

  it('prefers the declared type', async () => {
    const id = supabase('s2', { sub: { id: 's2', usd: 3, type: 'Patootie', available_till: Date.now() + 100000 } });
    const res = await post(body({ kind: 'supabase', id, email: 'a@b.c', ...SUPABASE_DEVICE }), ON);
    expect(res.body.tier).toBe('patootie');
  });

  it('rejects an expired subscription and an error answer', async () => {
    const expiredId = supabase('s3', { sub: { id: 's3', usd: 7, available_till: '2001-01-01T00:00:00Z' } });
    const expired = await post(body({ kind: 'supabase', id: expiredId, email: 'a@b.c', ...SUPABASE_DEVICE }), ON);
    expect([expired.status, expired.body.error]).toEqual([403, 'membership_invalid']);

    const errId = supabase('s4', { error: 'no such sub' });
    const err = await post(body({ kind: 'supabase', id: errId, email: 'a@b.c', ...SUPABASE_DEVICE }), ON);
    expect([err.status, err.body.error]).toEqual([403, 'membership_invalid']);
  });

  it('maps a 5xx to upstream', async () => {
    const id = supabase('s5', { sub: {} }, 503);
    const res = await post(body({ kind: 'supabase', id, email: 'a@b.c', ...SUPABASE_DEVICE }), ON);
    expect([res.status, res.body.error]).toEqual([502, 'upstream']);
  });

  it('needs an id, an email and the claiming device', async () => {
    expect((await post(body({ kind: 'supabase', id: 's6', ...SUPABASE_DEVICE }), ON)).status).toBe(401);
    expect((await post(body({ kind: 'supabase', email: 'a@b.c', ...SUPABASE_DEVICE }), ON)).status).toBe(401);
    expect((await post(body({ kind: 'supabase', id: 's6', email: 'a@b.c', os: 'android' }), ON)).status).toBe(401);
    expect((await post(body({ kind: 'supabase', id: 's6', email: 'a@b.c', deviceId: 'udid-1' }), ON)).status).toBe(401);
  });
});

describe('rooms limit', () => {
  it('counts open rooms per identity and releases them on close', async () => {
    const auth = { kind: 'patreon', token: patreon(token(), identity('limited', 500)) };

    const first = await post(body(auth), ON);
    const second = await post(body(auth), ON);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.body.tier).toBe('cutie');

    const third = await post(body(auth), ON);
    expect([third.status, third.body.error]).toEqual([429, 'rooms_limit']);

    const host = await join(first.body.code, { token: first.body.token });
    host.sock.send({ t: 'close' });
    await host.sock.waitClosed();

    const fourth = await post(body(auth), ON);
    expect(fourth.status).toBe(200);
  });

  it('keeps identities apart', async () => {
    const a = { kind: 'patreon', token: patreon(token(), identity('solo-a', 500)) };
    expect((await post(body(a), ON)).status).toBe(200);
    expect((await post(body(a), ON)).status).toBe(200);
    expect((await post(body(a), ON)).status).toBe(429);

    const b = { kind: 'patreon', token: patreon(token(), identity('solo-b', 500)) };
    expect((await post(body(b), ON)).status).toBe(200);
  });
});

describe('free rooms', () => {
  type Room = { code: string; tier: string; max: number; host: Sock; welcome: any };

  /** The host joins directly, a room with nobody connected goes idle within a slow test. */
  async function open(auth: unknown, vars: Partial<RelayEnv> = ON, opts?: unknown): Promise<Room> {
    const res = await post(body(auth, opts), vars);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    const { sock, welcome } = await join(res.body.code, { token: res.body.token });
    return { ...res.body, host: sock, welcome };
  }

  // the total is shared by every test here, so each one closes its rooms
  async function close(room: Room): Promise<void> {
    room.host.send({ t: 'close' });
    await room.host.waitClosed();
    await waitFreeSlotReleased(room.code);
  }

  /** The config a room reads, as a redeploy with new vars would leave it. */
  async function setRoomVars(code: string, vars: Record<string, string>): Promise<void> {
    await inRoom(code, (instance: any) => {
      instance.env = { ...instance.env, ...ON, ...vars };
      instance.tmCache = null;
    });
  }

  it('opens for a login without a membership', async () => {
    const cases: unknown[] = [
      identity('free-a', 500, 'former_patron'),
      identity('free-b', 500, 'active_patron', '999'),
      identity('free-c', null),
      identity('free-d', 0),
    ];
    for (const value of cases) {
      const room = await open({ kind: 'patreon', token: patreon(token(), value) });
      expect([room.tier, room.max]).toEqual(['free', 10]);
      await close(room);
    }
  });

  it('needs a verified email', async () => {
    const unverified = await post(body(freeAuth('free-mail', false)), ON);
    expect([unverified.status, unverified.body.error]).toEqual([403, 'email_unverified']);
    const off = await post(body(freeAuth('free-mail', false)), { ...ON, FREE_ROOMS_MAX: '0' });
    expect([off.status, off.body.error]).toEqual([403, 'membership_invalid']);
    await close(await open(freeAuth('free-mail', true)));
  });

  it('follows the config', async () => {
    const vars = { ...ON, FREE_MEMBERS_MAX: '3', FREE_LIFETIME_MS: '60000' };
    const info = await (await call('/v1/info', undefined, vars)).json<any>();
    expect(info.free).toEqual({ max: 3, lifetime: 60000 });
    for (const value of ['0', 'off', '-1', '']) {
      const off = await (await call('/v1/info', undefined, { ...ON, FREE_ROOMS_MAX: value })).json<any>();
      expect([value, 'free' in off]).toEqual([value, false]);
    }

    const room = await open(freeAuth('free-config'), vars);
    expect(room.max).toBe(3);
    await close(room);
  });

  it('allows one room per account', async () => {
    const auth = freeAuth('free-one');
    const first = await open(auth);
    const second = await post(body(auth), ON);
    expect([second.status, second.body.error]).toEqual([429, 'rooms_limit']);
    await close(first);
    await close(await open(auth));
  });

  it('caps the total without touching memberships', async () => {
    const vars = { ...ON, FREE_ROOMS_MAX: '2' };
    const a = await open(freeAuth('free-t1'), vars);
    const b = await open(freeAuth('free-t2'), vars);

    const waiting = freeAuth('free-t3');
    const full = await post(body(waiting), vars);
    expect([full.status, full.body.error]).toEqual([429, 'free_rooms_full']);

    const paid = await open({ kind: 'patreon', token: patreon(token(), identity('free-paid', 500)) }, vars);
    expect(paid.tier).toBe('cutie');

    await close(a);
    // the refused attempt did not use the account's own slot
    const next = await open(waiting, vars);
    await close(b);
    await close(next);
  });

  it('counts a new pledge for the next room', async () => {
    const tok = token();
    patreonFor(tok).reply(200, identity('free-upgrade', null) as any);
    const free = await open({ kind: 'patreon', token: tok });
    expect(free.tier).toBe('free');
    await close(free);
    patreonFor(tok).reply(200, identity('free-upgrade', 500) as any);
    const paid = await open({ kind: 'patreon', token: tok });
    expect(paid.tier).toBe('cutie');
  });

  it('is never public', async () => {
    await clearDirectory();
    const room = await open(freeAuth('free-public'), ON, { public: true });
    expect(room.welcome.opts).toMatchObject({ public: false, canBePublic: false });
    room.host.send({ t: 'summary', name: 'room' });
    room.host.send({ t: 'opts', public: true });
    expect(await room.host.next()).toMatchObject({ t: 'opts', public: false, canBePublic: false });
    expect((await list()).body.rooms).toEqual([]);
    await close(room);

    const other = await makeRoom();
    const otherHost = await join(other.code, { token: other.token });
    expect('canBePublic' in otherHost.welcome.opts).toBe(false);
  });

  it('closes past its lifetime', async () => {
    const room = await open(freeAuth('free-old'));
    await setRoomVars(room.code, { FREE_LIFETIME_MS: '1' });
    await alarmRoom(room.code);
    expect(await room.host.next()).toEqual({ t: 'closed', r: 'expired' });
    await waitFreeSlotReleased(room.code);
  });

  it('closes past the message limit, other rooms do not', async () => {
    const auth = freeAuth('free-flood');
    const room = await open(auth);
    await setRoomVars(room.code, { FREE_MESSAGES_MAX: '20' });
    for (let i = 0; i < 25; i++) room.host.send({ t: 'ping', c: i });
    await room.host.waitClosed();
    expect(room.host.text.filter((f) => f.t === 'pong').length).toBe(19);
    expect(room.host.text.at(-1)).toEqual({ t: 'closed', r: 'limit' });
    await waitFreeSlotReleased(room.code);
    await close(await open(auth));

    const other = await makeRoom();
    const otherHost = await join(other.code, { token: other.token });
    await setRoomVars(other.code, { FREE_MESSAGES_MAX: '20' });
    for (let i = 0; i < 25; i++) otherHost.sock.send({ t: 'ping', c: i });
    for (let i = 0; i < 25; i++) expect((await otherHost.sock.next()).t).toBe('pong');
  });

  it('closes open rooms once turned off', async () => {
    const room = await open(freeAuth('free-off'));
    await evictRoom(room.code);
    await setRoomVars(room.code, { FREE_ROOMS_MAX: '0' });
    await alarmRoom(room.code);
    expect(await room.host.next()).toEqual({ t: 'closed', r: 'limit' });
    await waitFreeSlotReleased(room.code);
  });

  it('refuses and closes a blocked account, paying or not', async () => {
    const vars = { ...ON, BLOCKED_IDS: 'patreon:free-bad, patreon:paid-bad' };
    const paid = { kind: 'patreon', token: patreon(token(), identity('paid-bad', 500)) };
    for (const auth of [freeAuth('free-bad'), paid]) {
      const refused = await post(body(auth), vars);
      expect([refused.status, refused.body.error]).toEqual([403, 'blocked']);
    }

    const room = await open(paid);
    await setRoomVars(room.code, { BLOCKED_IDS: vars.BLOCKED_IDS });
    await alarmRoom(room.code);
    expect(await room.host.next()).toEqual({ t: 'closed', r: 'limit' });
    await close(await open(freeAuth('free-ba'), vars));
  });
});
