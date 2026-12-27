import type { RelayEnv, Tier } from './types';

export const TEXT_MAX = 2048;
export const BIN_MAX_GUEST = 16 * 1024;
export const BIN_MAX_HOST = 1024 * 1024;

export const BURST_GUEST = 40;
export const REFILL_GUEST = 4;
export const BURST_HOST = 400;
export const REFILL_HOST = 60;

export const MAX_PENDING = 20;
export const MAX_PENDING_PER_IP = 3;
export const MAX_UNJOINED_PER_IP = 8;
export const MAX_RETAINED_MEMBERS = 200;
export const MAX_BANS = 500;
export const MAX_SUCCESSORS = 64;

export const JOIN_RATE_MAX = 20;
export const JOIN_RATE_WINDOW = 60_000;
export const JOIN_RATE_IPS = 512;
export const CREATE_RATE_MAX = 10;
export const CREATE_RATE_WINDOW = 600_000;
export const LIST_RATE_MAX = 60;
export const LIST_RATE_WINDOW = 60_000;
export const LIST_RATE_IPS = 4096;

export const FREE_ROOMS_MAX = 25;
export const FREE_MEMBERS_MAX = 10;
export const FREE_LIFETIME_MS = 21_600_000;
export const FREE_MESSAGES_MAX = 10_000;
export const FREE_MESSAGES_WINDOW = 3_600_000;
/** The `OwnerDO` instance counting every open free room. */
export const FREE_ROOMS_OWNER = 'free';

export const NAME_MAX = 32;
export const DID_MAX = 64;
export const PASSWORD_MAX = 64;
export const BODY_MAX = 8 * 1024;
export const SUMMARY_NAME_MAX = 48;
export const SUMMARY_TEXT_MAX = 80;

/** The one directory instance. */
export const DIR_NAME = 'global';
export const DIR_REFRESH_MS = 60_000;
export const DIR_TTL_MS = 900_000;
export const DIR_MAX_ENTRIES = 2000;
export const LIST_LIMIT_DEFAULT = 25;
export const LIST_LIMIT_MAX = 50;
export const LIST_CACHE_MS = 5000;

export const TIER_LIMITS: Record<Exclude<Tier, 'free' | 'selfhost'>, { max: number; rooms: number }> = {
  cutie: { max: 50, rooms: 2 },
  pookie: { max: 100, rooms: 3 },
  patootie: { max: 200, rooms: 4 },
  owner: { max: 500, rooms: 10 },
};

export function num(value: string | undefined, fallback: number): number {
  if (value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function membershipOn(env: RelayEnv): boolean {
  return (env.MEMBERSHIP ?? 'on').toLowerCase() !== 'off';
}

export function createPasswordOf(env: RelayEnv): string | null {
  if (membershipOn(env)) return null;
  const p = env.CREATE_PASSWORD;
  return p != null && p.length > 0 ? p : null;
}

export function directoryOn(env: RelayEnv): boolean {
  return (env.DIRECTORY ?? 'on').toLowerCase() !== 'off';
}

export function directoryTtl(env: RelayEnv): number {
  return num(env.DIRECTORY_TTL_MS, DIR_TTL_MS);
}

export function listLimit(raw: string | null): number {
  const n = raw == null ? NaN : Number(raw);
  if (!Number.isFinite(n)) return LIST_LIMIT_DEFAULT;
  return Math.min(LIST_LIMIT_MAX, Math.max(1, Math.floor(n)));
}

export interface Timers {
  join: number;
  pending: number;
  grace: number;
  idle: number;
  dropClose: number;
  refresh: number;
  liveness: number;
  freeMessages: number;
}

export function timers(env: RelayEnv): Timers {
  return {
    join: num(env.JOIN_TIMEOUT_MS, 10_000),
    pending: num(env.PENDING_TIMEOUT_MS, 120_000),
    grace: num(env.HOST_GRACE_MS, 60_000),
    idle: num(env.IDLE_TIMEOUT_MS, 600_000),
    dropClose: num(env.RATE_DROP_CLOSE, 200),
    refresh: num(env.DIRECTORY_REFRESH_MS, DIR_REFRESH_MS),
    // 0 disables the sweep
    liveness: num(env.LIVENESS_MS, 150_000) || Infinity,
    freeMessages: num(env.FREE_MESSAGES_MAX, FREE_MESSAGES_MAX) || Infinity,
  };
}

export function selfhostMax(env: RelayEnv): number {
  return Math.max(1, Math.floor(num(env.SELFHOST_MAX_MEMBERS, 100)));
}

/** This is the emergency switch, so an unreadable value means off. */
export function freeRoomsMax(env: RelayEnv): number {
  if (env.FREE_ROOMS_MAX == null) return FREE_ROOMS_MAX;
  return num(env.FREE_ROOMS_MAX, 0);
}

export function freeRoomsOn(env: RelayEnv): boolean {
  return membershipOn(env) && freeRoomsMax(env) > 0;
}

export function freeMembersMax(env: RelayEnv): number {
  return Math.max(1, Math.floor(num(env.FREE_MEMBERS_MAX, FREE_MEMBERS_MAX)));
}

export function canBePublic(tier: Tier): boolean {
  return tier !== 'free';
}

export function roomLifetime(env: RelayEnv, tier: Tier): number {
  if (tier === 'free') return num(env.FREE_LIFETIME_MS, FREE_LIFETIME_MS);
  return num(env.ROOM_LIFETIME_MS, 86_400_000);
}

export function isBlocked(env: RelayEnv, identity: string): boolean {
  if (!env.BLOCKED_IDS) return false;
  return env.BLOCKED_IDS.split(',').some((id) => id.trim() === identity);
}

export function tierLimits(env: RelayEnv, tier: Tier): { max: number; rooms: number } {
  if (tier === 'selfhost') return { max: selfhostMax(env), rooms: Infinity };
  if (tier === 'free') return { max: freeMembersMax(env), rooms: 1 };
  return TIER_LIMITS[tier];
}
