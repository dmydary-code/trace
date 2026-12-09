import {createHash, randomUUID} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, extname, join} from 'node:path';
import {gitOutput} from './git-command.mjs';

const formats = new Map([['.png', 'png'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.svg', 'svg']]);
const maxBytes = 16 * 1024 * 1024;
const tooLarge = {message: 'Image exceeds the 16 MiB preview limit.'};

// The live viewer owns temporary copies. Only submitted reviews retain images in Git metadata.
export function imagePreviews(repo, gitDir) {
  const saved = join(gitDir, 'trace', 'images');
  const locations = new Map();
  let temporary;
  async function store(bytes, format) {
    if (bytes.length > maxBytes) return tooLarge;
    const key = createHash('sha256').update(bytes).digest('hex') + '.' + format;
    if (!locations.has(key)) {
      temporary ??= mkdtemp(join(tmpdir(), 'trace-images-'));
      const location = temporary.then(async dir => {
        const path = join(dir, key);
        await writeFile(path, bytes, {mode:0o600});
        return path;
      });
      locations.set(key, location);
      location.catch(() => locations.delete(key));
    }
    await locations.get(key);
    return {key};
  }

  async function capture(change, {from, to, staged}, untrackedBytes) {
    const path = change.path;
    const format = formats.get(extname(path).toLowerCase());
    if (!format) return;
    if (change.status === '?') {
      if (!untrackedBytes) return;
      return store(untrackedBytes, format);
    }
    const revision = change.status === 'D' ? from : to;
    if (revision || staged) {
      const git = (args, options) => gitOutput(['--literal-pathspecs', '-C', repo, ...args], options);
      const listing = revision ? await git(['ls-tree', '-z', revision, '--', path])
        : await git(['ls-files', '-z', '--stage', '--', path]);
      const metadata = listing.split('\t', 1)[0].split(' ');
      if (!/^100(644|755)$/.test(metadata[0]) || (!revision && metadata[2] !== '0')) return;
      const oid = metadata[revision ? 2 : 1];
      if (Number(await git(['cat-file', '-s', oid])) > maxBytes) return tooLarge;
      return store(await git(['cat-file', 'blob', oid], {binary:true}), format);
    }
    const absolute = join(repo, path);
    if (await realpath(dirname(absolute)) !== dirname(absolute)) return;
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      if (stat.size > maxBytes) return tooLarge;
      return store(await handle.readFile(), format);
    } finally { await handle.close(); }
  }

  function restore(files) {
    for (const {image} of files) {
      if (image?.key && /^[a-f0-9]{64}\.(png|jpeg|svg)$/.test(image.key) && !locations.has(image.key)) {
        locations.set(image.key, join(saved, image.key));
      }
    }
  }
  async function persist(files) {
    for (const {image} of files) {
      if (!image?.key) continue;
      const source = await locations.get(image.key);
      const target = join(saved, image.key);
      if (target === source) continue;
      await mkdir(saved, {recursive:true, mode:0o700});
      const staging = join(saved, randomUUID());
      try {
        await copyFile(source, staging);
        await rename(staging, target);
      } finally { await rm(staging, {force:true}); }
      locations.set(image.key, target);
    }
  }
  async function read(key) {
    const location = await locations.get(key);
    if (location) return readFile(location);
  }
  async function close() {
    if (temporary) await rm(await temporary, {recursive:true, force:true});
  }
  return {capture, restore, persist, read, close};
}
