export function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${'code' in error ? String(error.code) + ': ' : ''}${error.message}`;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return `${'code' in error ? String(error.code) + ': ' : ''}${String(error.message)}`;
  return String(error);
}
