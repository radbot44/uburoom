'use strict';
const { AccountsRepo } = require('./accounts');
const { RoomsRepo } = require('./rooms');
const { QueueRepo } = require('./queue');
const { HistoryRepo } = require('./history');
const { LocalAccountsRepo } = require('./local-accounts');
const { FolderUploadsRepo } = require('./folder-uploads');
const { SuggestionsRepo } = require('./suggestions');

// One prepared repository set per connection; no rows are mirrored or cached.
const connections = new WeakMap();
function repositories(db) {
  let repos = connections.get(db);
  if (!repos) {
    repos = {
      accounts: new AccountsRepo(db),
      rooms: new RoomsRepo(db),
      queue: new QueueRepo(db),
      history: new HistoryRepo(db),
      localAccounts: new LocalAccountsRepo(db),
      folderUploads: new FolderUploadsRepo(db),
      suggestions: new SuggestionsRepo(db),
    };
    connections.set(db, repos);
  }
  return repos;
}
module.exports = { repositories };
