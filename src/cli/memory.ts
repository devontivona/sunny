import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Scope } from '../accounts/scope.js';
import type { SunnyConfig } from '../config/index.js';
import { householdOf, householdPaths, indexHasTopicLine, memoryPaths } from '../memory/index.js';

/**
 * The `sunny memory` subcommands (context-lifecycle): deterministic checks over the
 * files-first memory tree. First command: `memory lint` — the INDEX↔topics consistency
 * report. Nothing here is dream-specific (no watermark, no DB); the dreaming job is just
 * the first consumer (its digest embeds the same report).
 */

export interface IndexLint {
  /** Topic docs on disk with no INDEX routing line (pre-invariant legacy). */
  missingFromIndex: string[];
  /** INDEX bullet slugs whose topic doc no longer exists. */
  staleIndexLines: string[];
  /** INDEX lines still carrying the auto-added "(stub …)" marker — need a real description. */
  stubLines: string[];
}

/**
 * The INDEX↔topics consistency check (detection ONLY — deterministic, repo-owned). Fixes
 * are deliberately NOT automated: adding/upgrading a line needs judgement (a real
 * description of what the doc holds), and every INDEX mutation must go through
 * `memory_write` (the serialized writer + cap enforcement + git commit), never a CLI
 * editing the file.
 */
export function lintIndex(indexBody: string, topicSlugs: string[]): IndexLint {
  const missingFromIndex = topicSlugs.filter((slug) => !indexHasTopicLine(indexBody, slug));
  const topicSet = new Set(topicSlugs);
  const staleIndexLines: string[] = [];
  const stubLines: string[] = [];
  for (const line of indexBody.split('\n')) {
    const m = /^\s*-\s*([a-z0-9][a-z0-9-]*)\s*:/.exec(line);
    if (!m) continue;
    if (!topicSet.has(m[1]!)) staleIndexLines.push(m[1]!);
    else if (line.includes('(stub')) stubLines.push(m[1]!);
  }
  return { missingFromIndex, staleIndexLines, stubLines };
}

/** The lint report, one actionable line per finding — shared verbatim by the digest's
 *  INDEX LINT section and the standalone `memory lint` command. */
export function renderLintReport(lint: IndexLint): string {
  const lines: string[] = [];
  for (const slug of lint.missingFromIndex) {
    lines.push(`topic doc with NO INDEX line (add one): ${slug}`);
  }
  for (const slug of lint.staleIndexLines) {
    lines.push(`INDEX line with NO topic doc (remove or fix): ${slug}`);
  }
  for (const slug of lint.stubLines) {
    lines.push(`stub INDEX line (replace the placeholder with a real description): ${slug}`);
  }
  return lines.length > 0 ? lines.join('\n') : 'INDEX.md and topics/ are consistent — clean.';
}

/** INDEX lint against one account's live memory (and, for owners, the notes they share). */
export function lintIndexFromDisk(config: SunnyConfig, scope: Scope): IndexLint {
  const paths = memoryPaths(config, scope);
  const own = lintDir(paths.INDEX, paths.topicsDir);
  const shared = paths.shared && lintDir(paths.shared.INDEX, paths.shared.topicsDir);
  const home = householdOf(config, scope);
  const homePaths = home && householdPaths(config, home);
  const homes = homePaths && lintDir(homePaths.INDEX, homePaths.topicsDir);
  const all = (kind: keyof IndexLint) => [
    ...own[kind],
    ...(shared?.[kind] ?? []).map((slug) => `owners:${slug}`),
    ...(homes?.[kind] ?? []).map((slug) => `family:${home!.id}/${slug}`),
  ];
  return {
    missingFromIndex: all('missingFromIndex'),
    staleIndexLines: all('staleIndexLines'),
    stubLines: all('stubLines'),
  };
}

function lintDir(index: string, topicsDir: string): IndexLint {
  const slugs = existsSync(topicsDir)
    ? readdirSync(topicsDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => f.slice(0, -'.md'.length))
    : [];
  return lintIndex(existsSync(index) ? readFileSync(index, 'utf8') : '', slugs);
}

/** The `memory lint` command: recompute + render the report. Read-only. */
export function lint(config: SunnyConfig, scope: Scope): string {
  return renderLintReport(lintIndexFromDisk(config, scope));
}
