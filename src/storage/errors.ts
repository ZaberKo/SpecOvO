export interface SchemaValidationIssue {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

export class StorageError extends Error {
  public readonly code: string;

  constructor(message: string, code = 'ERR_SPECOVO_STORAGE', options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class JsoncParseError extends StorageError {
  public readonly sourcePath?: string;
  public readonly line?: number;
  public readonly column?: number;

  constructor(
    message: string,
    details?: {
      sourcePath?: string;
      line?: number;
      column?: number;
      cause?: unknown;
    },
  ) {
    const location = [
      details?.sourcePath,
      details?.line !== undefined ? `line ${details.line}` : undefined,
      details?.column !== undefined ? `col ${details.column}` : undefined,
    ]
      .filter(Boolean)
      .join(':');
    const formatted = location ? `${message} (${location})` : message;
    super(
      formatted,
      'ERR_SPECOVO_JSONC_PARSE',
      details?.cause !== undefined ? { cause: details.cause } : undefined,
    );
    this.sourcePath = details?.sourcePath;
    this.line = details?.line;
    this.column = details?.column;
  }
}

export class SchemaValidationError extends StorageError {
  public readonly schemaName: string;
  public readonly issues: readonly SchemaValidationIssue[];
  public readonly sourcePath?: string;

  constructor(
    schemaName: string,
    issues: readonly SchemaValidationIssue[],
    sourcePath?: string,
  ) {
    const summary = issues
      .map((issue) => `${issue.path}: ${issue.message} [${issue.keyword}]`)
      .join('; ');
    const target = sourcePath ? `${schemaName} (${sourcePath})` : schemaName;
    super(
      `Schema validation failed for ${target}: ${summary}`,
      'ERR_SPECOVO_SCHEMA_VALIDATION',
    );
    this.schemaName = schemaName;
    this.issues = issues;
    this.sourcePath = sourcePath;
  }
}

export class SecretIsolationError extends StorageError {
  public readonly fieldPath: string;

  constructor(fieldPath: string, reason: string) {
    super(
      `Secret isolation violation at "${fieldPath}": ${reason}`,
      'ERR_SPECOVO_SECRET_ISOLATION',
    );
    this.fieldPath = fieldPath;
  }
}

export class MissingSecretEnvError extends StorageError {
  public readonly envVarName: string;

  constructor(envVarName: string) {
    super(
      `Required secret environment variable "${envVarName}" is not set or is empty`,
      'ERR_SPECOVO_MISSING_SECRET_ENV',
    );
    this.envVarName = envVarName;
  }
}

export class PathSecurityError extends StorageError {
  constructor(message: string) {
    super(message, 'ERR_SPECOVO_PATH_SECURITY');
  }
}
