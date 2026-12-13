// House rule: the phone can never shut down, reboot or sleep the Mac.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ACTION_NAMES } from '../shared/actions.js';

const POWER_NAMES = /shut\s*down|restart|reboot|sleep|halt|power|log\s*out/i;
const POWER_CODE = /sleepnow|\bshutdown\b|\breboot\b|\bhalt\b|shut down|restart computer|NX_POWER_KEY|kAEShutDown|kAERestart|kAESleep|kAEReallyLogOut/i;

test('the action catalog has no power actions', () => {
  for (const name of ACTION_NAMES) assert.doesNotMatch(name, POWER_NAMES, name);
});

test('native MacRemote & OrbitCore code never issue power commands', async () => {
  for (const file of ['../launcher/OrbitCore.swift', '../launcher/MacRemote.swift']) {
    assert.doesNotMatch(await readFile(new URL(file, import.meta.url), 'utf8'), POWER_CODE, file);
  }
});

test('media keys are limited to play, next and previous', async () => {
  const swift = await readFile(new URL('../launcher/OrbitCore.swift', import.meta.url), 'utf8');
  assert.match(swift, /let mediaKeyCodes = \["play": 16, "next": 17, "prev": 18\]/);
});
