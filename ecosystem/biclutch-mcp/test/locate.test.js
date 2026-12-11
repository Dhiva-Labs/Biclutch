'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {
  defaultSettingsPath, snapSettingsPath, serverFilePath, locateSettings, SERVER_FILE_NAME,
} = require('../lib/locate');

const none = () => false;

test('linux: $XDG_CONFIG_HOME/Biclutch/settings.json', () => {
  const env = { XDG_CONFIG_HOME: '/xdg/config' };
  assert.strictEqual(defaultSettingsPath({ platform: 'linux', env, homedir: '/home/ann' }), '/xdg/config/Biclutch/settings.json');
  assert.deepStrictEqual(locateSettings({ platform: 'linux', env, homedir: '/home/ann', exists: none }),
    { path: '/xdg/config/Biclutch/settings.json', serverFile: '/xdg/config/Biclutch/agent-server.json', from: 'default' });
});

test('linux: ~/.config/Biclutch/settings.json without XDG_CONFIG_HOME', () => {
  assert.strictEqual(defaultSettingsPath({ platform: 'linux', env: {}, homedir: '/home/ann' }), '/home/ann/.config/Biclutch/settings.json');
  assert.strictEqual(defaultSettingsPath({ platform: 'linux', env: { XDG_CONFIG_HOME: '' }, homedir: '/home/ann' }), '/home/ann/.config/Biclutch/settings.json');
});

test('linux: a relative XDG_CONFIG_HOME is ignored, as the XDG spec says', () => {
  assert.strictEqual(defaultSettingsPath({ platform: 'linux', env: { XDG_CONFIG_HOME: 'rel/config' }, homedir: '/home/ann' }), '/home/ann/.config/Biclutch/settings.json');
});

test('other Unix-likes use the Linux layout', () => {
  assert.strictEqual(defaultSettingsPath({ platform: 'freebsd', env: {}, homedir: '/home/ann' }), '/home/ann/.config/Biclutch/settings.json');
  assert.strictEqual(snapSettingsPath({ platform: 'freebsd', homedir: '/home/ann' }), null);
});

test('darwin: ~/Library/Application Support/Biclutch/settings.json', () => {
  const env = { XDG_CONFIG_HOME: '/ignored' };
  assert.strictEqual(defaultSettingsPath({ platform: 'darwin', env, homedir: '/Users/ann' }), '/Users/ann/Library/Application Support/Biclutch/settings.json');
  assert.deepStrictEqual(locateSettings({ platform: 'darwin', env, homedir: '/Users/ann', exists: none }),
    { path: '/Users/ann/Library/Application Support/Biclutch/settings.json', serverFile: '/Users/ann/Library/Application Support/Biclutch/agent-server.json', from: 'default' });
});

test('win32: %APPDATA%\\Biclutch\\settings.json, the variable matched without case', () => {
  assert.strictEqual(defaultSettingsPath({ platform: 'win32', env: { APPDATA: 'C:\\Users\\Ann\\AppData\\Roaming' }, homedir: 'C:\\Users\\Ann' }),
    'C:\\Users\\Ann\\AppData\\Roaming\\Biclutch\\settings.json');
  assert.strictEqual(defaultSettingsPath({ platform: 'win32', env: { AppData: 'D:\\Roaming' }, homedir: 'C:\\Users\\Ann' }),
    'D:\\Roaming\\Biclutch\\settings.json');
});

test('win32: falls back to the home folder when APPDATA is missing or relative', () => {
  const want = 'C:\\Users\\Ann\\AppData\\Roaming\\Biclutch\\settings.json';
  assert.strictEqual(defaultSettingsPath({ platform: 'win32', env: {}, homedir: 'C:\\Users\\Ann' }), want);
  assert.strictEqual(defaultSettingsPath({ platform: 'win32', env: { APPDATA: 'Roaming' }, homedir: 'C:\\Users\\Ann' }), want);
});

test('BICLUTCH_SETTINGS overrides the default on every platform', () => {
  for (const [platform, file, server] of [
    ['linux', '/srv/p/settings.json', '/srv/p/agent-server.json'],
    ['darwin', '/srv/p/settings.json', '/srv/p/agent-server.json'],
    ['win32', 'E:\\p\\settings.json', 'E:\\p\\agent-server.json'],
  ]) {
    const found = locateSettings({ platform, env: { BICLUTCH_SETTINGS: file, XDG_CONFIG_HOME: '/xdg', APPDATA: 'C:\\R' }, homedir: '/home/ann', exists: () => true });
    assert.deepStrictEqual(found, { path: file, serverFile: server, from: 'env' }, platform);
  }
  // Windows environment names are not case-sensitive.
  assert.deepStrictEqual(locateSettings({ platform: 'win32', env: { Biclutch_Settings: 'E:\\p\\settings.json' }, homedir: 'C:\\Users\\Ann' }),
    { path: 'E:\\p\\settings.json', serverFile: 'E:\\p\\agent-server.json', from: 'env' });
});

