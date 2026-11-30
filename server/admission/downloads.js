// @ts-check
'use strict';
const { randomBytes } = require('node:crypto');
const { libraryOffered } = require('../downloads/settings');

const refusal = (message, status = 403, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/**
 * Download grants: the right of one admitted person to download one item, as an original or one
 * prepared copy. Only this decides who may download what (with server/admission/index.js deciding entry):
 * the `downloads:` settings and the person's admission, checked when a grant is issued, on every request
 * that uses it, and again after any awaited provider work. A grant is revoked with its person's access,
 * or on its own; revoking ends its open downloads. Grants live in memory: after a restart a client asks
 * again, and the ETag, not the grant, says whether its bytes are still the same.
 *
 * @typedef {Object} DownloadGrant
 * @property {string} id
 * @property {string} userId
 * @property {'original'|'converted'} kind
 * @property {string} serverId
 * @property {string} sourceId
 * @property {string} mediaId
 * @property {string} [copyId] - The prepared copy it reads, for a converted copy or a fetched original.
 * @property {number} created
 * @property {number} expires
 * @property {AbortController} abort - Aborted on revocation; open downloads end with it.
 */
class DownloadGrants {
  /**
   * @param {{admission: {admit(userId: string, context: any): Promise<boolean>}, settings: import('../downloads/settings').DownloadSettings,
   *   now?: () => number, lifetimeMs?: number}} options
   */
  constructor({ admission, settings, now = Date.now, lifetimeMs = 12 * 3600000 }) {
    this.admission = admission;
    this.settings = settings;
    this.now = now;
    this.lifetimeMs = lifetimeMs;
    /** @type {Map<string, DownloadGrant>} */
    this.grants = new Map();
  }
  /**
   * Whether this person may download this item in this way now; throws the reason when not. With no
   * `library` (the item not looked up again yet) the library is left to the check that follows the lookup.
   * @param {{identity: any, actor: any, sourceId: string, library?: string, kind: 'original'|'converted'}} request
   */
  async decide({ identity, actor, sourceId, library, kind }) {
    const settings = this.settings;
    if (!settings?.enabled) throw refusal('Downloads are off on this server', 404);
    // An invited room guest may watch in that room only; downloads are for those admitted to the server.
    if (actor?.guestRoomId || identity?.guestRoom) throw refusal('Room guests cannot download media');
    if (kind === 'original' && !settings.allowOriginal) throw refusal('This server does not offer original files');
    if (kind === 'converted' && !settings.converted)
      throw refusal('This server does not offer converted copies', 403, { reason: settings.convertedOff });
    if (library !== undefined && !libraryOffered(settings, sourceId, library))
      throw refusal('Downloads are not offered from this library');
    if (!(await this.admission.admit(actor.userId, identity))) throw refusal('Your access to this server ended');
  }
  /**
   * A grant for what `decide` allowed.
   * @param {{actor: any, kind: 'original'|'converted', serverId: string, sourceId: string, mediaId: string, copyId?: string}} request
   * @returns {DownloadGrant}
   */
  issue({ actor, kind, serverId, sourceId, mediaId, copyId }) {
    // A person asking again for the same thing gets the grant they have.
    for (const grant of this.grants.values())
      if (
        grant.userId === actor.userId &&
        grant.kind === kind &&
        grant.serverId === serverId &&
        grant.mediaId === mediaId &&
        grant.copyId === copyId &&
        grant.expires > this.now() &&
        !grant.abort.signal.aborted
      ) {
        grant.expires = this.now() + this.lifetimeMs;
        return grant;
      }
    const grant = {
      id: randomBytes(16).toString('hex'),
      userId: actor.userId,
      kind,
      serverId,
      sourceId,
      mediaId,
      ...(copyId ? { copyId } : {}),
      created: this.now(),
      expires: this.now() + this.lifetimeMs,
      abort: new AbortController(),
    };
    this.grants.set(grant.id, grant);
    return grant;
  }
  /**
   * The grant a request names, when it is still good for this person: theirs, unexpired, unrevoked,
   * still allowed by the settings for the library its item is in now, and the person still admitted.
   * @param {string} id
   * @param {{identity: any, actor: any}} auth
   * @param {{library?: string}} [current] - The item's library as its source answers now, when known.
   * @returns {Promise<DownloadGrant | undefined>}
   */
  async check(id, { identity, actor }, current = {}) {
    const grant = this.grants.get(id);
    if (!grant || grant.userId !== actor?.userId || grant.abort.signal.aborted) return undefined;
    if (grant.expires <= this.now()) {
      this.revoke(grant.id);
      return undefined;
    }
    try {
      await this.decide({ identity, actor, sourceId: grant.sourceId, library: current.library, kind: grant.kind });
    } catch {
      return undefined;
    }
    // Revoked while admission was being asked.
    return this.grants.get(id) === grant && !grant.abort.signal.aborted ? grant : undefined;
  }
  /** This person's grants, newest first. */
  of(userId) {
    return [...this.grants.values()]
      .filter(grant => grant.userId === userId && grant.expires > this.now() && !grant.abort.signal.aborted)
      .sort((a, b) => b.created - a.created);
  }
  revoke(id) {
    const grant = this.grants.get(id);
    if (!grant) return undefined;
    this.grants.delete(id);
    grant.abort.abort(refusal('This download was revoked'));
    return grant;
  }
  /** Ends every grant of these people (their access was revoked or their account changed). */
  revokeUsers(ids) {
    const match = new Set(ids);
    return [...this.grants.values()].filter(grant => match.has(grant.userId)).map(grant => this.revoke(grant.id));
  }
  /** Revokes every grant on a prepared copy (it failed, expired or was removed). */
  revokeCopy(copyId) {
    return [...this.grants.values()].filter(grant => grant.copyId === copyId).map(grant => this.revoke(grant.id));
  }
  sweep() {
    for (const grant of [...this.grants.values()]) if (grant.expires <= this.now()) this.revoke(grant.id);
  }
  close() {
    for (const id of [...this.grants.keys()]) this.revoke(id);
  }
}

module.exports = { DownloadGrants };
