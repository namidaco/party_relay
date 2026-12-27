import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import type { DirectoryDO } from '../src/directory';
import worker from '../src/index';
import { FREE_ROOMS_OWNER, JOIN_RATE_IPS, JOIN_RATE_WINDOW, LIST_RATE_IPS, LIST_RATE_WINDOW } from '../src/limits';
import type { RelayEnv } from '../src/types';
import { IpLimiter } from '../src/util';

export const ENV = env as unknown as RelayEnv;

const inDO = runInDurableObject as unknown as (
  stub: DurableObjectStub,
  cb: (instance: any, state: DurableObjectState) => unknown,
) => Promise<void>;

/** Runs `cb` inside the room's durable object. */
export async function inRoom(
  code: string,
  cb: (instance: any, state: DurableObjectState) => unknown,
): Promise<void> {
  const ns = ENV.ROOM as unknown as DurableObjectNamespace;
  await inDO(ns.get(ns.idFromName(code)), cb);
}

/** Fires the room's alarm now, whenever it was due. */
export async function alarmRoom(code: string): Promise<boolean> {
  const ns = ENV.ROOM as unknown as DurableObjectNamespace;
  return await runDurableObjectAlarm(ns.get(ns.idFromName(code)));
}

/** Drops everything the room keeps in memory, the way an eviction would. */
export async function evictRoom(code: string): Promise<void> {
  await inRoom(code, (instance: any) => {
    instance.st = null;
    instance.members = null;
    instance.idx = null;
    instance.atts = new WeakMap();
    instance.buckets = new WeakMap();
    instance.gone = new WeakSet();
    instance.joinHits = new IpLimiter(JOIN_RATE_WINDOW, JOIN_RATE_IPS);
    instance.dirStub = null;
    instance.alarmAt = undefined;
    instance.tmCache = null;
  });
}

/** The slot of a free room is released after its sockets close. */
export async function waitFreeSlotReleased(code: string, timeoutMs = 3000): Promise<void> {
  const ns = ENV.OWNER as unknown as DurableObjectNamespace;
  const start = Date.now();
  for (let taken = true; taken; ) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for the free slot');
    await inDO(ns.get(ns.idFromName(FREE_ROOMS_OWNER)), async (_, state) => {
      const rooms = (await state.storage.get<Record<string, number>>('rooms')) ?? {};
      taken = code in rooms;
    });
    if (taken) await wait(5);
  }
}

/** The shared directory, as the worker and the rooms call it. */
export function directory(): DurableObjectStub<DirectoryDO> {
  return ENV.DIR.get(ENV.DIR.idFromName('global'));
}

/** Empties the shared directory, entries, rate buckets and hid secret alike. */
export async function clearDirectory(): Promise<void> {
  const ns = ENV.DIR as unknown as DurableObjectNamespace;
  const clear = async (instance: any, state: DurableObjectState) => {
    await state.storage.deleteAll();
    instance.entries = null;
    instance.hits = new IpLimiter(LIST_RATE_WINDOW, LIST_RATE_IPS);
    instance.secret = null;
  };
  const id = ns.idFromName('global');
  // every test file loads the worker anew, which invalidates the instance an earlier file left behind
  await inDO(ns.get(id), clear).catch(() => inDO(ns.get(id), clear));
}

export function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function call(path: string, init?: RequestInit, overrides?: Partial<RelayEnv>): Promise<Response> {
  const req = new Request(`http://relay.test${path}`, init);
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...ENV, ...overrides } as RelayEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export interface CreateBody {
  pv?: unknown;
  name?: unknown;
  did?: unknown;
  auth?: unknown;
  opts?: unknown;
}

export async function post(
  body: unknown,
  overrides?: Partial<RelayEnv>,
  ip = '10.0.0.1',
): Promise<{ status: number; body: any }> {
  const res = await call(
    '/v1/rooms',
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
    },
    overrides,
  );
  return { status: res.status, body: await res.json() };
}

