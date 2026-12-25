import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeHostProbe, type ProbeCommandResult } from '../../src/cli/host-probe.js';
import { USER_NAMESPACE_SYSCTL_PATHS } from '../../src/cli/doctor.js';
import type { Config, FeishuConfig, ProjectConfig, WorkflowState } from '../../src/storage/schemas.js';
import { SpecovoStore } from '../../src/storage/store.js';

export const PROJECT_ID = 'proj-alpha';
export const APP_SECRET_ENV = 'FEISHU_APP_SECRET';
export const ORCHESTRATOR_KEY_ENV = 'ANTHROPIC_API_KEY';
export const FAKE_SECRET_VALUE = 'feishu-app-secret-value-never-printed';

export function makeTempRoot(prefix: string): string {
  // Temp fixtures live under os.tmpdir() and are intentionally not deleted (no-`rm` policy).
  return fs.mkdtempSync(path.join(os.tmpdir(), `specovo-cli-${prefix}-`));
}

export function initGitRepo(repoDir: string, branch = 'develop'): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]): void => {
    execFileSync('git', args, {
      cwd: repoDir,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'SpecOvO Test',
        GIT_AUTHOR_EMAIL: 'test@localhost',
        GIT_COMMITTER_NAME: 'SpecOvO Test',
        GIT_COMMITTER_EMAIL: 'test@localhost',
      },
    });
  };
  git('init', '--quiet', `--initial-branch=${branch}`);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Target\n');
  git('add', 'README.md');
  git('commit', '--quiet', '-m', 'initial commit');
}

export function buildFeishuConfig(overrides: Partial<FeishuConfig> = {}): FeishuConfig {
  return {
    appId: 'cli_global_app',
    appSecretEnvVar: APP_SECRET_ENV,
    domain: 'feishu',
    globalAdmins: ['ou_admin_1'],
    ...overrides,
  };
}

export function buildGlobalConfig(overrides: Partial<Config> = {}): Config {
  return {
    workflow: {
      orchestrator: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        apiKeyEnvVar: ORCHESTRATOR_KEY_ENV,
      },
      subagent: {
        model: 'claude-haiku-4-5',
        thinkingLevel: 'low',
      },
    },
    development: {
      coder: {
        harness: 'claude',
        model: 'claude-sonnet-4-6',
        permission: 'auto',
      },
      reviewer: {
        harness: 'codex',
      },
    },
    ...overrides,
  };
}

export function buildProjectConfig(repoPath: string, overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name: PROJECT_ID,
    repoPath,
    chatId: 'oc_alpha_group',
    maintainers: ['ou_maint_1'],
    members: ['ou_member_1'],
    initialized: true,
    ...overrides,
  };
}

export function buildTaskState(overrides: Partial<WorkflowState> & Pick<WorkflowState, 'slug' | 'stage'>): WorkflowState {
  return {
    project: PROJECT_ID,
    title: `Task ${overrides.slug}`,
    threadId: `omt_${overrides.slug}`,
    requesterId: 'ou_member_1',
    revisionRound: 0,
    flaggedDecisions: [],
    checkedDecisions: [],
    approvalState: {},
    createdAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-19T09:00:00.000Z',
    ...overrides,
  };
}

export interface SeededHome {
  readonly root: string;
  readonly home: string;
  readonly repo: string;
  readonly store: SpecovoStore;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Seeds a healthy `SPECOVO_HOME` with the global Feishu Bot configured and one
 * initialized project bound to a real Git repository.
 */
export function seedHealthyHome(
  prefix: string,
  options: { tasks?: WorkflowState[]; projectOverride?: Config } = {},
): SeededHome {
  const root = makeTempRoot(prefix);
  const home = path.join(root, 'specovo-home');
  const repo = path.join(root, 'target-repo');
  initGitRepo(repo);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    [APP_SECRET_ENV]: FAKE_SECRET_VALUE,
    [ORCHESTRATOR_KEY_ENV]: 'orchestrator-key-never-printed',
  };
  const store = new SpecovoStore({ homeDir: home, env });
  store.initializeSync(buildGlobalConfig(), buildFeishuConfig());
  store.writeProjectConfig(buildProjectConfig(repo));
  if (options.projectOverride) {
    store.writeProjectOverrideConfig(PROJECT_ID, options.projectOverride);
  }
  for (const task of options.tasks ?? []) {
    store.writeWorkflowState(task);
  }
  return { root, home, repo, store, env };
}

