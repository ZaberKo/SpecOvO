import type { HostProbe } from '../host-probe.js';

export type DiagnosticStatus = 'pass' | 'warn' | 'fail' | 'skip';

export type DiagnosticCategory =
  | 'runtime'
  | 'binaries'
  | 'sandbox'
  | 'home'
  | 'config'
  | 'secrets'
  | 'agents';

export type DiagnosticDetailValue = string | number | boolean | readonly string[];

export interface DiagnosticCheck {
  readonly id: string;
  readonly category: DiagnosticCategory;
  readonly title: string;
  readonly status: DiagnosticStatus;
  readonly message: string;
  readonly hint?: string;
  readonly details?: Readonly<Record<string, DiagnosticDetailValue>>;
}

export interface DoctorSummary {
  readonly pass: number;
  readonly warn: number;
  readonly fail: number;
  readonly skip: number;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly specovoHome: string;
  readonly generatedAt: string;
  readonly summary: DoctorSummary;
  readonly checks: readonly DiagnosticCheck[];
}

export interface DoctorOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly probe?: HostProbe;
  /** Downgrades Node.js 24/25 from `fail` to a non-fatal development `warn`. */
  readonly allowNode24?: boolean;
  readonly bwrapPath?: string;
  readonly piAuthPath?: string | null;
  readonly now?: () => Date;
}

export class CheckCollector {
  public readonly checks: DiagnosticCheck[] = [];

  public add(check: DiagnosticCheck): DiagnosticCheck {
    this.checks.push(check);
    return check;
  }
}

export function summarizeChecks(checks: readonly DiagnosticCheck[]): DoctorSummary {
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) {
    summary[check.status] += 1;
  }
  return summary;
}

export function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0]?.trim() ?? '';
}
