import { MicrosoftSpeechTTS } from '@lobehub/tts';
import { z } from 'zod';

import { checkAuth } from '@/app/(backend)/middleware/auth';
import { createSpeechResponse } from '@/server/utils/createSpeechResponse';

import { withSpeechBudget } from './budget';

const MAX_BYTES = 32 * 1024;
const payloadSchema = z.object({
  input: z.string().trim().min(1).max(5000),
  options: z.object({
    pitch: z.number().finite().optional(),
    rate: z.number().finite().optional(),
    style: z.enum(MicrosoftSpeechTTS.styleList).optional(),
    voice: z
      .string()
      .max(128)
      .regex(/^[\w-]+$/),
  }),
});

const readPayload = async (req: Request) => {
  if (Number(req.headers.get('content-length')) > MAX_BYTES)
    return new Response(null, { status: 413 });
  if (!req.body) return new Response(null, { status: 400 });

  const reader = req.body.getReader();
  const buffer = new Uint8Array(MAX_BYTES);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_BYTES) {
      void reader.cancel();
      return new Response(null, { status: 413 });
    }
    buffer.set(value, size);
    size += value.byteLength;
  }

  try {
    const parsed = payloadSchema.safeParse(
      JSON.parse(new TextDecoder().decode(buffer.subarray(0, size))),
    );
    if (parsed.success) return parsed.data;
  } catch {
    // Do not return or log speech text on parse errors.
  }
  return new Response(null, { status: 400 });
};

export const POST = checkAuth(async (req, { userId }) => {
  const payload = await readPayload(req);
  if (payload instanceof Response) return payload;

  return withSpeechBudget(userId, payload.input.length, () =>
    createSpeechResponse(
      () =>
        MicrosoftSpeechTTS.createRequest({
          payload: {
            ...payload,
            // The SDK interpolates the input into SSML. Accept plain text only.
            input: payload.input
              .replaceAll('&', '&amp;')
              .replaceAll('<', '&lt;')
              .replaceAll('>', '&gt;'),
          },
        }),
      {
        logTag: 'webapi/tts/microsoft',
        messages: {
          failure: 'Failed to synthesize speech',
          invalid: 'Unexpected payload from Microsoft speech API',
        },
      },
    ),
  );
});
