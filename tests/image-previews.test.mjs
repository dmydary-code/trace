import test from 'node:test';
import assert from 'node:assert/strict';
import {symlink, truncate} from 'node:fs/promises';
import {join} from 'node:path';
import {fixture, session, post} from './support/harness.mjs';

const svg = width => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="10"/>`;
const imagePath = file => '/api/images/' + file.image.key;

test('image bytes follow the index, commits, deletions and saved review rounds', async t => {
  const f = await fixture('javascript', {changed:false});
  t.after(() => f.dispose());
  const name = 'screen [1].SVG';
  await f.put(name, svg(10));
  await f.git('add', '.');
  await f.git('commit', '-m', 'Add screenshot');
  const sha = await f.git('rev-parse', 'HEAD');
  const binary = Buffer.from([0xff, 0xd8, 0xff, 0, 0x80, 0xff, 0xd9]);
  await f.put('bytes.jpeg', binary);
  await f.put(name, svg(20));
  await f.git('add', '.');
  await f.put(name, svg(30));

  const working = await f.server();
  async function check(app, data, expected) {
    const file = data.files.find(file => file.path === name);
    const response = await fetch(app.url + imagePath(file));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.match(response.headers.get('content-security-policy'), /sandbox/);
    assert.equal(await response.text(), svg(expected));
  }
  const current = await session(working);
  await check(working, current, 30);
  const staged = await f.server({staged:true});
  const index = await session(staged);
  await check(staged, index, 20);
  const jpeg = await fetch(staged.url + imagePath(index.files.find(file => file.path === 'bytes.jpeg')));
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await jpeg.arrayBuffer()), binary);
  const history = await (await fetch(working.url + '/api/session?scope=' + sha)).json();
  await check(working, history, 10);
  const submitted = await post(working, current, '/api/reviews', {instruction:'Review this image'});
  assert.equal(submitted.status, 201);
  const {id} = await submitted.json();
  await working.close();
  await f.git('rm', '-f', name);
  const deleted = await f.server();
  await check(deleted, await session(deleted), 10);
  const reopened = await f.server({reviewId:id});
  await check(reopened, await session(reopened), 30);
});

test('unsupported formats, symlinks and oversized files do not create image URLs', async t => {
  const f = await fixture('javascript', {changed:false});
  t.after(() => f.dispose());
  await f.put('other.gif', 'GIF89a');
  await symlink('other.gif', join(f.repo, 'link.jpg'));
  await f.put('large.png', '');
  await truncate(join(f.repo, 'large.png'), 16 * 1024 * 1024 + 1);
  const app = await f.server();
  const data = await session(app);
  const byName = name => data.files.find(file => file.path === name);
  assert.equal(byName('link.jpg').image, undefined);
  assert.equal(byName('other.gif').image, undefined);
  assert.match(byName('large.png').image.message, /16 MiB/);
});
