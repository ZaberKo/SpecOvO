import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './jsonc.js';
import { resolvePackagedLarkCliBinary } from './lark-profile.js';
import { assertPathWithinBoundary, assertSafeIdentifier, type SpecovoPaths } from './paths.js';

export const WORKFLOW_SKILL_NAMES = [
  'spec-bootstrap',
  'spec-grill',
  'spec-plan',
  'spec-apply',
  'spec-verify',
  'spec-sync',
] as const;

export const CLI_SKILL_NAMES = [
  'live-verify',
  'create-verification-skill',
  'maintain-verification-skill',
  'blast-radius',
  'benchmark-checklist',
  'tdd',
  'fix-root-causes-and-clean',
] as const;

export const CURATED_SKILL_NAMES = CLI_SKILL_NAMES;

export const OFFICIAL_HERDR_WORKFLOW_SKILL_NAME = 'herdr' as const;

export const OFFICIAL_LARK_WORKFLOW_SKILL_NAMES = [
  'lark-shared',
  'lark-im',
  'lark-doc',
  'lark-drive',
  'lark-markdown',
  'lark-base',
  'lark-wiki',
  'lark-sheets',
] as const;

export type WorkflowSkillName = (typeof WORKFLOW_SKILL_NAMES)[number];
export type CliSkillName = (typeof CLI_SKILL_NAMES)[number];
export type CuratedSkillName = CliSkillName;
export type OfficialHerdrSkillName = typeof OFFICIAL_HERDR_WORKFLOW_SKILL_NAME;
export type OfficialLarkSkillName = (typeof OFFICIAL_LARK_WORKFLOW_SKILL_NAMES)[number];
export type OfficialWorkflowSkillName = OfficialHerdrSkillName | OfficialLarkSkillName;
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

function readBundledSkillMarkdownOptional(
  namespace: PlatformSkillNamespace,
  skillName: string,
): string | undefined {
  const safeName = assertSafeIdentifier(skillName, 'skillName');
  const sourcePath = path.join(BUNDLED_SKILLS_ROOT, namespace, safeName, 'SKILL.md');
  if (!fs.existsSync(sourcePath)) {
    return undefined;
  }
  return fs.readFileSync(sourcePath, 'utf8');
}

function loadBundledSkillMarkdown(namespace: PlatformSkillNamespace, skillName: string): string {
  const safeName = assertSafeIdentifier(skillName, 'skillName');
  const sourcePath = path.join(BUNDLED_SKILLS_ROOT, namespace, safeName, 'SKILL.md');
  return fs.readFileSync(sourcePath, 'utf8');
}

function createLazySkillRecord<TName extends string>(
  namespace: PlatformSkillNamespace,
  names: readonly TName[],
): Readonly<Record<TName, string>> {
  const cache = new Map<TName, string>();
  const target = {} as Record<TName, string>;
  for (const name of names) {
    Object.defineProperty(target, name, {
      enumerable: true,
      configurable: false,
      get(): string {
        const cached = cache.get(name);
        if (cached !== undefined) {
          return cached;
        }
        const loaded = loadBundledSkillMarkdown(namespace, name);
        cache.set(name, loaded);
        return loaded;
      },
    });
  }
  return Object.freeze(target);
}

export const WORKFLOW_SKILLS: Readonly<Record<WorkflowSkillName, string>> = createLazySkillRecord(
  'workflow',
  WORKFLOW_SKILL_NAMES,
);

export const CLI_SKILLS: Readonly<Record<CliSkillName, string>> = createLazySkillRecord(
  'cli',
  CLI_SKILL_NAMES,
);

export const CURATED_SKILLS: Readonly<Record<CuratedSkillName, string>> = CLI_SKILLS;

export type PlatformSkillPathsInput = Pick<SpecovoPaths, 'homeDir' | 'skillsDir'> &
  Partial<Pick<SpecovoPaths, 'workflowSkillsDir' | 'cliSkillsDir'>>;

export interface EmitCuratedSkillsOptions {
  /** Override `herdr` binary path (`null` disables official `herdr` skill extraction). */
  readonly herdrBinary?: string | null;
  /** Override `lark-cli` binary path (`null` disables official `lark-*` skill extraction). */
  readonly larkCliBinary?: string | null;
  /** Whether to extract official `herdr` and curated `lark-cli` skills when binaries exist (default `true`). */
  readonly includeOfficialBinarySkills?: boolean;
}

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
  skillName: WorkflowSkillName | OfficialWorkflowSkillName,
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
  skillName: WorkflowSkillName | OfficialWorkflowSkillName | CliSkillName,
): string {
  return namespace === 'workflow'
    ? resolveWorkflowSkillFilePath(paths, skillName as WorkflowSkillName | OfficialWorkflowSkillName)
    : resolveCliSkillFilePath(paths, skillName as CliSkillName);
}