export interface FakeProbeConfig {
  nodeVersion?: string;
  binaries?: Record<string, string>;
  bwrapInstalled?: boolean;
  bwrapProbe?: ProbeCommandResult;
  sysctl?: Partial<Record<string, string>>;
  larkPackageDir?: string | null;
  larkNativeInstalled?: boolean;
  realPaths?: Record<string, string>;
  herdrIntegrationStatusStdout?: string;
}

export const DEFAULT_FAKE_BINARIES: Readonly<Record<string, string>> = {
  git: '/usr/bin/git',
  herdr: '/opt/fake-bin/herdr',
  claude: '/opt/fake-bin/claude',
  codex: '/opt/fake-bin/codex',
  agy: '/opt/fake-bin/agy',
  pi: '/opt/fake-bin/pi',
};

/**
 * Deterministic host probe: real `git` execution against fixture repositories,
 * simulated PATH resolution, `/proc/sys` values, `bwrap`, and `lark-cli` layout.
 */
export class FakeHostProbe extends NodeHostProbe {
  public readonly commands: Array<{ binary: string; args: readonly string[] }> = [];

  public constructor(public readonly config: FakeProbeConfig = {}) {
    super({ env: process.env });
  }

  public override nodeVersion(): string {
    return this.config.nodeVersion ?? '26.1.0';
  }

  public override platform(): NodeJS.Platform {
    return 'linux';
  }

  public override async resolveExecutable(name: string): Promise<string | undefined> {
    const binaries = this.config.binaries ?? DEFAULT_FAKE_BINARIES;
    return binaries[name];
  }

  public override async isExecutableFile(absolutePath: string): Promise<boolean> {
    if (absolutePath === '/usr/bin/bwrap') {
      return this.config.bwrapInstalled ?? true;
    }
    if (['/usr/bin/true', '/bin/true', '/bin/bash'].includes(absolutePath)) {
      return true;
    }
    const larkDir = this.larkCliPackageDir();
    if (larkDir !== undefined && absolutePath === path.join(larkDir, 'bin', 'lark-cli')) {
      return this.config.larkNativeInstalled ?? true;
    }
    return super.isExecutableFile(absolutePath);
  }

  public override async readTextFile(absolutePath: string): Promise<string | undefined> {
    if (absolutePath.startsWith('/proc/sys/')) {
      const sysctl = this.config.sysctl ?? { [USER_NAMESPACE_SYSCTL_PATHS.maxUserNamespaces]: '63000\n' };
      return sysctl[absolutePath];
    }
    return super.readTextFile(absolutePath);
  }

  public override async runCommand(
    absoluteBinary: string,
    args: readonly string[],
    options?: { readonly cwd?: string; readonly timeoutMs?: number },
  ): Promise<ProbeCommandResult> {
    this.commands.push({ binary: absoluteBinary, args });
    if (absoluteBinary === '/usr/bin/bwrap') {
      if (args[0] === '--version') {
        return { exitCode: 0, stdout: 'bubblewrap 0.9.0\n', stderr: '' };
      }
      return this.config.bwrapProbe ?? { exitCode: 0, stdout: '', stderr: '' };
    }
    if (absoluteBinary === '/opt/fake-bin/herdr' || absoluteBinary === '/opt/fake-bin/hc') {
      if (args[0] === 'integration' && args[1] === 'status') {
        return {
          exitCode: 0,
          stdout:
            this.config.herdrIntegrationStatusStdout ??
            'claude: installed\ncodex: installed\npi: installed\nantigravity-cli: installed\n',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'herdr 0.9.5\n', stderr: '' };
    }
    return super.runCommand(absoluteBinary, args, options);
  }

  public override async realPath(absolutePath: string): Promise<string | undefined> {
    return this.config.realPaths?.[absolutePath] ?? absolutePath;
  }

  public override larkCliPackageDir(): string | undefined {
    if (this.config.larkPackageDir === null) {
      return undefined;
    }
    return this.config.larkPackageDir ?? '/opt/fake-node-modules/@larksuite/cli';
  }
}

export class MemoryStream {
  public text = '';

  public write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}
