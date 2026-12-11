type HandoffIdentifiers = Partial<
  Record<
    | 'assistantMessageId'
    | 'executionAttemptId'
    | 'messageId'
    | 'operationId'
    | 'toolCallId'
    | 'topicId',
    string | null
  >
>;

export const logToolHandoff = (
  event: string,
  identifiers: HandoffIdentifiers,
  outcome?: { code?: string; httpStatus?: number; stage?: string },
) => {
  const ids = Object.fromEntries(
    Object.entries(identifiers).filter(([, value]) => value && /^[\w.:-]{1,160}$/.test(value)),
  );
  console.info('[chat-tool-lifecycle]', { ...ids, ...outcome, event });
};
