import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  LegacyRepoModuleSummary,
  LegacySpecBootstrapSkillHook,
  SandboxedBashExecutor,
} from './types.js';

const IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'vendor',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'tmp',
  '.idea',
  '.vscode',
]);

const SOURCE_CONTAINER_DIRS = [
  'src',
  'packages',
  'apps',
  'services',
  'internal',
  'cmd',
  'lib',
  'server',
  'client',
] as const;

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.rb',
  '.php',
]);

const LEGACY_NAME_PATTERN = /^(?:legacy|deprecated|old|v1|archive|experimental)(?:[-_].*)?$/i;

const COMPETING_DEPENDENCY_FAMILIES: readonly {
  readonly category: string;
  readonly packages: readonly { readonly label: string; readonly names: readonly string[] }[];
}[] = [
  {
    category: 'schema validators',
    packages: [
      { label: 'zod', names: ['zod'] },
      { label: 'typebox', names: ['typebox', '@sinclair/typebox'] },
      { label: 'joi', names: ['joi'] },
      { label: 'yup', names: ['yup'] },
      { label: 'valibot', names: ['valibot'] },
      { label: 'ajv', names: ['ajv'] },
    ],
  },
  {
    category: 'test frameworks',
    packages: [
      { label: 'vitest', names: ['vitest'] },
      { label: 'jest', names: ['jest'] },
      { label: 'mocha', names: ['mocha'] },
      { label: 'ava', names: ['ava'] },
    ],
  },
  {
    category: 'HTTP clients',
    packages: [
      { label: 'axios', names: ['axios'] },
      { label: 'got', names: ['got'] },
      { label: 'node-fetch', names: ['node-fetch'] },
      { label: 'ky', names: ['ky'] },
      { label: 'superagent', names: ['superagent'] },
    ],
  },
  {
    category: 'database / ORM layers',
    packages: [
      { label: 'prisma', names: ['prisma', '@prisma/client'] },
      { label: 'drizzle-orm', names: ['drizzle-orm'] },
      { label: 'typeorm', names: ['typeorm'] },
      { label: 'sequelize', names: ['sequelize'] },
      { label: 'knex', names: ['knex'] },
      { label: 'kysely', names: ['kysely'] },
      { label: 'mongoose', names: ['mongoose'] },
    ],
  },
];

const VERIFICATION_SCRIPT_KEYS = [
  'build',
  'typecheck',
  'check',
  'lint',
  'test',
  'test:unit',
  'test:integration',
  'test:e2e',
  'e2e',
  'verify',
  'dev',
  'start',
] as const;

