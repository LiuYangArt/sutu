#!/usr/bin/env node
/**
 * 生成 GitHub Release 正文：
 * 1) 有 API Key 时，用 AI 生成“功能更新 + 问题修复”双语摘要
 * 2) 自动过滤 thinking/reasoning 内容，禁止进入最终 Release 文案
 * 3) 没有密钥或 AI 输出不合规时，回退到本地规则化双语精简摘要
 */

import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  extractFirstJsonObject,
  joinUrl,
  stripThinkingArtifacts,
} from './lib/ai-provider-client.mjs';

function log(message) {
  process.stdout.write(`[release-notes] ${message}\n`);
}

function parseBooleanEnv(value, fallback = false) {
  if (value === undefined || value === null) {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  return fallback;
}

function run(command) {
  return execSync(command, { encoding: 'utf-8' }).trim();
}

function safeRun(command) {
  try {
    return run(command);
  } catch {
    return '';
  }
}

function normalizeTag(rawTag) {
  return rawTag.trim();
}

function resolveCurrentTag() {
  const fromEnv = normalizeTag(process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME || '');
  if (fromEnv) {
    return fromEnv;
  }
  return normalizeTag(safeRun('git describe --tags --exact-match HEAD'));
}

function resolvePreviousTag(currentTag) {
  const raw = safeRun('git tag --sort=-creatordate');
  if (!raw) {
    return '';
  }

  const tags = raw
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => /^v\d+\.\d+\.\d+/.test(item));

  const currentIndex = tags.indexOf(currentTag);
  if (currentIndex >= 0 && currentIndex + 1 < tags.length) {
    return tags[currentIndex + 1];
  }

  return '';
}

function collectCommits(previousTag, currentTag) {
  const range = previousTag ? `${previousTag}..${currentTag}` : currentTag;
  const raw = safeRun(`git log ${range} --pretty=format:%h%x09%s%x09%an --no-merges`);
  if (!raw) {
    return [];
  }

  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [hash, subject, author] = line.split('\t');
      return {
        hash: (hash || '').trim(),
        subject: (subject || '').trim(),
        author: (author || '').trim(),
      };
    })
    .filter((item) => item.subject.length > 0);
}

function resolveTagCommitDate(tag) {
  if (!tag) {
    return '';
  }
  return safeRun(`git log -1 --format=%cI ${tag}`);
}

function tryParseDateMs(value) {
  const ms = new Date(value || '').getTime();
  if (!Number.isFinite(ms)) {
    return Number.NaN;
  }
  return ms;
}

