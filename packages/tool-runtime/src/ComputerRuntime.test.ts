import { describe, expect, it } from 'vitest';

import { ComputerRuntime } from './ComputerRuntime';

class Commands extends ComputerRuntime {
  constructor(private result: Record<string, unknown>) {
    super();
  }

  protected async callService() {
    return { result: this.result, success: true };
  }
}

describe('command output formatting', () => {
  it('reports stderr once when stdout is empty', async () => {
    const runtime = new Commands({ exitCode: 1, output: '失败', stderr: '失败', stdout: '' });
    const reply = await runtime.runCommand({ command: 'example' });

    expect(reply.success).toBe(false);
    expect(reply.content).toBe('Command failed with exit code 1\n\nStderr:\n失败');
  });

  it('keeps output from services without a stdout field', async () => {
    const runtime = new Commands({ exitCode: 0, output: '结果' });
    const reply = await runtime.runCommand({ command: 'example' });

    expect(reply.content).toBe('Command completed successfully.\n\nOutput:\n结果');
  });
});