export function resolveCuratedSkillFilePath(
  paths: PlatformSkillPathsInput,
  skillName: CuratedSkillName,
): string {
  return resolveCliSkillFilePath(paths, skillName);
}

/**
 * Strips any leading non-frontmatter preamble lines (such as `> Tip: ...` emitted by
 * `lark-cli skills read`) appearing before the opening `---` YAML frontmatter fence so
 * standard YAML frontmatter parsers extract `name` and `description` cleanly.
 */
export function stripLeadingFrontmatterPreamble(markdown: string): string {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines.length === 0 || lines[0]?.trim() === '---') {
    return normalized;
  }

  let openIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === '---') {
      openIndex = i;
      break;
    }
    if (trimmed.length > 0 && !trimmed.startsWith('>')) {
      return normalized;
    }
  }

  if (openIndex <= 0) {
    return normalized;
  }

  // Ensure a matching closing `---` fence exists before stripping preamble lines.
  let hasClosingFence = false;
  for (let j = openIndex + 1; j < lines.length; j += 1) {
    if (lines[j]!.trim() === '---') {
      hasClosingFence = true;
      break;
    }
  }
  if (!hasClosingFence) {
    return normalized;
  }

  return lines.slice(openIndex).join('\n');
}

function isExecutableFileSync(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveHerdrBinary(
  override?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (override === null) {
    return undefined;
  }
  if (typeof override === 'string' && override.trim().length > 0) {
    const trimmed = override.trim();
    return isExecutableFileSync(trimmed) ? trimmed : undefined;
  }

  const rawPath = env.PATH ?? '';
  for (const segment of rawPath.split(path.delimiter)) {
    const dir = segment.trim();
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, 'herdr');
    if (isExecutableFileSync(candidate)) {
      return candidate;
    }
  }

  const fallback = path.join(os.homedir(), '.local', 'bin', 'herdr');
  if (isExecutableFileSync(fallback)) {
    return fallback;
  }

  return undefined;
}

