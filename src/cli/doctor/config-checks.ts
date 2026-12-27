import fs from 'node:fs';
import path from 'node:path';
import type { Models } from '@earendil-works/pi-ai';
import { withRoleBaseUrlModels } from '../../agents/orchestrator.js';
import {
  ALL_PLATFORM_SKILLS,
  DEVELOPMENT_SKILL_NAMES,
  LOCAL_DOCS_REQUIRED_LIB_MODULES,
  OFFICIAL_HERDR_SKILL_NAME,
  OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
  SUBAGENT_SKILL_NAMES,
  WORKFLOW_SKILL_NAMES,
  resolvePlatformSkillFilePath,
  resolveSubagentSkillFilePath,
  resolveWorkflowSkillFilePath,
} from '../../storage/curated-skills.js';
import { assertSafeIdentifier, doPathsOverlap } from '../../storage/paths.js';
import type {
  CodingHarness,
  Config,
  FeishuConfig,
  ProjectConfig,
} from '../../storage/schemas.js';
import { DEFAULT_FEISHU_APP_SECRET_ENV_VAR } from '../../storage/secrets.js';
import {
  resolveEffectiveConfigFromLayers,
  type ResolvedEffectiveConfig,
  type ResolvedWorkflowRoleConfig,
  type SpecovoStore,
} from '../../storage/store.js';
import { describeError } from '../errors.js';
import type { HostProbe } from '../host-probe.js';
import { CheckCollector, type DiagnosticStatus } from './types.js';

export async function checkHomeDirectory(
  probe: HostProbe,
  specovoHome: string,
  out: CheckCollector,
): Promise<boolean> {
  const stats = await probe.stat(specovoHome);
  if (!stats) {
    out.add({
      id: 'home.directory',
      category: 'home',
      title: 'SPECOVO_HOME directory',
      status: 'fail',
      message: `${specovoHome} does not exist`,
      hint: 'Run `specovo setup` (or `specovo init`) to initialize SPECOVO_HOME, or pass --home <path>.',
    });
    return false;
  }
  if (!stats.isDirectory) {
    out.add({
      id: 'home.directory',
      category: 'home',
      title: 'SPECOVO_HOME directory',
      status: 'fail',
      message: `${specovoHome} exists but is not a directory`,
    });
    return false;
  }

  const problems: string[] = [];
  let status: DiagnosticStatus = 'pass';
  const uid = probe.currentUid();
  if (uid !== undefined && stats.uid !== uid) {
    problems.push(`owned by uid ${stats.uid}, not the current uid ${uid}`);
    status = 'fail';
  }
  if ((stats.mode & 0o022) !== 0) {
    problems.push(`group/world writable (mode ${(stats.mode & 0o777).toString(8)})`);
    status = 'fail';
  } else if ((stats.mode & 0o077) !== 0 && status === 'pass') {
    problems.push(
      `readable by group/others (mode ${(stats.mode & 0o777).toString(8)}); 700 recommended`,
    );
    status = 'warn';
  }
  if (!(await probe.isWritable(specovoHome))) {
    problems.push('not writable by the current user');
    status = 'fail';
  }

  out.add({
    id: 'home.directory',
    category: 'home',
    title: 'SPECOVO_HOME directory',
    status,
    message:
      problems.length === 0
        ? `${specovoHome} is a private directory owned by the current user`
        : `${specovoHome} is ${problems.join('; ')}`,
    details: { path: specovoHome, mode: (stats.mode & 0o777).toString(8) },
    ...(status === 'pass'
      ? {}
      : { hint: `Run \`chmod 700 ${specovoHome}\` and ensure the service user owns it.` }),
  });
  return true;
}

