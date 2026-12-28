import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isExecutableFileSync,
  resolveHerdrBinary,
  resolvePackagedLarkCliBinary,
} from './binaries.js';
import { atomicWriteFileSync } from './jsonc.js';
import { assertPathWithinBoundary, assertSafeIdentifier, type SpecovoPaths } from './paths.js';

export { resolveHerdrBinary };

export const WORKFLOW_SKILL_NAMES = [
  'spec-bootstrap',
  'spec-grill',
  'spec-plan',
  'spec-apply',
  'spec-verify',
  'spec-sync',
  'feishu-control',
  'doc-reader',
] as const;

export const SUBAGENT_SKILL_NAMES = [
  'coding-harnesses',
] as const;

export const DEVELOPMENT_SKILL_NAMES = [
  'spec-apply',
  'spec-verify',
  'blast-radius',
  'benchmark-checklist',
  'tdd',
  'fix-root-causes-and-clean',
] as const;

export const CURATED_SKILL_NAMES = DEVELOPMENT_SKILL_NAMES;

export const OFFICIAL_HERDR_SKILL_NAME = 'herdr' as const;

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

export const ORCHESTRATOR_VISIBLE_SKILL_NAMES = [
  ...WORKFLOW_SKILL_NAMES,
  ...OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
] as const;

export const SUBAGENT_VISIBLE_SKILL_NAMES = [
  ...SUBAGENT_SKILL_NAMES,
  OFFICIAL_HERDR_SKILL_NAME,
  'doc-reader',
  ...OFFICIAL_LARK_WORKFLOW_SKILL_NAMES,
] as const;

export type WorkflowSkillName = (typeof WORKFLOW_SKILL_NAMES)[number];
export type SubagentSkillName = (typeof SUBAGENT_SKILL_NAMES)[number];
export type DevelopmentSkillName = (typeof DEVELOPMENT_SKILL_NAMES)[number];
export type CuratedSkillName = DevelopmentSkillName;
export type OfficialHerdrSkillName = typeof OFFICIAL_HERDR_SKILL_NAME;
export type OfficialLarkSkillName = (typeof OFFICIAL_LARK_WORKFLOW_SKILL_NAMES)[number];
export type PlatformSkillNamespace = 'workflow' | 'subagent' | 'development';

export interface PlatformSkillDescriptor {
  readonly namespace: PlatformSkillNamespace;
  readonly name: WorkflowSkillName | SubagentSkillName | DevelopmentSkillName;
  readonly key: `${PlatformSkillNamespace}/${string}`;
}

