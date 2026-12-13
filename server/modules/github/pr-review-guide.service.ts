import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { textGenerationService } from '@/modules/text-generation/index.js';
import { AppError } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

export type ReviewSectionPriority = 'look_closely' | 'core_logic' | 'mechanical';

export type PrReviewGuideSection = {
  id: string;
  order: number;
  priority: ReviewSectionPriority;
  file: string;
  startLine: number;
  endLine: number;
  title: string;
  rationale: string;
  diffSnippet: string;
  additions: number;
  deletions: number;
};

export type PrReviewGuide = {
  prNumber: number;
  title: string;
  url: string;
  overview: string;
  riskSummary: string;
  generatedBy: 'ai' | 'heuristic';
  sections: PrReviewGuideSection[];
};

type ParsedFileDiff = {
  file: string;
  additions: number;
  deletions: number;
  firstLine: number;
  lastLine: number;
  snippet: string;
};

const HIGH_RISK_PATH_RE = /(auth|security|permission|token|secret|crypto|migration|schema|database|billing|payment|config|middleware|route|policy)/i;
const MECHANICAL_PATH_RE = /(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.snap$|\.svg$|\.md$|\.test\.|\.spec\.|dist\/|generated\/|locales\/)/i;

export function parseUnifiedDiffFiles(diffText: string): ParsedFileDiff[] {
  const chunks = diffText.split(/^diff --git /m).filter(Boolean);
  const files: ParsedFileDiff[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const header = lines[0] || '';
    const match = /b\/(.+)$/.exec(header);
    const file = match ? match[1].trim() : 'unknown';

    let additions = 0;
    let deletions = 0;
    let firstLine = 1;
    let lastLine = 1;
    let currentLine = 1;
    let seenHunk = false;

    for (const line of lines.slice(1)) {
      const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunkMatch) {
        currentLine = Number.parseInt(hunkMatch[1], 10) || 1;
        if (!seenHunk) {
          firstLine = currentLine;
          seenHunk = true;
        }
        const span = Number.parseInt(hunkMatch[2] || '1', 10) || 1;
        lastLine = Math.max(lastLine, currentLine + span);
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        additions += 1;
        currentLine += 1;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        deletions += 1;
      } else if (line.startsWith(' ')) {
        currentLine += 1;
      }
    }

    files.push({
      file,
      additions,
      deletions,
      firstLine,
      lastLine: Math.max(firstLine, lastLine),
      snippet: lines.slice(0, 60).join('\n').slice(0, 2600),
    });
  }

  return files;
}

export function classifyFilePriority(diff: ParsedFileDiff): {
  priority: ReviewSectionPriority;
  rationale: string;
} {
  if (HIGH_RISK_PATH_RE.test(diff.file)) {
    return {
      priority: 'look_closely',
      rationale: 'Touches security/auth/schema/routing or critical configuration — review edge cases and permissions closely.',
    };
  }
  if (MECHANICAL_PATH_RE.test(diff.file)) {
    return {
      priority: 'mechanical',
      rationale: 'Lockfile, localization, documentation, generated asset, or test update — safe to skim last.',
    };
  }
  if (diff.additions + diff.deletions >= 120) {
    return {
      priority: 'look_closely',
      rationale: `Large behavioral change (+${diff.additions}/-${diff.deletions} lines) — check invariants and failure handling.`,
    };
  }
  return {
    priority: 'core_logic',
    rationale: `Core implementation change (+${diff.additions}/-${diff.deletions} lines).`,
  };
}

