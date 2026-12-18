import { getRedisConfig } from '@/envs/redis';
import { initializeRedis } from '@/libs/redis';

const REQUESTS_PER_MINUTE = 30;
const CHARACTERS_PER_MINUTE = 24_000;
const MAX_CONCURRENT_PER_PROCESS = 4;

const active = new Map<string, number>();
const localUsage = new Map<string, { characters: number; requests: number }>();

// Use one expiring key per user so replicas share an atomic allowance.
const chargeUsage = `
  local usage = redis.call('HMGET', KEYS[1], 'requests', 'characters')
  if tonumber(usage[1] or 0) >= tonumber(ARGV[1]) or
     tonumber(usage[2] or 0) + tonumber(ARGV[3]) > tonumber(ARGV[2]) then
    return 0
  end
  redis.call('HINCRBY', KEYS[1], 'requests', 1)
  redis.call('HINCRBY', KEYS[1], 'characters', ARGV[3])
  if not usage[1] then redis.call('EXPIRE', KEYS[1], 60) end
  return 1
`;

async function consume(userId: string, characters: number) {
  const redis = await initializeRedis(getRedisConfig());
  if (redis) {
    const allowed = await redis.eval<number>(
      chargeUsage,
      1,
      `tts:microsoft:${userId}`,
      REQUESTS_PER_MINUTE,
      CHARACTERS_PER_MINUTE,
      characters,
    );
    return allowed === 1;
  }

  // Single-process installations can run without Redis.
  let usage = localUsage.get(userId);
  if (!usage) {
    usage = { characters: 0, requests: 0 };
    localUsage.set(userId, usage);
    setTimeout(() => localUsage.delete(userId), 60_000).unref();
  }
  if (
    usage.requests >= REQUESTS_PER_MINUTE ||
    usage.characters + characters > CHARACTERS_PER_MINUTE
  )
    return false;
  usage.characters += characters;
  usage.requests++;
  return true;
}

export const withSpeechBudget = async (
  userId: string,
  characters: number,
  run: () => Promise<Response>,
) => {
  const limited = () => new Response(null, { headers: { 'Retry-After': '60' }, status: 429 });
  const count = active.get(userId) ?? 0;
  if (count >= MAX_CONCURRENT_PER_PROCESS) return limited();
  active.set(userId, count + 1);
  try {
    if (!(await consume(userId, characters))) return limited();
    return await run();
  } finally {
    const remaining = (active.get(userId) ?? 1) - 1;
    if (remaining === 0) active.delete(userId);
    else active.set(userId, remaining);
  }
};