test('a relative BICLUTCH_SETTINGS is resolved against the working folder', () => {
  const found = locateSettings({ platform: process.platform, env: { BICLUTCH_SETTINGS: 'profile/settings.json' }, homedir: '/home/ann' });
  assert.deepStrictEqual(found, { path: path.resolve('profile/settings.json'), serverFile: path.resolve('profile/agent-server.json'), from: 'env' });
});

test('an empty BICLUTCH_SETTINGS is ignored', () => {
  assert.deepStrictEqual(locateSettings({ platform: 'linux', env: { BICLUTCH_SETTINGS: '' }, homedir: '/home/ann', exists: none }),
    { path: '/home/ann/.config/Biclutch/settings.json', serverFile: '/home/ann/.config/Biclutch/agent-server.json', from: 'default' });
});

test('linux: the Snap profile is used only when the usual file is missing and the snap one exists', () => {
  const primary = '/home/ann/.config/Biclutch/settings.json';
  const snap = '/home/ann/snap/biclutch/current/.config/Biclutch/settings.json';
  assert.strictEqual(snapSettingsPath({ platform: 'linux', homedir: '/home/ann' }), snap);
  const only = (...files) => (p) => files.includes(p);
  const pick = (exists) => {
    const found = locateSettings({ platform: 'linux', env: {}, homedir: '/home/ann', exists });
    return [found.path, found.from];
  };
  assert.deepStrictEqual(pick(only(snap)), [snap, 'snap']);
  assert.deepStrictEqual(pick(only(primary, snap)), [primary, 'default']);
  assert.deepStrictEqual(pick(none), [primary, 'default']);
  // The snap profile is never consulted on other platforms.
  assert.deepStrictEqual(locateSettings({ platform: 'darwin', env: {}, homedir: '/home/ann', exists: () => false }).from, 'default');
});

test('homedir may be a function, and a missing home folder is an error', () => {
  assert.strictEqual(defaultSettingsPath({ platform: 'darwin', env: {}, homedir: () => '/Users/bo' }), '/Users/bo/Library/Application Support/Biclutch/settings.json');
  assert.throws(() => defaultSettingsPath({ platform: 'darwin', env: {}, homedir: '' }), /home folder/);
});

test('agent-server.json is looked for next to the settings file', () => {
  assert.strictEqual(SERVER_FILE_NAME, 'agent-server.json');
  assert.strictEqual(serverFilePath('/home/ann/.config/Biclutch/settings.json', { platform: 'linux' }), '/home/ann/.config/Biclutch/agent-server.json');
  assert.strictEqual(serverFilePath('C:\\Users\\Ann\\AppData\\Roaming\\Biclutch\\settings.json', { platform: 'win32' }),
    'C:\\Users\\Ann\\AppData\\Roaming\\Biclutch\\agent-server.json');
  const found = locateSettings({ platform: 'linux', env: {}, homedir: '/home/ann', exists: none });
  assert.strictEqual(found.serverFile, '/home/ann/.config/Biclutch/agent-server.json');
});

test('linux: with both installs, the one whose agent server is listening is used', () => {
  const primary = '/home/ann/.config/Biclutch/settings.json';
  const snap = '/home/ann/snap/biclutch/current/.config/Biclutch/settings.json';
  const primaryServer = '/home/ann/.config/Biclutch/agent-server.json';
  const snapServer = '/home/ann/snap/biclutch/current/.config/Biclutch/agent-server.json';
  const only = (...files) => (p) => files.includes(p);
  const pick = (exists) => {
    const found = locateSettings({ platform: 'linux', env: {}, homedir: '/home/ann', exists });
    return [found.path, found.serverFile, found.from];
  };
  // The snap's Biclutch is running and the usual one is not.
  assert.deepStrictEqual(pick(only(primary, snap, snapServer)), [snap, snapServer, 'snap']);
  // The usual one is running: it wins, whatever the snap does.
  assert.deepStrictEqual(pick(only(primary, snap, primaryServer)), [primary, primaryServer, 'default']);
  assert.deepStrictEqual(pick(only(primary, snap, primaryServer, snapServer)), [primary, primaryServer, 'default']);
  // Neither is running: the usual one, as before.
  assert.deepStrictEqual(pick(only(primary, snap)), [primary, primaryServer, 'default']);
  // BICLUTCH_SETTINGS still overrides everything.
  const env = locateSettings({ platform: 'linux', env: { BICLUTCH_SETTINGS: '/srv/p/settings.json' }, homedir: '/home/ann', exists: only(snapServer) });
  assert.deepStrictEqual([env.path, env.from], ['/srv/p/settings.json', 'env']);
});
