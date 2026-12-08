import debug from 'debug';
import type { Context } from 'hono';

import { getServerDB } from '@/database/server';
import { TaskService } from '@/server/services/task';

const log = debug('lobe-server:workflows:task:watchdog');

/**
 * Cron-style watchdog. Scans all `running` tasks where
 * `lastHeartbeatAt + heartbeatTimeout < now()` and marks them `failed`,
 * leaving an urgent brief for the user.
 *
 * No per-user authentication: this is a global sweep registered as a QStash
 * Schedule (cron). Signature verification is handled by the `qstashAuth`
 * middleware mounted on the route.
 */
export async function watchdog(c: Context) {
  try {
    const { checked, failed } = await TaskService.sweepHeartbeatTimeouts(await getServerDB());
    log('Watchdog scan: checked=%d failed=%d', checked, failed.length);
    return c.json({
      checked,
      failed,
      success: true,
    });
  } catch (error) {
    console.error('[task/watchdog] Error:', error);
    return c.json({ error: error instanceof Error ? error.message : 'Internal error' }, 500);
  }
}
