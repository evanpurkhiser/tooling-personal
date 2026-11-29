import type {PullRequest} from '@octokit/graphql-schema';
import chalk from 'chalk';
import type {ListrTask} from 'listr2';
import {Listr} from 'listr2';
import open from 'open';
import type {DefaultLogFields, LogResult} from 'simple-git';
import simpleGit from 'simple-git';

import {AssigneeType, selectAssignee} from '../assignees';
import {cherryPickOnto} from '../cherry-pick';
import {editPullRequest} from '../editor';
import {fzfSelect} from '../fzf';
import {
  createPull,
  enableAutoMerge,
  getPulls,
  getRepoInfo,
  requestReview,
} from '../pulls';
import type {RepoKey} from '../types';
import {branchFromMessage, getPublicationTarget} from '../utils';

function getCommits(to: string) {
  return simpleGit().log({from: 'HEAD', to});
}

interface Args {
  /**
   * Create PR as a draft
   */
  draft?: boolean;
  /**
   * Enable auto merge (squash) for the created PR?
   */
  autoMerge?: boolean;
}

const rendererOptions = {showTimer: true};

async function collectPublicationInfo(repo: RepoKey, origin: string) {
  const collectInfoTask = new Listr<{
    repoId: string;
    defaultBranch: string;
    commits: LogResult;
    prs: PullRequest[];
  }>([], {
    concurrent: true,
    rendererOptions,
  });

  collectInfoTask.add({
    title: 'Fetching repository info',
    task: async (ctx, task) => {
      const details = await getRepoInfo(repo);

      if (details === null) {
        throw new Error('Failed to get repository ID');
      }

      task.title = 'Found repository';
      ctx.repoId = details.repoId;
      ctx.defaultBranch = details.defaultBranch;
    },
  });

  collectInfoTask.add({
    title: 'Getting unpublished commits',
    task: async (ctx, task) => {
      const commits = await getCommits(origin);

      if (commits.total === 0) {
        throw new Error('No commits to push');
      }

      task.title = `Found ${commits.total} publishable commits`;
      ctx.commits = commits;
    },
  });

  collectInfoTask.add({
    title: 'Fetching existing Pull Requests',
    task: async (ctx, task) => {
      ctx.prs = await getPulls(repo);
      task.title = `Found ${ctx.prs.length} existing PRs`;
    },
  });

  return collectInfoTask.run();
}

async function selectCommit(commits: LogResult, prs: PullRequest[], username: string) {
  const pickCommit = () =>
    fzfSelect<DefaultLogFields>({
      prompt: 'Select commit for PR:',
      multi: false,
      genValues: addOption =>
        commits.all.forEach(commit => {
          const branchName = branchFromMessage(username, commit.message);
          const pr = prs.find(pr => pr.headRefName === branchName);

          const existingPrLabel =
            pr !== undefined ? chalk.yellowBright`(updates #${pr.number})` : '';

          const shortHash = commit.hash.slice(0, 8);
          const label = chalk`{red ${shortHash}} {blue [${commit.author_name}]} {white ${commit.message}} ${existingPrLabel}`;

          addOption({label, id: commit.hash, ...commit});
        }),
    });

  const [selectedCommit] =
    commits.total === 1
      ? [{id: commits.all[0].hash, ...commits.all[0]}]
      : await pickCommit();

  if (!selectedCommit) {
    console.log(chalk.red`No commit selected, aborting`);
    process.exit(1);
  }

  return selectedCommit;
}

async function editPublication(selectedCommit: DefaultLogFields, pushTask: Listr) {
  // Cork stdout to avoid listr output polluting vim. We'll uncork after we
  // close vim
  process.stdout.cork();

  const {editor, editorResult} = await editPullRequest(selectedCommit);

  const pushPromise = pushTask.run();
  pushPromise.catch(() => editor.kill());

  const {title, body} = await editorResult;

  // XXX: We cork stdout here to avoid listr from corrupting vims output
  process.stdout.uncork();

  try {
    await pushPromise;
  } catch {
    process.exit(1);
  }

  if (title.length === 0) {
    console.log(chalk.red`Missing PR title, aborting`);
    process.exit(1);
  }

  return {title, body};
}