function buildBinaryCacheKey(binaryPath: string): string | undefined {
  try {
    const resolved = fs.realpathSync(binaryPath);
    const stat = fs.statSync(resolved);
    return `${resolved}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return undefined;
  }
}

interface ExtractedLarkSkillBundle {
  readonly skillMd: string;
  readonly references: ReadonlyMap<string, string>;
}

const herdrSkillCache = new Map<string, string | null>();
const larkSkillsCache = new Map<string, ReadonlyMap<OfficialLarkSkillName, ExtractedLarkSkillBundle>>();

function resolveBinaryExtractCacheFile(kind: 'herdr' | 'lark', cacheKey: string): string {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  const dir = path.join(os.tmpdir(), `specovo-skill-extract-cache-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = crypto.createHash('sha256').update(`${kind}:${cacheKey}`).digest('hex');
  return path.join(dir, `${kind}-${hash}.json`);
}

function readDiskJsonCache<T>(cacheFile: string): T | undefined {
  try {
    if (!fs.existsSync(cacheFile)) {
      return undefined;
    }
    return JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeDiskJsonCache(cacheFile: string, payload: unknown): void {
  try {
    atomicWriteFileSync(cacheFile, JSON.stringify(payload), { mode: 0o600 });
  } catch {
    // Best-effort cache write; never fail skill extraction.
  }
}

function extractHerdrSkillCached(binaryPath: string): string | undefined {
  const cacheKey = buildBinaryCacheKey(binaryPath);
  if (!cacheKey) {
    return undefined;
  }
  if (herdrSkillCache.has(cacheKey)) {
    return herdrSkillCache.get(cacheKey) ?? undefined;
  }

  const diskFile = resolveBinaryExtractCacheFile('herdr', cacheKey);
  const diskCached = readDiskJsonCache<{ skillMd?: string }>(diskFile);
  if (typeof diskCached?.skillMd === 'string' && diskCached.skillMd.trim().length > 0) {
    herdrSkillCache.set(cacheKey, diskCached.skillMd);
    return diskCached.skillMd;
  }

  try {
    const raw = execFileSync(binaryPath, ['--skill'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const cleaned = stripLeadingFrontmatterPreamble(raw);
    if (cleaned.trim().length > 0) {
      herdrSkillCache.set(cacheKey, cleaned);
      writeDiskJsonCache(diskFile, { skillMd: cleaned });
      return cleaned;
    }
  } catch {
    // Ignore failing binary extraction; do not crash skill staging.
  }

  herdrSkillCache.set(cacheKey, null);
  return undefined;
}

interface LarkSkillListEntry {
  readonly path: string;
  readonly is_dir: boolean;
}

function parseLarkSkillListJson(raw: string): LarkSkillListEntry[] {
  const parsed = JSON.parse(raw) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { entries?: unknown }).entries)
      ? (parsed as { entries: unknown[] }).entries
      : [];

  const entries: LarkSkillListEntry[] = [];
  for (const item of list) {
    if (
      item !== null &&
      typeof item === 'object' &&
      typeof (item as { path?: unknown }).path === 'string'
    ) {
      entries.push({
        path: (item as { path: string }).path,
        is_dir: Boolean((item as { is_dir?: unknown }).is_dir),
      });
    }
  }
  return entries;
}

function collectLarkReferencePaths(
  binaryPath: string,
  skillName: OfficialLarkSkillName,
  targetPath: string,
  depth = 0,
): string[] {
  if (depth > 4) {
    return [];
  }
  let raw: string;
  try {
    raw = execFileSync(binaryPath, ['skills', 'list', targetPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return [];
  }

  let entries: LarkSkillListEntry[];
  try {
    entries = parseLarkSkillListJson(raw);
  } catch {
    return [];
  }

  const refPrefix = `${skillName}/references`;
  const files: string[] = [];
  for (const entry of entries) {
    const normalized = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalized.includes('..')) {
      continue;
    }
    if (entry.is_dir) {
      if (normalized === refPrefix || normalized.startsWith(`${refPrefix}/`)) {
        files.push(...collectLarkReferencePaths(binaryPath, skillName, normalized, depth + 1));
      }
      continue;
    }
    if (normalized.startsWith(`${refPrefix}/`) && normalized.endsWith('.md')) {
      files.push(normalized);
    }
  }
  return files;
}

function extractCuratedLarkSkillsCached(
  binaryPath: string,
): ReadonlyMap<OfficialLarkSkillName, ExtractedLarkSkillBundle> {
  const cacheKey = buildBinaryCacheKey(binaryPath);
  if (!cacheKey) {
    return new Map();
  }
  const existing = larkSkillsCache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const diskFile = resolveBinaryExtractCacheFile('lark', cacheKey);
  const diskCached = readDiskJsonCache<
    Record<string, { skillMd: string; references: Record<string, string> }>
  >(diskFile);
  if (diskCached && typeof diskCached === 'object') {
    const hydrated = new Map<OfficialLarkSkillName, ExtractedLarkSkillBundle>();
    for (const skillName of OFFICIAL_LARK_WORKFLOW_SKILL_NAMES) {
      const entry = diskCached[skillName];
      if (entry && typeof entry.skillMd === 'string' && entry.skillMd.trim().length > 0) {
        hydrated.set(skillName, {
          skillMd: entry.skillMd,
          references: new Map(Object.entries(entry.references ?? {})),
        });
      }
    }
    if (hydrated.size > 0) {
      larkSkillsCache.set(cacheKey, hydrated);
      return hydrated;
    }
  }

  const bundles = new Map<OfficialLarkSkillName, ExtractedLarkSkillBundle>();
  for (const skillName of OFFICIAL_LARK_WORKFLOW_SKILL_NAMES) {
    let rawSkillMd: string;
    try {
      rawSkillMd = execFileSync(binaryPath, ['skills', 'read', skillName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch {
      continue;
    }

    const skillMd = stripLeadingFrontmatterPreamble(rawSkillMd);
    if (skillMd.trim().length === 0) {
      continue;
    }

    const references = new Map<string, string>();
    const refPaths = collectLarkReferencePaths(binaryPath, skillName, skillName);
    for (const refPath of refPaths) {
      const relativePath = refPath.slice(skillName.length + 1);
      if (!relativePath || relativePath.includes('..') || path.isAbsolute(relativePath)) {
        continue;
      }
      try {
        const refContent = execFileSync(binaryPath, ['skills', 'read', refPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 10_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        references.set(relativePath, refContent);
      } catch {
        // Skip unreadable reference file cleanly.
      }
    }

    bundles.set(skillName, { skillMd, references });
  }

  larkSkillsCache.set(cacheKey, bundles);
  if (bundles.size > 0) {
    const serialized: Record<string, { skillMd: string; references: Record<string, string> }> = {};
    for (const [name, bundle] of bundles.entries()) {
      serialized[name] = {
        skillMd: bundle.skillMd,
        references: Object.fromEntries(bundle.references.entries()),
      };
    }
    writeDiskJsonCache(diskFile, serialized);
  }
  return bundles;
}

function stageOfficialBinarySkillsSync(
  paths: PlatformSkillPathsInput,
  options: EmitCuratedSkillsOptions,
): void {
  if (options.includeOfficialBinarySkills === false) {
    return;
  }

  const { homeDir, workflowSkillsDir } = normalizePlatformSkillDirs(paths);

  const herdrBinary = resolveHerdrBinary(options.herdrBinary);
  if (herdrBinary) {
    const herdrMd = extractHerdrSkillCached(herdrBinary);
    if (herdrMd !== undefined) {
      const targetPath = resolveWorkflowSkillFilePath(paths, OFFICIAL_HERDR_WORKFLOW_SKILL_NAME);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(targetPath, herdrMd, { mode: 0o644 });
    }
  }

  const larkCliBinary =
    options.larkCliBinary === null
      ? undefined
      : typeof options.larkCliBinary === 'string' && options.larkCliBinary.trim().length > 0
        ? isExecutableFileSync(options.larkCliBinary.trim())
          ? options.larkCliBinary.trim()
          : undefined
        : resolvePackagedLarkCliBinary();

  if (larkCliBinary) {
    const bundles = extractCuratedLarkSkillsCached(larkCliBinary);
    for (const [skillName, bundle] of bundles) {
      const skillDir = assertPathWithinBoundary(homeDir, path.join(workflowSkillsDir, skillName));
      const skillMdPath = resolveWorkflowSkillFilePath(paths, skillName);
      fs.mkdirSync(skillDir, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(skillMdPath, bundle.skillMd, { mode: 0o644 });

      const createdRefDirs = new Set<string>();
      for (const [relativeRefPath, refContent] of bundle.references) {
        const refFilePath = assertPathWithinBoundary(skillDir, path.join(skillDir, relativeRefPath));
        const refDir = path.dirname(refFilePath);
        if (!createdRefDirs.has(refDir)) {
          fs.mkdirSync(refDir, { recursive: true, mode: 0o700 });
          createdRefDirs.add(refDir);
        }
        fs.writeFileSync(refFilePath, refContent, { encoding: 'utf8', mode: 0o644 });
      }
    }
  }
}

/**
 * Synchronously stages all bundled pure-Markdown platform skills under
 * `SPECOVO_HOME/skills/workflow/<name>/SKILL.md` (6 `spec-*` workflow skills) and
 * `SPECOVO_HOME/skills/cli/<name>/SKILL.md` (7 external `Coder`/`Reviewer` CLI skills),
 * plus official `herdr` and 8 curated `lark-cli` workflow skills when binaries are present.
 */
export function emitCuratedSkillsSync(
  paths: PlatformSkillPathsInput,
  options: EmitCuratedSkillsOptions = {},
): void {
  const { rootSkillsDir, workflowSkillsDir, cliSkillsDir } = normalizePlatformSkillDirs(paths);
  fs.mkdirSync(rootSkillsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workflowSkillsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cliSkillsDir, { recursive: true, mode: 0o700 });

  for (const skillName of WORKFLOW_SKILL_NAMES) {
    const content = readBundledSkillMarkdownOptional('workflow', skillName);
    if (content === undefined) {
      continue;
    }
    const filePath = resolveWorkflowSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, content, { mode: 0o644 });
  }

  for (const skillName of CLI_SKILL_NAMES) {
    const content = readBundledSkillMarkdownOptional('cli', skillName);
    if (content === undefined) {
      continue;
    }
    const filePath = resolveCliSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, content, { mode: 0o644 });
  }

  stageOfficialBinarySkillsSync(paths, options);
}

/**
 * Asynchronously stages all bundled pure-Markdown platform skills under
 * `SPECOVO_HOME/skills/workflow/<name>/SKILL.md` and `SPECOVO_HOME/skills/cli/<name>/SKILL.md`,
 * plus official `herdr` and 8 curated `lark-cli` workflow skills when binaries are present.
 */
export async function emitCuratedSkills(
  paths: PlatformSkillPathsInput,
  options: EmitCuratedSkillsOptions = {},
): Promise<void> {
  const { rootSkillsDir, workflowSkillsDir, cliSkillsDir } = normalizePlatformSkillDirs(paths);
  await fsp.mkdir(rootSkillsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(workflowSkillsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(cliSkillsDir, { recursive: true, mode: 0o700 });

  for (const skillName of WORKFLOW_SKILL_NAMES) {
    const content = readBundledSkillMarkdownOptional('workflow', skillName);
    if (content === undefined) {
      continue;
    }
    const filePath = resolveWorkflowSkillFilePath(paths, skillName);
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, content, { mode: 0o644 });
  }

  for (const skillName of CLI_SKILL_NAMES) {
    const content = readBundledSkillMarkdownOptional('cli', skillName);
    if (content === undefined) {
      continue;
    }
    const filePath = resolveCliSkillFilePath(paths, skillName);
    await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, content, { mode: 0o644 });
  }

  stageOfficialBinarySkillsSync(paths, options);
}
