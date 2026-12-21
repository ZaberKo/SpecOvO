import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './jsonc.js';
import { assertPathWithinBoundary, assertSafeIdentifier, type SpecovoPaths } from './paths.js';

export const WORKFLOW_SKILL_NAMES = [
  'spec-bootstrap',
  'spec-grill',
  'spec-plan',
  'spec-apply',
] as const;

export const CLI_SKILL_NAMES = [
  'spec-verify',
  'create-verification-skill',
  'maintain-verification-skill',
  'blast-radius',
  'benchmark-checklist',
  'tdd',
  'fix-root-causes-and-clean',
] as const;

export const CURATED_SKILL_NAMES = CLI_SKILL_NAMES;

export type WorkflowSkillName = (typeof WORKFLOW_SKILL_NAMES)[number];
export type CliSkillName = (typeof CLI_SKILL_NAMES)[number];
export type CuratedSkillName = CliSkillName;
export type PlatformSkillNamespace = 'workflow' | 'cli';

export interface PlatformSkillDescriptor {
  readonly namespace: PlatformSkillNamespace;
  readonly name: WorkflowSkillName | CliSkillName;
  readonly key: `${PlatformSkillNamespace}/${string}`;
}

export const ALL_PLATFORM_SKILLS: readonly PlatformSkillDescriptor[] = [
  ...WORKFLOW_SKILL_NAMES.map((name) => ({
    namespace: 'workflow' as const,
    name,
    key: `workflow/${name}` as const,
  })),
  ...CLI_SKILL_NAMES.map((name) => ({
    namespace: 'cli' as const,
    name,
    key: `cli/${name}` as const,
  })),
];

function resolveBundledSkillsSourceRoot(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '..', '..', 'skills'),
    path.resolve(moduleDir, '..', 'skills'),
    path.resolve(process.cwd(), 'skills'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'workflow', 'spec-grill', 'SKILL.md'))) {
      return candidate;
    }
  }
  throw new Error(
    `Bundled SpecOvO platform skills directory not found (searched: ${candidates.join(', ')})`,
  );
}

const BUNDLED_SKILLS_ROOT = resolveBundledSkillsSourceRoot();

function loadBundledSkillMarkdown(namespace: PlatformSkillNamespace, skillName: string): string {
  const safeName = assertSafeIdentifier(skillName, 'skillName');
  const sourcePath = path.join(BUNDLED_SKILLS_ROOT, namespace, safeName, 'SKILL.md');
  return fs.readFileSync(sourcePath, 'utf8');
}

export const WORKFLOW_SKILLS: Readonly<Record<WorkflowSkillName, string>> = Object.freeze(
  Object.fromEntries(
    WORKFLOW_SKILL_NAMES.map((name) => [name, loadBundledSkillMarkdown('workflow', name)]),
  ) as Record<WorkflowSkillName, string>,
);

export const CLI_SKILLS: Readonly<Record<CliSkillName, string>> = Object.freeze(
  Object.fromEntries(
    CLI_SKILL_NAMES.map((name) => [name, loadBundledSkillMarkdown('cli', name)]),
  ) as Record<CliSkillName, string>,
);

export const CURATED_SKILLS: Readonly<Record<CuratedSkillName, string>> = CLI_SKILLS;

export type PlatformSkillPathsInput = Pick<SpecovoPaths, 'homeDir' | 'skillsDir'> &
  Partial<Pick<SpecovoPaths, 'workflowSkillsDir' | 'cliSkillsDir'>>;

function normalizePlatformSkillDirs(paths: PlatformSkillPathsInput): {
  readonly homeDir: string;
  readonly rootSkillsDir: string;
  readonly workflowSkillsDir: string;
  readonly cliSkillsDir: string;
} {
  const homeDir = path.resolve(paths.homeDir);
  const rawSkills = assertPathWithinBoundary(homeDir, paths.skillsDir);
  const baseName = path.basename(rawSkills);
  const parentName = path.basename(path.dirname(rawSkills));
  const rootSkillsDir =
    (baseName === 'cli' || baseName === 'workflow') && parentName === 'skills'
      ? assertPathWithinBoundary(homeDir, path.dirname(rawSkills))
      : rawSkills;
  const workflowSkillsDir = assertPathWithinBoundary(
    rootSkillsDir,
    paths.workflowSkillsDir ?? path.join(rootSkillsDir, 'workflow'),
  );
  const cliSkillsDir = assertPathWithinBoundary(
    rootSkillsDir,
    paths.cliSkillsDir ?? path.join(rootSkillsDir, 'cli'),
  );
  return { homeDir, rootSkillsDir, workflowSkillsDir, cliSkillsDir };
}