export async function checkPrivateSecretFile(
  probe: HostProbe,
  filePath: string,
  checkId: string,
  title: string,
  out: CheckCollector,
): Promise<void> {
  const stats = await probe.stat(filePath);
  if (!stats) {
    return;
  }
  if (!stats.isFile) {
    out.add({
      id: checkId,
      category: 'secrets',
      title,
      status: 'fail',
      message: `${filePath} exists but is not a regular file`,
    });
    return;
  }
  const modeOctal = (stats.mode & 0o777).toString(8);
  const groupOrWorldAccess = (stats.mode & 0o077) !== 0;
  out.add({
    id: checkId,
    category: 'secrets',
    title,
    status: groupOrWorldAccess ? 'fail' : 'pass',
    message: groupOrWorldAccess
      ? `${filePath} has unsafe permissions (mode ${modeOctal}); must be owner-only (0600)`
      : `${filePath} is owner-only (mode ${modeOctal})`,
    details: { path: filePath, mode: modeOctal },
    ...(groupOrWorldAccess ? { hint: `Run \`chmod 600 ${filePath}\`.` } : {}),
  });
}

export function checkFeishuConfigAndSecret(
  store: SpecovoStore,
  effectiveEnv: NodeJS.ProcessEnv,
  out: CheckCollector,
): FeishuConfig | undefined {
  if (!fs.existsSync(store.paths.feishuConfigPath)) {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'fail',
      message: `${store.paths.feishuConfigPath} does not exist`,
      hint: 'Run `specovo setup` to configure the global Feishu Bot and ~/.specovo/.env.',
    });
    out.add({
      id: 'secrets.feishu',
      category: 'secrets',
      title: 'Global Feishu Bot appSecret',
      status: 'skip',
      message: 'Skipped because feishu.jsonc is missing',
    });
    return undefined;
  }

  let feishuConfig: FeishuConfig;
  try {
    feishuConfig = store.readFeishuConfig();
  } catch (error) {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'fail',
      message: describeError(error),
      hint: `Fix ${store.paths.feishuConfigPath} against schemas/feishu.schema.json or run \`specovo setup\`.`,
    });
    out.add({
      id: 'secrets.feishu',
      category: 'secrets',
      title: 'Global Feishu Bot appSecret',
      status: 'skip',
      message: 'Skipped because feishu.jsonc is invalid',
    });
    return undefined;
  }

  if (feishuConfig.appId.trim().length === 0) {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'fail',
      message: 'Global Feishu Bot appId is empty in feishu.jsonc',
      hint: 'Run `specovo setup` (or set "appId" in feishu.jsonc).',
    });
  } else {
    out.add({
      id: 'config.feishu',
      category: 'config',
      title: 'feishu.jsonc (Global Feishu Bot)',
      status: 'pass',
      message: `Valid (appId ${feishuConfig.appId}, domain ${feishuConfig.domain ?? 'feishu'}, ${feishuConfig.globalAdmins.length} global admin(s))`,
      details: {
        appId: feishuConfig.appId,
        domain: feishuConfig.domain ?? 'feishu',
        globalAdminsCount: feishuConfig.globalAdmins.length,
      },
    });
  }

  const secretEnvVar = feishuConfig.appSecretEnvVar ?? DEFAULT_FEISHU_APP_SECRET_ENV_VAR;
  const secretPresent =
    typeof effectiveEnv[secretEnvVar] === 'string' &&
    effectiveEnv[secretEnvVar]!.trim().length > 0;
  out.add({
    id: 'secrets.feishu',
    category: 'secrets',
    title: 'Global Feishu Bot appSecret',
    status: secretPresent ? 'pass' : 'fail',
    message: secretPresent
      ? `Secret variable ${secretEnvVar} is set (via process.env or ~/.specovo/.env)`
      : `Secret variable ${secretEnvVar} (feishu.jsonc appSecretEnvVar) is not set`,
    ...(secretPresent
      ? {}
      : {
          hint: `Run \`specovo setup\` to save ${secretEnvVar} into 0600 ~/.specovo/.env (never store raw appSecret in .jsonc files).`,
        }),
  });

  return feishuConfig;
}

