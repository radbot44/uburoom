'use strict';

const { configPath } = require('../server/config');
const {
  planUpdate,
  prepareUpdate,
  rollbackUpdate,
  pendingUpdate,
  armUpdate,
  updateBuild,
  backupWasRestored,
} = require('../server/update-state');

try {
  const [action, ...args] = process.argv.slice(2);
  const config = configPath(args);
  let result;
  switch (action) {
    case 'plan': {
      const plan = planUpdate(config);
      result = {
        schema: plan.version,
        databaseChanges: plan.pending.length,
        configChanges: plan.original !== plan.updated,
        notes: plan.notes,
      };
      break;
    }
    case 'prepare':
      result = { backup: prepareUpdate(config, updateBuild()) };
      break;
    case 'rollback':
      result = { restored: rollbackUpdate(config) };
      break;
    case 'arm':
      armUpdate(config, updateBuild());
      result = { armed: true };
      break;
    case 'status':
      result = { pending: Boolean(pendingUpdate(config)) };
      break;
    case 'outcome': {
      const at = args.indexOf('--backup');
      if (at < 0 || !args[at + 1]) throw new Error('Specify the update backup path');
      result = { restored: backupWasRestored(config, args[at + 1]) };
      break;
    }
    default:
      throw new Error('Usage: node scripts/update-state.js <plan|prepare|arm|rollback|status|outcome> --config <path>');
  }
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  process.stderr.write(`[uburoom update] ${error.message}\n`);
  process.exitCode = 1;
}
