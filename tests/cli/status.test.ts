import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSpecovoCli } from '../../src/cli/run-cli.js';
import {
  resolveDaemonRuntimePaths,
  writeDaemonStatus,
} from '../../src/cli/runtime-files.js';
import { collectStatus, type StatusReport } from '../../src/cli/status.js';
import { buildTaskState, MemoryStream, PROJECT_ID, seedHealthyHome } from './helpers.js';

function seedStatusHome() {
  const seeded = seedHealthyHome('status', {
    projectOverride: {
      development: {
        reviewer: {
          harness: 'codex',
          model: 'gpt-5-codex',
        },
      },
    },
  });
  const specWorktree = seeded.store.paths.specWorktreeDir(PROJECT_ID, 'fix-export');
  const codeWorktree = seeded.store.paths.codeWorktreeDir(PROJECT_ID, 'fix-export');
  fs.mkdirSync(specWorktree, { recursive: true });
  seeded.store.writeTaskState(
    buildTaskState({
      slug: 'fix-export',
      stage: 'coding',
      coder: { harness: 'pi', model: 'openai-codex/gpt-5', thinkingLevel: 'high' },
      specWorktreePath: specWorktree,
      codeWorktreePath: codeWorktree,
      progressCardMessageId: 'om_progress_1',
    }),
  );
  seeded.store.writeTaskState(buildTaskState({ slug: 'add-audit', stage: 'plan_review' }));
  seeded.store.writeTaskState(buildTaskState({ slug: 'old-merged', stage: 'merged' }));
  fs.writeFileSync(seeded.store.paths.taskStatePath(PROJECT_ID, 'broken'), '{ not json');
  return { ...seeded, specWorktree, codeWorktree };
}