export function checkGlobalConfig(
  store: SpecovoStore,
  out: CheckCollector,
): {
  readonly config?: Config;
  readonly effective?: ResolvedEffectiveConfig;
} {
  if (!fs.existsSync(store.paths.configPath)) {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'fail',
      message: `${store.paths.configPath} does not exist`,
      hint: 'Run `specovo setup` or `specovo init` to seed default config.jsonc.',
    });
    return {};
  }
  try {
    const config = store.readGlobalConfig();
    const effective = resolveEffectiveConfigFromLayers({ globalConfig: config });
    const orch = effective.workflow.orchestrator;
    const sub = effective.workflow.subagent;
    const coder = effective.development.coder;
    const reviewer = effective.development.reviewer;
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'pass',
      message: `Valid (orchestrator ${orch.provider}/${orch.model}, subagent ${sub.provider}/${sub.model}, coder ${coder.harness}, reviewer ${reviewer.harness})`,
    });
    return { config, effective };
  } catch (error) {
    out.add({
      id: 'config.global',
      category: 'config',
      title: 'config.jsonc (Global workflow & development defaults)',
      status: 'fail',
      message: describeError(error),
      hint: `Fix ${store.paths.configPath} against schemas/config.schema.json.`,
    });
    return {};
  }
}

export function checkSchemaFiles(store: SpecovoStore, out: CheckCollector): void {
  const missing = [
    store.paths.feishuSchemaPath,
    store.paths.configSchemaPath,
    store.paths.projectSchemaPath,
    store.paths.taskSchemaPath,
  ].filter((schemaPath) => !fs.existsSync(schemaPath));
  out.add({
    id: 'config.schemas',
    category: 'config',
    title: 'JSON Schemas (schemas/*.schema.json)',
    status: missing.length === 0 ? 'pass' : 'warn',
    message:
      missing.length === 0
        ? 'feishu/config/project/task JSON Schemas are present'
        : `Missing schema files: ${missing.map((p) => path.basename(p)).join(', ')}`,
    ...(missing.length === 0
      ? {}
      : { hint: 'Run `specovo init` (or `specovo start`) to regenerate JSON Schemas.' }),
  });
}

export function checkCuratedSkills(store: SpecovoStore, out: CheckCollector): void {
  const missing = ALL_PLATFORM_SKILLS.filter(
    (skill) =>
      !fs.existsSync(resolvePlatformSkillFilePath(store.paths, skill.namespace, skill.name)),
  ).map((skill) => skill.key);

  const localDocsLibDir = path.join(
    path.dirname(resolveWorkflowSkillFilePath(store.paths, 'local-docs')),
    'lib',
  );
  for (const libModule of LOCAL_DOCS_REQUIRED_LIB_MODULES) {
    if (!fs.existsSync(path.join(localDocsLibDir, libModule))) {
      missing.push(`workflow/local-docs/lib/${libModule}` as (typeof missing)[number]);
    }
  }

  const extractedOfficialSkills: string[] = [];
  if (fs.existsSync(resolveSubagentSkillFilePath(store.paths, OFFICIAL_HERDR_SKILL_NAME))) {
    extractedOfficialSkills.push(`subagent/${OFFICIAL_HERDR_SKILL_NAME}`);
  }
  for (const name of OFFICIAL_LARK_WORKFLOW_SKILL_NAMES) {
    if (fs.existsSync(resolveWorkflowSkillFilePath(store.paths, name))) {
      extractedOfficialSkills.push(`workflow/${name}`);
    }
  }

  const extractedSummary =
    extractedOfficialSkills.length > 0
      ? ` plus ${extractedOfficialSkills.length} extracted official skill(s)`
      : '';

  out.add({
    id: 'config.skills',
    category: 'config',
    title: 'Platform skills (skills/{workflow,subagent,development}/)',
    status: missing.length === 0 ? 'pass' : 'warn',
    message:
      missing.length === 0
        ? `All ${ALL_PLATFORM_SKILLS.length} bundled platform skills (${WORKFLOW_SKILL_NAMES.length} workflow + ${SUBAGENT_SKILL_NAMES.length} subagent + ${DEVELOPMENT_SKILL_NAMES.length} development) are staged under skills/{workflow,subagent,development}/${extractedSummary}`
        : `Missing platform skills: ${missing.join(', ')}`,
    details: {
      skills: ALL_PLATFORM_SKILLS.map((s) => s.key),
      workflowSkills: WORKFLOW_SKILL_NAMES.map((name) => `workflow/${name}`),
      subagentSkills: SUBAGENT_SKILL_NAMES.map((name) => `subagent/${name}`),
      developmentSkills: DEVELOPMENT_SKILL_NAMES.map((name) => `development/${name}`),
      extractedOfficialSkills,
    },
    ...(missing.length === 0
      ? {}
      : { hint: 'Run `specovo init` (or `specovo start`) to sync bundled platform skills.' }),
  });
}

