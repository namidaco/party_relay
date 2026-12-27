import type { Tier } from './types';
import { sha256hex } from './util';

const PATREON_URL =
  'https://www.patreon.com/api/oauth2/v2/identity?include=memberships.currently_entitled_tiers,memberships.campaign' +
  '&fields[user]=full_name,is_email_verified&fields[member]=currently_entitled_amount_cents,pledge_cadence,patron_status,last_charge_status' +
  '&fields[tier]=amount_cents';
const PATREON_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const PATREON_OWNER_ID = '123565629';
const PATREON_CAMPAIGN_ID = '11979434';
const SUPABASE_URL = 'https://avmqoboauxrlzxduobsy.supabase.co/functions/v1/subs';

const CACHE_TTL = 600;
const TIER_NAMES = new Set<string>(['cutie', 'pookie', 'patootie', 'owner']);

export type AuthError = 'membership_invalid' | 'upstream';
export interface Identity {
  identity: string;
  tier: Tier;
  isEmailUnverified?: boolean;
}
export type AuthResult = Identity | { error: AuthError };

export function tierFromUsd(usd: number | null): Tier | null {
  if (usd == null || !Number.isFinite(usd)) return null;
  if (usd <= 0) return null;
  if (usd <= 5) return 'cutie';
  if (usd <= 10) return 'pookie';
  return 'patootie';
}

/** Tier price first, the pledge amount covers a whole billing period and can be in any currency. */
function monthlyUsd(member: Rec, included: unknown[]): number | null {
  const tierCents = entitledTierCents(member, included);
  if (tierCents > 0) return Math.floor(tierCents / 100);
  const attrs = (member.attributes ?? {}) as Rec;
  const cents = Number(attrs.currently_entitled_amount_cents);
  if (!Number.isFinite(cents)) return null;
  const cadence = Number(attrs.pledge_cadence);
  const months = cadence > 1 ? cadence : 1;
  return Math.floor(cents / months / 100);
}

function entitledTierCents(member: Rec, included: unknown[]): number {
  const rel = (member.relationships as Rec | undefined)?.currently_entitled_tiers as Rec | undefined;
  const tiers = rel?.data;
  if (!Array.isArray(tiers)) return 0;
  let highest = 0;
  for (const raw of included) {
    const item = raw as Rec;
    if (item == null || item.type !== 'tier') continue;
    const isEntitled = tiers.some((e: Rec) => e.id === item.id);
    if (!isEntitled) continue;
    const cents = Number((item.attributes as Rec | undefined)?.amount_cents);
    if (cents > highest) highest = cents;
  }
  return highest;
}

export async function verifyPatreon(token: string): Promise<AuthResult> {
  const cached = await cacheGet('patreon', token);
  if (cached) return cached;

  let res: Response;
  try {
    res = await fetch(PATREON_URL, {
      headers: { authorization: `Bearer ${token}`, 'user-agent': PATREON_UA, accept: 'application/json' },
    });
  } catch {
    return { error: 'upstream' };
  }
  if (res.status === 401 || res.status === 403) return { error: 'membership_invalid' };
  if (!res.ok) return { error: 'upstream' };

  const body = await readJson(res);
  if (body == null) return { error: 'upstream' };

  const data = (body as Rec).data as Rec | undefined;
  const userId = data && data.id != null ? String(data.id) : null;
  if (!userId) return { error: 'membership_invalid' };

  const identity = `patreon:${userId}`;
  if (userId === PATREON_OWNER_ID) return await cachePut('patreon', token, { identity, tier: 'owner' });

  const included = (body as Rec).included;
  let usd: number | null = null;
  if (Array.isArray(included)) {
    for (const raw of included) {
      const item = raw as Rec;
      if (item == null || item.type !== 'member') continue;
      const rel = (item.relationships as Rec | undefined)?.campaign as Rec | undefined;
      const campaignId = (rel?.data as Rec | undefined)?.id;
      if (campaignId == null || String(campaignId) !== PATREON_CAMPAIGN_ID) continue;
      const attrs = (item.attributes ?? {}) as Rec;
      if (attrs.patron_status !== 'active_patron') continue;
      usd = monthlyUsd(item, included);
      break;
    }
  }

  const tier = tierFromUsd(usd);
  if (tier) return await cachePut('patreon', token, { identity, tier });
  // not cached, so a new pledge counts for the next room
  const isEmailUnverified = (data!.attributes as Rec | undefined)?.is_email_verified === false;
  return { identity, tier: 'free', isEmailUnverified };
}

export async function verifySupabase(id: string, email: string, deviceId: string, os: string): Promise<AuthResult> {
  const proof = `${id}\u0000${email}\u0000${deviceId}\u0000${os}`;
  const cached = await cacheGet('supabase', proof);
  if (cached) return cached;

  let res: Response;
  try {
    res = await fetch(SUPABASE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'check', id, email, deviceId, os }),
    });
  } catch {
    return { error: 'upstream' };
  }
  if (res.status >= 500) return { error: 'upstream' };

  const body = await readJson(res);
  if (body == null) return { error: 'upstream' };
  const rec = body as Rec;
  if (rec.error != null) return { error: 'membership_invalid' };

  const sub = rec.sub as Rec | undefined;
  if (sub == null || typeof sub !== 'object') return { error: 'membership_invalid' };
  if (!available(sub.available_till)) return { error: 'membership_invalid' };

  const identity = `supabase:${id}`;
  const typed = typeof sub.type === 'string' ? sub.type.toLowerCase() : null;
  if (typed && TIER_NAMES.has(typed)) return await cachePut('supabase', proof, { identity, tier: typed as Tier });

  const tier = tierFromUsd(typeof sub.usd === 'number' ? sub.usd : Number(sub.usd));
  if (!tier) return { error: 'membership_invalid' };
  return await cachePut('supabase', proof, { identity, tier });
}

type Rec = Record<string, unknown>;

function available(value: unknown): boolean {
  if (value == null) return true;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) return true;
  return ms > Date.now();
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function cacheKey(kind: string, proof: string): Promise<string> {
  return `https://relay.invalid/mv/${kind}/${await sha256hex(proof)}`;
}

async function cacheGet(kind: string, proof: string): Promise<Identity | null> {
  try {
    const hit = await caches.default.match(new Request(await cacheKey(kind, proof)));
    if (!hit) return null;
    const value = (await hit.json()) as Identity;
    return value && typeof value.identity === 'string' ? value : null;
  } catch {
    return null;
  }
}

async function cachePut(kind: string, proof: string, value: Identity): Promise<Identity> {
  try {
    const res = new Response(JSON.stringify(value), {
      headers: { 'content-type': 'application/json', 'cache-control': `max-age=${CACHE_TTL}` },
    });
    await caches.default.put(new Request(await cacheKey(kind, proof)), res);
  } catch {
    /* cache is best effort */
  }
  return value;
}
