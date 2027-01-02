/* Durable room controls in disposable browsers/accounts. No .env or real providers.
 * Checks what is on screen (elements, text, ARIA state) and confirms shared state on the
 * fixture server. Page globals still used, for want of an on-screen signal:
 *   transport.ready  - socket readiness before a command (the UI can appear ready earlier)
 *   playbackClock    - command timing after a reconnect
 *   expected()       - room target for a playing viewer during tab changes
 *   refreshState()   - re-read room state after the runner changes server-side presence
 *   queueUI.add()    - queue an item without a library entry for the synchronization video
 *   execute()        - send a seek the viewer's disabled timeline cannot, to prove the server refuses it
 *   decodedFrames()  - verify the player has actually decoded video on startup and after reconnect
 *   surface          - compare native PiP frame timestamps with the room page's clock
 *   videoFrames      - verify the player's own callbacks keep arriving after a window closes
 */
'use strict';
const { EVIDENCE } = require('./lib/evidence');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { playbackBrowser, pause } = require('./lib/playback-browser');
const { startFixtureServer, openPage, navigatePage, dom, act } = require('./lib/ui-fixture');
const { checkActivityHistory } = require('./lib/activity-history');

const { shown, hidden, text, hasText, enabled, attr, isOpen, count } = dom;
const byId = id => 'document.getElementById(' + JSON.stringify(id) + ')';
const press = selector => dom.q(selector) + '.click();true';
const pressId = id => byId(id) + '.click();true';
const reachable = (...ids) =>
  JSON.stringify(ids) +
  `.every(id => {
    const button = document.getElementById(id);
    const r = button.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight &&
      button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })`;
const choose = (id, value) =>
  '(()=>{const e=' +
  byId(id) +
  ';e.value=' +
  JSON.stringify(value) +
  ';e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));return true;})()';
const settingsSection = key => press('#room-settings-nav [data-section=' + key + ']');
// The room's player shows paused at a position (in the time readout) once the server has applied it.
const pausedAt = clock =>
  attr('#player-play', 'aria-label') + '==="Play" && ' + text('#time') + '.startsWith(' + JSON.stringify(clock) + ')';
const seekTo = seconds => choose('timeline', String(seconds));
// The page takes one room control at a time: the next waits until the pause is applied and answered.
const pauseSettled = attr('#player-play', 'aria-label') + '==="Play" && ' + enabled('#player-play');