export const ALL_PLATFORM_SKILLS: readonly PlatformSkillDescriptor[] = [
  ...WORKFLOW_SKILL_NAMES.map((name) => ({
    namespace: 'workflow' as const,
    name,
    key: `workflow/${name}` as const,
  })),
  ...SUBAGENT_SKILL_NAMES.map((name) => ({
    namespace: 'subagent' as const,
    name,
    key: `subagent/${name}` as const,
  })),
  ...DEVELOPMENT_SKILL_NAMES.map((name) => ({
    namespace: 'development' as const,
    name,
    key: `development/${name}` as const,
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

export const SUBAGENT_SKILLS: Readonly<Record<SubagentSkillName, string>> = createLazySkillRecord(
  'subagent',
  SUBAGENT_SKILL_NAMES,
);

export const DEVELOPMENT_SKILLS: Readonly<Record<DevelopmentSkillName, string>> =
  createLazySkillRecord('development', DEVELOPMENT_SKILL_NAMES);

export type PlatformSkillPathsInput = Pick<SpecovoPaths, 'homeDir' | 'skillsDir'> &
  Partial<Pick<SpecovoPaths, 'workflowSkillsDir' | 'subagentSkillsDir' | 'developmentSkillsDir'>>;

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
  readonly subagentSkillsDir: string;
  readonly developmentSkillsDir: string;
} {
  const homeDir = path.resolve(paths.homeDir);
  const rawSkills = assertPathWithinBoundary(homeDir, paths.skillsDir);
  const baseName = path.basename(rawSkills);
  const parentName = path.basename(path.dirname(rawSkills));
  const rootSkillsDir =
    (baseName === 'development' || baseName === 'subagent' || baseName === 'workflow') &&
    parentName === 'skills'
      ? assertPathWithinBoundary(homeDir, path.dirname(rawSkills))
      : rawSkills;
  const workflowSkillsDir = assertPathWithinBoundary(
    rootSkillsDir,
    paths.workflowSkillsDir ?? path.join(rootSkillsDir, 'workflow'),
  );
  const subagentSkillsDir = assertPathWithinBoundary(
    rootSkillsDir,
    paths.subagentSkillsDir ?? path.join(rootSkillsDir, 'subagent'),
  );
  const developmentSkillsDir = assertPathWithinBoundary(
    rootSkillsDir,
    paths.developmentSkillsDir ?? path.join(rootSkillsDir, 'development'),
  );
  return {
    homeDir,
    rootSkillsDir,
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
  };
}

export function resolveWorkflowSkillFilePath(
  paths: PlatformSkillPathsInput,
  skillName: WorkflowSkillName | OfficialLarkSkillName,
): string {
  assertSafeIdentifier(skillName, 'skillName');
  const { homeDir, workflowSkillsDir } = normalizePlatformSkillDirs(paths);
  return assertPathWithinBoundary(homeDir, path.join(workflowSkillsDir, skillName, 'SKILL.md'));
}

export function resolveSubagentSkillFilePath(
  paths: PlatformSkillPathsInput,
  skillName: SubagentSkillName | OfficialHerdrSkillName,
): string {
  assertSafeIdentifier(skillName, 'skillName');
  const { homeDir, subagentSkillsDir } = normalizePlatformSkillDirs(paths);
  return assertPathWithinBoundary(homeDir, path.join(subagentSkillsDir, skillName, 'SKILL.md'));
}

export function resolveDevelopmentSkillFilePath(
  paths: PlatformSkillPathsInput,
  skillName: DevelopmentSkillName,
): string {
  assertSafeIdentifier(skillName, 'skillName');
  const { homeDir, developmentSkillsDir } = normalizePlatformSkillDirs(paths);
  return assertPathWithinBoundary(homeDir, path.join(developmentSkillsDir, skillName, 'SKILL.md'));
}

export function resolvePlatformSkillFilePath(
  paths: PlatformSkillPathsInput,
  namespace: PlatformSkillNamespace,
  skillName:
    | WorkflowSkillName
    | OfficialLarkSkillName
    | SubagentSkillName
    | OfficialHerdrSkillName
    | DevelopmentSkillName,
): string {
  if (namespace === 'workflow') {
    return resolveWorkflowSkillFilePath(paths, skillName as WorkflowSkillName | OfficialLarkSkillName);
  }
  if (namespace === 'subagent') {
    return resolveSubagentSkillFilePath(paths, skillName as SubagentSkillName | OfficialHerdrSkillName);
  }
  return resolveDevelopmentSkillFilePath(paths, skillName as DevelopmentSkillName);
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

  // `herdr --skill` stages into `SPECOVO_HOME/skills/subagent/herdr/SKILL.md` (hidden from Orchestrator).
  const herdrBinary = resolveHerdrBinary(options.herdrBinary);
  if (herdrBinary) {
    const herdrMd = extractHerdrSkillCached(herdrBinary);
    if (herdrMd !== undefined) {
      const targetPath = resolveSubagentSkillFilePath(paths, OFFICIAL_HERDR_SKILL_NAME);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      atomicWriteFileSync(targetPath, herdrMd, { mode: 0o644 });
    }
  }

  // Curated 8 `lark-*` skills stage into `SPECOVO_HOME/skills/workflow/lark-*/`.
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

export const DOC_READER_REQUIRED_LIB_MODULES = [
  'unpdf.mjs',
  'canvas.mjs',
  'exceljs.mjs',
  'mammoth.mjs',
  'jszip.mjs',
  'xml.mjs',
] as const;

export function resolveBundledDocReaderLibRoot(): string | undefined {
  const candidates = [
    path.resolve(BUNDLED_SKILLS_ROOT, '..', 'dist', 'vendor', 'doc-reader', 'lib'),
    path.resolve(process.cwd(), 'dist', 'vendor', 'doc-reader', 'lib'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'unpdf.mjs'))) {
      return candidate;
    }
  }
  return undefined;
}

function resolveTmpHardlinkCacheRoot(): string {
  const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
  const cacheRoot = path.join(os.tmpdir(), `specovo-doc-reader-cache-${uidTag}`);
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  return cacheRoot;
}

function stageReadOnlyAssetFileSync(srcPath: string, destPath: string, relativeKey: string): void {
  const srcStat = fs.statSync(srcPath);
  try {
    const destStat = fs.lstatSync(destPath);
    if (
      destStat.isFile() &&
      !destStat.isSymbolicLink() &&
      destStat.size === srcStat.size &&
      (destStat.ino === srcStat.ino || Math.abs(destStat.mtimeMs - srcStat.mtimeMs) < 10)
    ) {
      return;
    }
    fs.unlinkSync(destPath);
  } catch {
    // Destination does not exist yet.
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  try {
    fs.linkSync(srcPath, destPath);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV') {
      try {
        const cacheRoot = resolveTmpHardlinkCacheRoot();
        const cachedPath = assertPathWithinBoundary(cacheRoot, path.join(cacheRoot, relativeKey));
        fs.mkdirSync(path.dirname(cachedPath), { recursive: true, mode: 0o700 });
        let cacheReady = false;
        try {
          const cachedStat = fs.lstatSync(cachedPath);
          if (
            cachedStat.isFile() &&
            !cachedStat.isSymbolicLink() &&
            cachedStat.size === srcStat.size &&
            Math.abs(cachedStat.mtimeMs - srcStat.mtimeMs) < 10
          ) {
            cacheReady = true;
          } else {
            fs.unlinkSync(cachedPath);
          }
        } catch {
          // Not cached yet.
        }
        if (!cacheReady) {
          const partPath = `${cachedPath}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
          fs.copyFileSync(srcPath, partPath);
          fs.chmodSync(partPath, 0o644);
          fs.utimesSync(partPath, srcStat.atime, srcStat.mtime);
          fs.renameSync(partPath, cachedPath);
        }
        fs.linkSync(cachedPath, destPath);
        return;
      } catch {
        // Fall back to direct copy below.
      }
    }
  }
  fs.copyFileSync(srcPath, destPath);
  fs.chmodSync(destPath, 0o644);
  fs.utimesSync(destPath, srcStat.atime, srcStat.mtime);
}

function syncDirectoryMirrorSync(
  srcDir: string,
  destDir: string,
  boundaryRoot: string,
  relativePrefix = '',
): void {
  const safeDestDir = assertPathWithinBoundary(boundaryRoot, destDir);
  fs.mkdirSync(safeDestDir, { recursive: true, mode: 0o700 });

  const expectedNames = new Set<string>();
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    expectedNames.add(entry.name);
    const srcEntryPath = path.join(srcDir, entry.name);
    const destEntryPath = assertPathWithinBoundary(safeDestDir, path.join(safeDestDir, entry.name));
    const relKey = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      try {
        const existing = fs.lstatSync(destEntryPath);
        if (!existing.isDirectory() || existing.isSymbolicLink()) {
          removeManagedSkillEntrySync(safeDestDir, destEntryPath);
        }
      } catch {
        // Directory will be created recursively.
      }
      syncDirectoryMirrorSync(srcEntryPath, destEntryPath, safeDestDir, relKey);
    } else if (entry.isFile()) {
      try {
        const existing = fs.lstatSync(destEntryPath);
        if (existing.isDirectory() && !existing.isSymbolicLink()) {
          removeManagedSkillEntrySync(safeDestDir, destEntryPath);
        }
      } catch {
        // File will be staged below.
      }
      stageReadOnlyAssetFileSync(srcEntryPath, destEntryPath, relKey);
    }
  }

  for (const existingEntry of fs.readdirSync(safeDestDir, { withFileTypes: true })) {
    if (!expectedNames.has(existingEntry.name)) {
      removeManagedSkillEntrySync(safeDestDir, path.join(safeDestDir, existingEntry.name));
    }
  }
}

function stageDocReaderSkillRuntimeSync(paths: PlatformSkillPathsInput): void {
  const docReaderMdPath = resolveWorkflowSkillFilePath(paths, 'doc-reader');
  const docReaderDir = path.dirname(docReaderMdPath);
  if (!fs.existsSync(docReaderDir)) {
    return;
  }

  const vendorLibRoot = resolveBundledDocReaderLibRoot();
  const allowedTopEntries = new Set<string>(
    vendorLibRoot ? ['SKILL.md', 'lib'] : ['SKILL.md'],
  );
  for (const entry of fs.readdirSync(docReaderDir, { withFileTypes: true })) {
    if (!allowedTopEntries.has(entry.name)) {
      removeManagedSkillEntrySync(docReaderDir, path.join(docReaderDir, entry.name));
    }
  }

  if (vendorLibRoot) {
    const destLibDir = assertPathWithinBoundary(docReaderDir, path.join(docReaderDir, 'lib'));
    syncDirectoryMirrorSync(vendorLibRoot, destLibDir, docReaderDir, 'lib');
  }
}

function stageBundledSkillsSync(paths: PlatformSkillPathsInput): void {
  for (const skillName of WORKFLOW_SKILL_NAMES) {
    const content = readBundledSkillMarkdownOptional('workflow', skillName);
    if (content === undefined) {
      continue;
    }
    const filePath = resolveWorkflowSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, content, { mode: 0o644 });
  }
  stageDocReaderSkillRuntimeSync(paths);

  for (const skillName of SUBAGENT_SKILL_NAMES) {
    const content = readBundledSkillMarkdownOptional('subagent', skillName);
    if (content === undefined) {
      continue;
    }
    const filePath = resolveSubagentSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, content, { mode: 0o644 });
  }

  for (const skillName of DEVELOPMENT_SKILL_NAMES) {
    const content = readBundledSkillMarkdownOptional('development', skillName);
    if (content === undefined) {
      continue;
    }
    const filePath = resolveDevelopmentSkillFilePath(paths, skillName);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(filePath, content, { mode: 0o644 });
  }
}

const ALLOWED_SKILL_NAMESPACE_DIRS = new Set<string>(['workflow', 'subagent', 'development']);
const ALLOWED_WORKFLOW_SKILL_DIRS = new Set<string>(ORCHESTRATOR_VISIBLE_SKILL_NAMES);
const ALLOWED_SUBAGENT_SKILL_DIRS = new Set<string>([
  ...SUBAGENT_SKILL_NAMES,
  OFFICIAL_HERDR_SKILL_NAME,
]);
/**
 * Allowlist for `SPECOVO_HOME/skills/development/`; pruning against this set automatically
 * removes retired directories such as `live-verify`, `create-verification-skill`, and
 * `maintain-verification-skill`.
 */
const ALLOWED_DEVELOPMENT_SKILL_DIRS = new Set<string>(DEVELOPMENT_SKILL_NAMES);

function removeManagedSkillEntrySync(boundaryDir: string, targetPath: string): void {
  const safeTarget = assertPathWithinBoundary(boundaryDir, targetPath);
  if (safeTarget === path.resolve(boundaryDir)) {
    return;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(safeTarget);
  } catch {
    return;
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const child of fs.readdirSync(safeTarget)) {
      removeManagedSkillEntrySync(safeTarget, path.join(safeTarget, child));
    }
    fs.rmdirSync(safeTarget);
    return;
  }
  fs.unlinkSync(safeTarget);
}

function pruneDirectoryAgainstAllowlistSync(dirPath: string, allowlist: ReadonlySet<string>): void {
  if (!fs.existsSync(dirPath)) {
    return;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    if (!allowlist.has(entry.name)) {
      removeManagedSkillEntrySync(dirPath, path.join(dirPath, entry.name));
    }
  }
}

function pruneLegacyAndStaleSkillDirectoriesSync(paths: PlatformSkillPathsInput): void {
  const {
    rootSkillsDir,
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
  } = normalizePlatformSkillDirs(paths);
  pruneDirectoryAgainstAllowlistSync(rootSkillsDir, ALLOWED_SKILL_NAMESPACE_DIRS);
  pruneDirectoryAgainstAllowlistSync(workflowSkillsDir, ALLOWED_WORKFLOW_SKILL_DIRS);
  pruneDirectoryAgainstAllowlistSync(subagentSkillsDir, ALLOWED_SUBAGENT_SKILL_DIRS);
  pruneDirectoryAgainstAllowlistSync(developmentSkillsDir, ALLOWED_DEVELOPMENT_SKILL_DIRS);
  const codingHarnessesDir = assertPathWithinBoundary(
    subagentSkillsDir,
    path.join(subagentSkillsDir, 'coding-harnesses'),
  );
  removeManagedSkillEntrySync(codingHarnessesDir, path.join(codingHarnessesDir, 'references'));
}

/**
 * Synchronously stages all 3 actor-isolated skill namespaces under `SPECOVO_HOME/skills/`:
 * 1. `skills/workflow/`: 8 workflow skills (6 `spec-*` + `feishu-control` + self-contained `doc-reader`) + 8 curated `lark-*` skills (16 total for Orchestrator)
 * 2. `skills/subagent/`: `coding-harnesses` (single self-contained `SKILL.md`) + official `herdr` (11 tool-only skills total with `doc-reader` and 8 `lark-*` for Subagent)
 * 3. `skills/development/`: 6 self-contained external `Coder`/`Reviewer` execution & verification skills (`spec-apply`, `spec-verify`, `blast-radius`, `benchmark-checklist`, `tdd`, `fix-root-causes-and-clean`)
 */
export function emitCuratedSkillsSync(
  paths: PlatformSkillPathsInput,
  options: EmitCuratedSkillsOptions = {},
): void {
  const {
    rootSkillsDir,
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
  } = normalizePlatformSkillDirs(paths);
  fs.mkdirSync(rootSkillsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workflowSkillsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(subagentSkillsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(developmentSkillsDir, { recursive: true, mode: 0o700 });

  pruneLegacyAndStaleSkillDirectoriesSync(paths);
  stageBundledSkillsSync(paths);
  stageOfficialBinarySkillsSync(paths, options);
}

/**
 * Asynchronously stages all 3 actor-isolated skill namespaces under `SPECOVO_HOME/skills/`:
 * `skills/workflow/`, `skills/subagent/`, and `skills/development/`.
 */
export async function emitCuratedSkills(
  paths: PlatformSkillPathsInput,
  options: EmitCuratedSkillsOptions = {},
): Promise<void> {
  const {
    rootSkillsDir,
    workflowSkillsDir,
    subagentSkillsDir,
    developmentSkillsDir,
  } = normalizePlatformSkillDirs(paths);
  await fsp.mkdir(rootSkillsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(workflowSkillsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(subagentSkillsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(developmentSkillsDir, { recursive: true, mode: 0o700 });

  pruneLegacyAndStaleSkillDirectoriesSync(paths);
  stageBundledSkillsSync(paths);
  stageOfficialBinarySkillsSync(paths, options);
}