export async function list(
  query = '',
  overrides?: Partial<RelayEnv>,
  ip = '10.0.0.1',
): Promise<{ status: number; body: any }> {
  const res = await call(`/v1/rooms${query}`, { headers: { 'cf-connecting-ip': ip } }, overrides);
  return { status: res.status, body: await res.json() };
}

export async function makeRoom(
  extra: Partial<CreateBody> = {},
  overrides?: Partial<RelayEnv>,
): Promise<{ code: string; token: string; max: number; tier: string }> {
  const { status, body } = await post({ pv: 1, name: 'host', did: 'host-did', auth: null, ...extra }, overrides);
  if (status !== 200) throw new Error(`create failed ${status} ${JSON.stringify(body)}`);
  return body;
}

export class Sock {
  readonly text: any[] = [];
  readonly bin: ArrayBuffer[] = [];
  closed: { code: number; reason: string } | null = null;
  n = 0;
  token = '';

  constructor(private ws: WebSocket) {
    ws.addEventListener('message', (e: MessageEvent) => {
      if (typeof e.data === 'string') this.text.push(JSON.parse(e.data));
      else this.bin.push(e.data as ArrayBuffer);
    });
    ws.addEventListener('close', (e: CloseEvent) => {
      this.closed = { code: e.code, reason: e.reason };
    });
    ws.accept();
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  sendBin(buf: ArrayBuffer | Uint8Array): void {
    this.ws.send(buf instanceof Uint8Array ? (buf.buffer.slice(0) as ArrayBuffer) : buf);
  }

  close(): void {
    try {
      this.ws.close(1000, 'bye');
    } catch {
      /* already closed */
    }
  }

  async next(timeoutMs = 3000): Promise<any> {
    const start = Date.now();
    while (this.text.length === 0) {
      if (this.closed) throw new Error(`socket closed ${this.closed.code} ${this.closed.reason}`);
      if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for a text frame');
      await wait(5);
    }
    return this.text.shift();
  }

  async nextBin(timeoutMs = 3000): Promise<ArrayBuffer> {
    const start = Date.now();
    while (this.bin.length === 0) {
      if (this.closed) throw new Error(`socket closed ${this.closed.code} ${this.closed.reason}`);
      if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for a binary frame');
      await wait(5);
    }
    return this.bin.shift()!;
  }

  async waitClosed(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    const start = Date.now();
    while (!this.closed) {
      if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for close');
      await wait(5);
    }
    return this.closed;
  }

  async quiet(ms = 120): Promise<void> {
    await wait(ms);
  }
}

export async function connect(code: string, ip = '10.0.0.1', overrides?: Partial<RelayEnv>): Promise<Sock> {
  const res = await call(`/v1/room/${code}`, { headers: { upgrade: 'websocket', 'cf-connecting-ip': ip } }, overrides);
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed ${res.status}`);
  return new Sock(res.webSocket);
}

export async function join(
  code: string,
  frame: Record<string, unknown>,
  ip = '10.0.0.1',
): Promise<{ sock: Sock; welcome: any }> {
  const sock = await connect(code, ip);
  sock.send({ t: 'join', pv: 1, name: 'x', did: 'd', token: null, password: null, ...frame });
  const welcome = await sock.next();
  if (welcome.t === 'welcome') {
    sock.n = welcome.n;
    sock.token = welcome.token;
  }
  return { sock, welcome };
}

export function header(route: number, n: number, payload: number[] = []): Uint8Array {
  const buf = new Uint8Array(5 + payload.length);
  const view = new DataView(buf.buffer);
  view.setUint8(0, route);
  view.setUint32(1, n, false);
  buf.set(payload, 5);
  return buf;
}

export function parseHeader(buf: ArrayBuffer): { route: number; n: number; payload: number[] } {
  const view = new DataView(buf);
  return {
    route: view.getUint8(0),
    n: view.getUint32(1, false),
    payload: [...new Uint8Array(buf).slice(5)],
  };
}