function normalizeIssueTitle(rawTitle) {
  return normalizeSentence(
    String(rawTitle || '')
      .replace(/\s*#\d+\s*$/g, '')
      .trim()
  );
}

function normalizeIssueLabels(labels) {
  if (!Array.isArray(labels)) {
    return [];
  }
  return labels
    .map((item) => {
      if (typeof item === 'string') {
        return item.trim().toLowerCase();
      }
      if (item && typeof item === 'object' && typeof item.name === 'string') {
        return item.name.trim().toLowerCase();
      }
      return '';
    })
    .filter(Boolean);
}

function normalizeIssueStateReason(item) {
  const raw = String(item?.state_reason || item?.stateReason || '')
    .trim()
    .toLowerCase();
  if (!raw) {
    return '';
  }
  if (raw === 'completed') {
    return 'completed';
  }
  if (raw === 'not_planned' || raw === 'not-planned') {
    return 'not_planned';
  }
  if (raw === 'duplicate') {
    return 'duplicate';
  }
  return raw;
}

function normalizeIssueItem(item, repo) {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const number = Number.parseInt(String(item.number || ''), 10);
  if (!Number.isFinite(number) || number <= 0) {
    return null;
  }

  const title = normalizeIssueTitle(item.title);
  if (!title) {
    return null;
  }

  const closedAt = String(item.closed_at || item.closedAt || '').trim();
  const closedAtMs = tryParseDateMs(closedAt);
  if (!Number.isFinite(closedAtMs)) {
    return null;
  }

  const fallbackUrl = repo ? `https://github.com/${repo}/issues/${number}` : '';
  const url = String(item.html_url || item.url || fallbackUrl).trim() || fallbackUrl;
  const labels = normalizeIssueLabels(item.labels);
  const closeReason = normalizeIssueStateReason(item);

  return {
    number,
    title,
    closedAt,
    closedAtMs,
    closeReason,
    url,
    labels,
  };
}

async function fetchJson(url, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'sutu-release-notes-bot',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(url, {
    method: 'GET',
    headers,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`GitHub API ${response.status}: ${errorText.slice(0, 200)}`);
  }

  return response.json();
}

async function collectResolvedIssuesBetweenTags({
  repo,
  previousTagDate,
  currentTagDate,
  githubToken,
}) {
  if (!repo || !previousTagDate || !currentTagDate) {
    return [];
  }

  const fromMs = tryParseDateMs(previousTagDate);
  const toMs = tryParseDateMs(currentTagDate);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return [];
  }

  const since = encodeURIComponent(new Date(fromMs).toISOString());
  const maxPages = 10;
  const result = [];
  const seen = new Set();

  for (let page = 1; page <= maxPages; page += 1) {
    const url = `https://api.github.com/repos/${repo}/issues?state=closed&sort=updated&direction=desc&per_page=100&page=${page}&since=${since}`;
    const payload = await fetchJson(url, githubToken);
    if (!Array.isArray(payload) || payload.length === 0) {
      break;
    }

    for (const issue of payload) {
      // GitHub issues API mixes PRs; release notes should only include issues.
      if (issue?.pull_request) {
        continue;
      }
      const normalized = normalizeIssueItem(issue, repo);
      if (!normalized) {
        continue;
      }
      if (normalized.closedAtMs <= fromMs || normalized.closedAtMs > toMs) {
        continue;
      }
      if (normalized.closeReason !== 'completed') {
        continue;
      }
      if (seen.has(normalized.number)) {
        continue;
      }
      seen.add(normalized.number);
      result.push(normalized);
    }

    const oldestUpdated = payload[payload.length - 1]?.updated_at || '';
    const oldestUpdatedMs = tryParseDateMs(oldestUpdated);
    if (Number.isFinite(oldestUpdatedMs) && oldestUpdatedMs <= fromMs) {
      break;
    }
  }

  return result.sort((left, right) => right.closedAtMs - left.closedAtMs);
}

function extractTextFromChatCompletions(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const text = content
      .map((item) => {
        if (typeof item === 'string') {
          return item;
        }
        if (item?.type === 'text' && typeof item?.text === 'string') {
          return item.text;
        }
        return '';
      })
      .join('\n')
      .trim();
    if (text) {
      return text;
    }
  }
  return '';
}

