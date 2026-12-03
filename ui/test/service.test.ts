import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { readWorkspaceFile } from '../server/registry.ts';
import { isNpxCache, remoteCommand, remoteNameFor, servedAddresses, serviceFile, serviceLocation, tailnetName } from '../server/service.ts';

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'vk-service-')));
const spec = {
  name: 'volante-kit-ui',
  node: '/home/me/.nvm/versions/node/v24.1.0/bin/node',
  bin: '/home/me/lib/node_modules/volante-kit-ui/bin/volante-kit-ui.mjs',
  args: ['--allow-host', 'box.tail1234.ts.net'],
  env: { PATH: '/usr/bin:/bin', PORT: '4400' },
  home: '/home/me',
};

describe('service files', () => {
  test('systemd: absolute node and launcher, no login shell, quoted for systemd', () => {
    const file = serviceFile({ ...spec, platform: 'linux' });
    assert.equal(file.path, '/home/me/.config/systemd/user/volante-kit-ui.service');
    assert.equal(file.id, 'volante-kit-ui.service');
    assert.match(file.content, /^ExecStart="\/home\/me\/\.nvm\/versions\/node\/v24\.1\.0\/bin\/node" "\/home\/me\/lib\/node_modules\/volante-kit-ui\/bin\/volante-kit-ui\.mjs" "--allow-host" "box\.tail1234\.ts\.net"$/m);
    assert.match(file.content, /^Environment="PATH=\/usr\/bin:\/bin"$/m);
    assert.match(file.content, /^Environment="PORT=4400"$/m);
    assert.match(file.content, /^WantedBy=default\.target$/m);
    assert.doesNotMatch(file.content, /zsh|bash/);
  });

  test('systemd: %, $, quotes and backslashes in a path stay literal', () => {
    const file = serviceFile({ ...spec, platform: 'linux', bin: '/home/me/my "dev" 100%/$x\\y.mjs', args: [] });
    assert.match(file.content, /^ExecStart="[^"]+node" "\/home\/me\/my \\"dev\\" 100%%\/\$\$x\\\\y\.mjs"$/m);
  });

  test('launchd: the label of the README, arguments one by one, XML escaped, a log file', () => {
    const file = serviceFile({ ...spec, platform: 'darwin', home: '/Users/me', args: ['--allow-host', 'a&b<c>'] });
    assert.equal(file.path, '/Users/me/Library/LaunchAgents/dev.volante-kit.ui.plist');
    assert.equal(file.id, 'dev.volante-kit.ui');
    assert.equal(file.log, '/Users/me/Library/Logs/volante-kit-ui.log');
    assert.match(file.content, /<key>Label<\/key><string>dev\.volante-kit\.ui<\/string>/);
    assert.match(file.content, /<string>--allow-host<\/string>\n\s+<string>a&amp;b&lt;c&gt;<\/string>/);
    assert.match(file.content, /<key>PORT<\/key><string>4400<\/string>/);
    assert.match(file.content, /<key>KeepAlive<\/key><true\/>/);
  });

  test('another name gets its own unit and label', () => {
    assert.equal(serviceLocation('linux', 'vk-test', '/h').id, 'vk-test.service');
    assert.equal(serviceLocation('darwin', 'vk-test', '/h').id, 'dev.volante-kit.vk-test');
  });
});

describe('tailscale', () => {
  test('the tailnet name only while connected, without the trailing dot', () => {
    assert.equal(tailnetName(JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.tail1234.ts.net.' } })), 'box.tail1234.ts.net');
    assert.equal(tailnetName(JSON.stringify({ BackendState: 'Stopped', Self: { DNSName: 'box.tail1234.ts.net.' } })), null);
    assert.equal(tailnetName('not json'), null);
  });

  test('the addresses tailscale serve proxies to the port', () => {
    const status = JSON.stringify({
      TCP: { '4317': { HTTPS: true }, '3000': { HTTPS: true } },
      Web: {
        'box.tail1234.ts.net:4317': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4317' } } },
        'box.tail1234.ts.net:3000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
        'box.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://localhost:4317/' } } },
      },
    });
    assert.deepEqual(servedAddresses(status, 4317), ['https://box.tail1234.ts.net:4317', 'https://box.tail1234.ts.net']);
    assert.deepEqual(servedAddresses(status, 4318), []);
    assert.deepEqual(servedAddresses('{}', 4317), []);
  });

  test('a remote name from the host', () => {
    assert.equal(remoteNameFor('Marcins-MacBook-Pro.tail1234.ts.net'), 'marcins-macbook-pro');
    assert.equal(remoteNameFor('box'), 'box');
  });

  test('the npx cache is recognised', () => {
    assert.equal(isNpxCache('/home/me/.npm/_npx/1a2b/node_modules/volante-kit-ui/bin/volante-kit-ui.mjs'), true);
    assert.equal(isNpxCache('/usr/lib/node_modules/volante-kit-ui/bin/volante-kit-ui.mjs'), false);
  });
});

describe('remote add|remove', () => {
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const log = console.log;
    console.log = () => {};
    try {
      return await fn();
    } finally {
      console.log = log;
    }
  };

  test('adds, updates and removes a remote, keeping the rest of ui.json', async () => {
    const path = join(temp(), 'volante-kit', 'ui.json');
    await quiet(() => remoteCommand('add', ['mac', 'http://127.0.0.1:9/'], path));
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { remotes: [{ name: 'mac', url: 'http://127.0.0.1:9' }] });
    writeFileSync(path, JSON.stringify({ scan: ['~/dev'], remotes: [{ name: 'mac', url: 'http://127.0.0.1:9' }] }));
    await quiet(() => remoteCommand('add', ['mac', 'http://127.0.0.1:10'], path));
    await quiet(() => remoteCommand('add', ['box', 'http://127.0.0.1:11'], path));
    const { file, errors } = readWorkspaceFile(path, '/home/me');
    assert.deepEqual(errors, []);
    assert.deepEqual(file.scan, [{ path: '/home/me/dev', depth: 2 }]);
    assert.deepEqual(file.remotes, [
      { name: 'mac', url: 'http://127.0.0.1:10' },
      { name: 'box', url: 'http://127.0.0.1:11' },
    ]);
    await quiet(() => remoteCommand('remove', ['mac'], path));
    assert.deepEqual(readWorkspaceFile(path).file.remotes, [{ name: 'box', url: 'http://127.0.0.1:11' }]);
  });

  test('refuses a bad name or url, and a remote that is not there', async () => {
    const path = join(temp(), 'ui.json');
    await assert.rejects(remoteCommand('add', ['Mac', 'https://x'], path), /lower case/);
    await assert.rejects(remoteCommand('add', ['mac', 'https://x/path'], path), /http\(s\):\/\/host/);
    await assert.rejects(remoteCommand('remove', ['mac'], path), /no remote "mac"/);
  });
});