export async function checkWorkflowRoleModelAndSecret(params: {
  readonly models: Models;
  readonly roleLabel: string;
  readonly modelCheckId: string;
  readonly secretCheckId: string;
  readonly roleConfig: ResolvedWorkflowRoleConfig;
  readonly effectiveEnv: NodeJS.ProcessEnv;
  readonly out: CheckCollector;
}): Promise<void> {
  const { models, roleLabel, modelCheckId, secretCheckId, roleConfig, effectiveEnv, out } =
    params;
  const providerId = roleConfig.provider.trim();
  const modelId = roleConfig.model.trim();
  const rawBaseUrl = roleConfig.baseUrl?.trim();

  if (rawBaseUrl) {
    let validUrl = false;
    try {
      const parsed = new URL(rawBaseUrl);
      validUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      validUrl = false;
    }
    if (!validUrl) {
      out.add({
        id: modelCheckId,
        category: 'config',
        title: `${roleLabel} model`,
        status: 'fail',
        message: `Invalid baseUrl "${rawBaseUrl}": must be a valid http(s) URL`,
        hint: 'Set baseUrl to an http:// or https:// endpoint URL, or remove it to use the built-in provider URL.',
      });
      return;
    }
  }

  const roleModels = withRoleBaseUrlModels(models, roleConfig, effectiveEnv);
  const provider = roleModels.getProvider(providerId);
  const resolvedModel = provider ? roleModels.getModel(providerId, modelId) : undefined;
  if (!provider) {
    out.add({
      id: modelCheckId,
      category: 'config',
      title: `${roleLabel} model`,
      status: 'fail',
      message: `Unknown ${roleLabel} provider "${providerId}" (no built-in provider and no baseUrl configured)`,
      hint: 'Use a built-in pi-ai provider (e.g. anthropic, openai, openai-codex, google, deepseek, openrouter) or set baseUrl for a custom OpenAI-compatible endpoint.',
    });
  } else if (!resolvedModel) {
    out.add({
      id: modelCheckId,
      category: 'config',
      title: `${roleLabel} model`,
      status: 'fail',
      message: `Model "${modelId}" was not found under provider "${providerId}"`,
      hint: `Check config.jsonc model against models supported by "${providerId}", or set baseUrl if using a custom proxy model alias.`,
    });
  } else {
    out.add({
      id: modelCheckId,
      category: 'config',
      title: `${roleLabel} model`,
      status: 'pass',
      message: `Resolved ${providerId}/${modelId}${rawBaseUrl ? ` via ${rawBaseUrl}` : ''}`,
      details: {
        provider: providerId,
        model: modelId,
        api: resolvedModel.api,
        baseUrl: resolvedModel.baseUrl,
        ...(roleConfig.thinkingLevel ? { thinkingLevel: roleConfig.thinkingLevel } : {}),
      },
    });
  }

  const envVar = roleConfig.apiKeyEnvVar;
  if (envVar !== undefined) {
    const present =
      typeof effectiveEnv[envVar] === 'string' && effectiveEnv[envVar]!.trim().length > 0;
    out.add({
      id: secretCheckId,
      category: 'secrets',
      title: `${roleLabel} model credentials`,
      status: present ? 'pass' : 'fail',
      message: present
        ? `Secret variable ${envVar} is set`
        : `Secret variable ${envVar} (apiKeyEnvVar) is not set in process.env or ~/.specovo/.env`,
      ...(present
        ? {}
        : {
            hint: `Save ${envVar} in ~/.specovo/.env (via \`specovo setup\`), export it in the service environment, or omit apiKeyEnvVar to use \`specovo login\` OAuth / ~/.pi/agent/auth.json.`,
          }),
    });
    return;
  }

  if (!provider) {
    out.add({
      id: secretCheckId,
      category: 'secrets',
      title: `${roleLabel} model credentials`,
      status: 'skip',
      message: `apiKeyEnvVar is not configured (unknown provider "${providerId}")`,
    });
    return;
  }

  const authCheck = await roleModels.checkAuth(providerId);
  if (authCheck) {
    out.add({
      id: secretCheckId,
      category: 'secrets',
      title: `${roleLabel} model credentials`,
      status: 'pass',
      message: `${roleLabel} provider "${providerId}" credentials resolved (${authCheck.source ?? authCheck.type})`,
    });
    return;
  }

  out.add({
    id: secretCheckId,
    category: 'secrets',
    title: `${roleLabel} model credentials`,
    status: 'warn',
    message: `No credentials detected for ${roleLabel} provider "${providerId}"`,
    hint: 'Run `specovo login` for OAuth providers, save the provider API key into ~/.specovo/.env, or sign in via ~/.pi/agent/auth.json.',
  });
}

