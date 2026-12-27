'use strict';
require('../scripts/test-sandbox').assertTestSandbox();

const { EventEmitter } = require('node:events');

class FakeClock {
  constructor() {
    this.now = 0;
    this.nextId = 1;
    this.timers = new Map();
  }

  setTimeout(callback, delay) {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.now + delay, callback });
    return id;
  }

  clearTimeout(id) {
    this.timers.delete(id);
  }

  advance(milliseconds) {
    const target = this.now + milliseconds;
    for (;;) {
      const next = [...this.timers.values()]
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!next) break;
      this.now = next.at;
      this.timers.delete(next.id);
      next.callback();
    }
    this.now = target;
  }
}

function createFakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killCount = 0;
  proc.kill = () => { proc.killCount++; };
  return proc;
}

module.exports = { FakeClock, createFakeProcess };