describe('specovo status (offline)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports global Bot, symmetric workflow/development config, project overrides, and active tasks', () => {
    const seeded = seedStatusHome();
    const report = collectStatus({ homeDir: seeded.home, env: seeded.env });

    expect(report.homeExists).toBe(true);
    expect(report.feishuBot).toMatchObject({
      valid: true,
      configured: true,
      appId: 'cli_global_app',
      domain: 'feishu',
      globalAdminsCount: 1,
    });
    expect(report.globalConfig).toMatchObject({
      valid: true,
      orchestrator: 'anthropic/claude-sonnet-4-6',
      subagent: 'anthropic/claude-haiku-4-5 (low)',
      coder: 'claude/claude-sonnet-4-6',
      reviewer: 'codex',
    });
    expect(report.projects).toHaveLength(1);

    const project = report.projects[0]!;
    expect(project.valid).toBe(true);
    expect(project.initialized).toBe(true);
    expect(project.baseBranch).toBe('develop');
    expect(project.hasOverrideConfig).toBe(true);
    expect(project.defaults).toEqual({
      orchestrator: 'anthropic/claude-sonnet-4-6',
      subagent: 'anthropic/claude-haiku-4-5 (low)',
      coder: 'claude/claude-sonnet-4-6',
      reviewer: 'codex/gpt-5-codex',
    });
    expect(project.totalTasks).toBe(3);
    expect(project.taskCounts).toEqual({ coding: 1, plan_review: 1, merged: 1 });
    expect(project.activeTasks.map((t) => t.slug)).toEqual(['add-audit', 'fix-export']);

    const coding = project.activeTasks.find((t) => t.slug === 'fix-export')!;
    expect(coding.stage).toBe('coding');
    expect(coding.coder).toBe('pi/openai-codex/gpt-5/high');
    expect(coding.coderSource).toBe('task');
    expect(coding.reviewer).toBe('codex/gpt-5-codex');
    expect(coding.reviewerSource).toBe('project');
    expect(coding.specWorktree).toEqual({ path: seeded.specWorktree, exists: true });
    expect(coding.codeWorktree).toEqual({ path: seeded.codeWorktree, exists: false });

    const planning = project.activeTasks.find((t) => t.slug === 'add-audit')!;
    expect(planning.coderSource).toBe('global');
    expect(planning.reviewerSource).toBe('project');

    expect(project.invalidTasks).toHaveLength(1);
    expect(project.invalidTasks[0]!.file).toBe('broken.jsonc');
    expect(report.daemon.state).toBe('not_started');
  });

  it('distinguishes running, stale, and cleanly stopped daemon runtime state', () => {
    const seeded = seedStatusHome();
    const runtimePaths = resolveDaemonRuntimePaths(seeded.home);
    fs.mkdirSync(runtimePaths.runDir, { recursive: true });
    fs.writeFileSync(
      runtimePaths.lockPath,
      JSON.stringify({ pid: 424242, hostname: 'host', acquiredAt: '2026-12-19T10:00:00.000Z' }),
    );
    writeDaemonStatus(runtimePaths, {
      pid: 424242,
      state: 'running',
      nodeVersion: '26.1.0',
      startedAt: '2026-12-19T10:00:00.000Z',
      updatedAt: '2026-12-19T10:00:30.000Z',
      bitableSync: 'running',
      projects: [{ id: PROJECT_ID, gateway: 'connected' }],
      recoveredSessions: [],
      heartbeats: [],
    });

    const running = collectStatus({ homeDir: seeded.home, env: seeded.env, isAlive: () => true });
    expect(running.daemon.state).toBe('running');
    expect(running.daemon.pid).toBe(424242);
    expect(running.daemon.runtime?.projects).toEqual([{ id: PROJECT_ID, gateway: 'connected' }]);

    const stale = collectStatus({ homeDir: seeded.home, env: seeded.env, isAlive: () => false });
    expect(stale.daemon.state).toBe('stale');

    fs.writeFileSync(runtimePaths.lockPath, 'garbage');
    expect(collectStatus({ homeDir: seeded.home, env: seeded.env }).daemon).toMatchObject({
      state: 'stale',
      lockCorrupt: true,
    });
  });

  it('reports an invalid project.jsonc and a missing SPECOVO_HOME without throwing', () => {
    const seeded = seedStatusHome();
    fs.writeFileSync(seeded.store.paths.projectConfigPath(PROJECT_ID), '{"id": "proj-alpha"}');
    const report = collectStatus({ homeDir: seeded.home, env: seeded.env });
    expect(report.projects[0]!.valid).toBe(false);
    expect(report.projects[0]!.error).toContain('ProjectConfig schema validation failed');

    const missing = collectStatus({ homeDir: path.join(seeded.root, 'nowhere'), env: seeded.env });
    expect(missing.homeExists).toBe(false);
    expect(missing.projects).toEqual([]);
    expect(missing.daemon.state).toBe('not_started');
  });

  it('runs through runSpecovoCli with zero network activity', async () => {
    const seeded = seedStatusHome();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const connectSpy = vi.spyOn(net.Socket.prototype, 'connect');

    const stdout = new MemoryStream();
    const stderr = new MemoryStream();
    const exitCode = await runSpecovoCli(['status', '--home', seeded.home, '--json'], {
      env: seeded.env,
      stdout,
      stderr,
    });
    expect(exitCode).toBe(0);
    expect(stderr.text).toBe('');
    const parsed = JSON.parse(stdout.text) as StatusReport;
    expect(parsed.projects[0]!.activeTasks).toHaveLength(2);

    const human = new MemoryStream();
    expect(await runSpecovoCli(['status', '--home', seeded.home], { env: seeded.env, stdout: human, stderr })).toBe(0);
    expect(human.text).toContain('Feishu Bot: configured (appId=cli_global_app');
    expect(human.text).toContain('Project proj-alpha (Alpha)');
    expect(human.text).toContain('fix-export [coding]');
    expect(human.text).toContain('coder=pi/openai-codex/gpt-5/high (task), reviewer=codex/gpt-5-codex (project)');
    expect(human.text).toContain('(missing)');
    expect(human.text).toContain('Daemon: never started');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('strips terminal control sequences from file-sourced values', async () => {
    const seeded = seedStatusHome();
    seeded.store.writeTaskState(
      buildTaskState({ slug: 'evil-title', stage: 'intake', title: 'Hello\u001b[2J\u001b]0;pwned\u0007' }),
    );
    const human = new MemoryStream();
    await runSpecovoCli(['status', '--home', seeded.home], { env: seeded.env, stdout: human, stderr: human });
    expect(human.text).toContain('evil-title [intake]');
    expect(human.text).not.toContain('\u001b');
    expect(human.text).not.toContain('\u0007');
  });
});