export function addHarnessReference(
  map: Map<CodingHarness, Set<string>>,
  harness: CodingHarness,
  source: string,
): void {
  let set = map.get(harness);
  if (!set) {
    set = new Set();
    map.set(harness, set);
  }
  set.add(source);
}

interface ProjectDirEntry {
  readonly dirName: string;
  readonly safe: boolean;
  readonly hasConfig: boolean;
}

function listProjectDirectories(store: SpecovoStore): ProjectDirEntry[] {
  if (!fs.existsSync(store.paths.projectsDir)) {
    return [];
  }
  const entries = fs.readdirSync(store.paths.projectsDir, { withFileTypes: true });
  const result: ProjectDirEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    let safe = true;
    try {
      assertSafeIdentifier(entry.name, 'projectId');
    } catch {
      safe = false;
    }
    result.push({
      dirName: entry.name,
      safe,
      hasConfig: safe && fs.existsSync(store.paths.projectConfigPath(entry.name)),
    });
  }
  result.sort((a, b) => a.dirName.localeCompare(b.dirName));
  return result;
}

async function checkProjectRepository(
  probe: HostProbe,
  gitPath: string | undefined,
  project: ProjectConfig,
  out: CheckCollector,
): Promise<void> {
  const id = `repo.${project.name}`;
  const title = `Target repository (${project.name})`;
  if (!path.isAbsolute(project.repoPath)) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `repoPath "${project.repoPath}" must be an absolute path`,
    });
    return;
  }
  const stats = await probe.stat(project.repoPath);
  if (!stats?.isDirectory) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `repoPath ${project.repoPath} does not exist or is not a directory`,
    });
    return;
  }
  if (!gitPath) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'skip',
      message: 'Skipped Git verification because git is unavailable',
    });
    return;
  }
  const inside = await probe.runCommand(gitPath, [
    '-C',
    project.repoPath,
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `${project.repoPath} is not a Git working tree`,
    });
    return;
  }
  const headBranch = await probe.runCommand(gitPath, [
    '-C',
    project.repoPath,
    'symbolic-ref',
    '--short',
    '-q',
    'HEAD',
  ]);
  const currentBranch =
    headBranch.exitCode === 0 && headBranch.stdout.trim()
      ? headBranch.stdout.trim()
      : undefined;
  const branchNote = currentBranch ? ` (current branch: ${currentBranch})` : '';

  const inRepoSpecDir = path.join(project.repoPath, 'spec');
  const specStats = await probe.stat(inRepoSpecDir);
  if (specStats && !specStats.isDirectory) {
    out.add({
      id,
      category: 'config',
      title,
      status: 'fail',
      message: `${inRepoSpecDir} exists but is not a directory`,
      hint: 'Remove or rename the non-directory `spec` file so `<repo>/spec/` can store Spec-as-Source files.',
      details: {
        repoPath: project.repoPath,
        ...(currentBranch ? { currentBranch } : {}),
        inRepoSpecPresent: false,
      },
    });
    return;
  }

  if (specStats?.isDirectory) {
    const [overviewStats, constitutionStats] = await Promise.all([
      probe.stat(path.join(inRepoSpecDir, 'OVERVIEW.md')),
      probe.stat(path.join(inRepoSpecDir, 'CONSTITUTION.md')),
    ]);
    const hasOverview = Boolean(overviewStats?.isFile);
    const hasConstitution = Boolean(constitutionStats?.isFile);
    const missingSpecFiles: string[] = [];
    if (!hasOverview) {
      missingSpecFiles.push('spec/OVERVIEW.md');
    }
    if (!hasConstitution) {
      missingSpecFiles.push('spec/CONSTITUTION.md');
    }

    if (missingSpecFiles.length > 0) {
      out.add({
        id,
        category: 'config',
        title,
        status: 'warn',
        message: `${project.repoPath} is a valid Git working tree${branchNote}, but in-repo spec/ is missing ${missingSpecFiles.join(', ')}`,
        hint: 'Run `spec-bootstrap` or `spec-sync` to populate missing in-repo `<repo>/spec/` baseline files.',
        details: {
          repoPath: project.repoPath,
          ...(currentBranch ? { currentBranch } : {}),
          inRepoSpecPresent: true,
          hasOverview,
          hasConstitution,
        },
      });
      return;
    }

    out.add({
      id,
      category: 'config',
      title,
      status: 'pass',
      message: `${project.repoPath} is a valid Git working tree${branchNote} with healthy in-repo spec/`,
      details: {
        repoPath: project.repoPath,
        ...(currentBranch ? { currentBranch } : {}),
        inRepoSpecPresent: true,
        hasOverview: true,
        hasConstitution: true,
      },
    });
    return;
  }

  out.add({
    id,
    category: 'config',
    title,
    status: 'pass',
    message: `${project.repoPath} is a valid Git working tree${branchNote}`,
    details: {
      repoPath: project.repoPath,
      ...(currentBranch ? { currentBranch } : {}),
      inRepoSpecPresent: false,
    },
  });
}

