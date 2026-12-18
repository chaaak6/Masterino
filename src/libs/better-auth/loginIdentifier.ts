import { eq } from 'drizzle-orm';

import { users } from '@/database/schemas/user';
import { serverDB } from '@/database/server';

// Only resolve identifiers inside existing authentication flows. Never return the
// resolved address to the browser, or use this for account creation.
export const resolveLoginIdentifier = async (username: string) => {
  const [user] = await serverDB
    .select({ email: users.email })
    .from(users)
    .where(eq(users.username, username))
    .limit(1);

  // Keep the normal Better Auth credential checks and dummy hashing for misses.
  return user?.email || `${crypto.randomUUID()}@unknown.invalid`;
};