export function buildHeuristicReviewGuide(input: {
  prNumber: number;
  title: string;
  url: string;
  diffText: string;
}): PrReviewGuide {
  const files = parseUnifiedDiffFiles(input.diffText);
  const rank: Record<ReviewSectionPriority, number> = {
    look_closely: 0,
    core_logic: 1,
    mechanical: 2,
  };

  const classified = files.map((fileDiff) => ({
    ...fileDiff,
    ...classifyFilePriority(fileDiff),
  }));

  classified.sort((a, b) => rank[a.priority] - rank[b.priority] || (b.additions + b.deletions) - (a.additions + a.deletions));

  const lookCloselyCount = classified.filter((c) => c.priority === 'look_closely').length;
  const sections: PrReviewGuideSection[] = classified.map((item, idx) => ({
    id: `sec-${idx + 1}`,
    order: idx + 1,
    priority: item.priority,
    file: item.file,
    startLine: item.firstLine,
    endLine: item.lastLine,
    title: item.file.split('/').pop() || item.file,
    rationale: item.rationale,
    diffSnippet: item.snippet,
    additions: item.additions,
    deletions: item.deletions,
  }));

  return {
    prNumber: input.prNumber,
    title: input.title,
    url: input.url,
    overview: `Covers ${files.length} changed file(s) ordered from highest-risk architectural changes to mechanical updates.`,
    riskSummary: lookCloselyCount > 0
      ? `${lookCloselyCount} file(s) flagged as "Look closely" for security, schema, or high-volume logic changes.`
      : 'No high-risk security or schema paths detected; focus on core logic flow.',
    generatedBy: 'heuristic',
    sections,
  };
}

export const prReviewGuideService = {
  async generateGuide(input: { projectPath: string; prNumber: number }): Promise<PrReviewGuide> {
    if (!input.projectPath || !Number.isInteger(input.prNumber) || input.prNumber <= 0) {
      throw new AppError('projectPath and valid prNumber are required.', {
        code: 'PR_GUIDE_INVALID_INPUT',
        statusCode: 400,
      });
    }

    const [viewRes, diffRes] = await Promise.all([
      execFileAsync('gh', ['pr', 'view', String(input.prNumber), '--json', 'title,url,body'], {
        cwd: input.projectPath,
        timeout: 15_000,
      }),
      execFileAsync('gh', ['pr', 'diff', String(input.prNumber)], {
        cwd: input.projectPath,
        timeout: 25_000,
        maxBuffer: 8 * 1024 * 1024,
      }),
    ]);

    const meta = JSON.parse(viewRes.stdout || '{}') as { title?: string; url?: string; body?: string };
    const title = meta.title || `PR #${input.prNumber}`;
    const url = meta.url || '';
    const baseGuide = buildHeuristicReviewGuide({
      prNumber: input.prNumber,
      title,
      url,
      diffText: diffRes.stdout || '',
    });

    // Enhance overview & per-file rationales using lightweight text generation when configured.
    try {
      const fileDigest = baseGuide.sections
        .slice(0, 20)
        .map((s) => `- ${s.file} (+${s.additions}/-${s.deletions}, defaultPriority=${s.priority})`)
        .join('\n');
      const aiRes = await textGenerationService.generate({
        systemPrompt:
          'You are a staff code reviewer creating a concise PR Review Guide. Respond with strict JSON: {"overview": string, "riskSummary": string, "notes": { "<file>": { "priority": "look_closely"|"core_logic"|"mechanical", "rationale": string } }}. Put risky/tricky files first and mechanical changes last.',
        messages: [
          {
            role: 'user',
            content: `PR #${input.prNumber}: ${title}\nDescription: ${(meta.body || '').slice(0, 1200)}\n\nChanged files:\n${fileDigest}`,
          },
        ],
        maxTokens: 900,
        temperature: 0.2,
      });

      if (aiRes?.text) {
        const jsonMatch = /\{[\s\S]*\}/.exec(aiRes.text);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]) as {
            overview?: string;
            riskSummary?: string;
            notes?: Record<string, { priority?: ReviewSectionPriority; rationale?: string }>;
          };
          const rank: Record<ReviewSectionPriority, number> = {
            look_closely: 0,
            core_logic: 1,
            mechanical: 2,
          };
          const mergedSections = baseGuide.sections
            .map((sec) => {
              const note = parsed.notes?.[sec.file];
              const priority =
                note?.priority && note.priority in rank ? note.priority : sec.priority;
              return {
                ...sec,
                priority,
                rationale: note?.rationale?.trim() || sec.rationale,
              };
            })
            .sort((a, b) => rank[a.priority] - rank[b.priority])
            .map((sec, idx) => ({ ...sec, order: idx + 1 }));

          return {
            ...baseGuide,
            overview: parsed.overview?.trim() || baseGuide.overview,
            riskSummary: parsed.riskSummary?.trim() || baseGuide.riskSummary,
            generatedBy: 'ai',
            sections: mergedSections,
          };
        }
      }
    } catch {
      // Fall back silently to heuristic guide.
    }

    return baseGuide;
  },
};