function normalizeSentence(text) {
  return String(text || '')
    .replace(/^[-*]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cjkCount(text) {
  const matches = String(text || '').match(/[\u3400-\u9fff]/g);
  return matches ? matches.length : 0;
}

const MAC_RELATED_PATTERNS = [/\bmacnative\b/i, /\bmacos\b/i, /\bdarwin\b/i, /\bapple\b/i, /\bmac\b/i, /苹果/i];

function isMacRelatedText(text) {
  const normalized = normalizeSentence(text);
  if (!normalized) {
    return false;
  }
  return MAC_RELATED_PATTERNS.some((pattern) => pattern.test(normalized));
}

function normalizePairItem(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const zh = normalizeSentence(item.zh);
  const en = normalizeSentence(item.en);
  if (!zh || !en) {
    return null;
  }
  if (cjkCount(en) > 0) {
    return null;
  }
  return { zh, en };
}

function dedupePairs(items) {
  const result = [];
  const seen = new Set();

  for (const item of items) {
    const normalized = normalizePairItem(item);
    if (!normalized) {
      continue;
    }
    if (isMacRelatedText(`${normalized.zh} ${normalized.en}`)) {
      continue;
    }
    const key = `${normalized.zh}__${normalized.en}`.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

function clampPairs(items, maxCount = 3) {
  return dedupePairs(items).slice(0, maxCount);
}

function parseAiSummary(rawText) {
  const cleaned = stripThinkingArtifacts(rawText);
  if (!cleaned) {
    return null;
  }

  const objectText = extractFirstJsonObject(cleaned);
  if (!objectText) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(objectText);
  } catch {
    return null;
  }

  const featuresSource = Array.isArray(parsed?.features) ? parsed.features : [];
  const fixesSource = Array.isArray(parsed?.fixes) ? parsed.fixes : [];

  const features = clampPairs(featuresSource, 3);
  const fixes = clampPairs(fixesSource, 3);

  if (features.length === 0 && fixes.length === 0) {
    return null;
  }

  return { features, fixes };
}

function buildChangesSectionByLanguage(summary, compareUrl) {
  const features = Array.isArray(summary?.features) ? summary.features : [];
  const fixes = Array.isArray(summary?.fixes) ? summary.fixes : [];

  const zhLines = [];
  const enLines = [];

  if (features.length > 0) {
    zhLines.push('#### 功能更新');
    for (const item of features) {
      zhLines.push(`- ${item.zh}`);
    }
    zhLines.push('');

    enLines.push('#### Features');
    for (const item of features) {
      enLines.push(`- ${item.en}`);
    }
    enLines.push('');
  }

  if (fixes.length > 0) {
    zhLines.push('#### 问题修复');
    for (const item of fixes) {
      zhLines.push(`- ${item.zh}`);
    }
    zhLines.push('');

    enLines.push('#### Bug Fixes');
    for (const item of fixes) {
      enLines.push(`- ${item.en}`);
    }
    enLines.push('');
  }

  if (compareUrl) {
    zhLines.push('#### 版本对比');
    zhLines.push(`- 完整对比：${compareUrl}`);
    zhLines.push('');

    enLines.push('#### Compare');
    enLines.push(`- Full compare: ${compareUrl}`);
    enLines.push('');
  }

  return {
    zh: zhLines.join('\n').trim(),
    en: enLines.join('\n').trim(),
  };
}

function buildResolvedIssuesSectionByLanguage(issues, options = {}) {
  const list = Array.isArray(issues) ? issues.slice(0, 10) : [];
  if (list.length === 0) {
    return { zh: '', en: '' };
  }

  if (options.stripPrivateLinks) {
    return {
      zh: ['#### 本版本已关闭 Issues', `- 本版本共关闭 ${issues.length} 个 Issue。`].join('\n'),
      en: [
        '#### Resolved Issues in This Release',
        `- This release closed ${issues.length} issues.`,
      ].join('\n'),
    };
  }

  const zhLines = ['#### 本版本已关闭 Issues'];
  const enLines = ['#### Resolved Issues in This Release'];
  for (const issue of list) {
    const label = `#${issue.number} ${issue.title}`;
    const line = issue.url ? `- [${label}](${issue.url})` : `- ${label}`;
    zhLines.push(line);
    enLines.push(line);
  }
  if (issues.length > list.length) {
    zhLines.push(
      `- 以及另外 ${issues.length - list.length} 个已关闭 Issue（见上方 Compare 链接）。`
    );
    enLines.push(
      `- Plus ${issues.length - list.length} more resolved issues (see Compare link above).`
    );
  }

  return {
    zh: zhLines.join('\n'),
    en: enLines.join('\n'),
  };
}

const IGNORE_PATTERNS = [
  /^v?\d+\.\d+\.\d+$/i,
  /(^|\s)(release|chore|ci|workflow|pipeline|lint|format|deps?)(\s|:|$)/i,
  /发布流程|发包|打包|自动发布|workflow|readme|文档|docs?|license|图标|icon|logo/i,
];

const FIX_PATTERNS = [/修复|fix|bug|crash|异常|错误|闪退|崩溃|失效|问题/i];

const FEATURE_PATTERNS = [
  /新增|增加|支持|加入|实现|introduce|add|support|implement|feature|新功能|工具/i,
];

const TOPIC_RULES = [
  {
    id: 'brush-settings-fix',
    type: 'fix',
    pattern: /opacity|flow|笔刷|画笔|brush/i,
    zh: '修复了笔刷参数设置相关问题（含 opacity/flow 设置边界）。',
    en: 'Fixed brush parameter setting issues, including opacity/flow boundary handling.',
  },
  {
    id: 'export-fix',
    type: 'fix',
    pattern: /导出|export|保存|save|读取|load|文件/i,
    zh: '修复了文件导出与保存链路中的稳定性问题。',
    en: 'Fixed stability issues in export and save workflows.',
  },
  {
    id: 'layer-fix',
    type: 'fix',
    pattern: /图层|layer/i,
    zh: '修复了图层相关交互中的异常行为。',
    en: 'Fixed abnormal behaviors in layer-related interactions.',
  },
  {
    id: 'input-fix',
    type: 'fix',
    pattern: /快捷键|shortcut|hotkey|键盘|输入|压感|wacom|tablet/i,
    zh: '修复了输入与快捷键相关的问题。',
    en: 'Fixed input and shortcut-related issues.',
  },
  {
    id: 'feature-tooling',
    type: 'feature',
    pattern: /工具|tool|面板|panel|交互|ui|界面/i,
    zh: '改进了绘画工具与界面交互体验。',
    en: 'Improved drawing tools and UI interaction experience.',
  },
  {
    id: 'feature-performance',
    type: 'feature',
    pattern: /性能|优化|卡顿|流畅|latency|performance|speed/i,
    zh: '优化了绘制链路性能，提升整体响应速度。',
    en: 'Optimized drawing pipeline performance for better responsiveness.',
  },
];

function shouldIgnoreCommit(subject) {
  return IGNORE_PATTERNS.some((pattern) => pattern.test(subject));
}

function isFixCommit(subject) {
  return FIX_PATTERNS.some((pattern) => pattern.test(subject));
}

function isFeatureCommit(subject) {
  return FEATURE_PATTERNS.some((pattern) => pattern.test(subject));
}

function summarizeFallback(commits, resolvedIssues) {
  const features = [];
  const fixes = [];
  const seenRuleIds = new Set();

  function pushFeature(zh, en) {
    if (features.length >= 3) {
      return;
    }
    const key = `${zh}__${en}`;
    if (features.some((item) => `${item.zh}__${item.en}` === key)) {
      return;
    }
    features.push({ zh, en });
  }

  function pushFix(zh, en) {
    if (fixes.length >= 3) {
      return;
    }
    const key = `${zh}__${en}`;
    if (fixes.some((item) => `${item.zh}__${item.en}` === key)) {
      return;
    }
    fixes.push({ zh, en });
  }

  for (const commit of commits) {
    const subject = normalizeSentence(commit.subject);
    if (!subject || shouldIgnoreCommit(subject)) {
      continue;
    }

    let matchedTopic = false;
    for (const rule of TOPIC_RULES) {
      if (!rule.pattern.test(subject)) {
        continue;
      }
      if (seenRuleIds.has(rule.id)) {
        matchedTopic = true;
        break;
      }
      seenRuleIds.add(rule.id);
      if (rule.type === 'fix') {
        pushFix(rule.zh, rule.en);
      } else {
        pushFeature(rule.zh, rule.en);
      }
      matchedTopic = true;
      break;
    }
    if (matchedTopic) {
      continue;
    }

    if (isFixCommit(subject)) {
      pushFix('修复了若干影响使用体验的问题。', 'Fixed several issues affecting user experience.');
      continue;
    }

    if (isFeatureCommit(subject)) {
      pushFeature(
        '新增或改进了部分用户可见功能。',
        'Added or improved several user-facing features.'
      );
    }
  }

  for (const issue of resolvedIssues || []) {
    const title = normalizeSentence(issue.title);
    if (!title || shouldIgnoreCommit(title)) {
      continue;
    }

    const labels = new Set(Array.isArray(issue.labels) ? issue.labels : []);
    const forceFeature = labels.has('enhancement') || labels.has('feature');
    const forceFix = labels.has('bug');

    if (forceFeature || (!forceFix && isFeatureCommit(title))) {
      pushFeature(
        '根据社区反馈完成了若干可见功能改进。',
        'Delivered several user-visible improvements based on community feedback.'
      );
      continue;
    }
    pushFix(
      '修复并关闭了多项社区反馈问题。',
      'Fixed and closed multiple community-reported issues.'
    );
  }

  return { features, fixes };
}

async function generateAiSummary({
  appName,
  version,
  currentTag,
  previousTag,
  commits,
  resolvedIssues,
  aiApiKey,
  aiModel,
  aiApiBaseUrl,
  aiApiPath,
}) {
  const commitBlock = commits.length
    ? commits
        .slice(0, 120)
        .map((item, index) => `${index + 1}. ${item.subject} [${item.hash}] (${item.author})`)
        .join('\n')
    : '(no commits found)';
  const issueBlock = resolvedIssues.length
    ? resolvedIssues
        .slice(0, 120)
        .map(
          (item, index) => `${index + 1}. #${item.number} ${item.title} (closed: ${item.closedAt})`
        )
        .join('\n')
    : '(no resolved issues found)';

  const prompt = [
    `App: ${appName}`,
    `Version: ${version}`,
    `Current tag: ${currentTag}`,
    `Previous tag: ${previousTag || '(none)'}`,
    '',
    'Commits in this release:',
    commitBlock,
    '',
    'Resolved issues between releases:',
    issueBlock,
    '',
    '请输出用于 Release Notes 的精简摘要，严格遵守：',
    '1) 只保留用户真正需要关心的信息：功能更新（features）和问题修复（fixes）。',
    '2) 同时参考 commits 与 resolved issues，两者信息要融合，优先保留用户可感知变化。',
    '3) 忽略内部改动：发布流程、CI、文档、图标、重构、纯维护。',
    '4) 每类最多 3 条，句子简洁、面向用户价值。',
    '5) 不要提及 macOS/macnative/darwin/apple 等 mac 相关内容。',
    '6) 只返回一个 JSON 对象，不要 markdown，不要代码块，不要解释，不要 thinking/reasoning。',
    '7) JSON 结构必须是：',
    '{"features":[{"zh":"...","en":"..."}],"fixes":[{"zh":"...","en":"..."}]}',
    '8) en 字段必须是英文，不能包含中文字符。',
  ].join('\n');

  const endpoint = joinUrl(aiApiBaseUrl, aiApiPath);
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${aiApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: aiModel,
      messages: [
        {
          role: 'system',
          content: '你是发布工程师。输出仅允许最终可发布内容，严禁输出任何推理过程。',
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
      stream: false,
      temperature: 0.1,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`AI API ${response.status}: ${errorText.slice(0, 200)}`);
  }

  const payload = await response.json();
  const generatedText = extractTextFromChatCompletions(payload);
  if (!generatedText) {
    throw new Error('AI 返回为空');
  }

  const parsed = parseAiSummary(generatedText);
  if (!parsed) {
    throw new Error('AI 返回格式不符合要求（需要 features/fixes 双语 JSON）');
  }

  return parsed;
}

async function main() {
  const appName = (process.env.APP_NAME || 'Sutu').trim();
  const currentTag = resolveCurrentTag();
  if (!currentTag) {
    throw new Error('无法确定当前发布 tag，请设置 RELEASE_TAG 或 GITHUB_REF_NAME。');
  }

  const version = (process.env.RELEASE_VERSION || currentTag.replace(/^v/, '')).trim();
  const outputPath = process.env.RELEASE_BODY_PATH || join(process.cwd(), 'release-body.md');
  const previousTag = resolvePreviousTag(currentTag);
  const commits = collectCommits(previousTag, currentTag);
  const previousTagDate = resolveTagCommitDate(previousTag);
  const currentTagDate = resolveTagCommitDate(currentTag);
  const sourceRepository = (process.env.GITHUB_REPOSITORY || '').trim();
  const targetRepository = (
    process.env.RELEASE_NOTES_TARGET_REPOSITORY ||
    process.env.PUBLIC_RELEASE_REPOSITORY ||
    sourceRepository
  ).trim();
  const stripPrivateLinks =
    parseBooleanEnv(process.env.RELEASE_NOTES_STRIP_PRIVATE_LINKS, false) ||
    (Boolean(sourceRepository) &&
      Boolean(targetRepository) &&
      sourceRepository.toLowerCase() !== targetRepository.toLowerCase());
  const compareUrl =
    !stripPrivateLinks && previousTag && sourceRepository
      ? `https://github.com/${sourceRepository}/compare/${previousTag}...${currentTag}`
      : '';
  const githubToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();

  const aiApiKey = (process.env.RELEASE_NOTES_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  const aiModel = (
    process.env.RELEASE_NOTES_MODEL ||
    process.env.OPENAI_MODEL ||
    'gpt-4.1-mini'
  ).trim();
  const aiApiBaseUrl = (
    process.env.RELEASE_NOTES_API_BASE_URL ||
    process.env.OPENAI_API_BASE_URL ||
    'https://api.openai.com'
  ).trim();
  const aiApiPath = (
    process.env.RELEASE_NOTES_API_PATH ||
    process.env.OPENAI_API_PATH ||
    '/v1/chat/completions'
  ).trim();

  let resolvedIssues = [];
  if (sourceRepository && previousTag && previousTagDate && currentTagDate) {
    try {
      resolvedIssues = await collectResolvedIssuesBetweenTags({
        repo: sourceRepository,
        previousTagDate,
        currentTagDate,
        githubToken,
      });
      log(`已收集 release 区间关闭 issues: ${resolvedIssues.length}`);
    } catch (error) {
      log(
        `收集 release 区间 issues 失败，继续仅基于 commits。原因: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  } else {
    log('当前缺少前一个 tag 或 tag 时间窗，跳过 issue 区间采集。');
  }

  const filteredCommits = commits.filter((item) => !isMacRelatedText(item.subject));
  const filteredResolvedIssues = resolvedIssues.filter((item) => !isMacRelatedText(item.title));
  if (filteredCommits.length !== commits.length || filteredResolvedIssues.length !== resolvedIssues.length) {
    log(
      `已过滤 mac 相关条目: commits=${commits.length - filteredCommits.length}, issues=${resolvedIssues.length - filteredResolvedIssues.length}`
    );
  }

  let summary = null;
  if (aiApiKey) {
    try {
      summary = await generateAiSummary({
        appName,
        version,
        currentTag,
        previousTag,
        commits: filteredCommits,
        resolvedIssues: filteredResolvedIssues,
        aiApiKey,
        aiModel,
        aiApiBaseUrl,
        aiApiPath,
      });
      log(`AI 生成成功（model=${aiModel}）。`);
    } catch (error) {
      log(
        `AI 生成失败，使用回退摘要。原因: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  } else {
    log('未检测到 RELEASE_NOTES_API_KEY（或 OPENAI_API_KEY），使用回退摘要。');
  }

  if (!summary) {
    summary = summarizeFallback(filteredCommits, filteredResolvedIssues);
  }

  const changesByLanguage = buildChangesSectionByLanguage(summary, compareUrl);
  const resolvedIssuesByLanguage = buildResolvedIssuesSectionByLanguage(filteredResolvedIssues, {
    stripPrivateLinks,
  });
  const zhResolvedIssuesSection = resolvedIssuesByLanguage.zh
    ? ['', resolvedIssuesByLanguage.zh]
    : [];
  const enResolvedIssuesSection = resolvedIssuesByLanguage.en
    ? ['', resolvedIssuesByLanguage.en]
    : [];

  const body = [
    `## ${appName} v${version}`,
    '',
    '### 中文',
    changesByLanguage.zh,
    ...zhResolvedIssuesSection,
    '',
    '#### 安装',
    '- Windows 下载 `.msi` 或 `.exe` 安装包；便携模式使用 `.zip`。',
    '',
    '#### 系统要求',
    '- Windows 10（1903）或更高版本。',
    '- 需要 WebView2 Runtime（Windows 11 内置，Windows 10 会自动安装）。',
    '',
    '### English',
    changesByLanguage.en,
    ...enResolvedIssuesSection,
    '',
    '#### Installation',
    '- On Windows, download the `.msi` or `.exe` installer; use `.zip` for portable mode.',
    '',
    '#### Requirements',
    '- Windows 10 (1903) or later.',
    '- WebView2 Runtime is required (built into Windows 11 and auto-installed on Windows 10).',
    '',
  ].join('\n');

  writeFileSync(outputPath, body, 'utf-8');
  log(`已写入 Release 正文: ${outputPath}`);
}

main().catch((error) => {
  process.stderr.write(
    `[release-notes] ${error instanceof Error ? error.stack || error.message : String(error)}\n`
  );
  process.exit(1);
});