async function readTextOptional(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listDirSafe(dirPath: string): Promise<import('node:fs').Dirent[]> {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function toSafeKebab(raw: string): string {
  const cleaned = raw
    .replace(/\.[^.]+$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'core';
}

function detectCompetingDependencies(depNames: ReadonlySet<string>): string[] {
  const conflicts: string[] = [];
  for (const family of COMPETING_DEPENDENCY_FAMILIES) {
    const matched = family.packages
      .filter((pkg) => pkg.names.some((name) => depNames.has(name)))
      .map((pkg) => pkg.label);
    if (matched.length >= 2) {
      conflicts.push(`Competing ${family.category}: ${matched.join(' vs. ')}`);
    }
  }
  return conflicts;
}

async function detectPackageManager(repoRoot: string): Promise<'pnpm' | 'yarn' | 'bun' | 'npm'> {
  if (
    (await pathExists(path.join(repoRoot, 'pnpm-lock.yaml'))) ||
    (await pathExists(path.join(repoRoot, 'pnpm-workspace.yaml')))
  ) {
    return 'pnpm';
  }
  if (await pathExists(path.join(repoRoot, 'yarn.lock'))) {
    return 'yarn';
  }
  if (
    (await pathExists(path.join(repoRoot, 'bun.lock'))) ||
    (await pathExists(path.join(repoRoot, 'bun.lockb')))
  ) {
    return 'bun';
  }
  return 'npm';
}

function formatNpmScriptInvocation(pm: 'pnpm' | 'yarn' | 'bun' | 'npm', script: string): string {
  if (pm === 'npm') {
    return script === 'test' || script === 'start' ? `npm ${script}` : `npm run ${script}`;
  }
  if (pm === 'bun') {
    return `bun run ${script}`;
  }
  return `${pm} ${script}`;
}

interface WalkStats {
  readonly modules: Set<string>;
  readonly entrypoints: Set<string>;
  readonly candidateCapabilities: Set<string>;
  readonly legacyPaths: Set<string>;
  readonly sampledSourceFiles: string[];
  hasTestsDirOrSpecFile: boolean;
}

async function scanRepositoryLayout(repoRoot: string): Promise<WalkStats> {
  const stats: WalkStats = {
    modules: new Set<string>(),
    entrypoints: new Set<string>(),
    candidateCapabilities: new Set<string>(),
    legacyPaths: new Set<string>(),
    sampledSourceFiles: [],
    hasTestsDirOrSpecFile: false,
  };

  const rootEntries = await listDirSafe(repoRoot);
  for (const entry of rootEntries) {
    if (entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    if (entry.isDirectory() && /^(?:test|tests|__tests__|e2e|spec)$/i.test(entry.name)) {
      // Only treat `spec` as tests if `OVERVIEW.md` is not inside it.
      if (
        entry.name.toLowerCase() !== 'spec' ||
        !(await pathExists(path.join(repoRoot, entry.name, 'OVERVIEW.md')))
      ) {
        stats.hasTestsDirOrSpecFile = true;
      }
    }
    if (entry.isDirectory() && LEGACY_NAME_PATTERN.test(entry.name)) {
      stats.legacyPaths.add(`${entry.name}/`);
    }
    if (
      entry.isFile() &&
      /^(?:index|main|app|server|cli)\.(?:ts|tsx|js|mjs|py|go|rs)$/i.test(entry.name)
    ) {
      stats.entrypoints.add(entry.name);
      stats.sampledSourceFiles.push(path.join(repoRoot, entry.name));
    }
  }

  for (const container of SOURCE_CONTAINER_DIRS) {
    const containerAbs = path.join(repoRoot, container);
    const children = await listDirSafe(containerAbs);
    if (children.length === 0) {
      continue;
    }

    const directSourceFiles: string[] = [];
    for (const child of children) {
      if (child.isSymbolicLink() || IGNORED_DIRS.has(child.name)) {
        continue;
      }
      const relChild = `${container}/${child.name}`;
      const absChild = path.join(containerAbs, child.name);

      if (LEGACY_NAME_PATTERN.test(child.name)) {
        stats.legacyPaths.add(child.isDirectory() ? `${relChild}/` : relChild);
      }

      if (child.isDirectory()) {
        if (/^(?:test|tests|__tests__)$/i.test(child.name)) {
          stats.hasTestsDirOrSpecFile = true;
          continue;
        }
        stats.modules.add(relChild);
        const domainSlug = toSafeKebab(child.name);
        const subEntries = await listDirSafe(absChild);
        const subCapabilities: string[] = [];

        for (const sub of subEntries) {
          if (sub.isSymbolicLink() || IGNORED_DIRS.has(sub.name)) {
            continue;
          }
          const relSub = `${relChild}/${sub.name}`;
          const absSub = path.join(absChild, sub.name);
          if (LEGACY_NAME_PATTERN.test(sub.name)) {
            stats.legacyPaths.add(sub.isDirectory() ? `${relSub}/` : relSub);
          }
          if (sub.isFile()) {
            const ext = path.extname(sub.name).toLowerCase();
            if (/\.(?:test|spec)\.[^.]+$/i.test(sub.name) || /_test\.go$/i.test(sub.name)) {
              stats.hasTestsDirOrSpecFile = true;
              continue;
            }
            if (SOURCE_EXTENSIONS.has(ext)) {
              if (stats.sampledSourceFiles.length < 40) {
                stats.sampledSourceFiles.push(absSub);
              }
              if (/^(?:index|main|cli|bin|server|app)\.[^.]+$/i.test(sub.name)) {
                if (container === 'cmd' || container === 'apps' || child.name === 'cli') {
                  stats.entrypoints.add(relSub);
                }
              } else if (!/^(?:types|errors|constants|utils|helpers)\.[^.]+$/i.test(sub.name)) {
                subCapabilities.push(toSafeKebab(sub.name));
              }
            }
          } else if (sub.isDirectory() && (container === 'packages' || container === 'apps')) {
            // Monorepo package `packages/<pkg>/src`
            if (sub.name === 'src') {
              const pkgSrcEntries = await listDirSafe(absSub);
              for (const pkgEntry of pkgSrcEntries) {
                if (
                  pkgEntry.isFile() &&
                  /^(?:index|main|cli|server)\.[^.]+$/i.test(pkgEntry.name)
                ) {
                  stats.entrypoints.add(`${relSub}/${pkgEntry.name}`);
                }
              }
            }
          }
        }

        if (!LEGACY_NAME_PATTERN.test(child.name)) {
          if (subCapabilities.length > 0 && subCapabilities.length <= 3) {
            for (const cap of subCapabilities) {
              stats.candidateCapabilities.add(`${domainSlug}/${cap}.md`);
            }
          } else {
            stats.candidateCapabilities.add(`${domainSlug}/core.md`);
          }
        }
      } else if (child.isFile()) {
        const ext = path.extname(child.name).toLowerCase();
        if (/\.(?:test|spec)\.[^.]+$/i.test(child.name) || /_test\.go$/i.test(child.name)) {
          stats.hasTestsDirOrSpecFile = true;
          continue;
        }
        if (SOURCE_EXTENSIONS.has(ext)) {
          directSourceFiles.push(child.name);
          if (stats.sampledSourceFiles.length < 40) {
            stats.sampledSourceFiles.push(absChild);
          }
          if (/^(?:index|main|app|server|cli|bin)\.[^.]+$/i.test(child.name)) {
            stats.entrypoints.add(relChild);
          }
        }
      }
    }

    // Flat `src/*.ts` layout with zero subdirectories
    if (stats.modules.size === 0 && directSourceFiles.length > 0) {
      for (const fileName of directSourceFiles) {
        stats.modules.add(`${container}/${fileName}`);
        if (!/^(?:types|errors|constants|utils|helpers|index)\.[^.]+$/i.test(fileName)) {
          stats.candidateCapabilities.add(`core/${toSafeKebab(fileName)}.md`);
        }
      }
      if (stats.candidateCapabilities.size === 0) {
        stats.candidateCapabilities.add('core/service.md');
      }
    }
  }

  // Fallback for root-only single-folder repositories without standard container directories
  if (stats.modules.size === 0) {
    for (const entry of rootEntries) {
      if (entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        stats.modules.add(entry.name);
        if (stats.sampledSourceFiles.length < 40) {
          stats.sampledSourceFiles.push(path.join(repoRoot, entry.name));
        }
      }
    }
    if (stats.modules.size > 0 && stats.candidateCapabilities.size === 0) {
      stats.candidateCapabilities.add('core/application.md');
    }
  }

  return stats;
}

async function countDebtMarkers(filePaths: readonly string[]): Promise<number> {
  let count = 0;
  const markerRegex = /\b(?:TODO|FIXME|HACK|XXX)\b/g;
  for (const filePath of filePaths.slice(0, 30)) {
    const text = await readTextOptional(filePath);
    if (!text) {
      continue;
    }
    const matches = text.match(markerRegex);
    if (matches) {
      count += matches.length;
    }
  }
  return count;
}

/**
 * Performs a read-only multi-signal census of an existing repository (`spec-bootstrap` Phase 1)
 * without mutating any files in `repoPath`.
 */
export async function probePreExistingRepository(
  repoPath: string,
  _bash?: SandboxedBashExecutor,
  _projectId?: string,
): Promise<LegacyRepoModuleSummary> {
  const repoRoot = path.resolve(repoPath);
  const detectedStack = new Set<string>();
  const entrypoints = new Set<string>();
  const verificationCommands = new Set<string>();
  const competingDependencies: string[] = [];
  const ambiguitySignals: string[] = [];

  // 1. Node.js / TypeScript manifest census
  const pkgJsonRaw = await readTextOptional(path.join(repoRoot, 'package.json'));
  if (pkgJsonRaw) {
    const pm = await detectPackageManager(repoRoot);
    detectedStack.add(`Node.js (${pm})`);
    try {
      const pkg = JSON.parse(pkgJsonRaw) as {
        main?: unknown;
        module?: unknown;
        bin?: unknown;
        workspaces?: unknown;
        scripts?: Record<string, unknown>;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      const allDeps = new Set<string>([
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
      ]);

      if (allDeps.has('typescript') || (await pathExists(path.join(repoRoot, 'tsconfig.json')))) {
        detectedStack.add('TypeScript');
      }
      for (const notable of [
        'react',
        'next',
        'vue',
        'svelte',
        'express',
        'fastify',
        'hono',
        'koa',
        '@nestjs/core',
        'vitest',
        'jest',
        '@playwright/test',
        'typebox',
        '@sinclair/typebox',
        'zod',
        'prisma',
        'drizzle-orm',
      ]) {
        if (allDeps.has(notable)) {
          detectedStack.add(notable);
        }
      }

      if (
        Array.isArray(pkg.workspaces) ||
        (await pathExists(path.join(repoRoot, 'pnpm-workspace.yaml')))
      ) {
        detectedStack.add('monorepo-workspaces');
      }

      if (typeof pkg.main === 'string' && pkg.main.trim()) {
        entrypoints.add(pkg.main.trim().replace(/^\.\//, ''));
      }
      if (typeof pkg.bin === 'string' && pkg.bin.trim()) {
        entrypoints.add(pkg.bin.trim().replace(/^\.\//, ''));
      } else if (typeof pkg.bin === 'object' && pkg.bin !== null) {
        for (const binTarget of Object.values(pkg.bin as Record<string, unknown>)) {
          if (typeof binTarget === 'string' && binTarget.trim()) {
            entrypoints.add(binTarget.trim().replace(/^\.\//, ''));
          }
        }
      }

      const scripts = pkg.scripts ?? {};
      for (const key of VERIFICATION_SCRIPT_KEYS) {
        if (typeof scripts[key] === 'string' && String(scripts[key]).trim().length > 0) {
          verificationCommands.add(formatNpmScriptInvocation(pm, key));
        }
      }

      competingDependencies.push(...detectCompetingDependencies(allDeps));
    } catch {
      ambiguitySignals.push('package.json contains malformed JSON syntax');
    }
  } else if (await pathExists(path.join(repoRoot, 'tsconfig.json'))) {
    detectedStack.add('TypeScript');
  }

  // 2. Python census
  const pyprojectRaw = await readTextOptional(path.join(repoRoot, 'pyproject.toml'));
  const requirementsRaw = await readTextOptional(path.join(repoRoot, 'requirements.txt'));
  if (pyprojectRaw || requirementsRaw) {
    detectedStack.add('Python');
    const combinedPy = `${pyprojectRaw ?? ''}\n${requirementsRaw ?? ''}`;
    if (/\bfastapi\b/i.test(combinedPy)) detectedStack.add('FastAPI');
    if (/\bdjango\b/i.test(combinedPy)) detectedStack.add('Django');
    if (/\bflask\b/i.test(combinedPy)) detectedStack.add('Flask');
    if (/\bpytest\b/i.test(combinedPy)) {
      detectedStack.add('pytest');
      verificationCommands.add('pytest');
    }
    if (/\bruff\b/i.test(combinedPy)) verificationCommands.add('ruff check .');
    if (/\bmypy\b/i.test(combinedPy)) verificationCommands.add('mypy .');
  }

  // 3. Go census
  const goModRaw = await readTextOptional(path.join(repoRoot, 'go.mod'));
  if (goModRaw) {
    detectedStack.add('Go');
    verificationCommands.add('go test ./...');
    verificationCommands.add('go vet ./...');
  }

  // 4. Rust census
  const cargoRaw = await readTextOptional(path.join(repoRoot, 'Cargo.toml'));
  if (cargoRaw) {
    detectedStack.add('Rust (Cargo)');
    verificationCommands.add('cargo test');
    verificationCommands.add('cargo check');
  }

  // 5. Makefile / Docker census
  const makefileRaw = await readTextOptional(path.join(repoRoot, 'Makefile'));
  if (makefileRaw) {
    for (const target of ['test', 'check', 'lint', 'verify', 'build']) {
      const targetRegex = new RegExp(`^${target}\\s*:`, 'm');
      if (targetRegex.test(makefileRaw)) {
        verificationCommands.add(`make ${target}`);
      }
    }
  }
  if (await pathExists(path.join(repoRoot, 'Dockerfile'))) {
    detectedStack.add('Docker');
  }

  // 6. Source layout, domains, entrypoints & debt/ambiguity scan
  const layout = await scanRepositoryLayout(repoRoot);
  for (const ep of layout.entrypoints) {
    entrypoints.add(ep);
  }
  if (detectedStack.size === 0 && layout.sampledSourceFiles.length > 0) {
    const sampleExts = new Set(
      layout.sampledSourceFiles.map((f) => path.extname(f).toLowerCase()),
    );
    if (sampleExts.has('.ts') || sampleExts.has('.tsx')) detectedStack.add('TypeScript');
    else if (sampleExts.has('.js') || sampleExts.has('.mjs')) detectedStack.add('JavaScript');
    else if (sampleExts.has('.py')) detectedStack.add('Python');
    else if (sampleExts.has('.go')) detectedStack.add('Go');
    else if (sampleExts.has('.rs')) detectedStack.add('Rust');
  }

  for (const conflict of competingDependencies) {
    ambiguitySignals.push(`${conflict} (confirm canonical allowlist vs. legacy-only ban)`);
  }
  if (layout.legacyPaths.size > 0) {
    ambiguitySignals.push(
      `Potential legacy/deprecated paths (${[...layout.legacyPaths].sort().join(', ')}) — confirm active capability vs. frozen Out of Scope`,
    );
  }
  if (!layout.hasTestsDirOrSpecFile && verificationCommands.size === 0) {
    ambiguitySignals.push(
      'No automated test suite or verification command detected — confirm baseline Launch/Doctor/Drive verification lever',
    );
  }
  const debtMarkerCount = await countDebtMarkers(layout.sampledSourceFiles);
  if (debtMarkerCount > 0) {
    ambiguitySignals.push(
      `${debtMarkerCount} TODO/FIXME/HACK marker(s) found in sampled source files — avoid codifying workarounds as normative SHALL rules without confirmation`,
    );
  }

  return {
    modules: [...layout.modules].sort(),
    detectedStack: [...detectedStack],
    entrypoints: [...entrypoints].sort(),
    candidateCapabilities: [...layout.candidateCapabilities].sort().slice(0, 16),
    verificationCommands: [...verificationCommands],
    competingDependencies,
    ambiguitySignals,
  };
}

/**
 * Formats the `spec-bootstrap` system prompt instructions injected into `Orchestrator`
 * during first-time Maintainer onboarding of a pre-existing codebase.
 */
export function buildLegacyBootstrapPromptSection(summary: LegacyRepoModuleSummary): string {
  const candidates =
    summary.candidateCapabilities && summary.candidateCapabilities.length > 0
      ? summary.candidateCapabilities.map((c) => `\`${c}\``).join(', ')
      : '(derive `<domain>/<capability>.md` from detected modules)';
  const verifyCmds =
    summary.verificationCommands && summary.verificationCommands.length > 0
      ? summary.verificationCommands.map((c) => `\`${c}\``).join(', ')
      : '(none auto-detected — confirm with Maintainer)';
  const ambiguities =
    summary.ambiguitySignals && summary.ambiguitySignals.length > 0
      ? summary.ambiguitySignals.map((item) => `  - ${item}`).join('\n')
      : '  - None auto-flagged from static manifest scan; inspect domain files via `read` or `delegate_explore_subagent` before assuming hidden invariants.';

  return [
    '### `spec-bootstrap` Execution Protocol (Evidence-First Reverse Engineering)',
    `- Candidate capability map: ${candidates}`,
    `- Detected verification levers: ${verifyCmds}`,
    '- Auto-detected governance & ambiguity signals:',
    ambiguities,
    '1. **Intent vs. Accidental Code Guardrail**: Never transcribe private helper names, file paths, or suspected bugs/workarounds into `SHALL`/`MUST` rules. Any inferred default not explicitly confirmed by the Maintainer MUST be tagged `[AI-Assumption]: <statement>` so Gate-1 review surfaces an explicit `🟡` confirmation checkbox.',
    '2. **Turn-1 Evidence Brief + Strictly ONE Question per Turn**: On the opening turn, present a concise 5-8 line Evidence Census Brief (stack, candidate `<domain>/<capability>.md` map, verification commands, and any competing dependencies or legacy zones) so the Maintainer never repeats disk facts, followed by **strictly ONE** highest-leverage question (`❓ **<Title>**: ...` + `➡️ **Recommended**: ...`).',
    '3. **High-Leverage Interview Frontier (`grill.md`)**: Persist every turn immediately to `grill.md` (`## Seed Intent`, `## Repository Census`, `## Settled Decisions`, `## Open Frontier`), asking only governance choices code cannot settle alone: (a) `[GLOBAL]` Mission + active Capability Map vs. frozen `Out of Scope` legacy zones; (b) `[GLOBAL]` Canonical dependency allowlist vs. deprecated libraries banned for new code; (c) `[GLOBAL]` Architectural/security boundaries + repeatable `Launch / Isolate / Doctor / Drive / Cleanup` verification commands and `Not verified` external boundaries; (d) genuine domain behavioral contradictions — and create 1 clean English phase-end commit when `grill.md` converges.',
    '4. **Baseline Compilation, Phase-End Plan Commit & Automatic Gate-1 Submission**: Once `## Open Frontier` is empty and confirmed by the Maintainer, move `grill.md` into `changes/initialize-baseline-spec/grill.md`, compile `changes/initialize-baseline-spec/{proposal.md, specs/<domain>/<capability>.md, tasks.md}` (1:1 `Affected Capabilities` match + complete `## Global Updates` for `OVERVIEW.md` and `CONSTITUTION.md`), create 1 clean English phase-end commit (`plan(initialize-baseline-spec): ...`), and immediately invoke `submit_gate1_review`.',
  ].join('\n');
}

/**
 * Built-in default implementation of `LegacySpecBootstrapSkillHook` (`spec-bootstrap`).
 */
export class DefaultLegacySpecBootstrapSkill implements LegacySpecBootstrapSkillHook {
  public async probeRepository(
    repoPath: string,
    bash: SandboxedBashExecutor,
    projectId: string,
  ): Promise<LegacyRepoModuleSummary> {
    return probePreExistingRepository(repoPath, bash, projectId);
  }

  public buildSystemPromptSection(probeSummary: LegacyRepoModuleSummary): string {
    return buildLegacyBootstrapPromptSection(probeSummary);
  }
}

export function createDefaultLegacySpecBootstrapSkill(): LegacySpecBootstrapSkillHook {
  return new DefaultLegacySpecBootstrapSkill();
}