export function resolveWorkflowSkillFilePath(
  paths: PlatformSkillPathsInput,
  skillName: WorkflowSkillName,
): string {
  assertSafeIdentifier(skillName, 'skillName');
  const { homeDir, workflowSkillsDir } = normalizePlatformSkillDirs(paths);
  return assertPathWithinBoundary(homeDir, path.join(workflowSkillsDir, skillName, 'SKILL.md'));
}

export function resolveCliSkillFilePath(
  paths: PlatformSkillPathsInput,
  skillName: CliSkillName,
): string {
  assertSafeIdentifier(skillName, 'skillName');
  const { homeDir, cliSkillsDir } = normalizePlatformSkillDirs(paths);
  return assertPathWithinBoundary(homeDir, path.join(cliSkillsDir, skillName, 'SKILL.md'));
}

export function resolvePlatformSkillFilePath(
  paths: PlatformSkillPathsInput,
  namespace: PlatformSkillNamespace,
  skillName: WorkflowSkillName | CliSkillName,
): string {
  return namespace === 'workflow'
    ? resolveWorkflowSkillFilePath(paths, skillName as WorkflowSkillName)
    : resolveCliSkillFilePath(paths, skillName as CliSkillName);
}

export function resolveCuratedSkillFilePath(
  paths: PlatformSkillPathsInput,
  skillName: CuratedSkillName,
): string {
  return resolveCliSkillFilePath(paths, skillName);
}

/**
 * Synchronously stages all 11 pure-Markdown platform skills under
 * `SPECOVO_HOME/skills/workflow/<name>/SKILL.md` (4 `pi-durable` workflow skills) and
 * `SPECOVO_HOME/skills/cli/<name>/SKILL.md` (7 external `Coder`/`Reviewer` CLI skills).
 */
export function emitCuratedSkillsSync(paths: PlatformSkillPathsInput): void {
  const { rootSkillsDir, workflowSkillsDir, cliSkillsDir } = normalizePlatformSkillDirs(paths);
  fs.mkdirSync(rootSkillsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workflowSkillsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cliSkillsDir, { recursive: true, mode: 0o700 });

  for (const skillName of WORKFLOW_SKILL_NAMES) {
    const filePath = resolveWorkflowSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, WORKFLOW_SKILLS[skillName], { mode: 0o644 });
  }

  for (const skillName of CLI_SKILL_NAMES) {
    const filePath = resolveCliSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, CLI_SKILLS[skillName], { mode: 0o644 });
  }
}

/**
 * Asynchronously stages all 11 pure-Markdown platform skills under
 * `SPECOVO_HOME/skills/workflow/<name>/SKILL.md` and `SPECOVO_HOME/skills/cli/<name>/SKILL.md`.
 */
export async function emitCuratedSkills(paths: PlatformSkillPathsInput): Promise<void> {
  const { rootSkillsDir, workflowSkillsDir, cliSkillsDir } = normalizePlatformSkillDirs(paths);
  await fsp.mkdir(rootSkillsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(workflowSkillsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(cliSkillsDir, { recursive: true, mode: 0o700 });

  for (const skillName of WORKFLOW_SKILL_NAMES) {
    const filePath = resolveWorkflowSkillFilePath(paths, skillName);
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, WORKFLOW_SKILLS[skillName], { mode: 0o644 });
  }

  for (const skillName of CLI_SKILL_NAMES) {
    const filePath = resolveCliSkillFilePath(paths, skillName);
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, CLI_SKILLS[skillName], { mode: 0o644 });
  }
}
