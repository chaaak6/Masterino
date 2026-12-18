// Some tool results contain a NUL followed by two hex digits instead of a
// Unicode character (e.g. "mont\0e9e" for "montée"). Keep this JSON-only repair.
const cleanJsonString = (text: string) =>
  text.replaceAll(/\0([0-9a-f]{2})?/gi, (_, hex?: string) =>
    hex && hex !== '00' ? String.fromCharCode(Number.parseInt(hex, 16)) : '',
  );

/** Remove actual NULs before PostgreSQL insertion, preserving literal source escapes. */
export const sanitizeNullBytes = <T>(val: T): T => {
  if (typeof val === 'string') return val.replaceAll('\0', '') as T;
  if (val === null || typeof val !== 'object') return val;

  const json = JSON.stringify(val);
  if (!json.includes('\\u0000')) return JSON.parse(json);

  // Editing serialized JSON can leave a dangling backslash in source code or
  // nested tool arguments. A reviver sees decoded strings, including object keys.
  return JSON.parse(json, (_, value: unknown) => {
    if (typeof value === 'string') return cleanJsonString(value);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (keys.some((key) => key.includes('\0'))) {
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [cleanJsonString(key), item]),
        );
      }
    }
    return value;
  });
};
