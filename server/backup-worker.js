'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { packageSnapshot } = require('./backup');
try {
  parentPort.postMessage(packageSnapshot(workerData));
} catch (error) {
  parentPort.postMessage({
    error: error.expose
      ? { code: error.code, message: error.message, status: error.status }
      : { code: 'BACKUP_IO', message: 'Could not package the backup', status: 503 },
  });
}
