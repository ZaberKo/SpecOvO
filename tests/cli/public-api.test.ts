import { describe, expect, it } from 'vitest';
import * as specovo from '../../src/index.js';
import { runSpecovoCli, SPECOVO_USAGE } from '../../src/cli/run-cli.js';
import { MemoryStream } from './helpers.js';

describe('specovo public API and CLI surface', () => {
  it('re-exports storage, execution, feishu, agents, workflow, and cli namespaces', () => {
    expect(typeof specovo.storage.SpecovoStore).toBe('function');
    expect(typeof specovo.execution.BwrapSandbox).toBe('function');
    expect(typeof specovo.feishu.gateway.MultiProjectFeishuGateway).toBe('function');
    expect(typeof specovo.feishu.cards.ThreadProgressCardController).toBe('function');
    expect(typeof specovo.feishu.cards.ConfigPanelController).toBe('function');
    expect(typeof specovo.feishu.cards.ProjectDashboardController).toBe('function');
    expect(typeof specovo.feishu.docs.SpecCloudDocsMirror).toBe('function');
    expect(typeof specovo.agents.ThreadOrchestratorManager).toBe('function');
    expect(typeof specovo.workflow.GateWorkflowEngine).toBe('function');
    expect(typeof specovo.workflow.ProjectOnboardingWorkflow).toBe('function');
    expect(typeof specovo.workflow.createSpecovoWorkflowRuntime).toBe('function');
    expect(typeof specovo.cli.runSpecovoCli).toBe('function');
    expect(typeof specovo.cli.createDaemonWorkflowHandlers).toBe('function');
    expect(specovo.SpecovoDaemon).toBe(specovo.cli.SpecovoDaemon);
    expect(specovo.createDaemonWorkflowHandlers).toBe(specovo.cli.createDaemonWorkflowHandlers);
    expect(specovo.createSpecovoWorkflowRuntime).toBe(specovo.workflow.createSpecovoWorkflowRuntime);
    expect(specovo.GateWorkflowEngine).toBe(specovo.workflow.GateWorkflowEngine);
    expect(specovo.ProjectOnboardingWorkflow).toBe(specovo.workflow.ProjectOnboardingWorkflow);
    expect(specovo.runSpecovoCli).toBe(runSpecovoCli);
    expect(specovo.SpecovoStore).toBe(specovo.storage.SpecovoStore);
  });

  it('prints help and version, and rejects unknown commands with usage exit code 2', async () => {
    const help = new MemoryStream();
    expect(await runSpecovoCli(['--help'], { stdout: help, stderr: help })).toBe(0);
    expect(help.text).toBe(SPECOVO_USAGE);

    const bare = new MemoryStream();
    expect(await runSpecovoCli([], { stdout: bare, stderr: bare })).toBe(2);

    const version = new MemoryStream();
    expect(await runSpecovoCli(['--version'], { stdout: version, stderr: version })).toBe(0);
    expect(version.text).toBe('specovo 0.1.0\n');

    const unknown = new MemoryStream();
    expect(await runSpecovoCli(['deploy'], { stdout: unknown, stderr: unknown })).toBe(2);
    expect(unknown.text).toContain('Unknown command "deploy"');

    const extra = new MemoryStream();
    expect(await runSpecovoCli(['status', 'extra'], { stdout: extra, stderr: extra })).toBe(2);
    expect(await runSpecovoCli(['start', '--json'], { stdout: extra, stderr: extra })).toBe(2);
    expect(await runSpecovoCli(['status', '--home', ' '], { stdout: extra, stderr: extra })).toBe(2);
  });
});