async function requestSelectedReviewers(
  pr: PullRequest,
  reviewers: Awaited<ReturnType<typeof selectAssignee>>,
) {
  const reviewRequestTask = new Listr([], {rendererOptions});

  reviewRequestTask.add({
    enabled: () => reviewers.length > 0,
    title: 'Requesting Reviewers',
    task: () =>
      requestReview({
        pullRequestId: pr.id,
        userIds: reviewers.filter(a => a.type === AssigneeType.User).map(a => a.id),
        teamIds: reviewers.filter(a => a.type === AssigneeType.Team).map(a => a.id),
      }),
  });

  await reviewRequestTask.run();
}

async function openReviewedPullRequest(
  repo: RepoKey,
  pull: Parameters<typeof createPull>[0],
  autoMerge?: boolean,
) {
  interface CreatePrTask {
    pr: PullRequest;
  }

  const createPrTask: ListrTask<CreatePrTask>['task'] = async ctx => {
    const pr = await createPull(pull);
    ctx.pr = pr.createPullRequest.pullRequest;
  };

  const setAutoMergeTask: ListrTask<CreatePrTask>['task'] = async (ctx, task) => {
    const pullRequestId = ctx.pr.id;

    try {
      await enableAutoMerge({pullRequestId, mergeMethod: 'SQUASH'});
    } catch {
      task.skip('Auto Merge not available');
    }
  };

  const prTasks = new Listr<CreatePrTask>([], {rendererOptions});

  prTasks.add({
    title: 'Creating Pull Request',
    task: createPrTask,
  });

  prTasks.add({
    enabled: Boolean(autoMerge),
    title: 'Enabling auto merge',
    task: setAutoMergeTask,
  });

  const asyncPrTasks = prTasks.run();

  // Do not let asyncPrTasks interfere with assignee selection
  process.stdout.cork();
  const reviewers = await selectAssignee(repo);
  const {pr} = await asyncPrTasks;
  process.stdout.uncork();

  await requestSelectedReviewers(pr, reviewers);

  open(pr.url);
}

export async function pr(argv: Args) {
  const {username, repo, origin} = await getPublicationTarget();

  const {repoId, defaultBranch, commits, prs} = await collectPublicationInfo(
    repo,
    origin,
  );

  // 01. Select which commit to turn into a PR
  const selectedCommit = await selectCommit(commits, prs, username);
  const branchName = branchFromMessage(username, selectedCommit.message);
  const willOpenPr = prs.some(pr => pr.headRefName === branchName);

  // 02. Build a branch-tip commit by cherry-picking the selected commit onto
  //     origin/<default> via plumbing, then push that commit. Local main is
  //     never touched.
  const doPush = async () => {
    const newSha = await cherryPickOnto(selectedCommit.hash, origin);
    const refSpec = `${newSha}:refs/heads/${branchName}`;
    await simpleGit().push(['--force', 'origin', refSpec]);
  };

  const pushTask = new Listr([], {rendererOptions});

  pushTask.add({title: 'Building and pushing commit', task: doPush});

  // 03. Nothing left to do if we just updated an existing
  //     pull request.
  if (willOpenPr) {
    await pushTask.run();
    return;
  }

  // 04. Open an editor to write the pull request
  const {title, body} = await editPublication(selectedCommit, pushTask);
  const pull = {
    baseRefName: defaultBranch,
    headRefName: branchName,
    repositoryId: repoId,
    draft: argv.draft,
    title,
    body,
  };

  // 05-a. Create a Pull Request
  // 05-b. Enable auto merge
  // 06. Request reviews
  // 07. Open in browser
  await openReviewedPullRequest(repo, pull, argv.autoMerge);
}
