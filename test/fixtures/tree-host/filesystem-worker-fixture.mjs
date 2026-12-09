import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export class Context {
  fiber = { dispose: async () => {} };
}

export default class FixtureFilesystem {
  #calls = 0;
  constructor(_ctx, { cwd }) { this.cwd = cwd; }

  async readText(operation) {
    this.#calls++;
    if (operation === 'stall') return new Promise(() => {});
    if (operation === 'oversized') return 'x'.repeat(1048576);
    if (operation === 'slow') await delay(40);
    return { pid: process.pid, cwd: this.cwd, operation, calls: this.#calls };
  }

  async writeText(file, value) {
    await writeFile(join(this.cwd, file), value);
    return this.readText('write');
  }
}
