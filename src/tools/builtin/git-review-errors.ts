/** Keep CLI errors in Chinese and select a UI translation for each HTTP request. */
export const gitMessages = {
  workspace_missing: {
    zh: '当前项目目录不存在，请重新打开项目。',
    en: 'The project directory no longer exists. Reopen the project.',
  },
  git_missing: {
    zh: '找不到 Git。请确认 git --version 可用，检查 PATH 或 ICE_GIT_EXECUTABLE，然后重启 iceCoder。',
    en: 'Git was not found. Check git --version and PATH or ICE_GIT_EXECUTABLE, then restart iceCoder.',
  },
  not_repository: {
    zh: '当前目录不是 Git 仓库，请打开包含 .git 的项目根目录。',
    en: 'This folder is not a Git repository. Open the project folder containing .git.',
  },
  not_root: {
    zh: '请打开 Git 仓库的根目录，再审查变更。',
    en: 'Open the root of the Git repository to review changes.',
  },
  unsupported_remote: {
    zh: 'PR / CI 目前仅支持 github.com 仓库。当前项目仍可使用代码审查和工作树。',
    en: 'PR / CI currently supports github.com repositories only. Code review and worktrees are still available.',
  },
  workspace_changed: {
    zh: '工作区已变化，请刷新后重新审查。',
    en: 'The workspace has changed. Refresh and review the changes again.',
  },
  workspace_busy: {
    zh: '工作区正被修改，请稍后重试或使用独立工作树。',
    en: 'Another operation is modifying this workspace. Wait for it to finish or use a separate worktree.',
  },
  git_failed: {
    zh: '无法执行 Git，请检查仓库和 Git 安装。',
    en: 'Could not run Git. Check the repository and Git installation.',
  },
  diff_size: {
    zh: '差异超过 3 MB，请使用本地编辑器查看。',
    en: 'The diff exceeds 3 MB. Open it in a local editor.',
  },
  ff_only: {
    zh: '分支历史已分叉，无法快进。请先在本地处理分叉。',
    en: 'The branches have diverged. Resolve the divergence locally before fast-forwarding.',
  },
  push_rejected: {
    zh: '远端已更新，推送被拒绝。请先获取并检查远端提交。',
    en: 'Push rejected. Fetch and review the latest remote commits first.',
  },
  identity_missing: {
    zh: '请先配置 Git 用户名和邮箱，再提交改动。',
    en: 'Set your Git user name and email before committing.',
  },
  branch_exists: {
    zh: '本地已存在同名分支，请选择该分支或换一个名称。',
    en: 'A local branch with that name already exists. Switch to it or choose another name.',
  },
  invalid_commit: {
    zh: '无效的提交，请刷新历史。',
    en: 'Invalid commit. Refresh the history.',
  },
  confirm_required: {
    zh: '请先确认 Git 操作。',
    en: 'Confirm this Git operation first.',
  },
  unresolved: {
    zh: '请先解决所有合并冲突。',
    en: 'Resolve all merge conflicts first.',
  },
  dirty: {
    zh: '有未提交的跟踪文件，请先提交或贮藏。',
    en: 'Commit or stash changes to tracked files first.',
  },
  no_remote: {
    zh: '请先配置远端或上游分支。',
    en: 'Configure a remote or an upstream branch first.',
  },
  invalid_branch: {
    zh: '请输入有效的新分支名称。',
    en: 'Enter a valid name for the new branch.',
  },
  origin_missing: {
    zh: '无法读取 origin 远端。请先配置 GitHub 仓库并推送当前分支。仍可在“工作树”里比较本地提交。',
    en: 'Cannot read the origin remote. Configure the GitHub repository and push the current branch. Local comparisons are still available in Worktrees.',
  },
  file_conflict: {
    zh: '此文件有合并冲突，请先在编辑器中解决。',
    en: 'Resolve this file’s merge conflicts in an editor first.',
  },
  file_size: {
    zh: '仅支持预览 3 MB 以内的普通新增文件。',
    en: 'Only new regular files up to 3 MB can be previewed.',
  },
  cannot_copy: {
    zh: '含冲突、子模块或无法解码的改动，不能自动复制。',
    en: 'Changes with conflicts, submodules or invalid text cannot be copied automatically.',
  },
  initial_commit: {
    zh: '请先完成首次提交。',
    en: 'Create an initial commit first.',
  },
  partial_copy: {
    zh: '已创建 {directory}，改动未完全复制，原目录未变。请刷新工作树列表并检查。',
    en: 'Created {directory}, but some changes were not copied. The original folder is unchanged. Refresh and inspect the worktrees.',
  },
  stage_required: {
    zh: '请先暂存改动并输入提交说明。',
    en: 'Stage changes and enter a commit message first.',
  },
  head_changed: {
    zh: '提交期间 HEAD 已变化，请刷新并核对历史，避免重复提交。',
    en: 'HEAD changed during the commit. Refresh and check history to avoid a duplicate commit.',
  },
  cannot_discard: {
    zh: '仅支持撤销已跟踪文件中的文本修改。',
    en: 'Only text edits in tracked files can be discarded.',
  },
  invalid_request: {
    zh: '无效的审查请求。',
    en: 'Invalid review request.',
  },
  session_busy: {
    zh: '正在执行任务，请在完成后操作。',
    en: 'A task is running. Wait for it to finish before continuing.',
  },
  confirm_draft: {
    zh: '请先确认创建草稿 PR。',
    en: 'Confirm creation of the draft PR first.',
  },
  refresh_files: {
    zh: '请刷新变更列表。',
    en: 'Refresh the changed files list.',
  },
  github_response: {
    zh: 'GitHub 响应不完整，请重新检查。',
    en: 'GitHub returned an incomplete response. Check again.',
  },
  github_path: {
    zh: '无效的 GitHub 路径。',
    en: 'Invalid GitHub path.',
  },
  gh_missing: {
    zh: '请安装并登录 GitHub CLI，或在服务端设置 ICE_GITHUB_TOKEN。',
    en: 'Install GitHub CLI and sign in, or set ICE_GITHUB_TOKEN on the server.',
  },
  gh_failed: {
    zh: 'GitHub CLI 请求失败，请检查授权、分支是否已推送和网络状态。',
    en: 'GitHub CLI failed. Check your credentials, network and whether the branch has been pushed.',
  },
  github_http: {
    zh: 'GitHub HTTP {status}。请检查权限及远端分支。',
    en: 'GitHub HTTP {status}. Check permissions and the remote branch.',
  },
  github_limit: {
    zh: 'GitHub 返回的数据过大。',
    en: 'GitHub response too large.',
  },
  detached: {
    zh: '请先切换到已提交的分支。',
    en: 'Switch to a branch with at least one commit first.',
  },
  remote_changed: {
    zh: '远端仓库或分支已变化。',
    en: 'The remote repository or branch has changed.',
  },
  multiple_prs: {
    zh: '该分支有多个 PR，请到 GitHub 确认目标分支。',
    en: 'This branch has multiple PRs. Verify the base branch on GitHub.',
  },
  feature_branch: {
    zh: '请选择已推送的功能分支。',
    en: 'Choose a feature branch that has been pushed.',
  },
  unknown_remote_commit: {
    zh: '无法确认远端提交。',
    en: 'Could not verify the remote commit.',
  },
  updating_pr: {
    zh: 'PR 正在更新，请刷新后重试。',
    en: 'The PR is being updated. Refresh and try again.',
  },
  branch_changed: {
    zh: '检查期间分支已更新，请刷新。',
    en: 'The branch changed during the check. Refresh and try again.',
  },
  invalid_draft: {
    zh: '请填写合适的 PR 标题和说明。',
    en: 'Enter a valid PR title and description.',
  },
  review_draft: {
    zh: '请确认改动已提交并推送，且没有现有 PR，然后刷新。',
    en: 'Verify that the changes are committed and pushed and that no PR exists, then refresh.',
  },
  duplicate_draft: {
    zh: '近期已提交同一草稿请求，请先在 GitHub 核实，等待两分钟后再刷新。',
    en: 'This draft was submitted recently. Check GitHub and wait two minutes before refreshing.',
  },
  unverified_draft: {
    zh: '未确认创建结果。请先刷新并检查 GitHub，避免重复创建。',
    en: 'Could not confirm creation. Refresh and check GitHub before retrying to avoid a duplicate PR.',
  },
} satisfies Record<string, { zh: string; en: string }>;

export type GitMessageCode = keyof typeof gitMessages;
export type GitLocale = 'zh' | 'en';

function format(code: GitMessageCode, locale: GitLocale, vars: Record<string, string | number>) {
  return gitMessages[code][locale].replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? ''));
}

export class GitWorkspaceError extends Error {
  constructor(readonly code: GitMessageCode, private readonly vars: Record<string, string | number> = {},
    private readonly reason?: unknown) {
    super(format(code, 'zh', vars) + (reason ? ' ' + gitErrorMessage(reason, 'zh') : ''));
  }
  localized(locale: GitLocale): string {
    return format(this.code, locale, this.vars) + (this.reason ? ' ' + gitErrorMessage(this.reason, locale) : '');
  }
}

export function gitErrorMessage(error: unknown, locale: GitLocale): string {
  if (error instanceof GitWorkspaceError) return error.localized(locale);
  return error instanceof Error ? error.message : gitMessages.git_failed[locale];
}
