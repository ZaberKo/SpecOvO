import { SchemaValidationError } from '../storage/errors.js';

/**
 * Renders an error into a single diagnostic line without stack traces.
 * Storage errors never embed secret values, so their messages are safe to print.
 */
export function describeError(error: unknown): string {
  if (error instanceof SchemaValidationError) {
    const issues = error.issues
      .slice(0, 8)
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join('; ');
    const more = error.issues.length > 8 ? ` (+${error.issues.length - 8} more)` : '';
    return `${error.schemaName} schema validation failed: ${issues}${more}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function isErrnoCode(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as NodeJS.ErrnoException).code === code
  );
}
