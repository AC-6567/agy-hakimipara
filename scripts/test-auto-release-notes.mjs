import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

import {
  buildReleaseTitle,
  compareSemverTags,
  composeReleaseNotes,
  extractChangelogSections,
  extractCoAuthorLogins,
  extractReferencedPrNumbers,
  fetchGeneratedNotes,
  fetchSupplementalContributions,
  generatedNotesWithoutFullChangelog,
  isPrereleaseTag,
  isReleaseHousekeepingCommit,
  parseSemverTag,
} from './prepare-release-notes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('parseSemverTag / compareSemverTags / isPrereleaseTag / buildReleaseTitle', () => {
  assert.deepEqual(parseSemverTag('v4.5.9'), {
    raw: 'v4.5.9',
    major: 4,
    minor: 5,
    patch: 9,
    prerelease: [],
  });
  assert.deepEqual(parseSemverTag('v4.6.0-beta.2'), {
    raw: 'v4.6.0-beta.2',
    major: 4,
    minor: 6,
    patch: 0,
    prerelease: ['beta', '2'],
  });
  assert.equal(parseSemverTag('latest'), null);

  assert.ok(compareSemverTags('v4.5.9', 'v4.5.10') < 0);
  assert.ok(compareSemverTags('v4.6.0-beta.1', 'v4.6.0-beta.2') < 0);
  assert.ok(compareSemverTags('v4.6.0-beta.9', 'v4.6.0') < 0);
  assert.equal(compareSemverTags('v4.5.7', 'v4.5.7'), 0);

  assert.equal(isPrereleaseTag('v4.5.9'), false);
  assert.equal(isPrereleaseTag('v4.6.0-beta.1'), true);
  assert.equal(buildReleaseTitle('v4.5.9'), 'AGY 哈基米控制台 v4.5.9 正式版');
  assert.equal(buildReleaseTitle('v4.6.0-beta.1'), 'AGY 哈基米控制台 v4.6.0-beta.1 预发布版');
});

test('extractChangelogSections supports single, multi-version rollup, CRLF, and missing tags', () => {
  const sample = [
    '# Changelog',
    '',
    '## v4.5.9 (2026-12-25)',
    '- feat A',
    '',
    '## v4.5.8 (2026-12-24)',
    '- feat B',
    '',
    '## v4.5.7 (2026-12-24)',
    '- feat C',
  ].join('\r\n');

  assert.equal(extractChangelogSections(sample, ['v4.5.8']), '- feat B');
  assert.equal(
    extractChangelogSections(sample, ['v4.5.8', 'v4.5.9']),
    '## v4.5.9 (2026-12-25)\n\n- feat A\n\n## v4.5.8 (2026-12-24)\n\n- feat B',
  );
  assert.equal(extractChangelogSections(sample, ['v9.9.9']), '');
});

test('extractReferencedPrNumbers extracts PR references and ignores plain issues or huge ranges', () => {
  const text = [
    '合并 PR #245 与 PR #235, PR #243，以及 PR #240, #241、#242。',
    '整合 PRs #232-#235。',
    '解决 Issues #236-#239 和 Closes #255。',
    '忽略异常大区间 PR #10-#100。',
  ].join('\n');

  const nums = extractReferencedPrNumbers(text);
  assert.deepEqual(nums, [10, 100, 232, 233, 234, 235, 240, 241, 242, 243, 245]);
  assert.equal(nums.includes(255), false);
  assert.equal(nums.includes(236), false);
  assert.equal(nums.includes(50), false);
  assert.deepEqual(extractReferencedPrNumbers('PR #9007199254740992-#9007199254740992'), []);
});

