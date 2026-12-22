#!/usr/bin/env node
/**
 * Silent non-interactive `postinstall` bootstrap for `SPECOVO_HOME` (`~/.specovo/`).
 *
 * Guarantees:
 * - Never reads from `process.stdin` or blocks non-TTY CI / package installs.
 * - Preserves any existing `feishu.jsonc`, `config.jsonc`, `.env`, or `auth.json` files.
 * - Uses compiled `SpecovoStore` when `dist/` is built; falls back to pure Node.js
 *   filesystem scaffolding during an initial `pnpm install` before `pnpm build`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

function resolveHomeDir(env) {
  const osHome = os.homedir();
  const raw =
    typeof env.SPECOVO_HOME === 'string' && env.SPECOVO_HOME.trim().length > 0
      ? env.SPECOVO_HOME.trim()
      : path.join(osHome, '.specovo');
  const expanded =
    raw === '~'
      ? osHome
      : raw.startsWith('~/')
        ? path.join(osHome, raw.slice(2))
        : raw;
  return path.resolve(expanded);
}

function copyBundledSkillsFallback(specovoHome) {
  const bundledRoot = path.join(repoRoot, 'skills');
  const targetRoot = path.join(specovoHome, 'skills');
  for (const namespace of ['workflow', 'subagent', 'development']) {
    const srcNamespaceDir = path.join(bundledRoot, namespace);
    const dstNamespaceDir = path.join(targetRoot, namespace);
    fs.mkdirSync(dstNamespaceDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(srcNamespaceDir)) {
      continue;
    }
    for (const entry of fs.readdirSync(srcNamespaceDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const srcSkillDir = path.join(srcNamespaceDir, entry.name);
      const dstSkillDir = path.join(dstNamespaceDir, entry.name);
      const skillMd = path.join(srcSkillDir, 'SKILL.md');
      if (fs.existsSync(skillMd)) {
        fs.mkdirSync(dstSkillDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dstSkillDir, 'SKILL.md'), fs.readFileSync(skillMd, 'utf8'), {
          mode: 0o644,
        });
      }
      const srcRefsDir = path.join(srcSkillDir, 'references');
      if (fs.existsSync(srcRefsDir)) {
        const dstRefsDir = path.join(dstSkillDir, 'references');
        fs.mkdirSync(dstRefsDir, { recursive: true, mode: 0o700 });
        for (const ref of fs.readdirSync(srcRefsDir, { withFileTypes: true })) {
          if (ref.isFile() && ref.name.endsWith('.md')) {
            fs.writeFileSync(
              path.join(dstRefsDir, ref.name),
              fs.readFileSync(path.join(srcRefsDir, ref.name), 'utf8'),
              { mode: 0o644 },
            );
          }
        }
      }
    }
  }
}

function bootstrapFallbackSkeleton(specovoHome) {
  if (specovoHome === path.parse(specovoHome).root) {
    return;
  }
  for (const dir of [
    specovoHome,
    path.join(specovoHome, 'schemas'),
    path.join(specovoHome, 'skills'),
    path.join(specovoHome, 'projects'),
    path.join(specovoHome, 'lark-home'),
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  copyBundledSkillsFallback(specovoHome);

  const schemaStubs = {
    'feishu.schema.json': 'SpecOvO Global Feishu Bot Configuration',
    'config.schema.json': 'SpecOvO Symmetric Runtime Configuration',
    'project.schema.json': 'SpecOvO Per-Project Repository & Feishu Group Binding',
    'task.schema.json': 'SpecOvO Tier-3 Task State',
  };
  for (const [fileName, title] of Object.entries(schemaStubs)) {
    const schemaPath = path.join(specovoHome, 'schemas', fileName);
    if (!fs.existsSync(schemaPath)) {
      fs.writeFileSync(
        schemaPath,
        `${JSON.stringify(
          {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            $id: `https://specovo.internal/schemas/${fileName}`,
            title,
            type: 'object',
          },
          null,
          2,
        )}\n`,
        { encoding: 'utf8', mode: 0o644 },
      );
    }
  }

  const feishuPath = path.join(specovoHome, 'feishu.jsonc');
  if (!fs.existsSync(feishuPath)) {
    const feishuContent = [
      '// SpecOvO Global Feishu Bot Configuration',
      '// Store FEISHU_APP_SECRET in ~/.specovo/.env (0600) or startup environment variables.',
      '{',
      '  "$schema": "./schemas/feishu.schema.json",',
      '  "appId": "",',
      '  "appSecretEnvVar": "FEISHU_APP_SECRET",',
      '  "domain": "feishu",',
      '  "globalAdmins": []',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(feishuPath, feishuContent, { encoding: 'utf8', mode: 0o600 });
  }

  const configPath = path.join(specovoHome, 'config.jsonc');
  if (!fs.existsSync(configPath)) {
    const configContent = [
      '// SpecOvO Global Runtime Configuration (workflow + development)',
      '// Per-project overrides in ~/.specovo/projects/<id>/config.jsonc share this exact schema.',
      '{',
      '  "$schema": "./schemas/config.schema.json",',
      '  "workflow": {',
      '    "orchestrator": {',
      '      "provider": "anthropic",',
      '      "model": "claude-sonnet-4-6"',
      '    }',
      '  },',
      '  "development": {',
      '    "coder": {',
      '      "harness": "claude",',
      '      "permission": "auto"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, configContent, { encoding: 'utf8', mode: 0o600 });
  }
}

async function main() {
  if (process.env.SPECOVO_SKIP_POSTINSTALL === '1') {
    return;
  }
  const distStorageIndex = path.join(repoRoot, 'dist', 'storage', 'index.js');
  if (fs.existsSync(distStorageIndex)) {
    const mod = await import(pathToFileURL(distStorageIndex).href);
    const store = new mod.SpecovoStore({ env: process.env });
    store.initializeSync();
    return;
  }
  bootstrapFallbackSkeleton(resolveHomeDir(process.env));
}

main().catch(() => {
  // Best-effort silent postinstall: never break package installation.
});
