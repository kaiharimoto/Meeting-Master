'use strict';

// The app's one Drive connection, wired to Electron: the system browser for
// the sign-in, the OS key store for the refresh token, and net.fetch for every
// call — Chromium's network stack, so a workplace proxy and its certificates
// apply exactly as they do in the browser that already reaches Drive there.

const path = require('node:path');
const { createAccount } = require('./account');
const { createJobMap } = require('./jobs');

let account = null;
let jobs = null;

function dir() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'drive');
}

function getAccount() {
  if (!account) {
    const { net, shell, safeStorage } = require('electron');
    account = createAccount({
      dir: dir(),
      fetch: (url, init) => net.fetch(url, init),
      openExternal: (url) => shell.openExternal(url),
      safeStorage,
    });
  }
  return account;
}

function getJobs() {
  if (!jobs) jobs = createJobMap(path.join(dir(), 'jobs.json'));
  return jobs;
}

/** Tests only: put stand-ins in place of the Electron-backed pieces. */
function setForTests({ account: a, jobs: j } = {}) {
  account = a || null;
  jobs = j || null;
}

module.exports = { getAccount, getJobs, setForTests };
