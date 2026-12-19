import type { DiagnosticStatus, DoctorReport } from './doctor.js';
import type { StatusReport } from './status.js';

const STATUS_LABELS: Record<DiagnosticStatus, string> = {
  pass: '[PASS]',
  warn: '[WARN]',
  fail: '[FAIL]',
  skip: '[SKIP]',
};

/**
 * Strips terminal control characters from values sourced from local files so
 * a crafted `.jsonc` value cannot inject ANSI escape sequences into the terminal.
 */
export function sanitizeTerminalText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?');
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`SpecOvO doctor — SPECOVO_HOME: ${sanitizeTerminalText(report.specovoHome)}`);
  lines.push('');
  for (const check of report.checks) {
    lines.push(`${STATUS_LABELS[check.status]} ${check.title}: ${sanitizeTerminalText(check.message)}`);
    if (check.hint && (check.status === 'fail' || check.status === 'warn')) {
      lines.push(`       hint: ${sanitizeTerminalText(check.hint)}`);
    }
  }
  lines.push('');
  const { pass, warn, fail, skip } = report.summary;
  lines.push(
    `${report.ok ? 'Ready' : 'Not ready'}: ${pass} passed, ${warn} warning(s), ${fail} failed, ${skip} skipped`,
  );
  return `${lines.join('\n')}\n`;
}

export function formatStatusReport(report: StatusReport): string {
  const s = sanitizeTerminalText;
  const lines: string[] = [];
  lines.push(`SpecOvO status — SPECOVO_HOME: ${s(report.specovoHome)}`);

  const daemon = report.daemon;
  const daemonLine =
    daemon.state === 'running'
      ? `running (pid ${daemon.pid ?? '?'})`
      : daemon.state === 'stale'
        ? `stale lock${daemon.pid !== undefined ? ` (pid ${daemon.pid} is not alive)` : ''}; the previous daemon exited uncleanly`
        : daemon.state === 'stopped'
          ? `stopped${daemon.runtime?.stoppedAt ? ` at ${daemon.runtime.stoppedAt}` : ''}`
          : 'never started';
  lines.push(`Daemon: ${daemonLine}`);
  if (daemon.runtime && daemon.state === 'running') {
    const connected = daemon.runtime.projects.filter((p) => p.gateway === 'connected').length;
    lines.push(
      `  gateways: ${connected}/${daemon.runtime.projects.length} connected, bitable sync: ${daemon.runtime.bitableSync}, recovered sessions: ${daemon.runtime.recoveredSessions.length}`,
    );
  }

  if (!report.homeExists) {
    lines.push('SPECOVO_HOME does not exist yet. Run `specovo start` to initialize it.');
    return `${lines.join('\n')}\n`;
  }

  lines.push(
    report.globalConfig.valid
      ? `Global config: valid (orchestrator ${s(report.globalConfig.orchestrator ?? '?')}; presets: ${report.globalConfig.presets.map(s).join(', ') || 'none'})`
      : `Global config: INVALID — ${s(report.globalConfig.error ?? 'unknown error')}`,
  );

  if (report.projects.length === 0) {
    lines.push('Projects: none configured');
  }
  for (const project of report.projects) {
    lines.push('');
    if (!project.valid) {
      lines.push(`Project ${s(project.id)}: INVALID — ${s(project.error ?? 'unknown error')}`);
      continue;
    }
    const name = project.name ? ` (${s(project.name)})` : '';
    lines.push(`Project ${s(project.id)}${name}`);
    lines.push(`  initialized: ${project.initialized ? 'yes' : 'no (awaiting Maintainer @Bot onboarding)'}`);
    lines.push(`  repo: ${s(project.repoPath ?? '?')} @ ${s(project.baseBranch ?? '?')}`);
    if (project.defaults) {
      const coderCli = project.defaults.coderCli ? ` [${project.defaults.coderCli}]` : '';
      const reviewerCli = project.defaults.reviewerCli ? ` [${project.defaults.reviewerCli}]` : '';
      lines.push(
        `  defaults: coder=${s(project.defaults.coder)}${coderCli}, reviewer=${s(project.defaults.reviewer)}${reviewerCli}`,
      );
    }
    lines.push(`  tasks: ${project.totalTasks} total, ${project.activeTasks.length} active`);
    for (const task of project.activeTasks) {
      const title = task.title ? ` — ${s(task.title)}` : '';
      lines.push(`    • ${s(task.slug)} [${task.stage}]${title}`);
      lines.push(
        `      coder=${s(task.coder ?? '?')}${task.coderSource ? ` (${task.coderSource})` : ''}, reviewer=${s(task.reviewer ?? '?')}${task.reviewerSource ? ` (${task.reviewerSource})` : ''}`,
      );
      if (task.specWorktree) {
        lines.push(`      spec worktree: ${s(task.specWorktree.path)}${task.specWorktree.exists ? '' : ' (missing)'}`);
      }
      if (task.codeWorktree) {
        lines.push(`      code worktree: ${s(task.codeWorktree.path)}${task.codeWorktree.exists ? '' : ' (missing)'}`);
      }
    }
    for (const invalid of project.invalidTasks) {
      lines.push(`    ! ${s(invalid.file)}: ${s(invalid.error)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
