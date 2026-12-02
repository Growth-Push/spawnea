import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const desktopRequire = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
const rebuildRequire = createRequire(desktopRequire.resolve('@electron/rebuild'));
const builderRequire = createRequire(desktopRequire.resolve('electron-builder'));
const builderManifest = builderRequire.resolve('app-builder-lib/package.json');
const squirrelRequire = createRequire(createRequire(builderManifest).resolve('electron-builder-squirrel-windows/package.json'));

async function fixtureDirectory(t) {
  const root = await mkdtemp(join(tmpdir(), 'spawnea-tar-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('node-gyp filters file and streamed headers, verifies the full download and rolls back failed installs', async (t) => {
  const root = await fixtureDirectory(t);
  const tar = createRequire(rebuildRequire.resolve('node-gyp/package.json'))('tar');
  const scratch = join(root, 'scratch');
  await mkdir(scratch);
  await mkdir(join(root, 'headers', 'include'), { recursive: true });
  await writeFile(join(root, 'headers', 'include', 'example.h'), 'fixture header\n');
  await writeFile(join(root, 'headers', 'include', 'ignored.txt'), 'not a header\n');
  const archiveFile = join(root, 'headers.tar');
  await tar.create({ cwd: root, file: archiveFile }, ['headers']);
  const archive = await readFile(archiveFile);
  // The archive ends before the response does. The digest must include the padding.
  const padding = Buffer.alloc(256 * 1024);
  const payload = Buffer.concat([archive, padding]);
  const nodeLib = Buffer.from('fixture import library');
  const target = process.versions.node;
  const headerName = `node-v${target}-headers.tar.gz`;
  const libraryName = `win-${process.arch}/node.lib`;
  let checksum = sha256(payload);
  let interrupt = false;

  const server = createServer((request, response) => {
    const file = request.url.replace(`/v${target}/`, '');
    if (file === headerName) {
      response.setHeader('Content-Length', payload.length);
      response.write(archive);
      setTimeout(() => {
        if (interrupt) response.destroy();
        else response.end(padding);
      }, 25);
    } else if (file === 'SHASUMS256.txt') {
      response.end(`${checksum}  ${headerName}\n${sha256(nodeLib)}  ${libraryName}\n`);
    } else if (file === libraryName) {
      response.end(nodeLib);
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });

  const install = (destination, ...extra) => exec(process.execPath, [
    rebuildRequire.resolve('node-gyp/bin/node-gyp.js'), 'install',
    `--target=${target}`, `--arch=${process.arch}`,
    `--dist-url=http://127.0.0.1:${server.address().port}`, `--devdir=${destination}`,
    ...extra,
  ], {
    env: {
      ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    },
    timeout: 15_000,
  });
  const installedHeaders = async (destination) => {
    const include = join(destination, target, 'include');
    assert.deepEqual(await readdir(include), ['example.h']);
    assert.equal(await readFile(join(include, 'example.h'), 'utf8'), 'fixture header\n');
    assert.deepEqual(await readdir(scratch), []);
  };

  const fileDestination = join(root, 'file-install');
  await install(fileDestination, `--tarball=${archiveFile}`);
  await installedHeaders(fileDestination);

  const streamDestination = join(root, 'stream-install');
  checksum = '0'.repeat(64);
  await assert.rejects(install(streamDestination), /local checksum .* not match remote/);
  await assert.rejects(stat(join(streamDestination, target)), { code: 'ENOENT' });
  assert.deepEqual(await readdir(scratch), []);

  checksum = sha256(payload);
  interrupt = true;
  await assert.rejects(install(streamDestination), /terminated|socket|aborted/i);
  await assert.rejects(stat(join(streamDestination, target)), { code: 'ENOENT' });
  assert.deepEqual(await readdir(scratch), []);

  interrupt = false;
  await install(streamDestination);
  await installedHeaders(streamDestination);
});

for (const manifest of [builderManifest, squirrelRequire.resolve('app-builder-lib/package.json')]) {
  const requireBuilder = createRequire(manifest);
  const { version } = requireBuilder(manifest);

  test(`app-builder-lib ${version} preserves file archive creation, extraction and retry behavior`, async (t) => {
    const root = await fixtureDirectory(t);
    const tar = requireBuilder('tar');
    const { extractArchive } = requireBuilder('./out/util/electronGet.js');
    const createArchive = requireBuilder('./out/targets/archive.js').tar;
    const toolset = requireBuilder('./out/toolsets/7zip.js');
    const builderUtil = requireBuilder('builder-util');
    const tool = 'fixture-7za';
    const tree = join(root, 'fixture-app');
    const gzip = join(root, 'fixture.tar.gz');
    const inner = join(root, 'inner.tar');
    const output = join(root, 'unpacked');
    await mkdir(tree);
    await writeFile(join(tree, 'example.txt'), 'fixture contents\n');
    await tar.create({ file: gzip, cwd: root, gzip: true }, ['fixture-app']);
    await tar.create({ file: inner, cwd: root }, ['fixture-app']);
    await extractArchive(gzip, output);
    assert.equal(await readFile(join(output, 'example.txt'), 'utf8'), 'fixture contents\n');
    const broken = join(root, 'broken.tar.gz');
    await writeFile(broken, 'not an archive');
    await assert.rejects(extractArchive(broken, output), /Unrecognized archive|TAR_BAD_ARCHIVE/);
    assert.equal(await readFile(join(output, 'example.txt'), 'utf8'), 'fixture contents\n');

    const intermediate = join(root, 'created.tar');
    const archiveOutput = join(root, 'output.tar.gz');
    let provideInnerTar = false;
    t.mock.method(toolset, 'getPath7za', async () => tool);
    // Keep tar file I/O real while simulating the separate compression executable.
    t.mock.method(builderUtil, 'exec', async (command, args) => {
      assert.equal(command, tool);
      if (args[0] === 'x') {
        const staging = args.find((arg) => arg.startsWith('-o')).slice(2);
        if (provideInnerTar) await copyFile(inner, join(staging, 'inner.tar'));
        return;
      }
      assert.equal(args.at(-1), intermediate);
      await copyFile(intermediate, archiveOutput);
    });

    const xz = join(root, 'fixture.tar.xz');
    await writeFile(xz, '');
    await assert.rejects(extractArchive(xz, output), /produced no \.tar archive/);
    assert.equal(await readFile(join(output, 'example.txt'), 'utf8'), 'fixture contents\n');
    assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('unpacked')).sort(), ['unpacked', 'unpacked.tmp']);
    provideInnerTar = true;
    await extractArchive(xz, output);
    assert.equal(await readFile(join(output, 'example.txt'), 'utf8'), 'fixture contents\n');
    assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('unpacked')), ['unpacked']);

    if (version === '26.18.0') {
      const sevenZip = join(root, 'fixture.tar.7z');
      await writeFile(sevenZip, '');
      await extractArchive(sevenZip, output);
      assert.equal(await readFile(join(output, 'example.txt'), 'utf8'), 'fixture contents\n');
    }

    const archiveOptions = {
      compression: 'normal', format: 'tar.gz', outFile: archiveOutput,
      dirToArchive: tree, isMacApp: true,
      tempDirManager: { getTempFile: async () => intermediate },
    };
    await createArchive(archiveOptions);
    await extractArchive(archiveOutput, output);
    assert.equal(await readFile(join(output, 'example.txt'), 'utf8'), 'fixture contents\n');
    await assert.rejects(createArchive({ ...archiveOptions, dirToArchive: join(root, 'missing') }), /ENOENT|TAR_ENTRY_ERROR/);
  });
}
