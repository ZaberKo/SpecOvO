import { describe, expect, it } from 'vitest';
import * as specovo from '../../src/index.js';
import { runSpecovoCli, SPECOVO_USAGE } from '../../src/cli/run-cli.js';
import { MemoryStream } from './helpers.js';

describe('specovo public API and CLI surface', () => {
  it('re-exports storage, execution, feishu, agents, workflow, and cli namespaces', () => {
    expect(typeof specovo.storage.SpecovoStore).toBe('function');
    expect(typeof specovo.execution.BwrapSandbox).toBe('function');
    expect(typeof specovo.execution.SingleWorktreeManager).toBe('function');
    expect(typeof specovo.execution.SingleRepoMerger).toBe('function');
    expect(typeof specovo.feishu.gateway.MultiProjectFeishuGateway).toBe('function');
    expect(typeof specovo.feishu.cards.ThreadProgressCardController).toBe('function');
    expect(typeof specovo.feishu.cards.ConfigPanelController).toBe('function');
    expect(typeof specovo.feishu.cards.ProjectDashboardController).toBe('function');
    expect(typeof specovo.feishu.cards.ApprovalCardsController).toBe('function');
    expect(typeof specovo.feishu.cards.StreamingReplyCardSession).toBe('function');
    expect(typeof specovo.feishu.cards.StreamingReplyFoldRegistry).toBe('function');
    expect(typeof specovo.feishu.cards.fold).toBe('function');
    expect(typeof specovo.feishu.cards.foldMarkdown).toBe('function');
    expect(typeof specovo.feishu.docs.SpecCloudDocsMirror).toBe('function');
    expect(typeof specovo.feishu.docs.ProjectBoardDocSynchronizer).toBe('function');
    expect(typeof specovo.agents.ThreadOrchestratorManager).toBe('function');
    expect(typeof specovo.workflow.GateWorkflowEngine).toBe('function');
    expect(typeof specovo.workflow.createSpecovoWorkflowRuntime).toBe('function');
    expect('ProjectOnboardingWorkflow' in specovo.workflow).toBe(false);
    expect('ProjectOnboardingWorkflow' in specovo).toBe(false);
    expect(typeof specovo.cli.runSpecovoCli).toBe('function');
    expect(typeof specovo.cli.createDaemonWorkflowHandlers).toBe('function');
    expect(specovo.SpecovoDaemon).toBe(specovo.cli.SpecovoDaemon);
    expect(specovo.createDaemonWorkflowHandlers).toBe(specovo.cli.createDaemonWorkflowHandlers);
    expect(specovo.createSpecovoWorkflowRuntime).toBe(specovo.workflow.createSpecovoWorkflowRuntime);
    expect(specovo.GateWorkflowEngine).toBe(specovo.workflow.GateWorkflowEngine);
    expect(specovo.SingleWorktreeManager).toBe(specovo.execution.SingleWorktreeManager);
    expect(specovo.SingleRepoMerger).toBe(specovo.execution.SingleRepoMerger);
    expect(specovo.BwrapSandbox).toBe(specovo.execution.BwrapSandbox);
    expect(specovo.ProjectBoardDocSynchronizer).toBe(specovo.feishu.docs.ProjectBoardDocSynchronizer);
    expect(specovo.ApprovalCardsController).toBe(specovo.feishu.cards.ApprovalCardsController);
    expect(specovo.StreamingReplyCardSession).toBe(specovo.feishu.cards.StreamingReplyCardSession);
    expect(specovo.StreamingReplyFoldRegistry).toBe(specovo.feishu.cards.StreamingReplyFoldRegistry);
    expect(specovo.fold).toBe(specovo.feishu.cards.fold);
    expect(specovo.foldMarkdown).toBe(specovo.feishu.cards.foldMarkdown);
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