async function main() {
  const browsers = (process.argv.find(arg => arg.startsWith('--browsers='))?.slice(11) || 'chrome,firefox').split(',');
  const playbackOnly = process.argv.includes('--playback-only');
  const activityOnly = process.argv.includes('--activity-only');
  for (const name of browsers) {
    const { app, config, subjects } = await startFixtureServer();
    let browser, host, guest;
    const roomByName = roomName => [...app.watch.rooms.values()].find(room => room.name === roomName);
    const roomIdByName = roomName => [...app.watch.rooms.entries()].find(([, room]) => room.name === roomName)?.[0];
    const queueOf = id => app.watch.roomState.queue.summary(app.watch.rooms.get(id).roomId);
    const enginePosition = id => require('../shared/engine.mjs').snapshot(app.watch.rooms.get(id).state);
    try {
      browser = await playbackBrowser(name);
      host = await openPage(browser, config.publicUrl + '/?demo=host');
      const run = expression => browser.evaluate(host, expression);
      const bounds = id =>
        run(`(() => {
          const {x, y, width, height} = ${byId(id)}.getBoundingClientRect();
          return JSON.stringify([x, y, width, height]);
        })()`);
      const until = (expression, label, timeout) => browser.until(host, expression, label, timeout);
      const closeSettings = async () => {
        await until(
          byId('room-settings-panels') + '.getAttribute("aria-busy")!=="true"',
          'Settings idle before closing',
        );
        await run(pressId('room-settings-dismiss'));
        await until('!' + isOpen('#room-settings-dialog'), 'Settings closed');
      };
      await browser.viewport(host, 1360, 1000);
      await browser.activate(host);
      await until(
        '!document.body.classList.contains("auth-pending") && ' +
          hasText('#identity', 'Demo host') +
          ' && ' +
          shown('#lobby-create') +
          ' && transport?.ready',
        name + ' durable room login',
        45000,
      );
      await run(pressId('create'));
      await until(isOpen('#room-dialog'), 'Create chooser');
      await run(byId('room-name') + '.value="Friday room";' + pressId('room-create'));
      await until(text('#options-title') + '==="Friday room" && !' + isOpen('#room-dialog'), 'Named room');
      const id = roomIdByName('Friday room');
      // Untouched creation keeps the complete server defaults.
      const defaults = JSON.parse(await run('JSON.stringify(me.roomPermissionDefaults)'));
      assert.equal(defaults.viewer.playPause, true);
      assert.deepEqual(app.watch.roomState.store.get(id).permissions, defaults);
      if (playbackOnly) {
        await checkPlaybackReconnect(app.watch, id, run, until);
        await checkPictureInPicture(browser, host, run, until);
        console.log(name + ': first decoded playback, same-tab reconnect and Picture-in-Picture checks passed');
        continue;
      }
      await checkActivityHistory(browser, host);
      console.log(name + ': Activity history resync passed at 390 and 1050 px');
      if (activityOnly) continue;
      // Deliver a storage failure and recovery through real room snapshots.
      const toolsBounds = await bounds('room-tools-btn');
      const warning = 'Room progress could not be saved. Check server storage.';
      const current = app.watch.rooms.get(id);
      // A successful five-second checkpoint clears saveError. Leave enough time
      // to deliver both warning snapshots before the next automatic recovery.
      await waitFor(
        () => !current.saving && current.checkpointAt - app.watch.clock.now() > 2500,
        'Room checkpoint settled before simulating a storage failure',
      );
      current.saveError = warning;
      await run('refreshState()');
      await until(hasText('.watch-toast.error', warning), 'Save warning visible');
      assert.equal(await bounds('room-tools-btn'), toolsBounds, 'Save warning leaves room tools in place');
      await run(press('.watch-toast.error'));
      await until(hidden('.watch-toast.error'), 'Save warning dismissed');
      await run('refreshState()');
      assert.equal(await run(hidden('.watch-toast.error')), true, 'Unchanged warning does not repeat');
      assert.ok((await run(attr('#room-settings-open', 'aria-label'))).includes(warning));
      current.saveError = undefined;
      await run('refreshState()');
      await until('!' + attr('#room-settings-open', 'aria-label') + '.includes("storage")', 'Save warning cleared');
      assert.equal(await bounds('room-tools-btn'), toolsBounds, 'Recovery leaves room tools in place');
      assert.equal(await run(hidden('#room-people-open')), true, 'The count waits until the room is nearly full');
      assert.equal(await run(hidden('#room-participants-less')), true, 'show less button hidden when roster fits');
      assert.equal(
        await run(
          '(()=>{const a=document.getElementById("room-activity-btn")?.getBoundingClientRect(),t=document.getElementById("room-tools-btn")?.getBoundingClientRect();const ids=[...document.querySelectorAll("#room-tools-menu > button")].map(b=>b.id);return !!a&&!!t&&t.left>=a.right-1&&ids.join(",")==="room-schedule,room-human-check-show,room-human-check-ask,room-announce-btn,room-poll-btn,room-sync-spread";})()',
        ),
        true,
        'Tools button sits beside Activity with Schedule, Readiness check, Announce, Poll, Room sync menu order',
      );
      await run(pressId('room-tools-btn'));
      await until('document.getElementById("room-tools-menu").matches(":popover-open")', 'Tools popover opens');
      await run(pressId('room-human-check-ask'));
      await until(isOpen('#break-dialog'), 'Readiness check dialog opens');
      assert.equal(
        await run(
          '(()=>{const m=document.getElementById("break-custom-minutes"),a=document.getElementById("break-auto-resume"),c=[...document.querySelectorAll("#break-dialog .break-chip")].map(b=>b.dataset.minutes+":"+b.getAttribute("aria-pressed")).join(",");return m.value==="10"&&!a.checked&&c==="5:false,10:true,15:false";})()',
        ),
        true,
        'Readiness check dialog defaults to 10 min preset selected and Auto-resume off',
      );
      await run(press('#break-dialog [data-minutes="5"]'));
      assert.equal(
        await run(
          isOpen('#break-dialog') +
            ' && ' +
            byId('break-custom-minutes') +
            '.value==="5" && ' +
            attr('#break-dialog [data-minutes="5"]', 'aria-pressed') +
            '==="true" && ' +
            attr('#break-dialog [data-minutes="10"]', 'aria-pressed') +
            '==="false"',
        ),
        true,
        'Selecting 5 min preset updates duration without starting the break',
      );
      assert.ok(
        !app.watch.rooms.get(id).activities.has('check'),
        'Selecting a preset does not start a break on the server',
      );
      await run(choose('break-custom-minutes', '7'));
      assert.equal(
        await run(
          '[...document.querySelectorAll("#break-dialog .break-chip")].every(b=>b.getAttribute("aria-pressed")==="false")',
        ),
        true,
        'Entering a custom duration clears preset selection',
      );
      await run(press('#break-dialog [data-minutes="5"]') + ';' + pressId('break-auto-resume'));
      assert.equal(
        await run(
          byId('break-custom-minutes') +
            '.value==="5" && ' +
            byId('break-auto-resume') +
            '.checked && ' +
            attr('#break-dialog [data-minutes="5"]', 'aria-pressed') +
            '==="true"',
        ),
        true,
        'Host can select preset and toggle Auto-resume before starting break',
      );
      await run(pressId('break-start'));
      await until(
        '!' +
          isOpen('#break-dialog') +
          ' && ' +
          shown('#break-card') +
          ' && ' +
          hasText('#break-card-title', 'Intermission') +
          ' && ' +
          hasText('#break-card-meta', 'Auto-resume on'),
        'Start break closes the readiness dialog and starts the intermission with Auto-resume',
      );
      // A reconnect drops the time from the title until the clock recovers. Only a lower time counts as a tick.
      let initialSeconds;
      await waitFor(async () => {
        const title = await run(text('#break-card-title'));
        const time = title.match(/(\d+):(\d{2})$/);
        if (!time) return false;
        const seconds = Number(time[1]) * 60 + Number(time[2]);
        initialSeconds ??= seconds;
        return seconds <= 300 && seconds > 240 && seconds < initialSeconds;
      }, 'Break countdown starts at ~5 min and advances');
      // Check readiness and click in the same browser turn. Never retry a submitted command.
      await until(
        `(() => {
          if (!transport?.ready || reconnecting || !playbackClock.read().valid || !${shown('#break-end:enabled')})
            return false;
          document.getElementById('break-end').click();
          return true;
        })()`,
        'End break available',
      );
      await waitFor(async () => {
        const feedback = await run(text('.watch-popover.state-error'));
        if (feedback) throw new Error('End break failed: ' + feedback);
        return run(hidden('#break-card'));
      }, 'Ending the break clears its stage card');
      assert.ok(!app.watch.rooms.get(id).activities.has('check'), 'Break ended on the server');
      await run(pressId('room-tools-btn'));
      await until('document.getElementById("room-tools-menu").matches(":popover-open")', 'Tools popover reopens');
      await run(pressId('room-human-check-ask'));
      await until(isOpen('#break-dialog'), 'Readiness check can reopen after a break');
      await run(pressId('break-ask-now'));
      await until(
        '!' + isOpen('#break-dialog') + ' && ' + shown('#human-check-prompt'),
        'Ask now starts a readiness check',
      );
      await run(pressId('human-check-minimize'));
      await until(hidden('#human-check-prompt'), 'Hide keeps the question active');
      await run(pressId('room-tools-btn'));
      await until(shown('#room-human-check-show'), 'Tools offers the active check');
      await run(pressId('room-human-check-show'));
      await until(
        shown('#human-check-prompt') + ' && document.activeElement.id === "human-check-minimize"',
        'The asker can return to the check without focusing Cancel',
      );
      await run(pressId('human-check-clear'));
      await until(hidden('#human-check-prompt'), 'Readiness check cleared');
      await run(pressId('room-tools-btn'));
      await until(
        'document.getElementById("room-tools-menu").matches(":popover-open")',
        'Tools popover opens for Poll',
      );
      await run(pressId('room-poll-btn'));
      await until(isOpen('#poll-dialog'), 'Poll composer opens');
      await run(pressId('poll-submit'));
      await until(
        hasText('#poll-dialog .watch-popover.state-error', 'Enter a poll question') +
          ' && document.activeElement.id === "poll-question"',
        'Missing poll question uses the shared field feedback',
      );
      assert.equal(
        await run(`(() => {
        const row = document.querySelector('#poll-options-inputs input:not([required])');
        row.focus();
        row.value = 'A third option';
        row.dispatchEvent(new Event('input', { bubbles: true }));
        const next = document.querySelector('#poll-options-inputs input:not([required])');
        return row === document.activeElement && row.required && row.value === 'A third option' &&
          next !== row && next?.value === '';
      })()`),
        true,
        'Typing promotes an option in place and leaves a blank row',
      );
      await run(choose('poll-question', 'Which title should we watch after the break?'));
      await run(`(() => {
        for (let i = 0; i < 6; i++) {
          const input = document.querySelectorAll('#poll-options-inputs input')[i];
          input.value = 'Option ' + i + ' with a long title wrapping across multiple lines on a small phone';
          input.dispatchEvent(new Event('input', {bubbles:true}));
        }
      })()`);
      await run(pressId('poll-submit'));
      await until(shown('#poll-close-btn'), 'Host can close a six-choice poll');
      await browser.viewport(host, 320, 568);
      await until(
        'innerWidth <= 320 && ' +
          shown('#poll-scroll-hint') +
          ' && ' +
          reachable('poll-close-btn', 'poll-clear-btn', 'poll-minimize'),
        'Long choices scroll separately from the poll actions',
      );
      await run('document.querySelector("#poll-card-options button:last-child").focus()');
      await until(
        byId('poll-card-options') + '.scrollTop > 0 && ' + reachable('poll-close-btn'),
        'Reaching the last choice keeps the host action in view',
      );
      await run(pressId('poll-close-btn'));
      await until(
        hasText('#poll-card-meta', 'No votes') +
          ' && ' +
          count('#poll-card-options button[aria-disabled=false]') +
          '===6',
        'Closing without votes leaves all six choices available for a host pick',
      );
      await run(pressId('poll-clear-btn'));
      await until(hidden('#poll-card'), 'Poll cleared');
      await browser.viewport(host, 1360, 1000);
      await run(pressId('room-people-open'));
      await until(
        isOpen('#room-settings-dialog') +
          ' && ' +
          shown('#room-settings-content') +
          ' && ' +
          attr('#room-settings-nav [data-section=people]', 'aria-current') +
          '==="true"',
        'Viewers heading opens Room settings -> Viewers',
      );
      await closeSettings();
      await run(pressId('room-settings-open'));
      await until(isOpen('#room-settings-dialog') + ' && ' + shown('#room-settings-content'), 'Lifecycle settings');
      assert.equal(await run(attr('#room-settings-nav [data-section=general]', 'aria-current')), 'true');
      assert.match(await run(text('#room-lifetime-details')), /Created.*Last active/);
      assert.equal(await run(byId('room-keep-empty') + '.checked'), false);
      await run(pressId('room-keep-empty'));
      await until(text('#room-settings-status') + '==="Saved"', 'Keep room saved');
      await run(pressId('room-keep-empty'));
      await until(isOpen('#room-confirm-dialog'), 'Disposable room warning');
      await run(press('#room-confirm-dialog button[value=cancel]'));
      await until(
        byId('room-keep-empty') + '.checked && !' + isOpen('#room-confirm-dialog'),
        'Keep room warning cancelled',
      );
      assert.equal(await run(hidden('#room-member-limit-save')), true);
      await run(choose('room-member-limit', '12'));
      await run(`window.capacityDraft=document.getElementById('room-member-limit');
        capacityDraft.focus({preventScroll:true});
        window.capacityPanel=document.getElementById('room-settings-panels');
        capacityPanel.style.maxHeight='180px';
        capacityPanel.scrollTop+=capacityDraft.getBoundingClientRect().top-capacityPanel.getBoundingClientRect().top-40;
        window.capacityScroll=capacityPanel.scrollTop;
        true`);
      await until('capacityScroll>0 && capacityPanel.scrollTop===capacityScroll', 'Capacity draft scrolled into view');
      await run('refreshState()');
      await until(
        shown('#room-member-limit-save') +
          ' && capacityScroll>0 && capacityPanel.scrollTop===capacityScroll && document.activeElement===capacityDraft && ' +
          byId('room-member-limit') +
          '.value==="12"',
        'Room refresh preserves the focused capacity draft',
      );
      await run('capacityPanel.style.maxHeight="";true');
      await run(pressId('room-member-limit-save'));
      await until(
        hidden('#room-member-limit-save') + ' && ' + hasText('#room-settings-status', 'Saved'),
        'Room capacity saved',
      );
      await run(pressId('room-settings-refresh'));
      await until(
        shown('#room-settings-content') +
          ' && ' +
          text('#room-settings-status') +
          '==="" && ' +
          byId('room-member-limit') +
          '.value==="12"',
        'Saved capacity survives refresh',
      );
      await run(settingsSection('manage') + ';' + pressId('room-transfer-add-host'));
      await until('document.activeElement.id==="room-person-search"', 'Assign host shortcut opens roster search');
      await until(
        shown('#room-settings-share') +
          ' && ' +
          shown('#room-invite-url-input') +
          ' && ' +
          byId('room-invite-url-input') +
          '.value.includes("/join/") && ' +
          shown('#room-invite-reroll'),
        'Roster shows host invite controls',
      );
      await until(enabled('#room-person-search'), 'Host search ready after refresh');
      await run(byId('room-person-search') + '.focus()');
      // Measure the invite after switching panels and scrolling the search field into view.
      await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const inviteBounds = await bounds('room-invite-url-input');
      await run(choose('room-person-search', 'host'));
      await until(shown('#room-person-results [role=option]'), 'Matching room host shown');
      assert.equal(await bounds('room-invite-url-input'), inviteBounds, 'Host results leave Invite in place');
      assert.equal(await run('document.activeElement.id'), 'room-person-search', 'Focus remains in host search');
      await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true
      }))`);
      await until(
        hidden('#room-person-results [role=option]') + ' && ' + isOpen('#room-settings-dialog'),
        'Dismiss only host results',
      );
      assert.equal(await run('document.activeElement.value'), 'host', 'Dismissing results preserves the focused query');
      await run(press('#room-host-disclosure summary'));
      await run(pressId('room-settings-share'));
      await until(
        shown('#room-share-url-input') + ' && ' + byId('room-share-url-input') + '.value.includes("/join/")',
        'Share opens the current invite link',
      );
      await run(pressId('room-share-dismiss'));
      await run(settingsSection('permissions'));
      await until(shown('#room-preset-play-pause[aria-pressed="true"]'), 'Room settings show the same preset');
      await run(byId('room-permission-custom') + '.open=true');
      await run(
        'window.__permBtn=document.querySelector("#room-permissions button[data-role=viewer][data-permission=seek]");window.__permBtn.focus();' +
          pressId('room-settings-refresh'),
      );
      await until(
        text('#room-settings-status') +
          '==="" && ' +
          shown('#room-settings-content') +
          ' && window.__permBtn?.isConnected && document.activeElement===window.__permBtn',
        'Permissions control preserves DOM identity and focus across refresh',
      );
      await run(settingsSection('general'));
      await closeSettings();

      await checkPlaybackReconnect(app.watch, id, run, until);
      await checkPictureInPicture(browser, host, run, until);
      await run(pressId('identity'));
      await until(shown('#account-content') + ' && ' + shown('#admin-mode'), 'Account dialog for Admin mode off');
      await run(pressId('admin-mode'));
      await until(
        attr('#admin-mode', 'aria-checked') + '==="false" && !' + shown('#identity-admin-badge'),
        'Admin mode off updates toggle and hides header shield',
      );
      await run(pressId('account-close'));
      await until(
        '!' + isOpen('#account-dialog') + ' && !' + shown('.library-home-card[data-play=demo]'),
        'Admin mode off hides the sync test video',
      );
      await run(pressId('player-play'));
      await until(pauseSettled, 'Paused');
      await run(seekTo(17));
      await until(pausedAt('0:17'), 'Saved paused position');
      await until(
        text('.queue-now-playing-meta') + '.startsWith(' + text('#time') + ' + " / ")',
        'The queue follows the same playhead after a seek',
      );
      assert.ok(enginePosition(id).paused && Math.abs(enginePosition(id).position - 17) < 0.1, 'server holds 0:17');
      const room = app.watch.rooms.get(id),
        hostPresence = [...room.viewers.values()].find(viewer => viewer.userId === room.saved.creatorId);
      // The host's own player keeps reporting its real sync quality; hold the fixture value instead.
      let pinnedQuality;
      Object.defineProperty(hostPresence, 'syncQuality', {
        configurable: true,
        get: () => pinnedQuality,
        set: () => {},
      });
      const quality = (score, extra = {}) => {
        pinnedQuality = {
          status: 'playing',
          score,
          lastKnownScore: score,
          confidence: 'confident',
          measuredAt: Date.now(),
          lastKnownAt: Date.now(),
          updatedAt: Date.now(),
          mediaVersion: room.mediaVersion,
          streamVersion: hostPresence.streamVersion,
          ...extra,
        };
      };
      const icon = '#room-participants .room-roster-sync-quality';
      quality(0.94);
      await run('refreshState()');
      await until(shown('#room-participants [data-quality=excellent]'), 'Room sync indicator');
      // Capture roster row & focused sync button to verify in-place patching across background updates.
      await run(
        'window.__rosterRow=document.querySelector("#room-participants .room-person");window.__rosterSyncBtn=window.__rosterRow.querySelector(".room-roster-sync-quality");window.__rosterSyncBtn.focus({preventScroll:true})',
      );
      quality(0.78);
      await run('refreshState()');
      await until(attr(icon, 'data-quality') + '==="good"', 'Roster sync patched to good');
      assert.equal(
        await run(
          'document.querySelector("#room-participants .room-person") === window.__rosterRow && document.activeElement === window.__rosterSyncBtn',
        ),
        true,
        'Background roster sync update preserves .room-person DOM identity and activeElement',
      );
      quality(0.94);
      await run('refreshState()');
      await until(shown('#room-participants [data-quality=excellent]'), 'Room sync indicator restored');
      assert.equal(
        await run(attr('#room-participants [data-quality=excellent]', 'aria-label')),
        'Sync details for Demo host: Sync quality: 94% (Excellent)',
      );
      assert.equal(
        await run(
          '(()=>{const row=document.querySelector("#room-participants .room-person"),r=s=>row.querySelector(s)?.getBoundingClientRect();const role=r(".room-roster-role"),name=r(".room-roster-name"),sync=r(".room-roster-sync-quality");if(!role||!name||!sync)return false;const mid=b=>b.top+b.height/2;return role.right<=name.left+1&&name.right<=sync.left+1&&Math.abs(mid(role)-mid(name))<4&&Math.abs(mid(name)-mid(sync))<4;})()',
        ),
        true,
        'role, name and sync quality sit left to right on one roster line',
      );
      quality(1, { confidence: 'provisional', reason: 'awaiting-measurements' });
      await run('refreshState()');
      await until(
        attr(icon, 'aria-label') + '==="Sync details for Demo host: Sync quality: Calibrating"',
        'Unmeasured calibrating badge',
      );
      await run(press(icon));
      await until(
        text('.viewer-telemetry-card .telemetry-score-badge') + '==="Calibrating"',
        'Unmeasured calibrating card',
      );
      await run(
        'window.__telemetryClose=document.querySelector(".telemetry-card-close");window.__telemetryClose.focus()',
      );
      quality(1, { confidence: 'provisional', reason: 'awaiting-measurements', updatedAt: Date.now() - 20000 });
      await run('refreshState()');
      await until(
        attr(icon, 'aria-label') + '==="Sync details for Demo host: Sync quality: No recent sync data"',
        'Unmeasured no-recent-data badge',
      );
      await until(
        text('.viewer-telemetry-card .telemetry-score-badge') +
          '==="No recent sync data" && window.__telemetryClose?.isConnected && document.activeElement===window.__telemetryClose',
        'Unmeasured no-recent-data card preserves DOM identity and focus',
      );
      quality(0.26, { issue: 'out-of-sync', health: { offsetMs: 4 } });
      await run('refreshState()');
      await until(
        hasText('.telemetry-health', 'In sync') + ' && ' + hasText('.telemetry-issue', 'Low sync score'),
        'A low rolling score is separate from the latest aligned offset',
      );
      quality(0.65, { issue: 'stalling' });
      await run('refreshState()');
      await until(
        hasText('.telemetry-issue', 'Recent stalls') +
          ' && !document.querySelector(".telemetry-health") && !/\\d/.test(' +
          text('.telemetry-issue') +
          ')',
        'A warning without health details never invents measurements',
      );
      quality(0.65, { issue: 'stalling', issueAt: Date.now() - 5000 });
      await run('refreshState()');
      await until(
        hasText('.telemetry-issue', 's ago') + ' && ' + attr(icon, 'aria-label') + '.includes("s ago")',
        'A retained warning updates the card and roster even when the score is unchanged',
      );
      await run(press('.telemetry-card-close'));
      await until('!document.querySelector(".viewer-telemetry-card")', 'Telemetry card closed');
      const originalParticipants = app.watch.roomState.participants;
      const longName = 'Alexandra Wellington Morgan Rosewood';
      try {
        app.watch.roomState.participants = function (...args) {
          return originalParticipants.apply(this, args).map(person => ({ ...person, name: longName }));
        };
        await run('refreshState()');
        await until(hasText('#room-participants .room-roster-name', longName), 'Long viewer name');
        await run(press(icon));
        await until(
          hasText('.telemetry-user-name', longName) +
            ' && ' +
            '((n) => n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1)(document.querySelector(".telemetry-user-name"))',
          'Viewer details show the entire name beside role and sync status',
        );
        await run(press('.telemetry-card-close'));
      } finally {
        app.watch.roomState.participants = originalParticipants;
      }
      quality(0.94);
      await run('refreshState()');
      await until(attr(icon, 'data-quality') + '==="excellent"', 'Excellent restored');
      await run(pressId('tracks-open') + ';' + pressId('settings-more'));
      await until(isOpen('#tracks-dialog') + ' && document.activeElement.id==="tracks-close"', 'Full Player settings');
      await until(
        hidden('#audio-track') +
          ' && ' +
          hidden('#audio-mode-group') +
          ' && ' +
          shown('#audio-track-status') +
          ' && ' +
          shown('#audio-output-group'),
        'No available audio leaves the reason and working speaker preferences visible',
      );
      const sample = { id: 'en', language: 'en', codec: 'aac', channels: 2, available: true };
      const originalTracks = hostPresence.media.tracks,
        originalSelection = hostPresence.media.selection;
      try {
        hostPresence.media.tracks = { audio: [sample], subtitles: [] };
        hostPresence.media.selection = { audio: sample };
        await run('refreshState()');
        await until(
          shown('#audio-track') + ' && ' + enabled('#audio-track') + ' && ' + shown('#audio-mode-group'),
          'Track discovery restores audio controls',
        );
      } finally {
        hostPresence.media.tracks = originalTracks;
        hostPresence.media.selection = originalSelection;
        await run('refreshState()');
      }
      await until(hidden('#audio-track'), 'Track controls revert for unavailable media');
      // A server quality downgrade can arrive while the viewer adjusts another setting.
      const hdrTop = byId('hdr-mode-group') + '.getBoundingClientRect().top';
      const beforeNotice = await run(hdrTop);
      hostPresence.media.qualityNotice = 'Your requested quality is unavailable. Playing 720p.';
      await run('refreshState()');
      await until(shown('#quality-status'), 'Quality warning is available in player settings');
      assert.ok(Math.abs((await run(hdrTop)) - beforeNotice) <= 1, 'Quality warning keeps HDR in place');
      await run(pressId('quality-status'));
      await until(shown('.quality-info:popover-open'), 'Quality details open');
      delete hostPresence.media.qualityNotice;
      await run('refreshState()');
      await until(hidden('#quality-status') + ' && ' + hidden('.quality-info'), 'Recovered quality clears its notice');
      assert.ok(Math.abs((await run(hdrTop)) - beforeNotice) <= 1, 'Quality recovery keeps HDR in place');
      await run(press('[data-player-section=subtitles]'));
      await run(byId('subtitle-brightness') + '.focus();refreshState()');
      await until(
        shown('#player-page-subtitles') + ' && document.activeElement.id==="subtitle-brightness"',
        'Player refresh preserves the subtitle section and focus',
      );
      await run(press('[data-player-section=media]'));
      await until(shown('#media-information') + ' && ' + hidden('#player-page-subtitles'), 'Media information section');
      await run(pressId('tracks-close'));

      await run(pressId('room-settings-open'));
      await until(isOpen('#room-settings-dialog') + ' && ' + shown('#room-settings-content'), 'Room settings');
      await run(settingsSection('playback'));
      await until(shown('#room-buffering-policy'), 'Room buffering setting');
      assert.equal(await run(count('#queue-auto-dialog')), 0, 'Playback settings have no auto-queue section');
      await browser.viewport(host, 390, 844);
      assert.equal(
        await run(byId('room-buffering-policy') + '.scrollWidth <= ' + byId('room-buffering-policy') + '.clientWidth'),
        true,
        'the buffering choices fit at phone width',
      );
      await browser.viewport(host, 1360, 1000);
      assert.equal(await run(count('#room-buffering-policy button')), 2);
      assert.equal(await run(attr('#room-buffering-continue', 'aria-pressed')), 'true');
      await run(byId('room-buffering-continue') + '.focus()');
      await browser.key(host, 'End');
      assert.equal(await run('document.activeElement.id'), 'room-buffering-pause');
      assert.equal(await run(attr('#room-buffering-continue', 'aria-pressed')), 'true');
      await browser.key(host, 'Enter');
      await until(text('#room-settings-status') + '==="Saved"', 'Shared buffering setting saved');
      await run('refreshState()');
      await until(
        attr('#room-buffering-pause', 'aria-pressed') + '==="true"',
        'Shared buffering selection survives refresh',
      );
      await run(pressId('room-buffering-continue'));
      await until(text('#room-settings-status') + '==="Saved"', 'Keep playing restored');
      await closeSettings();
      await run(pressId('room-settings-open'));
      await until(shown('#room-settings-content'), 'Room settings reopened');
      await run(settingsSection('people'));
      await until(shown('#room-current-people'), 'Room people settings');
      assert.equal(await run(text('#room-viewer-count')), 'Viewers (1/12)');
      assert.equal(
        await run(count('#room-current-people .room-roster-sync-quality[data-quality=excellent]')),
        1,
        'Room Settings participant list shows sync quality icons for present viewers',
      );
      await run(press('#room-current-people .room-roster-sync-quality'));
      await until(
        shown('#room-settings-dialog .viewer-telemetry-card') +
          ' && ' +
          hasText('#room-settings-dialog .telemetry-score-badge', '94%'),
        'Clicking sync icon in Room Settings opens telemetry card inside dialog',
      );
      await browser.key(host, 'Escape');
      await until('!document.querySelector(".viewer-telemetry-card")', 'Settings telemetry card closed');
      assert.ok(await run(isOpen('#room-settings-dialog')), 'Escape closes only the viewer card');
      await closeSettings();
      delete hostPresence.syncQuality;
      hostPresence.syncQuality = undefined;
      await run('refreshState()');

      await until(shown('#queue-panel'), 'Queue panel visible');
      await until(count('#queue-upcoming-list .queue-entry') + '===0', 'Nothing queued');
      assert.equal(await run(hidden('#queue-up-next')), true, 'Nothing up next shows no count');
      const firstTitle = 'First queued item in the extended anniversary collection, Part one';
      await run('queueUI.add({mediaId:"demo",title:' + JSON.stringify(firstTitle) + ',duration:60})');
      await until(
        count('#queue-upcoming-list .queue-entry') + '===1 && ' + hasText('#queue-up-next', '1 up next'),
        'First queue item added',
      );
      assert.equal(queueOf(id).pendingCount, 1);
      assert.equal(await run(enabled('#next')), true);
      const fullTitle = '#queue-upcoming-list .queue-title-info';
      await until(shown(fullTitle), 'Clipped title has a full-title action');
      await run(press(fullTitle));
      await until(hasText('.queue-title-panel:popover-open', firstTitle), 'Full title distinguishes the episode');
      await run(press(fullTitle));
      await run('queueUI.add({mediaId:"demo",title:"Second queued item",subtitle:"Ep 2",duration:60})');
      await until(
        count('#queue-upcoming-list .queue-entry') + '===2 && ' + hasText('#queue-up-next', '2 up next'),
        'Second queue item added',
      );
      await run(pressId('room-tools-btn'));
      await until(
        'document.getElementById("room-tools-menu").matches(":popover-open")',
        'Tools popover opens for queue poll',
      );
      await run(pressId('room-poll-btn'));
      await run(pressId('poll-fill-queue'));
      await until(
        'Array.from(document.querySelectorAll("#poll-options-inputs input[required]"), input => input.value).join(",") === ' +
          JSON.stringify(firstTitle + ',Second queued item') +
          ' && ' +
          shown('#poll-on-close-group'),
        'Queue fills two media poll options in upcoming order',
      );
      await run(pressId('poll-cancel'));
      await run(
        'window.__reorderedQueueRow=document.querySelectorAll("#queue-upcoming-list .queue-entry")[0];window.__reorderedQueueBtn=window.__reorderedQueueRow.querySelector(".queue-action-down");window.__reorderedQueueBtn.focus({preventScroll:true});window.__reorderedQueueBtn.click()',
      );
      await until(
        'document.querySelectorAll("#queue-upcoming-list .queue-entry-title")[0]?.textContent.includes("Second queued item")',
        'Queue reordered',
      );
      assert.equal(
        await run('document.querySelectorAll("#queue-upcoming-list .queue-entry")[1] === window.__reorderedQueueRow'),
        true,
        'Queue item reorder preserves <article class="queue-entry"> DOM identity',
      );
      await until(hasText('[data-toast="queue-undo"] .watch-toast-title', 'Moved'), 'Undo offered for move');
      const undoShortcut =
        'document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"z",ctrlKey:true,bubbles:true}))';
      const originalRank = 'document.querySelector("#queue-upcoming-list .queue-entry") === window.__reorderedQueueRow';
      await run(pressId('notifications-toggle'));
      await until(count('[data-toast="queue-undo"]') + '===0', 'Muting hides the active Undo notification');
      await run(undoShortcut);
      await until(originalRank, 'Muting after an edit preserves Ctrl+Z');
      await run('window.__reorderedQueueBtn.click()');
      await until(
        'document.querySelectorAll("#queue-upcoming-list .queue-entry")[1] === window.__reorderedQueueRow',
        'Move with notifications muted',
      );
      assert.equal(await run(count('[data-toast="queue-undo"]')), 0);
      await run(undoShortcut);
      await until(originalRank, 'Ctrl+Z restores original rank for an edit made while muted');
      await run(pressId('notifications-toggle'));
      await run('window.__reorderedQueueBtn.click()');
      await until(
        'document.querySelectorAll("#queue-upcoming-list .queue-entry")[1] === window.__reorderedQueueRow',
        'Repeat move',
      );
      await run('document.querySelectorAll(".queue-action-remove")[1].click()');
      await until(
        count('#queue-upcoming-list .queue-entry') + '===1 && ' + hasText('#queue-up-next', '1 up next'),
        'Queue item removed',
      );
      await until(shown('[data-toast="queue-undo"] .watch-toast-action'), 'Undo offered for upcoming item');
      await run(press('[data-toast="queue-undo"] .watch-toast-action'));
      await until(count('#queue-upcoming-list .queue-entry') + '===2', 'Undo restored the upcoming item');
      await run('document.querySelectorAll("#queue-upcoming-list .queue-action-remove")[1].click()');
      await until(count('#queue-upcoming-list .queue-entry') + '===1', 'Restored item can be removed again');
      // The next queue occurrence uses the same demo file. A range change
      // delivered after pointerup still belongs to the previous occurrence.
      await run(byId('timeline') + '.dispatchEvent(new PointerEvent("pointerdown",{isPrimary:true}))');
      await run(pressId('next'));
      await until(hidden('#queue-up-next'), 'Transport next plays queued item');
      await until(enabled('#player-play') + ' && ' + enabled('#timeline'), 'New item controls ready');
      await run(byId('timeline') + '.dispatchEvent(new PointerEvent("pointerup",{isPrimary:true}))');
      await run(seekTo(41));
      await run('refreshState()');
      // The published state snapshot can still hold the previous 0:17 here.
      // Read the current authoritative position, which a seek changes directly.
      assert.ok(app.watch.rooms.get(id).position < 10, 'Old timeline release cannot seek the next item');
      assert.equal(queueOf(id).pendingCount, 0);
      assert.ok(queueOf(id).historyCount >= 1);
      await run(byId('queue-layout') + '.scrollTo({top:0,behavior:"instant"})');
      await until(count('#queue-history-list .queue-history-entry') + '>=1', 'History visible');
      await run(press('#queue-history-list .queue-item-restart'));
      await until(text('#title') + '==="uburoom synchronization test"', 'History restart loaded demo');
      await until(attr('#player-play', 'aria-label') + '==="Pause"', 'History restart playing');
      await run(pressId('player-play'));
      await until(pauseSettled, 'History restart paused');
      await run(seekTo(17));
      await until(pausedAt('0:17'), 'Saved position restored to 17');
      await run(byId('queue-layout') + '.scrollTo({top:0,behavior:"instant"})');
      await until(enabled('#queue-clear-history'), 'Clear history button enabled');
      await run(pressId('queue-clear-history'));
      await until(isOpen('#room-confirm-dialog'), 'Clear history confirmation');
      await run(pressId('room-confirm-yes'));
      await until('!document.querySelector("#queue-history-view .queue-history-entry")', 'History cleared');
      await run(press('.queue-now-playing'));
      await until(byId('queue-autoplay') + '.checked', 'Autoplay default on');
      const autoplay = () => app.watch.roomState.store.get(app.watch.rooms.get(id).roomId).autoplay;
      await until(enabled('#queue-autoplay'), 'Autoplay toggle ready');
      await run(pressId('queue-autoplay'));
      await until(
        hasText('.watch-popover', 'Auto-play saved.') + ' && !' + byId('queue-autoplay') + '.checked',
        'Autoplay off',
      );
      await waitFor(() => autoplay() === false, 'Autoplay off saved');
      await until(enabled('#queue-autoplay'), 'Autoplay toggle ready again');
      await run(pressId('queue-autoplay'));
      await until(byId('queue-autoplay') + '.checked', 'Autoplay on');
      await waitFor(() => autoplay() === true, 'Autoplay on saved');
      await run(press('.library-home-card[data-section="2"][data-tab=library]'));
      await until(text('.library-title') + '==="Queue fixture show"', 'Show library');
      await run(press('.library-open'));
      await until(hasText('.library-detail-actions [data-queue]', 'Add show'), 'Bulk show action');
      assert.equal(
        await run(byId('library-content') + '.scrollWidth <= ' + byId('library-content') + '.clientWidth + 1'),
        true,
        'Show details fit the library',
      );
      await until(
        shown('.library-detail-art .library-art-fallback svg') +
          ' && ' +
          hidden('.library-detail-art .library-art-fallback > span') +
          ' && ' +
          hasText('.library-detail-copy', 'Queue fixture show'),
        'Missing artwork keeps the series heading and shows a glyph in the thumbnail',
      );
      await run(press('.library-detail-actions [data-queue]'));
      await until(isOpen('#queue-bulk-dialog'), 'Bulk options');
      assert.equal(await run(byId('queue-bulk-filter') + '.options[1].textContent'), 'Unfinished by this room');
      await run(pressId('queue-bulk-submit'));
      await until(
        '!' + isOpen('#queue-bulk-dialog') + ' && ' + count('#queue-upcoming-list .queue-entry') + '===2',
        'Bulk excludes Specials',
      );
      await run(press('[data-toast="queue-undo"] .watch-toast-action'));
      await until(count('#queue-upcoming-list .queue-entry') + '===0', 'Undo bulk removes only the added batch');
      await run(press('.library-detail-actions [data-queue]'));
      await until(isOpen('#queue-bulk-dialog'), 'Repeat bulk options');
      await run(pressId('queue-bulk-submit'));
      await until(
        '!' + isOpen('#queue-bulk-dialog') + ' && ' + count('#queue-upcoming-list .queue-entry') + '===2',
        'Restaging a batch after Undo',
      );
      await run(press('.library-tile[data-item="110"] .library-open'));
      await until(hasText('.library-detail-actions [data-queue]', 'Add season'), 'Bulk season action');
      await run(press('.library-detail-actions [data-queue]'));
      await until(isOpen('#queue-bulk-dialog'), 'Season options');
      await run(
        choose('queue-bulk-filter', 'unfinished') +
          ';' +
          byId('queue-bulk-specials') +
          '.checked=true;' +
          pressId('queue-bulk-submit'),
      );
      await until(
        '!' + isOpen('#queue-bulk-dialog') + ' && ' + count('#queue-upcoming-list .queue-entry') + '===3',
        'Unfinished season includes Specials',
      );
      await run(
        '[...document.querySelectorAll(".library-detail-parent-link")].find(item=>item.textContent==="Queue fixture show").click()',
      );
      await until(hasText('.library-detail-actions [data-queue]', 'Add show'), 'Show details restored');
      assert.equal(await run(count('[data-auto-queue]')), 0, 'Media offers no auto-queue source');
      const upcomingIds =
        '[...document.querySelectorAll("#queue-upcoming-list .queue-entry")].map(item=>item.dataset.entryId).sort().join()';
      const bulkIds = await run(upcomingIds);
      const queueOrder =
        '[...document.querySelectorAll("#queue-upcoming-list .queue-entry")].map(item=>item.dataset.entryId).join()';
      const originalOrder = await run(queueOrder);
      const currentBeforeShuffle = queueOf(id).current.id;
      // Undo is offered when the server answers, however long the lists take to load again.
      await run(
        '(()=>{const call=transport.call,lists=new Promise(resolve=>{window.__releaseLists=()=>{transport.call=call;resolve()}});transport.call=function(op,...rest){const sent=call.call(this,op,...rest);return op==="room.queue"||op==="room.history"?lists.then(()=>sent):sent};return true})()',
      );
      await run(pressId('queue-shuffle'));
      await until(hasText('[data-toast="queue-undo"] .watch-toast-title', 'Queue shuffled'), 'Shuffle offers Undo');
      assert.equal(await run(queueOrder), originalOrder, 'Undo is offered before the lists are read again');
      await run('window.__releaseLists();true');
      await until(queueOrder + '!==' + JSON.stringify(originalOrder), 'Shuffled order shown');
      assert.equal(await run(upcomingIds), bulkIds);
      // An undo that could not be saved changed nothing, so the offer comes back.
      const { queue } = app.watch.roomState;
      let failedUndos = 0;
      queue.writeOrder = async () => {
        delete queue.writeOrder;
        failedUndos++;
        throw new Error('Undo write failed');
      };
      await run(press('[data-toast="queue-undo"] .watch-toast-action'));
      await waitFor(() => failedUndos === 1, 'First undo attempt fails');
      await until(
        shown('[data-toast="queue-undo"] .watch-toast-action') +
          ' && [...document.querySelectorAll("[data-toast=queue-undo]")].every(toast=>getComputedStyle(toast).opacity==="1")',
        'Failed undo is offered again',
      );
      await run(press('[data-toast="queue-undo"] .watch-toast-action'));
      await until(queueOrder + '===' + JSON.stringify(originalOrder), 'Undo shuffle restores the original order');
      assert.equal(queueOf(id).current.id, currentBeforeShuffle);
      await browser.viewport(host, 390, 844);
      await until(shown('#section-tab-queue'), 'Phone section tabs');
      await run(pressId('section-tab-queue'));
      if (name === 'chrome') {
        await browser.forcedColors(host, true);
        try {
          await until(
            `matchMedia('(forced-colors: active)').matches && [...document.querySelectorAll('#section-tabs button')].every(tab =>
            getComputedStyle(tab).textDecorationLine.includes('underline') === (tab.id === 'section-tab-queue')
          )`,
            'Only the selected tab has a non-color cue in forced colors',
          );
        } finally {
          await browser.forcedColors(host, false);
        }
      }
      await until(
        attr('#section-tab-queue', 'aria-selected') + '==="true" && ' + shown('#queue-autoplay'),
        'Phone queue tab',
      );
      assert.equal(
        await run(
          '[...document.querySelectorAll("#queue-content > .queue-header > *")].every(el => el.getBoundingClientRect().right <= ' +
            byId('queue-content') +
            '.getBoundingClientRect().right + 1)',
        ),
        true,
        'the queue header fits at phone width',
      );
      await browser.viewport(host, 1360, 1000);
      await run(pressId('queue-clear-queue'));
      await until(isOpen('#room-confirm-dialog'), 'Bulk cleanup confirmation');
      await run(pressId('room-confirm-yes'));
      await until(count('#queue-upcoming-list .queue-entry') + '===0', 'Bulk queue cleared');
      await run(press('[data-toast="queue-undo"] .watch-toast-action'));
      await until(queueOrder + '===' + JSON.stringify(originalOrder), 'Undo clear restores original occurrences');
      await run(pressId('queue-clear-queue'));
      await until(isOpen('#room-confirm-dialog'), 'Repeat clear confirmation');
      await run(pressId('room-confirm-yes'));
      await until(count('#queue-upcoming-list .queue-entry') + '===0', 'Bulk queue cleared again');

      guest = await openPage(browser, config.publicUrl + '/?demo=guest');
      await browser.until(guest, hasText('#identity', 'Demo guest') + ' && transport?.ready', 'Guest login');
      await browser.until(
        guest,
        shown('#lobby-join') + ' && ' + hasText('#lobby-screen', 'Friday room'),
        'Guest sees the room',
      );
      await browser.evaluate(guest, pressId('lobby-join'));
      await browser.until(
        guest,
        text('#options-title') + '==="Friday room" && ' + shown('#player-play'),
        'Viewer joins',
      );
      assert.equal(
        await browser.evaluate(guest, byId('timeline') + '.disabled && !' + byId('player-play') + '.disabled'),
        true,
      );
      assert.equal(await browser.evaluate(guest, byId('next') + '.disabled'), true);
      assert.equal(
        await browser.evaluate(
          guest,
          byId('room-schedule') +
            '.hidden && ' +
            byId('room-sync-spread') +
            '.hidden && !' +
            byId('room-human-check-ask') +
            '.hidden && !' +
            byId('room-tools-btn') +
            '.hidden',
        ),
        true,
        'a viewer with play-pause sees only Readiness check in Tools, not Schedule or Room sync',
      );
      assert.equal(await browser.evaluate(guest, byId('queue-autoplay') + '.disabled'), true);
      await browser.evaluate(guest, pressId('room-people-open'));
      await browser.until(
        guest,
        isOpen('#room-settings-dialog') +
          ' && ' +
          shown('#room-settings-content') +
          ' && ' +
          shown('#room-settings-share') +
          ' && ' +
          hidden('#room-invite'),
        'Non-host Viewers settings keeps Share invite and hides the Invites management box',
      );
      await browser.evaluate(guest, pressId('room-settings-dismiss'));
      await browser.until(guest, '!' + isOpen('#room-settings-dialog'), 'Guest closes Room settings');
      const viewerPermissions = app.watch.rooms.get(id).permissions.viewer;
      assert.equal(viewerPermissions.addQueue || viewerPermissions.editQueue, false);
      // A viewer without seek permission is refused by the server's command engine, not only by a disabled
      // control. execute() is the page's command path; no on-screen control can send a refused seek.
      assert.match(
        await browser.evaluate(
          guest,
          'execute({action:"media.seek.absolute",args:{seconds:2}}).then(()=>"unexpected success",error=>error.message)',
        ),
        /permissions/,
      );
      await waitFor(() => app.watch.rooms.get(id).viewers.size === 2, 'Both viewers');
      await browser.activate(host);
      const guestSync = '#room-participants .room-roster-sync-quality[aria-label*="Demo guest"]';
      await until(shown(guestSync), 'Guest sync details');
      await run(press(guestSync));
      await until(shown('#viewer-info-host-action'), 'Guest host action');
      await run(
        'window.__hostAction=' + byId('viewer-info-host-action') + ';window.__hostAction.focus();refreshState()',
      );
      assert.ok(
        await run('window.__hostAction.isConnected && window.__hostAction===document.activeElement'),
        'Refresh keeps the focused guest action',
      );
      await run(press('.telemetry-card-close'));
      await run(pressId('room-settings-open'));
      await until(shown('#room-settings-content'), 'Room settings for shared buffering');
      await run(settingsSection('playback') + ';' + pressId('room-buffering-pause'));
      await until(text('#room-settings-status') + '==="Saved"', 'Pause for everyone enabled');
      await closeSettings();
      await run(pressId('player-play'));
      await waitFor(
        () => [...room.viewers.values()].every(viewer => viewer.tracking?.previous?.state === 'playing'),
        'Both players reporting playback',
      );
      const video = byId('video');
      const guestUserId = app.registry.identity('discord', subjects.guest).userId;
      const originalList = app.watch.list;
      await browser.until(guest, count('#rooms button') + '===1', 'Guest has the active lobby entry');
      const beforeOmission = await browser.evaluate(guest, video + '.currentTime');
      app.watch.list = function (actor, ...args) {
        return actor.userId === guestUserId ? Promise.resolve([]) : originalList.call(this, actor, ...args);
      };
      try {
        app.watch.changed(room, { lobby: true });
        await browser.until(guest, count('#rooms button') + '===0', 'Guest receives an empty lobby list');
        await browser.until(
          guest,
          hidden('#room-lobby') +
            ' && ' +
            video +
            '.currentTime>' +
            (beforeOmission + 0.5) +
            ' && !' +
            video +
            '.paused',
          'Guest keeps playing through the omission',
        );
      } finally {
        app.watch.list = originalList;
        app.watch.changed(room, { lobby: true });
      }
      await browser.until(guest, count('#rooms button') + '===1', 'Guest gets the lobby entry back');
      // Inject a waiting event and keep the guest below the decoder-ready threshold until recovery.
      await browser.evaluate(
        guest,
        'Object.defineProperty(' +
          video +
          ',"readyState",{configurable:true,get:()=>2});' +
          video +
          '.dispatchEvent(new Event("waiting"));true',
      );
      await until(
        video + '.paused && ' + hasText('#ready-status', 'Demo guest is preparing video'),
        'Host sees which viewer is preparing video',
      );
      await browser.until(guest, video + '.paused', 'Buffering viewer holds at the shared position');
      room.readinessDeadline = performance.now() - 1;
      await app.watch.review(room);
      await until(
        shown('#readiness-choice') + ' && ' + hasText('#readiness-message', 'Demo guest is preparing video'),
        'Preparation reason stays visible in the host choice',
      );
      await browser.viewport(host, 320, 568);
      await run('window.scrollTo(0,0)');
      await until(
        'innerWidth <= 320 && ' + reachable('ready-start', 'ready-wait', 'ready-cancel'),
        'All timeout actions are reachable without scrolling on a small phone',
      );
      await browser.viewport(host, 1360, 1000);
      // Simulate a warm player whose local position has not caught up to the room yet.
      await browser.evaluate(
        guest,
        '(()=>{const v=' +
          video +
          ';const behind=Math.max(0,v.currentTime-3);' +
          'Object.defineProperty(v,"readyState",{configurable:true,get:()=>4});' +
          'Object.defineProperty(v,"currentTime",{configurable:true,get:()=>behind,set:()=>{}});return true;})()',
      );
      await browser.activate(host);
      await run(byId('ready-wait') + '.focus()');
      await until(
        hasText('#readiness-message', 'Demo guest is lining up playback'),
        'Host sees the updated timing reason',
      );
      assert.equal(await run('document.activeElement.id'), 'ready-wait');
      assert.equal(await browser.evaluate(guest, hidden('#readiness-choice')), true);
      await run(pressId('ready-wait'));
      await until(hidden('#readiness-choice'), 'Host extends the wait');
      await browser.evaluate(
        guest,
        'delete ' +
          video +
          '.readyState;delete ' +
          video +
          '.currentTime;' +
          video +
          '.dispatchEvent(new Event("canplay"))',
      );
      await until('!' + video + '.paused', 'Host resumes after the guest buffers');
      await browser.until(guest, '!' + video + '.paused', 'Guest resumes together with host');
      await browser.activate(host);
      await run(pressId('room-tools-btn'));
      await until(
        'document.getElementById("room-tools-menu").matches(":popover-open")',
        'Tools popover opens during playback',
      );
      await run(pressId('room-human-check-ask'));
      await until(isOpen('#break-dialog'), 'Readiness check opens during playback');
      await run(press('#break-dialog [data-minutes="15"]') + ';' + pressId('break-auto-resume'));
      assert.equal(
        await run(
          isOpen('#break-dialog') +
            ' && ' +
            byId('break-custom-minutes') +
            '.value==="15" && ' +
            attr('#break-dialog [data-minutes="15"]', 'aria-pressed') +
            '==="true" && !' +
            video +
            '.paused',
        ),
        true,
        'Selecting 15 min preset leaves dialog open and host playback running',
      );
      assert.equal(
        await browser.evaluate(guest, '!' + video + '.paused && ' + hidden('#break-card')),
        true,
        'Selecting a preset leaves guest playback running with no break card',
      );
      await run(pressId('break-start'));
      await until(
        '!' + isOpen('#break-dialog') + ' && ' + video + '.paused && ' + shown('#break-card'),
        'Start break pauses host playback and opens break card',
      );
      await browser.until(
        guest,
        video +
          '.paused && ' +
          shown('#break-card') +
          ' && ' +
          hasText('#break-card-meta', 'Auto-resume on') +
          ' && (()=>{const m=' +
          text('#break-card-title') +
          '.match(/(\\d+):(\\d{2})$/);if(!m)return false;const s=Number(m[1])*60+Number(m[2]);return s<=900&&s>840;})()',
        'Guest pauses and sees the 15 min intermission countdown with Auto-resume',
      );
      await until(
        byId('break-ready') +
          '.getBoundingClientRect().bottom <= ' +
          byId('break-resume') +
          '.getBoundingClientRect().top && ' +
          hasText('#break-resume', 'for everyone'),
        'Personal responses precede the separate room-wide resume action',
      );
      await run(pressId('break-ready'));
      await until(
        attr('#break-ready', 'aria-pressed') + '==="true" && ' + video + '.paused',
        'Marking myself ready leaves playback paused',
      );
      await run(pressId('break-end'));
      await until(hidden('#break-card'), 'Host ends intermission');
      await browser.until(guest, hidden('#break-card'), 'Guest clears intermission card');
      await until(attr('#player-play', 'aria-label') + '==="Play"', 'Two-viewer fixture paused');
      await browser.viewport(host, 844, 390);
      await run('window.scrollTo(0,0)');
      await until(
        'innerHeight <= 390 && ((r) => r.top >= 0 && r.bottom <= innerHeight && Math.abs(r.width - r.height * 16/9) < 2)(' +
          byId('stage') +
          '.getBoundingClientRect()) && ' +
          reachable('player-play', 'tracks-open', 'fullscreen'),
        'Landscape player preserves the picture and keeps the transport in view',
      );
      await browser.viewport(host, 1360, 1000);
      await run(seekTo(17));
      await until(pausedAt('0:17'), 'Two-viewer fixture restored to 0:17');
      await run(pressId('room-settings-open'));
      await until(isOpen('#room-settings-dialog') + ' && ' + shown('#room-settings-content'), 'Room settings');
      await run(settingsSection('playback') + ';' + pressId('room-buffering-continue'));
      await until(text('#room-settings-status') + '==="Saved"', 'Shared buffering fixture restored');
      await run(settingsSection('manage'));
      await run(
        settingsSection('permissions') +
          ';' +
          byId('room-permission-custom') +
          '.open=true;' +
          press('#room-permissions button[data-role=viewer][data-permission=seek]'),
      );
      await until(text('#room-settings-status') + '==="Saved"', 'Settings save completes');
      await browser.until(guest, '!' + byId('timeline') + '.disabled', 'Viewer seek grant');
      await run(settingsSection('people') + ';' + press('#room-current-people .room-host-promote'));
      await browser.until(
        guest,
        hasText('#room-participants', 'Demo guest') + ' && ' + shown('#room-settings-open'),
        'Assigned host',
      );
      assert.equal(
        await browser.evaluate(
          guest,
          '!document.querySelector("#options-panel .watch-permission-button") && state.capabilities.managePermissions===false',
        ),
        true,
        'the Room panel has no permission controls and a host cannot edit management permissions',
      );
      await until(hasText('#room-current-people', 'Demo guest') + ' && ' + enabled('#room-transfer'), 'Host controls');
      await run(settingsSection('general') + ';' + press('#room-settings-visibility-group [data-value=private]'));
      await until(
        attr('#room-settings-panels', 'aria-busy') + '==="false" && ' + text('#room-settings-status') + '==="Saved"',
        'Private visibility saved',
      );
      await waitFor(() => app.watch.rooms.get(id).visibility === 'private', 'Private cohost room');
      const assertPrivateSelected = async label => {
        assert.equal(
          await run(attr('#room-settings-visibility-group [data-value=private]', 'aria-pressed')),
          'true',
          label + ': private pressed',
        );
        assert.equal(
          await run(attr('#room-settings-visibility-group [data-value=public]', 'aria-pressed')),
          'false',
          label + ': public unpressed',
        );
        assert.equal(
          await run(text('#room-visibility-details')),
          'Hosts and invited viewers can join.',
          label + ': private helper text',
        );
      };
      await assertPrivateSelected('desktop after save');
      await until(enabled('#room-transfer'), 'Transfer still available');
      await browser.viewport(host, 390, 844);
      await closeSettings();
      await run(pressId('room-settings-open'));
      await until(shown('#room-settings-content'), 'Mobile settings reopened');
      await assertPrivateSelected('mobile after reopen');
      assert.equal(
        await run(byId('room-settings-dialog') + '.scrollWidth <= ' + byId('room-settings-dialog') + '.clientWidth'),
        true,
      );
      await browser.viewport(host, 1360, 1000);
      await run(settingsSection('people') + ';' + pressId('room-transfer'));
      await until(isOpen('#room-confirm-dialog'), 'Transfer confirmation');
      const recipient = await run(byId('room-transfer-target') + '.selectedOptions[0].textContent');
      assert.ok(
        recipient && (await run(text('#room-confirm-message'))).includes(recipient),
        'Confirm the selected host before transferring',
      );
      // Reopen in the same task, before the browser dispatches the first dialog's close event.
      await run(`new Promise(resolve => {
        document.getElementById('room-confirm-dialog').addEventListener('close', () => resolve(true), {once:true});
        document.getElementById('room-confirm-cancel').click();
        document.getElementById('room-transfer').click();
      })`);
      await until(isOpen('#room-confirm-dialog'), 'Reopen transfer confirmation');
      assert.notEqual(app.watch.rooms.get(id).saved.creatorId, app.registry.identity('discord', subjects.guest).userId);
      await run(pressId('room-confirm-yes'));
      await until(shown('#room-current-people [aria-label=Host]'), 'Creator transferred');
      await waitFor(
        () => app.watch.rooms.get(id).saved.creatorId === app.registry.identity('discord', subjects.guest).userId,
        'New creator',
      );

      const admin = await openPage(browser, config.publicUrl + '/?demo=guest2');
      await browser.until(admin, enabled('#identity') + ' && transport?.ready', 'Configured administrator');
      assert.equal(await browser.evaluate(admin, shown('#lobby-join')), false);
      await browser.evaluate(admin, pressId('identity'));
      await browser.until(admin, shown('#account-content') + ' && ' + shown('#admin-mode'), 'Admin account dialog');
      assert.equal(await browser.evaluate(admin, attr('#admin-mode', 'aria-checked')), 'false');
      await browser.evaluate(admin, pressId('admin-mode'));
      await browser.until(
        admin,
        attr('#admin-mode', 'aria-checked') +
          '==="true" && ' +
          shown('#identity-admin-badge') +
          ' && ' +
          shown('#lobby-join'),
        'Admin mode private visibility',
      );
      await browser.evaluate(admin, pressId('account-close'));
      await browser.until(admin, '!' + isOpen('#account-dialog'), 'Close admin account dialog');
      await browser.evaluate(admin, pressId('lobby-join'));
      await browser.until(admin, text('#options-title') + '==="Friday room"', 'Admin joins private room');
      await browser.evaluate(admin, pressId('identity'));
      await browser.until(
        admin,
        shown('#account-content') + ' && ' + enabled('#admin-mode'),
        'Admin mode control finishes its preceding update',
      );
      await browser.evaluate(admin, pressId('admin-mode'));
      await browser.until(
        admin,
        attr('#admin-mode', 'aria-checked') + '==="false" && ' + text('#options-title') + '!=="Friday room"',
        'Admin mode off removes private access',
      );
      await browser.evaluate(admin, pressId('account-close'));
      await browser.activate(host);
      await closeSettings();
      await run(pressId('room-settings-open'));
      await until(shown('#room-settings-content'), 'Settings reopened');
      await run(settingsSection('manage'));
      await until(enabled('#room-settings-close-live'), 'Host close rights');
      await run(pressId('room-settings-close-live'));
      await until(isOpen('#room-confirm-dialog'), 'Close confirmation');
      await run(pressId('room-confirm-yes'));
      await until('!' + isOpen('#room-settings-dialog') + ' && ' + shown('#lobby-saved'), 'Room closes for everyone');
      await browser.until(
        guest,
        '!' + byId('room-lobby') + '.hidden && ' + video + '.paused && !' + video + '.hasAttribute("src")',
        'Room close clears guest playback',
      );
      assert.equal(app.watch.rooms.size, 0);
      await run(pressId('saved'));
      await until(count('#saved-kept .saved-room') + '===1', 'The kept room is saved');
      await run(press('#saved-kept .room-actions > button:last-child'));
      await until(
        text('#title') + '==="uburoom synchronization test" && !' + isOpen('#saved-queues-dialog'),
        'Restored media',
      );
      assert.ok(app.watch.rooms.get(id), 'the same room reopened');
      // Reopening loads the saved video before it seeks; under load that takes longer than a page step.
      await until(pausedAt('0:17'), 'Restored paused at 17s', 45000);
      assert.ok(enginePosition(id).paused && Math.abs(enginePosition(id).position - 17) < 0.1);
      await run(pressId('room-settings-open'));
      await until(isOpen('#room-settings-dialog') + ' && ' + shown('#room-settings-content'), 'Settings after reopen');
      await run(settingsSection('manage'));
      await run(pressId('room-settings-close-live'));
      await until(isOpen('#room-confirm-dialog'), 'Second close confirmation');
      await run(pressId('room-confirm-yes'));
      await until(shown('#lobby-saved'), 'Second close');
      await browser.activate(guest);
      // As if nobody had kept it: the video is unfinished, so it can still be kept.
      app.registry.db.prepare('UPDATE watch_rooms SET keepEmpty=0 WHERE id=?').run(id);
      await browser.evaluate(guest, pressId('saved'));
      await browser.until(guest, count('#saved-unfinished .saved-room') + '===1', 'Creator saved room');
      await browser.evaluate(guest, press('#saved-unfinished .room-actions > button'));
      await browser.until(
        guest,
        count('#saved-kept .saved-room') + '===1 && ' + hidden('#saved-unfinished'),
        'Keeping it moves it to Kept',
      );
      assert.equal(app.watch.roomState.store.get(id).keepEmpty, true);
      await browser.evaluate(guest, press('#saved-kept .room-actions > button'));
      await browser.until(guest, '!!document.querySelector(".room-tools-menu:popover-open")', 'Room menu');
      await browser.evaluate(guest, press('.room-tools-menu:popover-open button:last-child'));
      await browser.until(guest, isOpen('#room-confirm-dialog'), 'Delete confirmation');
      await browser.evaluate(guest, pressId('room-confirm-yes'));
      await browser.until(guest, count('#saved-queues-dialog .saved-room') + '===0', 'Room deleted');
      await browser.evaluate(guest, pressId('saved-queues-close'));
      assert.equal(app.watch.roomState.store.list(app.registry.identity('discord', subjects.guest).userId).total, 0);
      await browser.activate(host);
      await run(pressId('create'));
      await until(shown('#room-create'), 'Room creation form ready');
      await browser.viewport(host, 371, 740);
      await until(
        'innerWidth <= 371 && ' +
          reachable('room-create-cancel', 'room-create-settings', 'room-create') +
          ' && ' +
          byId('room-dialog-footer') +
          '.scrollWidth <= ' +
          byId('room-dialog-footer') +
          '.clientWidth',
        'New room actions fit at the compact label breakpoint',
      );
      await run(byId('room-create-cancel') + '.focus()');
      await browser.key(host, 'Tab');
      assert.equal(await run('document.activeElement.id'), 'room-create');
      const createBounds = await bounds('room-create');
      await run(choose('room-create-visibility', 'private'));
      assert.equal(await bounds('room-create'), createBounds, 'Changing visibility hints keeps Start in place');
      await run(choose('room-create-visibility', 'public'));
      await browser.viewport(host, 1360, 1000);
      await run(byId('room-name') + '.value="Full permissions";' + pressId('room-create-settings'));
      await until(isOpen('#room-settings-dialog') + ' && ' + shown('#room-settings-content'), 'More options');
      await run(choose('room-permission-preset', 'queue'));
      await until(text('#room-settings-status') + '==="Updated"', 'Draft permissions');
      await run(pressId('room-settings-primary'));
      await until(text('#options-title') + '==="Full permissions"', 'Full-permission creation');
      const largeRoom = roomByName('Full permissions');
      assert.equal(largeRoom.permissions.viewer.editQueue, true);
      assert.equal(largeRoom.permissions.viewer.deleteRoom, false);
      await app.watch.roomState.queue.addBulk(
        largeRoom.roomId,
        largeRoom.saved.creatorId,
        Array.from({ length: 110 }, (_, i) => ({
          serverId: 'fixture-machine',
          mediaId: String(1000 + i),
          type: 'episode',
          title: 'Paged episode ' + i,
          duration: 60,
        })),
      );
      await run('refreshState()');
      await until(count('#queue-upcoming-list .queue-entry') + '===100', 'First upcoming page');
      await run(pressId('queue-clear-queue'));
      await until(isOpen('#room-confirm-dialog'), 'Confirm clear before loading the rest of the queue');
      assert.equal(await run(text('#room-confirm-title')), 'Clear 110 upcoming videos?');
      await run(press('#room-confirm-dialog button[value=cancel]'));
      await run(
        '[...document.querySelectorAll("#queue-panel button")].find(button=>button.textContent==="Load more upcoming").click()',
      );
      await until(count('#queue-upcoming-list .queue-entry') + '===110', 'Additional upcoming page');
      await run(press('#queue-upcoming-list .queue-entry:last-child .queue-action-next'));
      await until(
        hasText('#queue-upcoming-list .queue-entry:first-child .queue-entry-title', 'Paged episode 109'),
        'Play next moves a later page entry to the front',
      );
      assert.deepEqual(
        app.watch.roomState.queue.list(largeRoom.roomId, { limit: 3 }).items.map(item => item.title),
        ['Paged episode 109', 'Paged episode 0', 'Paged episode 1'],
      );
      await until(shown('[data-toast="queue-undo"] .watch-toast-action'), 'Undo offered for Play next');
      await until(hasText('[data-toast="queue-undo"]', 'Undo with'), 'Play next explains the keyboard shortcut');
      await run(press('[data-toast="queue-undo"] .watch-toast-action'));
      await until(
        hasText('#queue-upcoming-list .queue-entry:first-child .queue-entry-title', 'Paged episode 0'),
        'Undo restores the previous first video',
      );
      assert.equal(app.watch.roomState.queue.pending(largeRoom.roomId)[109].title, 'Paged episode 109');
      // The refresh after Undo returns to one page. A jump from Media must load the target page again.
      await run('queueUI.showQueueEntry(queueUI.upcomingPage(), 109, () => {})');
      await until(
        hasText('#queue-upcoming-list .queue-highlight .queue-entry-title', 'Paged episode 109'),
        'Jump to an upcoming occurrence beyond the loaded rows',
      );
      assert.equal(await run('document.activeElement.matches(".queue-highlight")'), true);
      await run(pressId('queue-up-next'));
      await until(
        'document.activeElement === document.querySelector("#queue-upcoming-list .queue-entry") && ' +
          'Math.abs(document.activeElement.getBoundingClientRect().top - ' +
          byId('queue-layout') +
          '.getBoundingClientRect().top) <= 1',
        'Up next returns focus and scroll to the first entry without starting playback',
      );
      assert.equal(app.watch.roomState.queue.current(largeRoom.roomId), null);
      await run(pressId('create'));
      await until(isOpen('#room-dialog'), 'Suggested room chooser');
      const suggestion = await run(byId('room-name') + '.value');
      assert.match(suggestion, /^Demo host.*’s room$/);
      await run(byId('room-name') + '.value="   ";' + pressId('room-create'));
      await until(text('#options-title') + '===' + JSON.stringify(suggestion), 'Suggested name saved');
      const suggestedRoom = roomByName(suggestion);
      assert.ok(suggestedRoom, 'room saved under the suggested name');
      assert.deepEqual(
        suggestedRoom.permissions,
        defaults,
        'a previous explicit preset does not become the new default',
      );
      // A room link with active media must clear bootstrap state on Leave and return to the lobby.
      await run('queueUI.add({id:"demo",title:"uburoom synchronization test",type:"movie"},{play:true})');
      await until(text('#title') + '==="uburoom synchronization test"', 'Direct-entry room loads media');
      const directRoom = await openPage(
        browser,
        config.publicUrl + '/' + encodeURIComponent(suggestedRoom.slug || suggestedRoom.roomId),
      );
      try {
        await browser.viewport(directRoom, 1360, 1000);
        await browser.activate(directRoom);
        await browser.until(
          directRoom,
          '!document.body.classList.contains("auth-pending") && ' +
            '!document.body.classList.contains("outside-room") && ' +
            '!document.body.classList.contains("idle-player") && ' +
            text('#options-title') +
            '===' +
            JSON.stringify(suggestion) +
            ' && ' +
            shown('#current-room') +
            ' && ' +
            hidden('#room-lobby') +
            ' && ' +
            shown('#close-room'),
          'A room link hydrates into the active room',
        );
        await browser.evaluate(directRoom, pressId('close-room'));
        await browser.until(
          directRoom,
          'location.pathname==="/" && ' +
            'document.body.classList.contains("outside-room") && ' +
            'document.body.classList.contains("idle-player") && ' +
            shown('#room-lobby') +
            ' && ' +
            hidden('#current-room') +
            ' && ' +
            text('#options-title') +
            '==="Room" && ' +
            hidden('#room-share') +
            ' && ' +
            hidden('#room-schedule') +
            ' && ' +
            hidden('#close-room') +
            ' && !' +
            shown('.timeline-row') +
            ' && !' +
            shown('.playback-buttons'),
          'Leaving a directly entered room clears room UI, video controls, and returns to the lobby',
        );
        await browser.evaluate(directRoom, 'transport.interrupt(100);true');
        await browser.until(directRoom, '!transport.ready', 'Direct-entry lobby socket disconnects');
        await browser.until(
          directRoom,
          'transport.ready && !selected && location.pathname==="/" && ' +
            shown('#room-lobby') +
            ' && ' +
            hidden('#current-room'),
          'Reconnecting in the lobby after leaving does not re-enter the left room',
        );
      } finally {
        await browser.closePage?.(directRoom).catch(() => {});
      }
      // Leaving a room from the ending stage must return to the visible lobby.
      await browser.activate(host);
      await run(seekTo(54));
      await until(text('#time') + '.startsWith("0:54")', 'Seek near end before leaving');
      await run(
        'if(document.getElementById("player-play")?.getAttribute("aria-label")==="Play")' + pressId('player-play'),
      );
      await until(shown('#ending-stage') + ' && ' + hidden('#empty-stage'), 'Ending stage shown before leaving room');
      await browser.viewport(host, 390, 844);
      await until(shown('#section-tab-queue') + ' && ' + shown('#ending-browse'), 'Browse media on the ending stage');
      await run(pressId('section-tab-queue'));
      await until(attr('#section-tab-queue', 'aria-selected') + '==="true"', 'Queue selected before browsing');
      await run(byId('ending-browse') + '.focus();true');
      await browser.key(host, 'Enter');
      await until(
        attr('#section-tab-media', 'aria-selected') + '==="true" && ' + shown('#library-panel'),
        'Browse media opens the media tab from the ending stage',
      );
      await browser.viewport(host, 1360, 1000);
      await run(pressId('close-room'));
      await until(
        'document.body.classList.contains("outside-room") && ' +
          hidden('#empty-stage') +
          ' && ' +
          shown('#room-lobby') +
          ' && ' +
          hidden('#ending-stage') +
          ' && !document.getElementById("stage").classList.contains("ending-active") && ' +
          hidden('#close-room'),
        'Leaving a room from the ending stage returns to the visible lobby',
      );
      await run(pressId('lobby-schedule'));
      await until(shown('#night-planner'), 'Watch night planner');
      await until(
        byId('planner-room') + '.value==="new" && ' + hasText('#planner-room', 'invite only'),
        'Without a default room, a night gets its own',
      );
      await checkNightPlanner(run, until);
      await run(choose('planner-name', 'Saturday matinee'));
      await until(enabled('#planner-save'), 'A name alone can be scheduled');
      await run(pressId('planner-save'));
      await until(hasText('#lobby-event-list', 'Saturday matinee'), 'Scheduled night');
      await run(press('#lobby-event-list .night-copy'));
      await until(shown('#lounge-open'), 'Scheduled room opens in the lounge');
      await browser.viewport(host, 320, 568);
      await until(
        `(() => {
          if (innerWidth !== 320) return false;
          const rect = id => document.getElementById(id).getBoundingClientRect();
          const invite = rect('lobby-invite'), gear = rect('tracks-open'), open = rect('lounge-open');
          return invite.width > 0 && gear.width > 0 && invite.right < gear.left &&
            open.height > 0 && open.bottom <= rect('stage').bottom;
        })()`,
        'Lounge actions clear the gear and stay on the stage before scrolling',
      );
      await run(pressId('lounge-back'));
      await browser.viewport(host, 1360, 1000);
      // A resize deliberately closes open menus. Wait for desktop layout
      // and its resize event before asking the user to open one.
      await until(
        'innerWidth===1360 && ' + shown('#lobby-event-list .night-menu-button'),
        'Return to scheduled nights',
      );
      await run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
      for (const keep of [true, false]) {
        // A delayed resize can dismiss the popover. Only opening it is safe to repeat.
        await until(
          act.pressUntil('#lobby-event-list .night-menu-button', shown('.night-menu:popover-open .night-menu-danger')),
          'Night actions',
        );
        await run(press('.night-menu:popover-open .night-menu-danger'));
        await until(
          isOpen('#room-confirm-dialog') + ' && ' + hasText('#room-confirm-message', 'Saturday matinee'),
          'Confirm the intended night',
        );
        if (keep) {
          assert.equal(await run('document.activeElement.value'), 'cancel', 'Enter defaults to keeping the night');
          await browser.key(host, 'Enter');
          await until(
            '!' + isOpen('#room-confirm-dialog') + ' && ' + shown('#lobby-event-list .night-menu-button'),
            'Keeping a night leaves it available',
          );
        } else {
          await run(pressId('room-confirm-yes'));
          await until(
            count('#lobby-event-list .night-menu-button') + '===0',
            'Confirming cancellation removes the night',
          );
        }
      }
      console.log(
        name +
          ': named create, queue add/reorder/remove/next/history/clear, bulk show/Specials, shuffle, autoplay toggle, real natural end/countdown/cancel/advance, viewer policy, host/creator transfer, private cohosts, Admin mode, close/reopen paused at 17s, delete, queue preset without deletion and rendered desktop/phone/theater passed',
      );
    } catch (error) {
      console.error(
        [...app.watch.rooms.values()].map(room => ({
          name: room.name,
          creator: room.saved?.creatorId,
          hosts: room.saved?.hosts,
          revision: room.saved?.revision,
          viewers: room.viewers.size,
        })),
      );
      for (const [label, page] of [
        ['host', host],
        ['guest', guest],
      ]) {
        if (!browser || !page) continue;
        console.error(
          label + ':',
          await browser
            .evaluate(
              page,
              '({url:location.pathname,body:document.body.className,identity:' +
                text('#identity') +
                ',room:' +
                text('#options-title') +
                ',title:' +
                text('#title') +
                ',time:' +
                text('#time') +
                ',play:' +
                attr('#player-play', 'aria-label') +
                ',error:' +
                text('#error') +
                ',settingsStatus:' +
                text('#room-settings-status') +
                ',openDialogs:[...document.querySelectorAll("dialog[open]")].map(d=>d.id),queueTitles:[...document.querySelectorAll("#queue-upcoming-list .queue-entry-title")].map(e=>e.textContent)})',
            )
            .catch(problem => problem.message),
        );
        fs.mkdirSync(EVIDENCE, { recursive: true });
        await browser
          .screenshot(
            page,
            path.resolve(EVIDENCE, 'room-ui-' + name + '-' + (label === 'host' ? '' : 'guest-') + 'failure.png'),
          )
          .catch(() => {});
      }
      throw error;
    } finally {
      await browser?.close();
      await app.close();
    }
    if (!playbackOnly && !activityOnly) await queueAcrossProviders(name);
    if (!playbackOnly && !activityOnly) await defaultRoomEntry(name);
  }
}

const nightAdd = title =>
  `[...document.querySelectorAll('.library-tile')].find(tile => tile.textContent.includes(${JSON.stringify(title)}))?.querySelector('.library-queue-add')`;

/** Media's posters add to and take from the night, and closing it leaves nothing behind. */
async function checkNightPlanner(run, until) {
  // Media keeps the page it was last on; the movies are on Libraries home.
  if (!(await run(byId('library-home') + '.disabled'))) await run(pressId('library-home'));
  for (const title of ['Queue fixture movie 1', 'Queue fixture movie 2']) {
    await until('!!' + nightAdd(title) + '?.dataset.night', 'Night button on ' + title);
    await run(nightAdd(title) + '.click();true');
    await until(nightAdd(title) + '.getAttribute("aria-pressed")==="true"', title + ' is in the night');
  }
  await until(
    count('#planner-titles li') +
      '===2 && ' +
      hasText('#planner-length', '2 titles') +
      ' && ' +
      byId('planner-name') +
      '.value==="Queue fixture movie 1"',
    'The night takes its name and length from its titles',
  );
  await run(nightAdd('Queue fixture movie 1') + '.click();true');
  await until(
    byId('planner-name') + '.value==="Queue fixture movie 2"',
    'The name follows the first title until someone writes one',
  );
  await run(pressId('planner-close'));
  await until(
    '!' + shown('#night-planner') + ' && ' + count('.library-queue-add[data-night]') + '===0',
    'Media goes back to normal',
  );
  await run(pressId('lobby-schedule'));
  await until(
    shown('#night-planner') +
      ' && ' +
      byId('planner-name') +
      '.value==="" && ' +
      count('.library-queue-add[data-night=true]') +
      '===0',
    'Fresh night after discard',
  );
}

async function checkPlaybackReconnect(watch, id, run, until) {
  // The sync test video is on Libraries home only in Admin mode (toggled in Account).
  await run(pressId('identity'));
  await until(shown('#account-content') + ' && ' + shown('#admin-mode'), 'Account dialog for Admin mode');
  await run(pressId('admin-mode'));
  await until(
    attr('#admin-mode', 'aria-checked') + '==="true" && ' + shown('#identity-admin-badge'),
    'Admin mode on with header shield',
  );
  await run(pressId('account-close'));
  await until(
    '!' + isOpen('#account-dialog') + ' && ' + shown('.library-home-card[data-play=demo]'),
    'Sync test video in Admin mode',
  );
  await run(press('.library-home-card[data-play=demo]'));
  await until(text('#title') + '==="uburoom synchronization test"', 'Media load');
  const playingVideo = '!' + byId('video') + '.paused && decodedFrames()>0 && ' + byId('video') + '.currentTime>';
  await until(playingVideo + '0.25', 'First video frames play');
  const lastPosition = await run(byId('video') + '.currentTime');
  const [viewerId, viewer] = [...watch.rooms.get(id).viewers.entries()][0];
  const originalSocket = viewer.watchSocket;
  assert.ok(originalSocket, 'the playing tab is attached to a control socket');
  originalSocket.terminate();
  await waitFor(() => {
    const socket = watch.rooms.get(id)?.viewers.get(viewerId)?.watchSocket;
    return socket && socket !== originalSocket && socket.readyState === 1;
  }, 'The same tab rejoins on a new socket');
  await until('!reconnecting && ' + playingVideo + (lastPosition + 0.25), 'Video advances after reconnect');
}

async function checkPictureInPicture(browser, host, run, until) {
  if (!(await run('!!window.documentPictureInPicture?.requestWindow'))) {
    if (!(await run('!!document.pictureInPictureEnabled')))
      assert.ok(await run(hidden('#pip')), 'No unavailable PiP control');
    return;
  }
  // Native quality counters can advance while frame callbacks are stalled.
  // Require both the video and the player's own callback loop to progress.
  const frames =
    '((q) => q.totalVideoFrames - q.droppedVideoFrames)(document.getElementById("video").getVideoPlaybackQuality())';
  const enter = async () => {
    await until('!!documentPictureInPicture.window?.document.getElementById("stage")', 'Player moved into PiP');
    assert.ok(await run(reachable('pip-return')), 'Return video stays on the room page');
    const pip = await browser.pictureInPicture(host);
    await browser.until(pip, shown('#video') + ' && ' + attr('#pip', 'aria-pressed') + '==="true"', 'PiP video');
    return pip;
  };
  const returned = async () => {
    await until(
      '!documentPictureInPicture.window && ' +
        shown('#video') +
        ' && ' +
        hidden('#pip-placeholder') +
        ' && ' +
        attr('#pip', 'aria-pressed') +
        '==="false" && ' +
        byId('tracks-dialog') +
        '?.open===false',
      'Inline player restored without a stale settings dialog',
    );
    const [decoded, callbacks] = await run('[' + frames + ',videoFrames]');
    await until(
      'transport.ready && !reconnecting && ' + frames + '>' + decoded + ' && videoFrames>=' + (callbacks + 2),
      'Playing with fresh video frame callbacks in the room after PiP',
    );
  };
  const moreSettings = async pip => {
    await browser.click(pip, 'tracks-open');
    await browser.until(pip, shown('#player-settings-menu'), 'Floating player menu');
    await browser.key(pip, 'End');
    await browser.key(pip, 'Enter');
    await browser.until(pip, isOpen('#tracks-dialog') + ' && ' + reachable('tracks-close'), 'Floating settings');
  };

  await run(byId('stage') + '.scrollIntoView({block:"nearest",behavior:"instant"})');
  await browser.click(host, 'pip');
  const pip = await enter();
  await browser.until(pip, frames + '>' + (await browser.evaluate(pip, frames)), 'Video advances in PiP');
  const readFrame = (nativeOnly = false) =>
    run(`new Promise(resolve => {
    const timer = setTimeout(() => { surface.cancelFrame(handle); resolve(null); }, 5000);
    let handle = surface.requestFrame(function onFrame(at, metadata) {
      if (${nativeOnly} && metadata.sampled) {
        handle = surface.requestFrame(onFrame);
        return;
      }
      clearTimeout(timer);
      resolve({ at, expected: metadata.expectedDisplayTime, now: performance.now(),
        sampled: !!metadata.sampled, mediaTime: metadata.mediaTime });
    });
  })`);
  const timing = await readFrame();
  assert.ok(timing, 'PiP presents a frame to the sync clock');
  assert.ok(
    Math.abs(timing.at - timing.now) < 1000 && Math.abs(timing.expected - timing.now) < 1000,
    'PiP frame and display times use the room page clock: ' + JSON.stringify(timing),
  );
  await browser.move(pip, 100, 100);
  await browser.until(pip, enabled('#player-play') + ' && ' + reachable('player-play'), 'PiP controls ready');
  await browser.click(pip, 'player-play');
  await browser.until(pip, pauseSettled + ' && ' + byId('video') + '.paused', 'Pause from PiP');
  assert.ok(
    await browser.evaluate(pip, reachable('pip', 'player-play', 'player-mute', 'tracks-open')),
    'PiP controls fit',
  );
  await browser.evaluate(pip, byId('stage') + '.focus()');
  await browser.key(pip, ' ');
  await browser.until(pip, '!' + byId('video') + '.paused', 'Resume with Space inside PiP');
  await moreSettings(pip);
  await run('refreshState()');
  assert.ok(await browser.evaluate(pip, 'document.activeElement.id==="tracks-close"'), 'PiP keeps settings focus');
  await browser.key(pip, 'Escape');
  await browser.until(pip, '!' + isOpen('#tracks-dialog'), 'Escape closes PiP settings');
  await moreSettings(pip);
  await browser.click(host, 'pip-return');
  await returned();

  await browser.key(host, 'p');
  await enter();
  // Reproduce a lost native callback deterministically without changing the
  // real decoder, its frame timestamps, or its advancing playback clock.
  const loseCallbacks = browser.name === 'chrome' && (await run('typeof VideoFrame === "function"'));
  if (loseCallbacks) {
    await run(`(() => {
      const v = surface.videoElement;
      const native = v.requestVideoFrameCallback;
      v.requestVideoFrameCallback = function (callback) {
        const id = native.call(this, callback);
        this.cancelVideoFrameCallback(id);
        return id;
      };
    })()`);
  }
  // Dispatch from the opener: the PiP target closes on keydown, before automation can release P.
  await run(
    'documentPictureInPicture.window.document.body.dispatchEvent(new KeyboardEvent("keydown", {key:"p",code:"KeyP",bubbles:true}))',
  );
  await returned();
  if (loseCallbacks) {
    const first = await readFrame();
    const second = await readFrame();
    assert.ok(first?.sampled && second?.sampled && second.mediaTime > first.mediaTime, 'Compositor frames advance');
    assert.equal(second.expected, undefined, 'No fabricated native display deadline');
    const [start, count] = await run('surface.videoElement.style.opacity="0"; [surface.currentTime(),videoFrames]');
    await until('surface.currentTime()>' + (start + 0.35), 'Real clock still moves with the picture hidden');
    assert.equal(await run('videoFrames'), count, 'Hidden video earns no sampled frames');
    await run('surface.videoElement.style.opacity=""; delete surface.videoElement.requestVideoFrameCallback');
    // The compositor can paint once more before Chromium delivers the restored native callback.
    assert.ok(Number.isFinite((await readFrame(true))?.expected), 'Native frame timing resumes');
  }

  // Switch real tabs. A visible PiP must still follow the room while the
  // opener is hidden. Closing it leaves the player in a background tab.
  const synced =
    'playbackClock.read().valid && !state.state.paused && !surface.paused() && Math.abs(surface.currentTime()-expected())<0.25';
  const other = await browser.page('about:blank');
  await browser.activate(other);
  await until('document.hidden', 'Room tab is in the background');
  await browser.activate(host);
  await until('!document.hidden && ' + synced, 'Inline playback follows the room after switching tabs');
  await browser.key(host, 'p');
  // Leave this window unattached so automation doesn't change close timing.
  await until('!!documentPictureInPicture.window?.document.getElementById("stage")', 'Player moved back into PiP');
  await run(byId('identity') + '.focus({preventScroll:true})');
  // Firefox reports the opener as visible during PiP and BiDi can wait for
  // it to become hidden before acknowledging an already completed tab switch.
  const watchFromOtherTab = async () => {
    await browser.until(other, '!document.hidden && document.hasFocus()', 'Other tab is in front');
    const background = browser.name === 'firefox' ? '!document.hasFocus()' : 'document.hidden';
    const floating = background + ' && documentPictureInPicture.window?.document.visibilityState==="visible"';
    await until(floating, 'PiP stays visible after switching tabs');
    const [position, callbacks] = await run('[surface.currentTime(),videoFrames]');
    await until(
      floating +
        ' && ' +
        synced +
        ' && surface.currentTime()>' +
        (position + 0.3) +
        ' && videoFrames>=' +
        (callbacks + 2),
      'PiP presents fresh frames in sync with the room while another tab is active',
    );
    await browser.closePictureInPicture(host);
  };
  await Promise.all([browser.activate(other), watchFromOtherTab()]);
  await until(
    'document.hidden && !documentPictureInPicture.window && !!document.getElementById("video")',
    'PiP returns to the hidden room tab',
  );
  await browser.activate(host);
  await until('!document.hidden && ' + synced, 'Foreground video plays in sync after closing PiP');
  await returned();
  assert.equal(await run('document.activeElement.id'), 'identity', 'Closing PiP preserves focus in the room');
}

/** Exercise the mounted Queue with controlled revisions and a late reply through the real transport interface. */
async function queueRefreshRecovery(browser, page, run, until) {
  await run(`(async () => {
    const original = transport.request.bind(transport);
    // The probe stands in for the room's revisions; real room pushes would replace them mid-check.
    const deliver = transport.onMessage;
    transport.onMessage = message => (message.type === 'room' || message.type === 'viewer' ? undefined : deliver(message));
    const prior = state;
    const [queue, history] = await Promise.all(['room.queue', 'room.history'].map(op =>
      original({type:'call', op, roomId: prior.id, args:{limit:100}})));
    const items = Array.from({length:14}, (_, rank) => ({
      ...queue.items[0], id:'refresh-item-'+rank, rank, title:'Refresh item '+rank,
    }));
    const probe = globalThis.queueProbe = {
      reads: [], mode: 'coherent', resyncs: 0, items,
      snapshot(revision, id = prior.id) {
        state = {...prior, id, queueSummary:{...prior.queueSummary, queueRevision:revision}};
        queueUI.render(state.queueSummary);
      },
      base: prior.queueSummary.queueRevision + 10,
    };
    transport.request = async (message, options) => {
      if (message.type === 'resync' && probe.mode === 'ahead') {
        probe.resyncs++;
        throw new Error('Fixture resync failed');
      }
      if (message.type !== 'call' || !['room.queue','room.history'].includes(message.op))
        return original(message, options);
      probe.reads.push(message.roomId);
      if (probe.mode === 'delay') return probe.delayed;
      const revision = state.queueSummary.queueRevision;
      const queueRevision = revision + (probe.mode === 'ahead' ? 1 :
        probe.mode === 'split' && message.op === 'room.history' ? -1 : 0);
      if (probe.mode === 'paged') {
        const mystery = state.queueSummary.mystery;
        const upcoming = message.op === 'room.queue';
        const row = {...probe.items[0], id:message.op + '-' + (message.args.offset || 0)};
        if (message.args.offset) await probe.delayed;
        return {items:mystery ? [] : [row], total:mystery && !upcoming ? 0 : 2, queueRevision,
          ...(upcoming ? {mystery} : {})};
      }
      return message.op === 'room.queue'
        ? {...queue, items: probe.items, total: probe.items.length, queueRevision}
        : {...history, queueRevision};
    };
    probe.snapshot(probe.base);
  })()`);
  await until(
    'document.querySelector("[data-entry-id=refresh-item-13]")?.dataset.stale === "false"',
    'Seed refresh rows',
  );
  await run(`{
    const layout = document.querySelector('.queue-layout');
    const row = document.querySelector('[data-entry-id=refresh-item-3]');
    layout.scrollTop = 300;
    const link = row.querySelector('.queue-entry-title button, button.queue-entry-title, a.queue-entry-title');
    (link || row.querySelector('.queue-action-play'))?.focus({preventScroll:true});
    Object.assign(queueProbe, {layout, row, scroll:layout.scrollTop, focus:document.activeElement});
    queueProbe.reads.length = 0;
    queueProbe.snapshot(queueProbe.base);
  }`);
  assert.equal(
    await run(
      'queueProbe.scroll > 0 && queueProbe.layout.scrollTop === queueProbe.scroll && queueProbe.row.isConnected && queueProbe.focus === document.activeElement && queueProbe.row.contains(queueProbe.focus) && queueProbe.reads.length === 0',
    ),
    true,
    'An unchanged render preserves the scrolled queue and focused action, with no reads',
  );
  await until('document.querySelector(".queue-now-playing").dataset.stuck==="top"', 'Now Playing sticks to the top');
  await run('document.querySelector(".queue-now-playing").click()');
  await until(
    'queueProbe.layout.scrollTop===0 && !document.querySelector(".queue-now-playing").dataset.stuck',
    'Choosing Now Playing brings it to the top',
  );
  await run('queueProbe.layout.scrollTop=queueProbe.scroll;queueProbe.focus.focus({preventScroll:true})');
  await run(`{
    const moved = queueProbe.items[3];
    const reordered = [queueProbe.items[0], moved, queueProbe.items[1], queueProbe.items[2], ...queueProbe.items.slice(4)]
      .map((item, rank) => ({ ...item, rank }));
    queueProbe.items = reordered;
    queueProbe.base += 1;
    queueProbe.snapshot(queueProbe.base);
  }`);
  await until(
    'document.querySelectorAll("#queue-upcoming-list .queue-entry")[1]?.dataset.entryId === "refresh-item-3"',
    'Queue reorder reconciled in place',
  );
  assert.equal(
    await run(
      'document.querySelectorAll("#queue-upcoming-list .queue-entry")[1] === queueProbe.row && queueProbe.focus === document.activeElement && queueProbe.row.contains(queueProbe.focus)',
    ),
    true,
    'Reordering a queue item preserves its <article class="queue-entry"> DOM identity and activeElement',
  );
  await run('queueProbe.reads.length=0;queueProbe.mode="split";queueProbe.snapshot(queueProbe.base+1)');
  await until(shown('.queue-sync-retry'), 'Persistent split shows Retry');
  assert.equal(await run('queueProbe.reads.length'), 4, 'Only two page pairs for a persistent mismatch');
  assert.equal(
    await run(
      'queueProbe.row.isConnected && queueProbe.row.dataset.stale === "true" && queueProbe.row.querySelector(".queue-action-play").disabled',
    ),
    true,
    'The old row remains, with stale commands disabled',
  );
  await run(
    'queueProbe.snapshot(queueProbe.base+1);queueProbe.mode="coherent";document.querySelector(".queue-sync-retry").focus()',
  );
  assert.equal(await run('queueProbe.reads.length'), 4, 'Same revision keeps the failed refresh parked');
  await browser.key(page, 'Enter');
  await until('!document.querySelector(".queue-sync-status")', 'Keyboard Retry recovers the queue');
  assert.equal(await run('document.activeElement.id'), 'queue-layout', 'Retry returns focus to the queue list');
  await run('queueProbe.mode="ahead";queueProbe.reads.length=0;queueProbe.snapshot(queueProbe.base+2)');
  await until(shown('.queue-sync-retry'), 'Failed resync shows Retry');
  assert.deepEqual(await run('[queueProbe.reads.length, queueProbe.resyncs]'), [4, 2]);
  await run('queueProbe.mode="coherent";queueProbe.snapshot(queueProbe.base+3)');
  await until('!document.querySelector(".queue-sync-status")', 'New revision recovers without Retry');
  await run(`queueProbe.mode="delay";queueProbe.reads.length=0;
    queueProbe.delayed=new Promise((resolve,reject)=>{queueProbe.reject=reject});
    queueProbe.snapshot(queueProbe.base+4)`);
  await until('queueProbe.reads.length === 2', 'Old room queue request pending');
  const queueVisible = 'getComputedStyle(document.getElementById("queue-panel")).visibility === "visible"';
  assert.equal(await run(queueVisible), true, 'Background refresh keeps the current queue visible');
  assert.equal(
    await run(
      'queueProbe.mode="coherent";queueProbe.snapshot(queueProbe.base+5,"queue-fixture-room-b");' + queueVisible,
    ),
    false,
    'A new room with entries does not flash an empty queue while its first read is pending',
  );
  await run('queueProbe.reject(new Error("Old room read failed"))');
  await until(
    queueVisible + ' && document.querySelector("[data-entry-id=refresh-item-13]")?.dataset.stale === "false"',
    'New room queue loads after old room error',
  );
  assert.deepEqual(
    await run(
      '[queueProbe.reads.filter(id=>id==="queue-fixture-room-b").length, !!document.querySelector(".queue-sync-status")]',
    ),
    [2, false],
  );

  // Role and Mystery changes leave the revision alone. Both lists have a second page
  // already on its way when a curator loses access to the unrevealed titles.
  await run(`{
    const p = queueProbe;
    p.mode = 'paged';
    p.mask = {count:2, runtime:2};
    p.show = mystery => {
      const hidden = mystery && !mystery.curator ? mystery : null;
      state = {...state, mystery, queueSummary:{...state.queueSummary, mystery:hidden}};
      queueUI.render(state.queueSummary);
    };
    p.delayed = new Promise(resolve => { p.release = resolve });
    queueUI.fetchData(true);
  }`);
  const paged = enabled('.queue-load-more-upcoming') + ' && ' + enabled('.queue-history-older');
  const concealed =
    '!document.querySelector("#queue-upcoming-list .queue-entry, .queue-history-entry, .queue-load-more-upcoming")';
  await until(paged, 'Unmasked queue and history pages');
  await run(`{
    const p = queueProbe;
    p.reads.length = 0;
    p.row = document.querySelector('#queue-upcoming-list .queue-entry');
    p.show({curator:true});
  }`);
  assert.equal(await run('queueProbe.row.isConnected && !queueProbe.reads.length'), true, 'A curator keeps the rows');
  await run(press('.queue-load-more-upcoming') + ';' + press('.queue-history-older'));
  await until('queueProbe.reads.length === 2', 'Both additional pages pending');
  assert.equal(
    await run('queueProbe.show(queueProbe.mask);' + concealed),
    true,
    'Losing curator access clears rows immediately',
  );
  await run('queueUI.fetchData()');
  await run('queueProbe.release(); new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
  assert.equal(await run(concealed), true, 'Late queue and history pages stay hidden');
  await run('queueProbe.show({curator:true})');
  await until(paged, 'Reassigning the curator reloads both lists');
  await run('queueProbe.show(queueProbe.mask); queueUI.fetchData()');
  assert.equal(await run(concealed), true, 'A noncurator sees no unrevealed rows');
  await run('queueProbe.show(null)');
  await until(paged, 'Turning off Mystery restores rows at the same revision');
}

/**
 * A queued video opens in Media from its own server, whatever library is on screen,
 * with no title-only placeholder, followed by queue refresh/recovery checks.
 */
async function queueAcrossProviders(name) {
  const { app, config } = await startFixtureServer({ localLibrary: true });
  let browser, page;
  try {
    browser = await playbackBrowser(name);
    page = await openPage(browser, config.publicUrl + '/?demo=host');
    const run = expression => browser.evaluate(page, expression);
    const until = (expression, label, timeout) => browser.until(page, expression, label, timeout);
    const library = title =>
      '[...document.querySelectorAll(".library-choice")].find(b=>b.textContent.includes(' +
      JSON.stringify(title) +
      ')).click();true';
    const poster = title =>
      '[...document.querySelectorAll(".queue-art-link")].find(n=>n.title.includes(' + JSON.stringify(title) + '))';
    const open = async title => {
      await run(
        '{window.__frames=[];window.__sampling=true;(function f(){if(!window.__sampling)return;const o=document.querySelector(".library-overview");' +
          'window.__frames.push(o.hidden?"hidden":(o.querySelector("h3")?.textContent||"")+"|"+(o.querySelector(".library-meta")?.textContent||""));' +
          'requestAnimationFrame(f)})();' +
          poster(title) +
          '.click()};true',
      );
      await until(
        '!document.querySelector(".library-overview").hidden && !!document.querySelector(".library-overview h3")?.textContent',
        'Media details opened',
      );
      await run('window.__sampling=false;true');
      return {
        frames: [...new Set(JSON.parse(await run('JSON.stringify(window.__frames)')))],
        heading: await run('document.querySelector(".library-overview:not([hidden]) h3")?.textContent'),
        current: await run('document.querySelector(".library-choice[aria-current=page]")?.textContent'),
        error: await run('document.querySelector(".library-error")?.textContent || ""'),
      };
    };
    await browser.viewport(page, 1360, 1000);
    await browser.activate(page);
    await until('!document.body.classList.contains("auth-pending") && transport?.ready', 'Login', 30000);
    await navigatePage(browser, page, config.publicUrl + '/');
    await until(
      'typeof transport!=="undefined" && !document.body.classList.contains("auth-pending") && transport?.ready',
      'Login after reload',
      30000,
    );
    await until(
      'JSON.parse(document.getElementById("watch-bootstrap")?.textContent||"null")?.library?.status===200 && ' +
        'document.querySelectorAll(".library-home-card").length===3',
      'Library cards after a signed-in reload',
      30000,
    );
    await run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
    assert.equal(
      await run('document.querySelectorAll(".library-home-card").length'),
      3,
      'library cards stay once the page has started',
    );
    await run(byId('create') + '.click();true');
    await until(isOpen('#room-dialog'), 'Room chooser');
    await run(byId('room-name') + '.value="Across providers";' + byId('room-create') + '.click();true');
    await until(text('#options-title') + '==="Across providers"', 'Room created', 30000);
    await until(shown('.library-home-card[data-section="film"]'), 'Local library card on Libraries home', 30000);
    await run(byId('search') + '.focus();true');
    await browser.viewport(page, 1100, 840);
    await until(shown('#section-tab-media'), 'Single-column layout');
    assert.ok(
      await run('document.activeElement===' + byId('search') + ' && ' + shown('#search')),
      'Media search retains focus when tabs appear',
    );
    await browser.viewport(page, 1360, 1000);
    await until(hidden('#section-tab-media'), 'Desktop panels');
    await run(dom.q('.library-home-card[data-section="film"]') + '.click();true');
    await until(dom.q('.library-landing') + '.hidden', 'Local library opened from Libraries home', 30000);
    await until(shown('.library-tile .library-title'), 'Local library list', 45000);
    await run(dom.q('.library-tile .library-title') + '.click();true');
    await until(shown('.library-detail-actions .library-queue-add'), 'Local file details', 30000);
    const add = dom.q('.library-detail-actions .library-queue-add');
    await until(
      '["Add and play","Add paused"].includes(' + add + '.textContent.trim())',
      'The first queue action says what will happen to playback',
    );
    await run(add + '.click();true');
    await until(poster('Local Film') + '!==undefined', 'Local file queued');
    await until(hasText('.library-detail-actions [data-play]', 'Now playing'), 'Local file is current');

    // Use a real pointer click. A scripted click would skip the browser's button focus.
    await until(enabled('#captions-toggle'), 'Local subtitles available');
    await run(byId('stage') + '.scrollIntoView({block:"nearest",behavior:"instant"})');
    await browser.click(page, 'fullscreen');
    await until('document.fullscreenElement?.id==="stage"', 'Entered fullscreen');
    await browser.key(page, 'c');
    await until(hasText('.subtitle-cue', 'Fixture caption'), 'C shows subtitles after clicking Fullscreen');
    await browser.key(page, 'c');
    await until(hidden('.subtitle-cue'), 'C hides subtitles in fullscreen');
    // The film stops where the open drawer starts, and fills the screen again without it.
    const edges = `(() => {
      const right = id => Math.round(document.getElementById(id).getBoundingClientRect().right);
      const drawer = Math.round(document.getElementById('drawer').getBoundingClientRect().left);
      return JSON.stringify({ film: right('video'), drawer, screen: innerWidth });
    })()`;
    await browser.click(page, 'drawer-open');
    await until(shown('#drawer'), 'Drawer opens in fullscreen');
    const beside = JSON.parse(await run(edges));
    assert.equal(beside.film, beside.drawer, 'The film ends where the drawer starts');
    assert.ok(beside.film > beside.screen / 2, 'The film keeps the bigger share');
    await browser.click(page, 'drawer-close');
    await until(hidden('#drawer'), 'Drawer closes');
    const alone = JSON.parse(await run(edges));
    assert.equal(alone.film, alone.screen, 'The film fills the screen again');
    await browser.click(page, 'fullscreen');
    await until('!document.fullscreenElement', 'Exited fullscreen');
    await checkPlayerInputs(browser, page, run, until);

    // A second copy changes the queue label.
    await browser.viewport(page, 320, 568);
    await until(shown('#section-tab-media'), 'Phone Media tab');
    await run(pressId('section-tab-media'));
    await until(shown('.library-detail-actions .library-queue-add'), 'Queue action on phone');
    await run(`${add}.scrollIntoView({block:"center",behavior:"instant"});true`);
    await run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
    await run(`{
      const button = ${add}, rect = button.getBoundingClientRect();
      window.queueTarget = () => {
        const after = button.getBoundingClientRect();
        return ["x","y","width","height"].every(key => Math.abs(rect[key] - after[key]) <= 1)
          && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest("button") === button;
      };
      button.click();
    }`);
    await until(shown('.library-queue-position'), 'Local title has a queue position');
    assert.equal(await run('window.queueTarget()'), true, 'Adding a title keeps the same action under the pointer');
    await browser.viewport(page, 1360, 1000);
    await until(shown('[data-toast="queue-undo"] .watch-toast-action'), 'Undo second copy');
    await run(press('[data-toast="queue-undo"] .watch-toast-action'));
    await until(hidden('.library-queue-position'), 'Second copy removed');
    await run(library('TV Shows'));
    await until(shown('.library-tile[data-item="100"] .library-title'), 'TV Shows');
    await run(dom.q('.library-tile[data-item="100"] .library-title') + '.click();true');
    await until(shown('.library-tile[data-item="111"] .library-title'), 'Seasons');
    await run(dom.q('.library-tile[data-item="111"] .library-title') + '.click();true');
    await until(shown('.library-detail-actions [data-queue]'), 'Season details');
    await run(dom.q('.library-detail-actions [data-queue]') + '.click();true');
    await until(isOpen('#queue-bulk-dialog'), 'Add season dialog');
    await run(byId('queue-bulk-submit') + '.click();true');
    await until(poster('Episode 1') + '!==undefined', 'Season queued');
    await run(
      'window.__queueEntry=document.querySelector("#queue-upcoming-list .queue-entry");window.__queueEntry?.focus();refreshState()',
    );
    assert.equal(
      await run('!!window.__queueEntry?.isConnected'),
      true,
      'queue entry keeps DOM identity across refresh',
    );
    assert.ok(
      await run(poster('Local Film') + '.closest("[class*=now-playing]")!==null'),
      'the local file is Now Playing',
    );

    await run(library('TV Shows'));
    await until(shown('.library-tile[data-item="100"]'), 'TV Shows on screen');
    const local = await open('Local Film');
    assert.equal(local.error, '', 'a local Now Playing opens over a Plex library');
    assert.equal(local.heading, 'Local Film');
    assert.equal(local.current, 'Film', 'its own library becomes current');
    assert.ok(
      local.frames.every(frame => frame === 'hidden' || !frame.endsWith('|')),
      'no placeholder frame',
    );

    await run(library('Film'));
    await until(shown('.library-tile .library-title'), 'Film on screen');
    const plex = await open('Episode 1');
    assert.equal(plex.error, '', 'a Plex episode opens over a local library');
    assert.equal(plex.heading, 'Episode 1');
    assert.equal(plex.current, 'TV Shows');
    assert.ok(
      plex.frames.every(frame => frame === 'hidden' || !frame.endsWith('|')),
      'no placeholder frame',
    );
    await run(byId('library-back') + '.click();true');
    await until(
      shown('.library-tile .library-title') + ' && ' + text('.library-choice[aria-current=page]') + '.includes("Film")',
      'Back to Film',
    );
    await queueRefreshRecovery(browser, page, run, until);
    console.log(name + ': queued videos across providers and queue refresh recovery passed');
  } catch (error) {
    if (browser && page) {
      fs.mkdirSync(EVIDENCE, { recursive: true });
      await browser.screenshot(page, path.resolve(EVIDENCE, 'room-ui-' + name + '-queue-failure.png')).catch(() => {});
    }
    throw error;
  } finally {
    await browser?.close();
    await app.close();
  }
}

async function checkPlayerInputs(browser, page, run, until) {
  await run(byId('stage') + '.scrollIntoView({block:"nearest",behavior:"instant"});true');
  await browser.click(page, 'theater');
  await until('document.body.classList.contains("theater")', 'Theater click');
  await browser.key(page, 'c');
  await until(hasText('.subtitle-cue', 'Fixture caption'), 'C after Theater');
  await browser.click(page, 'theater');
  await until('!document.body.classList.contains("theater")', 'Theater off');
  await browser.click(page, 'tracks-open');
  await until('document.querySelector("#player-settings-menu:popover-open") !== null', 'Player settings');
  await browser.key(page, 'Escape');
  await browser.key(page, 'c');
  await until(hidden('.subtitle-cue'), 'C after closing settings');

  // Use the file input and a rendered cue, including a refresh while off.
  await run(`(() => {
    const files = new DataTransfer(), input = document.getElementById('local-subtitle-input');
    files.items.add(new File(['1\\n00:00:00,000 --> 00:00:59,000\\nPersonal cue\\n'], 'local.srt'));
    input.files = files.files;
    input.dispatchEvent(new Event('change'));
    return true;
  })()`);
  await until(hasText('.subtitle-cue', 'Personal cue'), 'Loaded viewer subtitle');
  await browser.key(page, 'c');
  const off = hidden('.subtitle-cue') + ' && ' + attr('#captions-toggle', 'aria-pressed') + '==="false"';
  await until(off, 'Turning off a loaded file updates CC and removes the cue');
  await run('refreshState()');
  await until(enabled('#captions-toggle') + ' && ' + off, 'Viewer subtitle stays off after refresh');
  await browser.click(page, 'captions-toggle');
  await until(hasText('.subtitle-cue', 'Personal cue'), 'CC restores the same viewer subtitle');
  await run(pressId('local-subtitle-clear'));
  await until(hidden('.subtitle-cue'), 'Cleared viewer subtitle');

  await browser.click(page, 'player-volume');
  await browser.key(page, 'm');
  const muted = byId('video') + '.muted';
  await until(muted, 'M after changing the volume');
  await pause(650);
  assert.ok(await run(muted), 'No trailing slider command cancels mute');
  await browser.key(page, 'm');
  await until('!' + muted, 'Unmuted');
}

/**
 * A server with a default room: arriving goes straight in with no lobby, Leave and Rejoin work, a reload
 * goes back in, and someone watching in another room turns arriving into a choice. The main run above
 * covers a server with no default room.
 */
/** Plans a night in the default room, queues something ahead of it, then starts it. */
async function checkQueuedNight(browser, host, viewer) {
  const run = expression => browser.evaluate(host, expression),
    until = (expression, label) => browser.until(host, expression, label);
  const group = '.queue-night[data-night-key]';
  await browser.activate(host);
  await browser.viewport(host, 1360, 943);
  await run(pressId('room-schedule'));
  await until(
    shown('#night-planner') + ' && ' + hasText('#planner-room', 'Main room') + ' && ' + shown('#queue-panel'),
    'A night is planned above the Queue and is in the room it was planned from',
  );
  const movie = nightAdd('Queue fixture movie 1');
  await until('!!' + movie + '?.dataset.night', 'Night button on a poster');
  // Nothing in the planner moves, whatever is chosen. What belongs to the poster itself comes and goes with it.
  const places = `JSON.stringify([...document.querySelectorAll('#night-planner, #night-planner :is(button, select, textarea, input, p)')]
    .filter(e => e.getClientRects().length && !e.closest('li, .planner-art')).map(e => { const r = e.getBoundingClientRect(); return [e.id, r.x, r.y, r.width, r.height].map(v => Math.round(v) || v) }))`;
  // The planner slides in as it opens and the page scrolls to Media; measure once both have stopped.
  await until(
    `(async () => {
      const places = () => ${places};
      const was = places();
      await new Promise(resolve => setTimeout(resolve, 400));
      return places() === was && !document.getElementById('night-planner').getAnimations().length;
    })()`,
    'The planner has settled',
  );
  const before = await run(places);
  await run(movie + '.click();true');
  await until(byId('planner-name') + '.value==="Queue fixture movie 1"', 'The night is named after its first title');
  assert.equal(await run(places), before, 'Adding a title moves nothing');
  for (const selector of [
    '#planner-later',
    '#planner-earlier',
    '#planner-secret',
    '#planner-secret',
    '#planner-days button',
    '#planner-days button:nth-of-type(3)',
  ]) {
    await run(press(selector));
    assert.equal(await run(places), before, selector + ' moves nothing');
  }
  await run(pressId('planner-save'));
  await until(
    '!' +
      shown('#night-planner') +
      ' && ' +
      // Which day it says depends on whether tonight has ended (4 AM).
      hasText(group + ' .queue-night-when', ':') +
      ' && ' +
      count('.queue-night-item') +
      '===1 && ' +
      hasText('#queue-empty-screen', 'Nothing queued before this night'),
    'The night waits below an empty queue',
  );
  await browser.until(viewer, count('.queue-night-item') + '===1', 'Everyone in the room sees the lineup');
  const reminder = attr('#nights-open', 'aria-label') + '.includes("Queue fixture movie 1")';
  await until(reminder, 'The header announces the next watch night even in its open room');
  await browser.until(viewer, reminder, 'The viewer receives the same reminder without reloading');
  await run('execute({action:"media.load",args:{mediaId:"demo",quality:"direct"}});true');
  await until(hasText('.queue-now-playing', 'synchronization test'), 'Something plays before the night');
  await until(count('.queue-night-item') + '===1', 'The night stays put');
  // Today's night has a Start button on the row. Future nights put it in More.
  if (await run(shown('.queue-night-start'))) {
    await run(press('.queue-night-start'));
  } else {
    const menu = '.queue-night .room-tools-menu:popover-open';
    await until(act.pressUntil('.queue-night-more', shown(menu)), 'Night menu');
    await run(
      '[...document.querySelectorAll("' +
        menu +
        ' button:not([hidden])")].find(b=>b.textContent.includes("Start watch night")).click();true',
    );
  }
  await until(
    isOpen('#night-start-dialog') + ' && document.querySelector("#night-start-dialog [value=next]").checked',
    'Starting over a video asks when',
  );
  await run(press('#night-start-dialog button[type="submit"]'));
  await until(
    count(group) + '===0 && ' + hasText('#queue-upcoming-list', 'Queue fixture movie 1'),
    'A started night is the front of the queue',
  );
  await until('!(' + reminder + ')', 'Starting the night clears its reminder');
  await browser.until(viewer, '!(' + reminder + ')', 'The viewer no longer sees the started night as upcoming');
  await run('execute({action:"queue.clear",args:{}}).then(()=>true)');
  // Leave the room as it was found, with nothing on.
  await until(enabled('.queue-current-remove'), 'The current video can be removed');
  await run(press('.queue-current-remove'));
  await until(shown('#empty-stage'), 'Nothing is on again');
}
async function defaultRoomEntry(name) {
  const { app, config, subjects } = await startFixtureServer({
    operator: true,
    settings: { defaultRoom: true, roomCreators: 'members' },
  });
  let browser, page;
  try {
    browser = await playbackBrowser(name);
    page = await openPage(browser, config.publicUrl + '/?demo=guest');
    const run = expression => browser.evaluate(page, expression);
    const until = (expression, label, timeout) => browser.until(page, expression, label, timeout);
    // The room's state has arrived once the viewer count shows; before that, Leave is only painted.
    const inRoom =
      'location.pathname==="/" && ' +
      shown('#close-room') +
      ' && ' +
      hidden('#room-lobby') +
      ' && ' +
      text('#viewers') +
      '.includes("viewer")';
    await until(inRoom, 'Arrival goes straight into the default room');
    await run(pressId('close-room'));
    await until(
      'location.pathname==="/lobby" && ' +
        shown('#room-lobby') +
        ' && ' +
        shown('#nights-panel') +
        ' && ' +
        text('#lobby-join') +
        '==="Join"',
      'Leaving offers Join',
    );
    await run(pressId('lobby-join'));
    await until(inRoom, 'Rejoin goes back in');
    await navigatePage(browser, page, config.publicUrl + '/');
    await until(inRoom, 'Reloading goes back in');
    // Someone else signing in to this tab within a minute doesn't inherit its place in the room.
    await navigatePage(browser, page, config.publicUrl + '/?demo=guest2');
    await until(inRoom + ' && ' + hasText('#identity', 'guest2'), 'Switching accounts in one tab goes back in');

    // Being removed is the same lobby as leaving, saying why, with a notification that stays.
    const other = await openPage(browser, config.publicUrl + '/?demo=host');
    await browser.until(other, text('#viewers') + '.includes("2 viewers")', 'Host joins the default room');
    await checkQueuedNight(browser, other, page);
    const removed = app.registry.identity('discord', subjects.guest2).userId;
    await browser.evaluate(other, 'execute({action:"room.kick",args:{userId:' + JSON.stringify(removed) + '}});true');
    // A background tab holds a dismissed notification until it is in front.
    await browser.activate(page);
    await until(
      shown('#lobby-join') + ' && ' + text('#lobby-note') + '==="You were removed from the room"',
      'Removal offers Rejoin',
    );
    await until('!!document.querySelector("[data-toast=room-removed]")', 'Removal notification');
    await run(pressId('lobby-join'));
    await until(inRoom + ' && !document.querySelector("[data-toast=room-removed]")', 'Rejoin after removal');

    const id = app.watch.roomState.defaultId;
    await run(pressId('close-room'));
    await until(shown('#lobby-join'), 'Left before someone starts another room');
    const userId = app.registry.identity('discord', subjects.host).userId;
    const club = await app.watch.roomState.create({ userId, name: 'Host' }, { name: 'Club' }, async () => true);
    await navigatePage(browser, other, config.publicUrl + '/club');
    await waitFor(() => app.watch.rooms.get(club)?.viewers.size > 0, 'Watching in another room');
    await navigatePage(browser, page, config.publicUrl + '/');
    await until(
      inRoom + ' && ' + shown('#empty-elsewhere') + ' && ' + text('#empty-hint') + '==="1 person in Club"',
      'An empty default room points to where people are',
    );
    await run(pressId('empty-elsewhere'));
    await until('location.pathname==="/club"', 'Join them goes to the busier room');
    assert.ok(app.watch.roomState.store.get(id), 'the default room is still there');
    // Standalone entry pages also need a working route back when there is no provider to sign in with.
    for (const route of ['/auth/handoff', '/auth/lan']) {
      await navigatePage(browser, page, config.publicUrl + route);
      await until(
        'location.pathname===' + JSON.stringify(route) + ' && ' + shown('.handoff-login[href="/"]'),
        'Failed handoff returns to this server',
      );
      assert.equal(await run(hidden('#handoff-switch') + ' && ' + hidden('#handoff-code')), true);
    }
    await navigatePage(browser, page, config.publicUrl + '/account/password');
    await until(hidden('#password-form') + ' && ' + shown('#password-status'), 'Missing password link');
    const { link } = app.localAccounts.create({ username: 'viewer', name: 'Viewer', actor: userId });
    await run('window.initialForm=' + byId('password-form') + ';location.hash=' + JSON.stringify(link.token) + ';true');
    await until(
      shown('#password-new') + ' && !location.hash',
      'Corrected link opens the form and retires its fragment',
    );
    assert.equal(await run('window.initialForm===' + byId('password-form')), true);
    assert.equal(await run(byId('password-username') + '.value'), 'viewer');
    await navigatePage(browser, page, config.publicUrl + '/?demo=host');
    await until(shown('#server-settings-open') + ' && transport.ready', 'Operator ready');
    // Only the disposable operator config is edited. Keep the live server on
    // its original provider so this exercises the saved settings interface.
    for (const folder of ['One', 'Two', 'Three', 'Four'])
      fs.mkdirSync(path.join(path.dirname(config.configFile), folder));
    fs.appendFileSync(
      config.configFile,
      `  - id: shelves
    type: folders
    name: Shelves
    libraries:
      - {id: alpha, name: Alpha, paths: [One, Two]}
      - {id: beta, name: Beta, paths: [Three]}
      - {id: gamma, name: Gamma, paths: [Four]}
