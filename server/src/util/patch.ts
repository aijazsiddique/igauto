/**
 * Keep only the fields the caller actually sent. zod's .partial() still fills in .default() values for missing fields,
 * which would silently reset them on an update.
 */
export function onlyGiven<T extends Record<string, unknown>>(parsed: T, raw: unknown): Partial<T> {
  const sent = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(Object.entries(parsed).filter(([k, v]) => v !== undefined && Object.prototype.hasOwnProperty.call(sent, k) && sent[k] !== undefined)) as Partial<T>;
}
