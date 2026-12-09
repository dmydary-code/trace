import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {randomUUID, randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {imagePreviews} from './lib/image-previews.mjs';
import {openRepository} from './lib/git.mjs';
import {commitTimeline, isCommitId} from './lib/timeline.mjs';
import {buildGraph} from './lib/graph.mjs';
import {detectRoutes} from './lib/detect.mjs';
import {reviewPrompt} from './dist/core.mjs';
import {conversationTurn, commentId, saveReview, readReview, readDiscussion, readSnapshot, reviewDirectory, approveSavedReview} from './lib/reviews.mjs';

const root = dirname(fileURLToPath(import.meta.url));
function json(res, status, data) {
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
  res.end(JSON.stringify(data));
}
async function body(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 200000) throw new Error('Review exceeds 200 KB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function createTraceServer(options = {}) {
  if (options.agent && options.agent !== 'codex') throw new Error('Supported child agent: codex');
  let repository = await openRepository(options.repo || process.cwd(), options);
  let rangeOptions = options;
  if (options.reviewId) {
    const saved = await readSnapshot(repository.gitDir, options.reviewId);
    rangeOptions = saved.repositoryOptions || {base: saved.base, frozenRef: saved.baseRevision, staged: saved.comparison === 'staged'};
    repository = await openRepository(repository.repo, rangeOptions);
  }
  const token = randomBytes(24).toString('hex'), events = new EventEmitter(), jobs = new Map();
  const sessionId = randomUUID();
  const viewerHeartbeatMs=Math.min(5000,(options.viewerIdleTimeout||120)*1000/3);
  let running = false, agentRunning = false, submitted = !!options.reviewId, submittedId = options.reviewId || null, origin;
  const images = imagePreviews(repository.repo, repository.gitDir);
  const timeline = commitTimeline(repository, rangeOptions);
  const rounds = new Map();
  if (submittedId) {
    let review = await readReview(repository.gitDir, submittedId);
    const ids = [];
    while (review && !ids.includes(review.id)) {
      ids.unshift(review.id);
      if (!review.previousId) break;
      review = await readReview(repository.gitDir, review.previousId);
    }
    rounds.set(review.scope || 'changes', ids);
  }
  async function scopeSnapshot(scope, {compose = false, round = null} = {}) {
    const ids = rounds.get(scope) || [];
    const id = round || (!compose && ids.at(-1));
    if (id && !ids.includes(id)) throw Error('Unknown conversation round');
    let data;
    if (id) {
      data = {...await readSnapshot(repository.gitDir, id), submittedReview: await readReview(repository.gitDir, id)};
    } else if (scope === 'changes') {
      data = await currentSnapshot();
    } else {
      const range = await timeline.list();
      if (scope === 'overall') data = await currentSnapshot({from: range.ref, label: range.label});
      else {
        const commit = range.commits.find(entry => entry.sha === scope);
        if (!commit) throw Error('Commit is outside this timeline');
        data = {...await currentSnapshot({from: commit.parent, to: commit.sha, label: commit.parent.slice(0, 8)}), commit};
      }
    }
    if (id) images.restore(data.files);
    if (id && data.commit) {
      const [approved, viewed] = await Promise.all([timeline.isApproved(data.commit.sha), timeline.isViewed(data.commit.sha)]);
      data.commit = {...data.commit, approved, viewed};
    }
    if (compose && !id && ids.length) data.previousRound = await readReview(repository.gitDir, ids.at(-1));
    return {...data, scope, rounds: ids, token, sessionId, viewerHeartbeatMs,
      handoff: options.wait && (options.listen || !submitted) ? 'waiting-agent' : 'inbox', agent: options.agent || null};
  }
  async function snapshot() {
    if (submittedId) {
      const data = await readSnapshot(repository.gitDir, submittedId);
      images.restore(data.files);
      return {...data, token, sessionId, viewerHeartbeatMs, handoff: 'saved-review', agent: options.agent || null, submittedReview: await readReview(repository.gitDir, submittedId)};
    }
    return currentSnapshot();
  }
  const graphCache=new Map();
  async function currentSnapshot(range) {
    const data = await repository.snapshot({...range, images});
    const routes = await detectRoutes(repository.repo, data.files);
    return {...data, graph: null, files: data.files.map((f, i) => ({...f, route: routes[i]})), token, sessionId, viewerHeartbeatMs, handoff: options.wait ? 'waiting-agent' : 'inbox', agent: options.agent || null};
  }
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== new URL(origin).host) return json(res, 403, {error: 'Invalid Host'});
      const url = new URL(req.url, origin);
      const navigation = req.method === 'GET' && ['/', '/index.html'].includes(url.pathname) && req.headers['sec-fetch-mode'] === 'navigate';
      if (req.headers['sec-fetch-site'] === 'cross-site' && !navigation) return json(res, 403, {error: 'Cross-site requests are not allowed'});
      const image = url.pathname.match(/^\/api\/images\/([a-f0-9]{64}\.(png|jpeg|svg))$/);
      if (req.method === 'GET' && image) {
        const bytes = await images.read(image[1]);
        if (!bytes) return json(res, 404, {error:'Unknown image preview'});
        res.writeHead(200, {
          'Content-Type': image[2] === 'svg' ? 'image/svg+xml' : 'image/' + image[2],
          'Cache-Control': 'private, max-age=3600, immutable',
          'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin'
        });
        return res.end(bytes);
      }
      const scope = url.searchParams.get('scope');
      if (scope !== null && scope !== 'changes' && scope !== 'overall' && !isCommitId(scope)) return json(res, 400, {error: 'Invalid comparison'});
      if (req.method === 'GET' && url.pathname === '/api/timeline') return json(res, 200, await timeline.list());
      if (req.method === 'GET' && url.pathname === '/api/discussions') {
        const ids = rounds.get(scope) || [];
        return json(res, 200, await Promise.all(ids.map(id => readDiscussion(repository.gitDir, id))));
      }
      const mark = url.pathname.match(/^\/api\/commits\/([0-9a-f]+)\/(approve|viewed)$/);
      if (mark && req.method === 'POST') {
        if (req.headers['x-trace-token'] !== token || req.headers.origin !== origin) return json(res, 403, {error: 'Open the review on the local server'});
        if (mark[2] === 'viewed') {
          const {viewed} = await body(req);
          await timeline.setViewed(mark[1], viewed);
          return json(res, 200, {sha: mark[1], viewed});
        }
        await timeline.approve(mark[1]);
        return json(res, 200, {sha: mark[1], approved: true});
      }
      const view = {compose: url.searchParams.has('compose'), round: url.searchParams.get('round')};
      if (req.method === 'GET' && url.pathname === '/api/session' && scope) return json(res, 200, await scopeSnapshot(scope, view));
      if (req.method === 'GET' && url.pathname === '/api/session') return json(res, 200, await snapshot());
      if (req.method === 'GET' && url.pathname === '/api/file-context') {
        const data = scope ? await scopeSnapshot(scope, view) : await snapshot();
        if (url.searchParams.get('revision') !== data.revision) return json(res, 409, {error:'Diff changed. Refresh before expanding the file.'});
        const file = data.files.find(entry => entry.id === url.searchParams.get('file'));
        if (!file || !['M', 'R', 'C'].includes(file.status)) return json(res, 404, {error:'File context is unavailable.'});
        const text = await repository.baseText(data.baseRevision, file.oldPath || file.path);
        if (text === null) return json(res, 404, {error:'Text context is unavailable for this file.'});
        return json(res, 200, {text});
      }
      if(req.method==='GET' && url.pathname==='/api/graph'){
        const latest = submittedId && url.searchParams.get('view') === 'current';
        let data;
        if (scope) data = await scopeSnapshot(scope, view);
        else data = latest ? await currentSnapshot() : await snapshot();
        if (url.searchParams.get('revision') !== data.revision) return json(res, 409, {error:'Diff changed. Refresh before loading Graph.'});
        if (data.graph) return json(res, 200, {revision:data.revision, graph:data.graph});
        if (!data.commit && data.submittedReview && (await currentSnapshot({from:data.baseRevision, label:data.base})).revision !== data.revision) {
          return json(res, 409, {error:'This saved review differs from the working tree. Review latest changes to build its Graph.'});
        }
        let entry=graphCache.get(data.revision);
        if(!entry || (!entry.pending && Date.now()-entry.created>2000)){
          const promise=(options.graphBuilder||buildGraph)(repository.repo,data);entry={created:Date.now(),promise,pending:true};promise.finally(()=>{entry.pending=false;entry.created=Date.now();}).catch(()=>{});graphCache.clear();graphCache.set(data.revision,entry);promise.catch(()=>graphCache.delete(data.revision));
        }
        return json(res,200,{revision:data.revision,graph:await entry.promise});
      }
      if(req.method==='POST' && url.pathname==='/api/client-ready'){
        if(req.headers['x-trace-token']!==token || req.headers.origin!==origin)return json(res,403,{error:'Open the review on the local server'});
        events.emit('client-ready');return json(res,200,{ok:true});
      }
      const currentMatch = url.pathname.match(/^\/api\/reviews\/([^/]+)\/current$/);
      if (req.method === 'GET' && currentMatch) {
        if (currentMatch[1] !== submittedId) return json(res, 404, {error: 'Review not open in this viewer'});
        return json(res, 200, {...await currentSnapshot(), verifying: true});
      }
      const continueMatch = url.pathname.match(/^\/api\/reviews\/([^/]+)\/continue$/);
      if(req.method==='POST' && continueMatch){
        if(req.headers['x-trace-token']!==token || req.headers.origin!==origin)return json(res,403,{error:'Open the review on the local server'});
        if(running || agentRunning || continueMatch[1]!==submittedId)return json(res,409,{error:'Review cannot be continued yet'});
        running=true;
        try {
          const next=await currentSnapshot();
          submitted=false;submittedId=null;
          return json(res,200,next);
        } finally {running=false;}
      }
      const approveMatch = url.pathname.match(/^\/api\/reviews\/([^/]+)\/approve$/);
      if (req.method === 'POST' && approveMatch) {
        if (req.headers['x-trace-token'] !== token || req.headers.origin !== origin) return json(res, 403, {error: 'Open the review on the local server'});
        if (approveMatch[1] !== submittedId) return json(res, 404, {error: 'Review not open in this viewer'});
        if (running || agentRunning) return json(res, 409, {error: 'The agent is still running. Review its changes before approving.'});
        running = true;
        try {
          const input = await body(req), current = await currentSnapshot();
          if (input.revision !== current.revision) return json(res, 409, {error: 'Code has changed. Review latest changes before approving.'});
          const {token: ignoredToken, sessionId: ignoredSession, handoff: ignoredHandoff, agent: ignoredAgent, ...saved} = current;
          await images.persist(saved.files);
          const review = await approveSavedReview(repository.gitDir, submittedId, saved);
          return json(res, 200, {review});
        } finally { running = false; }
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/reviews/')) return json(res, 200, await readReview(repository.gitDir, url.pathname.split('/').at(-1)));
      if (req.method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
        const job = jobs.get(url.pathname.split('/').at(-1));
        return json(res, job ? 200 : 404, job || {error: 'Job not found'});
      }
      if (req.method === 'POST' && url.pathname === '/api/reviews') {
        if (req.headers['x-trace-token'] !== token || req.headers.origin !== origin) return json(res, 403, {error: 'Open the review on the local server'});
        const input = await body(req);
        const closeViewer = input.closeViewer === true;
        if (running || (submitted && !scope) || (agentRunning && !closeViewer)) return json(res, 409, {error: 'This review has already been submitted. Start a new review.'});
        // Lock before asynchronous validation to prevent concurrent duplicate submissions.
        running = true;
        try {
          const ids = rounds.get(scope) || [];
          if (scope && (input.previousId || null) !== (ids.at(-1) || null)) {
            running = false;
            return json(res, 409, {error: 'Another message was sent. Reload this conversation.'});
          }
          const outcome = input.outcome || 'changes_requested';
          const parent = input.replyTo;
          const snapshotId = input.snapshotId;
          if (parent && (!scope || !ids.includes(parent.reviewId))) throw Error('Unknown reply thread');
          if (snapshotId !== undefined && (parent || closeViewer || outcome !== 'changes_requested' || !ids.includes(snapshotId))) {
            throw Error('Invalid saved diff for this review');
          }
          const current = scope ? await scopeSnapshot(scope, {compose: true, round: parent?.reviewId ?? snapshotId}) : await snapshot();
          if (input.revision !== current.revision) { running = false; return json(res, 409, {error: 'Code has changed. Refresh the diff and review your comments.'}); }
          if (closeViewer && outcome !== 'approved') throw new Error('Closing the viewer requires approval');
          if ((scope && outcome === 'approved' && !closeViewer) || !['changes_requested', 'approved', 'cancelled'].includes(outcome)) throw new Error('Invalid review outcome');
          if (!Array.isArray(input.comments) || input.comments.length > 100) throw new Error('Invalid comments');
          const instruction = input.instruction || '';
          if (typeof instruction !== 'string' || instruction.length > 10000) throw new Error('Invalid instructions');
          if (outcome === 'changes_requested' && !input.comments.length && !instruction.trim()) throw new Error('Add a line comment or review instructions');
          if (outcome !== 'changes_requested' && (input.comments.length || instruction.trim())) throw new Error('Submit your feedback with Request changes');
          const comments = input.comments.map(c => {
            const f = current.files.find(f => f.path === c.path), l = f?.lines[c.index];
            if (!Number.isInteger(c.index) || !l || l.kind === 'hunk' || c.line !== (l.new ?? l.old) || c.side !== (l.kind === 'del' ? 'old' : 'new') || typeof c.body !== 'string' || !c.body.trim() || c.body.length > 10000) throw new Error('Invalid comment anchor');
            return {id: commentId(c.id), path: f.path, index: c.index, line: l.new ?? l.old, side: l.kind === 'del' ? 'old' : 'new', code: l.text, body: c.body.trim()};
          });
          if (new Set(comments.map(c => c.id)).size !== comments.length) throw new Error('Duplicate comment ID');
          const id = randomUUID(), dir = reviewDirectory(repository.gitDir, id);
          const review = {schemaVersion: 2, id, sessionId, author: current.author, outcome, createdAt: new Date().toISOString(), repo: repository.repo, revision: current.revision, base: current.base, comparison: current.comparison, comments, instruction};
          if (scope) {
            review.scope = scope;
            review.previousId = ids.at(-1) || null;
            if (current.commit) review.commit = current.commit;
            if (parent) {
              const prior = current.submittedReview;
              const anchor = prior.comments.find(c => c.id === parent.commentId);
              const general = parent.commentId === 'review' && prior.instruction;
              if (!general && !anchor) throw Error('Unknown parent message');
              if (anchor && (comments.length !== 1 || comments[0].path !== anchor.path || comments[0].index !== anchor.index)) throw Error('Reply must use the original line');
              if (general && (comments.length || !instruction.trim())) throw Error('Reply must use the original conversation');
              review.replyTo = {reviewId: prior.id, commentId: parent.commentId};
              review.thread = [...(prior.thread || []), ...conversationTurn(prior, parent.commentId)]
                .sort((a,b) => a.createdAt.localeCompare(b.createdAt));
            }
          }
          const prompt = outcome === 'changes_requested' ? reviewPrompt(review) + (instruction ? '\n\nAdditional instructions:\n' + instruction : '') : outcome === 'approved' ? 'The user finished this review without requesting changes. This does not authorize committing, merging, or publishing.' : 'The user cancelled this review. Do not infer approval.';
          const result = {...review, prompt, reviewPath: join(dir, 'review.json')};
          const {token: ignoredToken, sessionId: ignoredSession, handoff: ignoredHandoff, agent: ignoredAgent, submittedReview: ignoredReview, previousRound: ignoredPrevious, rounds: ignoredRounds, ...savedSnapshot} = current;
          savedSnapshot.repositoryOptions = {base: rangeOptions.base || 'HEAD', frozenRef: repository.baseRevision, staged: !!rangeOptions.staged, mergeBase: !!rangeOptions.mergeBase};
          await images.persist(savedSnapshot.files);
          await saveReview(repository.gitDir, result, savedSnapshot);
          submitted = true; submittedId = id;
          if (scope) rounds.set(scope, [...ids, id]);
          if (options.agent && outcome === 'changes_requested') {
            const job = {id, status: 'running', output: ''}; jobs.set(id, job);
            const child = spawn('codex', ['exec', '--sandbox', 'workspace-write', '-C', repository.repo, '--color', 'never', '-o', join(dir, 'result.txt'), '-'], {stdio: ['pipe', 'ignore', 'pipe']});
            child.stdin.on('error', () => {}); child.stdin.end(prompt);
            child.stderr.on('data', c => { job.output = (job.output + c).slice(-16000); });
            agentRunning = true;
            running = false;
            child.on('error', err => { job.status = 'failed'; job.output = err.message; agentRunning = false; });
            child.on('close', async code => { if (job.status === 'failed') return; job.status = code === 0 ? 'succeeded' : 'failed'; try { job.output = await readFile(join(dir, 'result.txt'), 'utf8'); } catch {} agentRunning = false; });
            return json(res, 202, {id, status: 'running', review: result});
          }
          running = closeViewer;
          events.emit('review', result);
          if (closeViewer) {
            // Finish the approval response before releasing this viewer's socket.
            if (res.destroyed) void close();
            else {
              res.setHeader('Connection', 'close');
              res.once('close', close);
            }
          }
          return json(res, 201, {id, status: 'submitted', outcome, reviewPath: result.reviewPath, review: result});
        } catch (err) { running = false; throw err; }
      }
      if (req.method !== 'GET') return json(res, 405, {error: 'Method not supported'});
      const allowed = {'/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/syntax.mjs': 'syntax.mjs', '/usages.mjs': 'usages.mjs', '/graph-layout.mjs': 'graph-layout.mjs', '/style.css': 'style.css', '/core.mjs': 'core.mjs', '/logo.svg': 'logo.svg', '/fonts/FragmentMono-Regular.woff2': 'fonts/FragmentMono-Regular.woff2'};
      const file = allowed[url.pathname]; if (!file) return json(res, 404, {error: 'Not found'});
      let content = await readFile(join(root, 'dist', file));
      if (file === 'index.html') content = content.toString().replace('<html lang="en">', '<html lang="en" data-trace-local="true">');
      res.writeHead(200, {'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.woff2') ? 'font/woff2' : 'text/javascript', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
      res.end(content);
    } catch (err) { json(res, 400, {error: err.message}); }
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(options.port ?? 0, '127.0.0.1', ok); });
  origin = `http://127.0.0.1:${server.address().port}`;
  let closing;
  function close() {
    closing ??= new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }).finally(() => images.close());
    return closing;
  }
  return {url: origin, repository, events, server, sessionId, close};
}

// Backwards-compatible entry point; the installed command lives in bin/trace.mjs.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), value = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
  const app = await createTraceServer({repo: value('--repo', process.cwd()), base: value('--base', 'HEAD'), port: Number(value('--port', 4173)), agent: value('--agent', null)});
  console.log(`Trace: ${app.url}\nRepository: ${app.repository.repo}`);
  process.once('SIGINT', () => app.close()); process.once('SIGTERM', () => app.close());
}
