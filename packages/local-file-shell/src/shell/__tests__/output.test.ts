import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { collectCommandOutput } from '../runner';

async function output(bytes: Buffer, windows = true) {
  const stream = new PassThrough();
  const chunks: string[] = [];
  collectCommandOutput(stream, chunks, windows);
  const done = new Promise<void>((resolve) => stream.once('end', resolve));
  for (const byte of bytes) stream.write(Buffer.from([byte]));
  stream.end();
  await done;
  return chunks.join('');
}

describe('command output', () => {
  it('preserves UTF-8 split across reads on both platforms', async () => {
    const text = '中文测试 🦁\n';
    for (const windows of [true, false])
      expect(await output(Buffer.from(text), windows)).toBe(text);
  });

  it('decodes split Windows GBK output without changing non-Windows interpretation', async () => {
    const gbk = Buffer.from('b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1ee', 'hex');
    expect(await output(gbk)).toBe('不是内部或外部命令');
    expect(await output(gbk, false)).toBe(gbk.toString());
  });
});

it('keeps the first byte when a CP936 lead byte also starts a UTF-8 character', async () => {
  expect(await output(Buffer.from('d6d0cec4', 'hex'))).toBe('中文');
});

it('keeps stdout and stderr independent during incremental reads', () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  collectCommandOutput(stdout, out, true);
  collectCommandOutput(stderr, err, true);
  const utf8 = Buffer.from('开始\n\n🦁');
  stdout.write(utf8.subarray(0, -2));
  stderr.write(Buffer.from('b2bbca', 'hex'));
  expect(out.join('')).toBe('开始\n\n');
  expect(err.join('')).toBe('不');
  stdout.end(utf8.subarray(-2));
  stderr.end(Buffer.from('c7', 'hex'));
  expect(out.join('')).toBe('开始\n\n🦁');
  expect(err.join('')).toBe('不是');
});