function checkProjectTasks(
  store: SpecovoStore,
  globalConfig: Config | undefined,
  projectOverrideConfig: Config | undefined,
  project: ProjectConfig,
  referencedHarnesses: Map<CodingHarness, Set<string>>,
  out: CheckCollector,
): void {
  const stateDir = store.paths.stateDir(project.name);
  const invalid: string[] = [];
  if (fs.existsSync(stateDir)) {
    const rawFiles = fs
      .readdirSync(stateDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonc'))
      .map((entry) => entry.name)
      .sort();
    for (const fileName of rawFiles) {
      const slug = fileName.slice(0, -'.jsonc'.length);
      try {
        assertSafeIdentifier(slug, 'slug');
      } catch {
        if (!slug.startsWith('.')) {
          invalid.push(`${fileName}: invalid task slug file name`);
        }
      }
    }
  }

  const validTasks = store.listValidWorkflows(project.name, (slug, error) => {
    invalid.push(`${slug}.jsonc: ${describeError(error)}`);
  });

  let valid = 0;
  for (const task of validTasks) {
    try {
      if (globalConfig) {
        const effective = resolveEffectiveConfigFromLayers({
          globalConfig,
          projectOverrideConfig,
          taskState: task,
        });
        addHarnessReference(
          referencedHarnesses,
          effective.development.coder.harness,
          `task:${project.name}/${task.slug}:coder`,
        );
        addHarnessReference(
          referencedHarnesses,
          effective.development.reviewer.harness,
          `task:${project.name}/${task.slug}:reviewer`,
        );
      }
      valid += 1;
    } catch (error) {
      invalid.push(`${task.slug}.jsonc: ${describeError(error)}`);
    }
  }

  invalid.sort();

  out.add({
    id: `config.tasks.${project.name}`,
    category: 'config',
    title: `state/*.jsonc (Tier 3, ${project.name})`,
    status: invalid.length === 0 ? 'pass' : 'fail',
    message:
      invalid.length === 0
        ? `${valid} task state file(s) valid`
        : `${invalid.length} invalid task state file(s): ${invalid.join(' | ')}`,
    ...(invalid.length === 0 ? {} : { details: { invalid } }),
  });
}

export async function checkProjects(
  probe: HostProbe,
  store: SpecovoStore,
  globalConfig: Config | undefined,
  models: Models | undefined,
  gitPath: string | undefined,
  effectiveEnv: NodeJS.ProcessEnv,
  referencedHarnesses: Map<CodingHarness, Set<string>>,
  out: CheckCollector,
): Promise<void> {
  const dirs = listProjectDirectories(store);
  if (dirs.length === 0) {
    out.add({
      id: 'config.projects',
      category: 'config',
      title: 'Projects (Tier 2)',
      status: 'warn',
      message: 'No projects are configured under projects/<id>/project.jsonc',
      hint: 'Mention `@<bot-name>` in an unbound Feishu/Lark group (as Global Admin) to initialize a new or remote repository in natural language, or run `pnpm specovo init --project <id> --repo /abs/path/to/repo --chat-id oc_...`.',
    });
    return;
  }

  const validProjects: ProjectConfig[] = [];
  for (const dir of dirs) {
    if (!dir.safe) {
      out.add({
        id: `config.project.${dir.dirName}`,
        category: 'config',
        title: `project.jsonc (${dir.dirName})`,
        status: 'fail',
        message: `Project directory name "${dir.dirName}" is not a safe identifier`,
      });
      continue;
    }
    if (!dir.hasConfig) {
      out.add({
        id: `config.project.${dir.dirName}`,
        category: 'config',
        title: `project.jsonc (${dir.dirName})`,
        status: 'warn',
        message: `projects/${dir.dirName}/ has no project.jsonc and is ignored`,
      });
      continue;
    }

    let project: ProjectConfig;
    try {
      project = store.readProjectConfig(dir.dirName);
    } catch (error) {
      out.add({
        id: `config.project.${dir.dirName}`,
        category: 'config',
        title: `project.jsonc (${dir.dirName})`,
        status: 'fail',
        message: describeError(error),
        hint: `Fix projects/${dir.dirName}/project.jsonc against schemas/project.schema.json.`,
      });
      continue;
    }

    let projectOverride: Config | undefined;
    let projectEffective: ResolvedEffectiveConfig | undefined;
    const hasOverrideFile = store.hasProjectOverrideConfig(project.name);
    if (hasOverrideFile) {
      try {
        projectOverride = store.readProjectOverrideConfig(project.name);
        if (globalConfig) {
          projectEffective = resolveEffectiveConfigFromLayers({
            globalConfig,
            projectOverrideConfig: projectOverride,
          });
        }
        out.add({
          id: `config.project_override.${project.name}`,
          category: 'config',
          title: `projects/${project.name}/config.jsonc`,
          status: 'pass',
          message: projectEffective
            ? `Valid overrides (orchestrator ${projectEffective.workflow.orchestrator.provider}/${projectEffective.workflow.orchestrator.model}, subagent ${projectEffective.workflow.subagent.provider}/${projectEffective.workflow.subagent.model}, coder ${projectEffective.development.coder.harness}, reviewer ${projectEffective.development.reviewer.harness})`
            : 'Valid project override config.jsonc',
        });
      } catch (error) {
        out.add({
          id: `config.project_override.${project.name}`,
          category: 'config',
          title: `projects/${project.name}/config.jsonc`,
          status: 'fail',
          message: describeError(error),
          hint: `Fix projects/${project.name}/config.jsonc against schemas/config.schema.json.`,
        });
      }
    } else if (globalConfig) {
      projectEffective = resolveEffectiveConfigFromLayers({ globalConfig });
    }

    out.add({
      id: `config.project.${project.name}`,
      category: 'config',
      title: `project.jsonc (${project.name})`,
      status: 'pass',
      message: projectEffective
        ? `Valid (initialized: ${project.initialized}, chatId: ${project.chatId}, coder: ${projectEffective.development.coder.harness}, reviewer: ${projectEffective.development.reviewer.harness})`
        : `Valid (initialized: ${project.initialized}, chatId: ${project.chatId})`,
    });
    validProjects.push(project);

    if (projectEffective) {
      addHarnessReference(
        referencedHarnesses,
        projectEffective.development.coder.harness,
        `project:${project.name}:coder`,
      );
      addHarnessReference(
        referencedHarnesses,
        projectEffective.development.reviewer.harness,
        `project:${project.name}:reviewer`,
      );

      if (models && projectOverride?.workflow?.orchestrator) {
        await checkWorkflowRoleModelAndSecret({
          models,
          roleLabel: `Project "${project.name}" Orchestrator`,
          modelCheckId: `config.orchestrator.model.${project.name}`,
          secretCheckId: `secrets.orchestrator.${project.name}`,
          roleConfig: projectEffective.workflow.orchestrator,
          effectiveEnv,
          out,
        });
      }
      if (
        models &&
        (projectOverride?.workflow?.subagent || projectOverride?.workflow?.orchestrator)
      ) {
        await checkWorkflowRoleModelAndSecret({
          models,
          roleLabel: `Project "${project.name}" Subagent`,
          modelCheckId: `config.subagent.model.${project.name}`,
          secretCheckId: `secrets.subagent.${project.name}`,
          roleConfig: projectEffective.workflow.subagent,
          effectiveEnv,
          out,
        });
      }
    }

    await checkProjectRepository(probe, gitPath, project, out);
    checkProjectTasks(
      store,
      globalConfig,
      projectOverride,
      project,
      referencedHarnesses,
      out,
    );
  }

  // Cross-project isolation: unique Feishu group `chatId` and non-overlapping Target Repositories.
  const conflicts: string[] = [];
  for (let i = 0; i < validProjects.length; i += 1) {
    for (let j = i + 1; j < validProjects.length; j += 1) {
      const a = validProjects[i]!;
      const b = validProjects[j]!;
      if (doPathsOverlap(a.repoPath, b.repoPath)) {
        conflicts.push(`repoPath of "${a.name}" and "${b.name}" overlap`);
      }
      if (a.chatId === b.chatId) {
        conflicts.push(`"${a.name}" and "${b.name}" share Feishu chatId ${a.chatId}`);
      }
    }
  }
  out.add({
    id: 'config.isolation',
    category: 'config',
    title: 'Multi-project isolation',
    status: conflicts.length === 0 ? 'pass' : 'fail',
    message:
      conflicts.length === 0
        ? `${validProjects.length} project(s) with distinct repositories and Feishu groups`
        : conflicts.join('; '),
  });
}
