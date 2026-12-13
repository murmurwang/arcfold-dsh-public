import { execFile, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { chatGPTPlanError } from './chatgpt-plan-oauth.mjs';

const security = '/usr/bin/security';
const service = 'Arcfold ChatGPT Plan';
const run = promisify(execFile);
const unavailable = () => chatGPTPlanError('chatgpt_vault_unavailable', '无法访问系统钥匙串，ChatGPT 订阅已暂停。');

function addKey(account, key) {
  return new Promise((resolve, reject) => {
    // Interactive stdin keeps the key out of process arguments and the environment.
    const child = spawn(security, ['-i', '-q'], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 20000 });
    child.once('error', () => reject(unavailable()));
    child.once('close', code => code === 0 ? resolve() : reject(unavailable()));
    child.stdin.on('error', () => reject(unavailable()));
    child.stdin.end('add-generic-password -a ' + account + ' -s "Arcfold ChatGPT Plan" -X ' + key.toString('hex') + '\n');
  });
}

async function readKey(account, create) {
  try {
    const { stdout } = await run(security, ['find-generic-password', '-a', account, '-s', service, '-w'], { timeout: 20000 });
    const value = stdout.trim();
    if (!/^[0-9a-fA-F]{64}$/.test(value)) throw unavailable();
    return Buffer.from(value, 'hex');
  } catch (error) {
    if (!create || error.code !== 44) throw unavailable();
    const key = randomBytes(32);
    try { await addKey(account, key); return key; }
    catch (error) { key.fill(0); throw error; }
  }
}

const empty = () => ({ version: 1, hostId: 'urn:uuid:' + randomUUID(), active: null, accounts: {} });

/** Tokens are encrypted with an installation-specific key held by macOS Keychain. */
export function createChatGPTPlanVault(home, keyForInstallation = readKey) {
  const directory = join(home, 'arcfold-chatgpt-plan');
  const filename = join(directory, 'vault');
  async function transaction(operation, signal) {
    if (process.platform !== 'darwin') throw unavailable();
    const owner = process.getuid();
    const account = createHash('sha256').update(await realpath(home)).digest('hex');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const parent = await lstat(directory);
    if (!parent.isDirectory() || parent.uid !== owner || parent.mode & 0o077) throw unavailable();
    return withFileLock(filename, async () => {
      signal?.throwIfAborted();
      let encrypted;
      try {
        const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== owner || stat.mode & 0o077 || stat.size > 1024 * 1024) throw unavailable();
          encrypted = await file.readFile();
        } finally { await file.close(); }
      }
      catch (error) { if (error.code !== 'ENOENT') throw unavailable(); }
      const key = await keyForInstallation(account, !encrypted);
      try {
        let current;
        try {
          if (encrypted) {
            if (encrypted.length < 29) throw unavailable();
            const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12));
            decipher.setAuthTag(encrypted.subarray(12, 28));
            const bytes = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]);
            try { current = JSON.parse(bytes); } finally { bytes.fill(0); }
            if (current?.version !== 1) throw unavailable();
          } else current = empty();
        } catch { throw unavailable(); }
        async function save() {
          const iv = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', key, iv);
          const ciphertext = Buffer.concat([cipher.update(JSON.stringify(current), 'utf8'), cipher.final()]);
          await writeFileAtomic(filename, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]), { mode: 0o600 });
        }
        if (!encrypted) await save(); // Persist the host ID before opening the browser.
        return await operation(current, save);
      } finally { key.fill(0); }
    }, { signal, waitMs: 60000 });
  }
  return Object.freeze({ transaction, exists: () => lstat(filename).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw unavailable();
  }) });
}