test('extractCoAuthorLogins and isReleaseHousekeepingCommit', () => {
  const msg = [
    'feat(test): demo',
    '',
    'Co-authored-by: Alice <12345+alice@users.noreply.github.com>',
    'Co-authored-by: Bob <bob@users.noreply.github.com>',
    'Co-authored-by: Bot <dependabot[bot]@users.noreply.github.com>',
    'Co-authored-by: Nobody <noreply@users.noreply.github.com>',
    'Co-authored-by: Plain <plain@example.com>',
  ].join('\n');
  assert.deepEqual(extractCoAuthorLogins(msg), ['alice', 'bob']);

  assert.equal(isReleaseHousekeepingCommit('chore(release): v4.5.7', 'v4.5.7'), true);
  assert.equal(isReleaseHousekeepingCommit('release(v4.5.9): help overview', 'v4.5.9'), true);
  assert.equal(isReleaseHousekeepingCommit('docs(changelog): add v4.5.6 release notes', 'v4.5.6'), true);
  assert.equal(isReleaseHousekeepingCommit('chore: bump version to 4.5.9', 'v4.5.9'), true);
  assert.equal(isReleaseHousekeepingCommit('fix(voice): add wav fallback', 'v4.5.9'), false);
});

test('composeReleaseNotes handles changelog, shoutout, dedup, owner-only, and missing changelog', () => {
  const repo = 'LeisureLake/agy-hakimipara';
  const generated = [
    "## What's Changed",
    '* fix(memory): flush cursor by @JohnWongHZW in https://github.com/LeisureLake/agy-hakimipara/pull/243',
    '',
    '## New Contributors',
    '* @JohnWongHZW made their first contribution in https://github.com/LeisureLake/agy-hakimipara/pull/243',
    '',
    '**Full Changelog**: https://github.com/LeisureLake/agy-hakimipara/compare/v4.5.6...v4.5.7',
  ].join('\n');

  assert.doesNotMatch(generatedNotesWithoutFullChangelog(generated), /Full Changelog/);

  const withChangelog = composeReleaseNotes({
    repository: repo,
    tag: 'v4.5.7',
    previousTag: 'v4.5.6',
    changelogSection: '- 新增功能说明',
    generatedNotes: generated,
    integratedPrs: [
      {
        number: 243,
        title: 'duplicate merged PR',
        authorLogin: 'JohnWongHZW',
        htmlUrl: 'https://github.com/LeisureLake/agy-hakimipara/pull/243',
      },
      {
        number: 245,
        title: 'feat(bili): digest forward',
        authorLogin: 'userchang',
        htmlUrl: 'https://github.com/LeisureLake/agy-hakimipara/pull/245',
      },
    ],
    directCommits: [
      {
        sha: 'abcdef1234567890abcdef1234567890abcdef12',
        subject: 'fix(media): unify 14MB ceiling',
        authorLogin: 'LeisureLake',
        authorName: 'LeisureLake',
      },
      {
        sha: '1234567890abcdef1234567890abcdef12345678',
        subject: 'fix(voice): wav duration fallback',
        authorLogin: null,
        authorName: 'noreply',
      },
    ],
    contributors: ['LeisureLake', 'JohnWongHZW', 'userchang'],
  });

  assert.match(withChangelog, /^- 新增功能说明/);
  assert.match(withChangelog, /> 🙌 感谢本版本参与共创的社区贡献者：@JohnWongHZW、@userchang/);
  assert.doesNotMatch(withChangelog, /社区贡献者：.*@LeisureLake/);
  assert.match(withChangelog, /<details>\n<summary><strong>Full Changelog & 贡献明细：<\/strong> <a href="https:\/\/github\.com\/LeisureLake\/agy-hakimipara\/compare\/v4\.5\.6\.\.\.v4\.5\.7">v4\.5\.6\.\.\.v4\.5\.7<\/a><\/summary>/);
  assert.equal((withChangelog.match(/pull\/243/g) || []).length, 2); // What's Changed + New Contributors
  assert.match(withChangelog, /feat\(bili\): digest forward by @userchang/);
  assert.match(withChangelog, /fix\(voice\): wav duration fallback \(\[1234567\]/);
  assert.doesNotMatch(withChangelog, /by noreply/);

  const ownerOnly = composeReleaseNotes({
    repository: repo,
    tag: 'v4.5.9',
    previousTag: 'v4.5.8',
    changelogSection: '- 仅维护者改动',
    generatedNotes: "## What's Changed\n* fix: x by @LeisureLake in https://github.com/LeisureLake/agy-hakimipara/pull/300",
    contributors: ['LeisureLake'],
  });
  assert.doesNotMatch(ownerOnly, /感谢本版本参与共创的社区贡献者/);

  const noChangelog = composeReleaseNotes({
    repository: repo,
    tag: 'v4.5.9',
    previousTag: 'v4.5.8',
    changelogSection: '',
    generatedNotes: generated,
    contributors: ['JohnWongHZW'],
  });
  assert.doesNotMatch(noChangelog, /<details>/);
  assert.match(noChangelog, /## What's Changed/);
  assert.match(noChangelog, /\*\*Full Changelog\*\*: https:\/\/github\.com\/LeisureLake\/agy-hakimipara\/compare\/v4\.5\.8\.\.\.v4\.5\.9/);

  const botFiltered = composeReleaseNotes({
    repository: repo,
    tag: 'v4.5.9',
    previousTag: 'v4.5.8',
    changelogSection: '- 测试过滤',
    generatedNotes: "## What's Changed\n* chore: bot by @custom-app[bot] in https://github.com/LeisureLake/agy-hakimipara/pull/101\n* feat: human by @real-user in https://github.com/LeisureLake/agy-hakimipara/pull/102",
    contributors: [],
  });
  assert.match(botFiltered, /> 🙌 感谢本版本参与共创的社区贡献者：@real-user/);
  assert.doesNotMatch(botFiltered, /感谢本版本参与共创的社区贡献者：.*@custom-app/);

  const prefixDedup = composeReleaseNotes({
    repository: repo,
    tag: 'v4.5.9',
    previousTag: 'v4.5.8',
    changelogSection: '- 测试去重',
    generatedNotes: "## What's Changed\n* feat: longer by @alice in https://github.com/LeisureLake/agy-hakimipara/pull/245",
    integratedPrs: [
      {
        number: 24,
        title: 'fix: shorter pr',
        authorLogin: 'bob',
        htmlUrl: 'https://github.com/LeisureLake/agy-hakimipara/pull/24',
      },
    ],
    contributors: ['alice', 'bob'],
  });
  assert.match(prefixDedup, /\/pull\/245\b/);
  assert.match(prefixDedup, /\/pull\/24\b/);
});

test('fetchGeneratedNotes and fetchSupplementalContributions with mocked fetch', async () => {
  const shaMerged = 'a'.repeat(40);
  const shaDirect = 'b'.repeat(40);
  const shaRelease = 'c'.repeat(40);

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/releases/generate-notes') && init.method === 'POST') {
      return new Response(JSON.stringify({
        body: "## What's Changed\n* fix(memory): cursor by @JohnWongHZW in https://github.com/LeisureLake/agy-hakimipara/pull/243",
      }), { status: 200 });
    }
    if (u.includes('/compare/v4.5.6...v4.5.7')) {
      return new Response(JSON.stringify({
        commits: [
          {
            sha: shaMerged,
            commit: { message: 'fix(memory): merge PR #243\n\nCo-authored-by: Helper <123+helper@users.noreply.github.com>', author: { name: 'LeisureLake' } },
            author: { login: 'LeisureLake' },
          },
          {
            sha: shaDirect,
            commit: { message: 'feat(bili): merge PR #245 digest forward', author: { name: 'LeisureLake' } },
            author: { login: 'LeisureLake' },
          },
          {
            sha: shaRelease,
            commit: { message: 'chore(release): v4.5.7', author: { name: 'LeisureLake' } },
            author: { login: 'LeisureLake' },
          },
        ],
      }), { status: 200 });
    }
    if (u.endsWith('/pulls/245')) {
      return new Response(JSON.stringify({
        number: 245,
        state: 'closed',
        merged_at: null,
        title: 'feat(bili): 省流打包合并转发',
        user: { login: 'userchang' },
        html_url: 'https://github.com/LeisureLake/agy-hakimipara/pull/245',
      }), { status: 200 });
    }
    if (u.endsWith('/pulls/236')) {
      return new Response('Not Found', { status: 404 });
    }
    if (u.endsWith(`/commits/${shaMerged}/pulls`)) {
      return new Response(JSON.stringify([{ number: 243, merged_at: '2026-12-24T14:19:14Z' }]), { status: 200 });
    }
    if (u.endsWith(`/commits/${shaDirect}/pulls`)) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    throw new Error(`unexpected fetch URL: ${u}`);
  };

  const generated = await fetchGeneratedNotes({
    repository: 'LeisureLake/agy-hakimipara',
    tag: 'v4.5.7',
    previousTag: 'v4.5.6',
    token: 'mock-tok',
    fetchImpl: mockFetch,
  });

  const extra = await fetchSupplementalContributions({
    repository: 'LeisureLake/agy-hakimipara',
    tag: 'v4.5.7',
    previousTag: 'v4.5.6',
    generatedNotes: generated,
    changelogSection: '见 PR #245 与 PR #236（纯 Issue 应忽略）',
    token: 'mock-tok',
    fetchImpl: mockFetch,
  });

  assert.equal(extra.integratedPrs.length, 1);
  assert.equal(extra.integratedPrs[0].number, 245);
  assert.equal(extra.integratedPrs[0].authorLogin, 'userchang');

  assert.equal(extra.directCommits.length, 1);
  assert.equal(extra.directCommits[0].sha, shaDirect);

  assert.deepEqual(extra.contributors.sort(), ['JohnWongHZW', 'LeisureLake', 'helper', 'userchang'].sort());

  const warnings = [];
  let compareCalled = false;
  const noPrev = await fetchSupplementalContributions({
    repository: 'LeisureLake/agy-hakimipara',
    tag: 'v1.0.0',
    previousTag: '',
    generatedNotes: '',
    changelogSection: '',
    token: 'mock-tok',
    warn: (msg) => warnings.push(msg),
    fetchImpl: async (url) => {
      if (String(url).includes('/compare/')) compareCalled = true;
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  assert.equal(compareCalled, false);
  assert.equal(noPrev.directCommits.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /previousTag is empty/);

  await assert.rejects(
    () => fetchSupplementalContributions({
      repository: 'LeisureLake/agy-hakimipara',
      tag: 'v4.5.7',
      previousTag: 'v4.5.6',
      token: 'mock-tok',
      fetchImpl: async (url) => {
        if (String(url).includes('/compare/')) {
          return new Response(JSON.stringify({ total_commits: 5, commits: [] }), { status: 200 });
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    }),
    /truncated: fetched 0 of 5 commits/,
  );
});

test('release.yml and workflows/release.yml are valid YAML with minimal permissions and safe env passing', () => {
  const releaseCfg = yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'release.yml'), 'utf8'));
  assert.ok(Array.isArray(releaseCfg?.changelog?.categories));
  assert.ok(releaseCfg.changelog.categories.length >= 3);

  const wfRaw = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  const wf = yaml.load(wfRaw);
  assert.deepEqual(wf.permissions, { contents: 'write', 'pull-requests': 'read', checks: 'read' });
  assert.deepEqual(wf.on.push.tags, ['v*']);
  assert.ok(Array.isArray(wf.on.schedule));
  assert.ok(wf.on.workflow_dispatch);
  assert.match(wf.concurrency.group, /github\.ref_name/);
  assert.match(wfRaw, /--paginate/);
  assert.match(wfRaw, /--slurp/);
  assert.match(wfRaw, /--verify-tag/);
  assert.match(wfRaw, /git ls-remote --tags origin/);
  assert.match(wfRaw, /git show "\$\{TARGET_TAG\}:CHANGELOG\.md"/);
  assert.doesNotMatch(wfRaw, /回退至 git tag/);

  for (const job of Object.values(wf.jobs || {})) {
    for (const step of job.steps || []) {
      if (typeof step.run === 'string') {
        assert.doesNotMatch(step.run, /\$\{\{\s*inputs\./, `unsafe inputs interpolation in step: ${step.name}`);
        assert.doesNotMatch(step.run, /\$\{\{\s*github\.event\./, `unsafe event interpolation in step: ${step.name}`);
      }
    }
  }
});
