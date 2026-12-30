'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { normalizeState, emptyState } = require('./core');

/* Simple reliable local JSON store with atomic replace. */
class JsonStore {
  constructor(file) { this.file = file; }
  load() {
    try {
      return normalizeState(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      return emptyState();
    }
  }
  save(state) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(normalizeState(state), null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
}

module.exports = { JsonStore };