`,
    );
    await browser.viewport(page, 320, 568);
    await run(pressId('server-settings-open'));
    await until(shown('#server-rooms-max_open'), 'Saved operator settings');
    await run('[...document.querySelectorAll("#server-settings-rooms tbody button:enabled")].at(-1).focus();true');
    const visibleRoles = `(() => {
        const roles = [...document.querySelectorAll('#server-settings-rooms th[data-permission-role]')];
        return roles.length === 2 && document.activeElement.closest('tbody') && [...roles, document.activeElement].every(el => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
        });
      })()`;
    await until(visibleRoles, 'Both permission roles remain visible with focus on the last control');
    await run('document.activeElement.click();true');
    await until(
      shown('#server-settings-save') + ' && ' + visibleRoles,
      'Editing keeps the focused permission above Save',
    );
    await run(pressId('server-settings-cancel'));
    await run(pressId('server-settings-tab-transcoding'));
    await until(
      `(() => {
        const policy = document.querySelector('#server-settings-transcoding [aria-label="Conversion policy"]');
        const box = policy.getBoundingClientRect();
        const choices = [...policy.querySelectorAll('button')];
        return choices.length > 1 && choices.every(button => {
          const r = button.getBoundingClientRect();
          return r.width >= 40 && r.height >= 40 && r.left >= box.left - 1 && r.right <= box.right + 1 &&
            r.top >= box.top - 1 && r.bottom <= box.bottom + 1 && button.scrollWidth <= button.clientWidth + 1;
        });
      })()`,
      'Conversion choices fit the narrow panel',
    );
    await run(pressId('server-settings-tab-downloads'));
    await run(byId('server-downloads-enabled') + '.focus();' + pressId('server-downloads-enabled'));
    await until(
      reachable(
        'server-downloads-enabled',
        'server-settings-cancel',
        'server-settings-save',
        'server-settings-save-restart',
      ),
      'Pending changes keep both the edited control and all footer actions in reach',
    );
    await browser.viewport(page, 640, 360);
    await until(
      reachable('server-downloads-enabled', 'server-settings-save-restart'),
      'Landscape leaves the field visible above the save actions',
    );
    await run(pressId('server-settings-cancel'));
    await browser.viewport(page, 1360, 1000);
    await run(pressId('server-settings-tab-sources'));
    const edit = '.server-source-row[data-source=shelves] button[aria-label^="Edit "]';
    const grip = '[data-library=alpha] .server-source-library-grip';
    const order = '[...document.querySelectorAll(".server-source-library")].map(e => e.dataset.library).join(",")';
    await until(shown(edit) + ' && ' + enabled(edit), 'Saved folders source');
    await run(press(edit));
    await until(shown(grip), 'Editable library order');
    await run(dom.q('[data-library=alpha] .server-source-path-grip') + '.focus();true');
    await browser.key(page, 'ArrowDown');
    await run(press('[data-library=alpha] li:last-child button[aria-label^="Remove folder"]'));
    assert.ok(
      await run(dom.q('[data-library=alpha] li') + '.dataset.path.endsWith("Two")'),
      'Remove acts on the moved path',
    );
    await run(dom.q(grip) + '.focus();true');
    await browser.key(page, 'ArrowDown');
    await browser.key(page, 'ArrowDown');
    assert.equal(await run(order), 'beta,gamma,alpha');
    await run(pressId('server-source-confirm'));
    await until(shown(edit) + ' && ' + enabled(edit), 'Source saved');
    await run(press(edit));
    await until(shown(grip), 'Reopened folders source');
    assert.equal(await run(order), 'beta,gamma,alpha', 'The saved order matches two keyboard moves');
    await run(pressId('server-source-cancel'));
    await run(dom.q('#server-sources-list .drag-grip') + '.focus();true');
    await browser.key(page, 'ArrowDown');
    await until(
      'document.activeElement === document.querySelector("#server-sources-list [data-source=plex] .drag-grip") && ' +
        enabled(edit),
      'Source grip retains focus through save',
    );
    await browser.key(page, 'ArrowUp');
    await until(
      'document.querySelector("#server-sources-list > :first-child").dataset.source==="plex" && ' + enabled(edit),
      'The next arrow moves the same source back',
    );
    console.log(name + ': default room entry passed');
  } catch (error) {
    if (browser && page) {
      fs.mkdirSync(EVIDENCE, { recursive: true });
      await browser
        .screenshot(page, path.resolve(EVIDENCE, 'room-ui-' + name + '-default-room-failure.png'))
        .catch(() => {});
    }
    throw error;
  } finally {
    await browser?.close();
    await app.close();
  }
}

async function waitFor(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await pause(100);
  }
  throw new Error(label + ' timed out');
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
