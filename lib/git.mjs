import {gitOutput} from './git-command.mjs';
import {readFile, lstat, readlink} from 'node:fs/promises';
import {resolve, join, basename} from 'node:path';
import {createHash} from 'node:crypto';
import {parseDiff} from '../dist/core.mjs';

const git = (repo, ...args) => gitOutput(['--literal-pathspecs', '-C', repo, ...args]);

async function commitAuthor(repo) {
  // Let Git resolve repository config and GIT_AUTHOR_* overrides. Do not expose email.
  const identity = await git(repo, 'var', 'GIT_AUTHOR_IDENT').catch(() => '');
  const name = identity.match(/^(.*?) <[^>]*> \d+ [+-]\d{4}\s*$/s)?.[1]?.trim()
    || (await git(repo, 'config', '--get', 'user.name').catch(() => '')).trim();
  return name ? {name} : null;
}

export async function openRepository(directory, {base = 'HEAD', staged = false, mergeBase = false, frozenRef} = {}) {
  const repo = (await git(resolve(directory), 'rev-parse', '--show-toplevel')).trimEnd();
  const gitDir = (await git(repo, 'rev-parse', '--absolute-git-dir')).trimEnd();
  let ref;
  try { ref = (await git(repo, 'rev-parse', '--verify', '--end-of-options', frozenRef ? frozenRef : `${base}^{commit}`)).trim(); }
  catch {
    // A newly initialized repository has no HEAD yet.
    const headExists = await git(repo, 'rev-parse', '--verify', 'HEAD').then(() => true, () => false);
    if (frozenRef || base !== 'HEAD' || headExists) throw new Error(`Cannot resolve base revision: ${base}`);
    ref = (await git(repo, 'hash-object', '-t', 'tree', '--stdin')).trim();
  }
  if (mergeBase && !frozenRef) ref = (await git(repo, 'merge-base', ref, 'HEAD')).trim();
  async function baseText(revision, path) {
    const text = await git(repo, 'cat-file', 'blob', revision + ':' + path).catch(() => null);
    return text !== null && !text.includes('\0') ? text : null;
  }
  async function snapshot({from = ref, to = null, label = base, images} = {}) {
    const useIndex = staged && !to;
    const diffArgs = ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv',
      '--no-color', '--find-renames', ...(useIndex ? ['--cached'] : []), from, ...(to ? [to] : [])];
    const entries = (await git(repo, ...diffArgs, '--name-status', '-z', '--')).split('\0');
    const changes = [];
    for (let i = 0; i < entries.length && entries[i];) {
      const status = entries[i++], first = entries[i++];
      const renamed = /^[RC]/.test(status), path = renamed ? entries[i++] : first;
      changes.push({path, status: status[0], ...(renamed ? {oldPath: first} : {})});
    }
    if (!staged && !to) {
      const untracked = (await git(repo, 'ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean);
      changes.push(...untracked.map(path => ({path, status: '?'})));
    }
    const head = to || await git(repo, 'rev-parse', 'HEAD').then(s => s.trim(), () => 'unborn');
    const hash = createHash('sha256').update(JSON.stringify({repo, head, ref: from, staged: useIndex, ...(to && {to})}));
    const files = [];
    for (const change of changes) {
      hash.update(JSON.stringify(change));
      let lines = [], note = '', patch = '', untrackedBytes;
      if (change.status === '?') {
        const path = join(repo, change.path), stat = await lstat(path);
        if (stat.isDirectory()) { note = 'Untracked directory or nested repository'; hash.update(String(stat.mtimeMs)); }
        else {
          const bytes = stat.isSymbolicLink() ? Buffer.from(await readlink(path)) : await readFile(path);
          if (stat.isFile()) untrackedBytes = bytes;
          hash.update(bytes).update(String(stat.mode));
          if (bytes.includes(0)) note = 'Binary file — line comments are unavailable';
          else if (bytes.length > 1024 * 1024) note = 'File exceeds 1 MiB — line preview omitted';
          else {
            const text = bytes.toString('utf8'), content = text.split('\n');
            if (content.at(-1) === '') content.pop();
            lines = content.map((text, i) => ({kind: 'add', text, old: null, new: i + 1}));
            if (!lines.length) note = 'Empty untracked file';
          }
        }
      } else {
        patch = await git(repo, ...diffArgs, '--unified=4', '--', ...(change.oldPath ? [change.oldPath] : []), change.path);
        hash.update(patch);
        lines = parseDiff(patch)[0]?.lines || [];
        if (!lines.length) note = /Binary files|GIT binary patch/.test(patch) ? 'Binary change — line comments are unavailable' : change.oldPath ? `Renamed from ${change.oldPath}` : 'Metadata change — no text lines changed';
      }
      const image = await images?.capture(change, {from, to, staged:useIndex}, untrackedBytes)
        .catch(() => ({message:'Image preview unavailable.'}));
      if (image) hash.update(JSON.stringify(image));
      files.push({...change, ...(image && {image}), id: `file-${files.length}`, lines, note});
    }
    return {repo: basename(repo), repositoryPath:repo, isWorktree:gitDir !== join(repo,'.git'), emptyReason:files.length?null:to?'This commit has no file changes.':(staged?'No staged changes against the selected base. Unstaged and untracked files are excluded; stage them or run Trace without --staged.':'No changes against the selected base in this checkout. Changes may already be committed, or belong to another checkout/worktree. Use --base <revision> for a branch comparison.'), repositoryId: createHash('sha256').update(repo).digest('hex').slice(0, 16), author: await commitAuthor(repo), branch: (await git(repo, 'branch', '--show-current')).trim() || head.slice(0, 7), base: label, baseRevision: from, comparison: to ? 'commit' : mergeBase ? 'merge-base' : staged ? 'staged' : 'working-tree', revision: hash.digest('hex'), files};
  }
  return {repo, gitDir, baseRevision: ref, snapshot, baseText};
}
