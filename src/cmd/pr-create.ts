import chalk from 'chalk';
import open from 'open';
import simpleGit from 'simple-git';

import type {Assignee} from '../assignees';
import {AssigneeType, getAssignees} from '../assignees';
import {cherryPickOnto} from '../cherry-pick';
import {
  createPull,
  enableAutoMerge,
  getPulls,
  getRepoInfo,
  requestReview,
} from '../pulls';
import type {RepoKey} from '../types';
import {branchFromMessage, getPublicationTarget} from '../utils';

interface Args {
  sha: string;
  title: string;
  reviewer?: string;
  draft?: boolean;
  autoMerge?: boolean;
  noOpen?: boolean;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return '';
  }
  process.stdin.setEncoding('utf8');
  let data = '';
  for await (const chunk of process.stdin) {
    data += chunk;
  }
  return data.trim();
}

function parseSlugs(input: string | undefined): string[] {
  const rawSlugs = input ?? '';

  return rawSlugs
    .split(',')
    .map(s => s.trim().replace(/^@/, ''))
    .filter(Boolean);
}

async function resolveReviewers(repo: RepoKey, slugs: string[]): Promise<Assignee[]> {
  if (slugs.length === 0) {
    return [];
  }

  const want = new Set(slugs.map(s => s.toLowerCase()));
  const found: Assignee[] = [];

  for await (const assignee of getAssignees(repo)) {
    const key = assignee.slug.toLowerCase();
    if (want.has(key)) {
      found.push(assignee);
      want.delete(key);
      if (want.size === 0) {
        break;
      }
    }
  }

  if (want.size > 0) {
    throw new Error(`Could not resolve reviewer(s): ${[...want].join(', ')}`);
  }

  return found;
}

async function preparePullRequest(
  repo: RepoKey,
  origin: string,
  username: string,
  sha: string,
) {
  const unpublished = simpleGit().log({from: 'HEAD', to: origin});

  const [repoDetails, commits, prs] = await Promise.all([
    getRepoInfo(repo),
    unpublished,
    getPulls(repo),
  ]);

  if (repoDetails === null) {
    throw new Error('Failed to get repository ID');
  }

  const commit = commits.all.find(c => c.hash.startsWith(sha));
  if (!commit) {
    throw new Error(`Commit ${sha} not found in unpublished commits`);
  }

  const branchName = branchFromMessage(username, commit.message);
  const existingPr = prs.find(p => p.headRefName === branchName);

  if (existingPr) {
    throw new Error(
      `PR already exists for branch ${branchName} (#${existingPr.number}). Use 'pr-update' to push changes.`,
    );
  }

  return {repoDetails, commit, branchName};
}

async function applyPullRequestPreferences(
  pullRequestId: string,
  reviewers: Assignee[],
  autoMerge?: boolean,
) {
  if (autoMerge) {
    try {
      await enableAutoMerge({pullRequestId: pullRequestId, mergeMethod: 'SQUASH'});
    } catch {
      console.error(chalk.yellow('Auto merge not available, skipping'));
    }
  }

  if (reviewers.length > 0) {
    await requestReview({
      pullRequestId: pullRequestId,
      userIds: reviewers.filter(r => r.type === AssigneeType.User).map(r => r.id),
      teamIds: reviewers.filter(r => r.type === AssigneeType.Team).map(r => r.id),
    });
  }
}

export async function prCreate(argv: Args) {
  const {username, repo, origin} = await getPublicationTarget();

  const body = await readStdin();

  const {repoDetails, commit, branchName} = await preparePullRequest(
    repo,
    origin,
    username,
    argv.sha,
  );

  const reviewerSlugs = parseSlugs(argv.reviewer);
  const reviewers = await resolveReviewers(repo, reviewerSlugs);

  console.error(chalk.gray(`Cherry-picking ${commit.hash.slice(0, 8)} onto ${origin}`));
  const newSha = await cherryPickOnto(commit.hash, origin);

  console.error(chalk.gray(`Pushing ${branchName}`));
  await simpleGit().push(['--force', 'origin', `${newSha}:refs/heads/${branchName}`]);

  console.error(chalk.gray('Creating Pull Request'));
  const {createPullRequest} = await createPull({
    baseRefName: repoDetails.defaultBranch,
    headRefName: branchName,
    repositoryId: repoDetails.repoId,
    draft: argv.draft,
    title: argv.title,
    body,
  });
  const pr = createPullRequest.pullRequest;

  await applyPullRequestPreferences(pr.id, reviewers, argv.autoMerge);

  console.error(chalk.green(`Created PR: ${pr.url}`));
  console.log(pr.url);

  if (!argv.noOpen) {
    await open(pr.url);
  }
}
