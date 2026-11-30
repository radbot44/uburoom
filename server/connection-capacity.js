// @ts-check
'use strict';

/**
 * The server's one connection budget (`server.max_connections`): room sockets and active downloads
 * share it, so a server busy serving downloads refuses new connections as it would more viewers.
 */
class ConnectionCapacity {
  /** @param {number} [max] */
  constructor(max = 256) {
    this.max = max;
    this.downloads = 0;
    /** How many room sockets are open; set by server/watch-socket.js. */
    this.sockets = () => 0;
  }
  get used() {
    return this.sockets() + this.downloads;
  }
  full() {
    return this.used >= this.max;
  }
  /**
   * Holds a place for one download response, or returns undefined when the budget is spent.
   * @returns {(() => void) | undefined} Gives the place back; safe to call more than once.
   */
  beginDownload() {
    if (this.full()) return undefined;
    this.downloads++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.downloads--;
    };
  }
}

module.exports = { ConnectionCapacity };
