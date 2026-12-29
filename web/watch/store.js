// @ts-check
/* Page state shared between the watch modules, by area. Each area is a plain object; modules read
 * and write its fields directly. State owned by one module stays inside that module. */

/**
 * @typedef {{
 *   epoch?: string,
 *   offlineLocal?: boolean,
 *   mediaVersion: string | number,
 *   streamVersion?: string | number,
 *   mediaUrl?: string,
 *   waitingForReady?: boolean,
 *   durable?: boolean,
 *   state: {paused:boolean, duration:number, position:number, volume?:number, muted?:boolean, [field:string]:any},
 *   [field:string]: any
 * }} RoomSnapshot
 * @typedef {{action:string,args?:Record<string,any>}} RoomCommand
 */

/**
 * @typedef {{
 *   transport: import('../watch-transport.js').WatchTransport | undefined,
 *   roomLanes: any,
 *   reconnecting: boolean,
 *   contactStale: boolean,
 *   disconnectGraceTimer: ReturnType<typeof setTimeout> | undefined,
 *   disconnectExtended: boolean,
 *   hlsLoading: Promise<any> | undefined,
 *   discordSdkLoading: Promise<any> | undefined,
 *   sdk: any,
 *   stateRequestSequence: number,
 * }} ConnectionSlice
 */

/**
 * @typedef {{
 *   viewerId: string | undefined,
 *   viewerAccount?: string,
 *   token: string | undefined,
 *   me: any,
 *   config: any,
 *   directRoomEntry: boolean,
 *   pageBootstrap: any,
 *   identityExpiresAt: number,
 *   identityRenewAt: number,
 *   identityRetryAt: number,
 *   identityRenewal: Promise<any> | undefined,
 *   identityGeneration: number,
 *   identityTimer: ReturnType<typeof setTimeout> | undefined,
 *   browserHandoff: any,
 *   browserHandoffTimer: ReturnType<typeof setTimeout> | undefined,
 *   browserVerification: any,
 * }} IdentitySlice
 */

/**
 * @typedef {{
 *   creating: boolean,
 *   switchingRoom: boolean,
 *   knownRooms: any[],
 *   lounge?: {roomId: string, eventKey?: string, view: any},
 *   outside?: {note?: string, action: string},
 *   guestEnded?: boolean,
 *   arrived?: boolean,
 *   roomNameDraft: string | undefined,
 *   roomVisibilityDraft: string | undefined,
 *   roomPermissionDraft: {permissionPreset?: string, permissions?: object} | undefined,
 * }} LobbySlice
 */

/**
 * @typedef {{
 *   selected: string | undefined,
 *   state: RoomSnapshot | undefined,
 *   receivedAt: number | undefined,
 *   pending: boolean,
 *   seekPendingValue: number | undefined,
 *   seekPendingUntil: number,
 *   seekPendingToken: number,
 *   voluntarilyPausedFor: string | null,
 * }} RoomSlice
 */

/**
 * @typedef {{
 *   hls: any,
 *   mediaVersion: number | undefined,
 *   mediaSource: any,
 *   probing: boolean,
 *   readyVersion: number | undefined,
 *   readyPending: boolean,
 *   readyQueued: boolean,
 *   readinessSent: any,
 *   fallbackPending: boolean,
 *   fallbackRetryTimer: ReturnType<typeof setTimeout> | undefined,
 *   hlsRecoveryTimer: ReturnType<typeof setTimeout> | undefined,
 *   hlsRecoveryCount: number,
 *   hlsRecoveryAt: number,
 *   hlsNetworkRetries: number,
 *   hlsNetworkFailure: any,
 *   hlsNetworkInterrupted: boolean,
 *   hlsRefreshPending: boolean,
 *   hlsRefreshVersion: number | undefined,
 *   hlsRefreshTimes: number[],
 *   providerNoticeTimer: ReturnType<typeof setTimeout> | undefined,
 *   providerNoticeShown: boolean,
 *   av1: any,
 *   ubuplayer: any,
 *   localFile: any,
 *   localSidecarSubtitle: any,
 *   localState: {
 *     autoCheckedVersion: number | undefined,
 *     optOutVersion: number | undefined,
 *   },
 *   ubuplayerFailed: any,
 *   localFallbackVersion: number | undefined,
 *   localFallbackAttempts: Set<any>,
 *   fallbackDetail: any,
 *   directProbe: any,
 *   directStartupTimer: ReturnType<typeof setTimeout> | undefined,
 *   directStallTimer: ReturnType<typeof setTimeout> | undefined,
 *   directRecovery: any,
 *   qualityPending: false | object,
 *   heldStream: any,
 *   preparedStream: any,
 *   lastQualityRequest: any,
 * }} StreamSlice
 */

/**
 * @typedef {{
 *   seekDragging: boolean,
 *   playbackError: string,
 *   playbackErrorKind?: string,
 *   autoplayBlocked: boolean,
 *   volumeWanted: number | undefined,
 *   volumeDraft: number | undefined,
 *   volumeTimer: ReturnType<typeof setTimeout> | undefined,
 *   lastVolumeAt: number,
 *   volumeDragging: boolean,
 *   volumePending: boolean,
 *   theater: boolean | undefined,
 *   layout: 'phone' | 'wide' | undefined,
 *   immersive: boolean,
 *   layoutMode: string | undefined,
 *   frameStartedAt: number | undefined,
 *   videoFrames: number,
 *   frameCallback: number | undefined,
 *   pipWindow: Window | null,
 *   observationPending: number,
 *   observationQueued: boolean,
 *   observationSequence: number,
 *   observationBreak: number,
 *   observing: boolean,
 *   playerWaiting: boolean,
 *   syncQualityContext: any,
 *   syncQualityClockRevision: number | undefined,
 *   syncQualityBuffering: boolean,
 *   publishedSyncQualityStatus: string,
 *   publishedSyncQualityConfidence: any,
 *   publishedSyncQualityReason: string | undefined,
 *   lastSyncQualityPublishAt: number,
 *   syncQualitySettleUntil: number,
 *   lastQualityDiagnosticAt: number,
 *   sync: any,
 *   observationClockRevision: number,
 *   lastPresentationBreak: number | undefined,
 *   trackNotice: string,
 *   trackNoticeError: boolean,
 *   trackActionError: string,
 *   trackContext: any,
 *   playerUI: any,
 *   subtitleErrorNotice: any,
 *   subtitleLayout: any,
 *   playbackHealth: any,
 *   lastSyncErrorMs: number | undefined,
 *   choppyToastActive: any,
 *   capabilityProbeVersion: number | undefined,
 *   capabilityProbeKey: string | undefined,
 * }} PlayerSlice
 */

/**
 * @typedef {{
 *   preferredQuality: string,
 *   playerPreferences: any,
 *   syncCorrectionMode: string,
 *   syncPreferenceKey: string | undefined,
 *   syncPreferenceStored: boolean,
 * }} PreferencesSlice
 */

export const store = {
  /**
   * The room connection and its reconnect state.
   * @type {ConnectionSlice}
   */
  connection: {
    transport: undefined,
    roomLanes: undefined,
    reconnecting: false,
    contactStale: false,
    disconnectGraceTimer: undefined,
    disconnectExtended: false,
    hlsLoading: undefined,
    discordSdkLoading: undefined,
    sdk: undefined,
    stateRequestSequence: 0,
  },
  /**
   * Who this tab is: viewer id, sign-in, account and page bootstrap.
   * @type {IdentitySlice}
   */
  identity: {
    viewerId: undefined,
    token: undefined,
    me: undefined,
    config: undefined,
    directRoomEntry: false,
    pageBootstrap: undefined,
    identityExpiresAt: 0,
    identityRenewAt: 0,
    identityRetryAt: 0,
    identityRenewal: undefined,
    identityGeneration: 0,
    identityTimer: undefined,
    browserHandoff: undefined,
    browserHandoffTimer: undefined,
    browserVerification: undefined,
  },
  /**
   * Room lists, the room chooser and drafts outside a room.
   * @type {LobbySlice}
   */
  lobby: {
    creating: false,
    switchingRoom: false,
    knownRooms: [],
    lounge: undefined,
    outside: undefined,
    roomNameDraft: undefined,
    roomVisibilityDraft: undefined,
    roomPermissionDraft: undefined,
  },
  /**
   * The selected room and its last received view.
   * @type {RoomSlice}
   */
  room: {
    selected: undefined,
    state: undefined,
    receivedAt: undefined,
    pending: false,
    seekPendingValue: undefined,
    seekPendingUntil: 0,
    seekPendingToken: 0,
    voluntarilyPausedFor: null,
  },
  /**
   * This viewer's stream: source, delivery, readiness and recovery.
   * @type {StreamSlice}
   */
  stream: {
    hls: undefined,
    mediaVersion: undefined,
    mediaSource: undefined,
    probing: false,
    readyVersion: undefined,
    readyPending: false,
    readyQueued: false,
    readinessSent: undefined,
    fallbackPending: false,
    fallbackRetryTimer: undefined,
    hlsRecoveryTimer: undefined,
    hlsRecoveryCount: 0,
    hlsRecoveryAt: 0,
    hlsNetworkRetries: 0,
    hlsNetworkFailure: undefined,
    hlsNetworkInterrupted: false,
    hlsRefreshPending: false,
    hlsRefreshVersion: undefined,
    hlsRefreshTimes: [],
    providerNoticeTimer: undefined,
    providerNoticeShown: false,
    av1: undefined,
    ubuplayer: undefined,
    localFile: undefined,
    localSidecarSubtitle: undefined,
    localState: {
      autoCheckedVersion: undefined,
      optOutVersion: undefined,
    },
    ubuplayerFailed: undefined,
    localFallbackVersion: undefined,
    localFallbackAttempts: new Set(),
    fallbackDetail: undefined,
    directProbe: undefined,
    directStartupTimer: undefined,
    directStallTimer: undefined,
    directRecovery: undefined,
    qualityPending: false,
    heldStream: undefined,
    preparedStream: undefined,
    lastQualityRequest: undefined,
  },
  /**
   * The local player, its layout and what it reports.
   * @type {PlayerSlice}
   */
  player: {
    seekDragging: false,
    playbackError: '',
    autoplayBlocked: false,
    volumeWanted: undefined,
    volumeDraft: undefined,
    volumeTimer: undefined,
    lastVolumeAt: 0,
    volumeDragging: false,
    volumePending: false,
    theater: undefined,
    /** 'phone' or 'wide' (web/watch/breakpoints.js), mirrored to body[data-layout]. */
    layout: undefined,
    immersive: false,
    layoutMode: undefined,
    frameStartedAt: undefined,
    videoFrames: 0,
    frameCallback: undefined,
    pipWindow: null,
    observationPending: 0,
    observationQueued: false,
    observationSequence: 0,
    observationBreak: 0,
    observing: false,
    playerWaiting: false,
    syncQualityContext: undefined,
    syncQualityClockRevision: undefined,
    syncQualityBuffering: false,
    publishedSyncQualityStatus: 'unknown',
    publishedSyncQualityConfidence: undefined,
    publishedSyncQualityReason: undefined,
    lastSyncQualityPublishAt: 0,
    syncQualitySettleUntil: 0,
    lastQualityDiagnosticAt: 0,
    sync: undefined,
    observationClockRevision: 0,
    lastPresentationBreak: undefined,
    trackNotice: '',
    trackNoticeError: false,
    trackActionError: '',
    trackContext: undefined,
    playerUI: undefined,
    subtitleErrorNotice: undefined,
    subtitleLayout: undefined,
    playbackHealth: undefined,
    lastSyncErrorMs: undefined,
    choppyToastActive: undefined,
    capabilityProbeVersion: undefined,
    capabilityProbeKey: undefined,
  },
  /**
   * Saved viewer choices.
   * @type {PreferencesSlice}
   */
  preferences: {
    preferredQuality: 'direct',
    playerPreferences: undefined,
    syncCorrectionMode: 'speed',
    syncPreferenceKey: undefined,
    syncPreferenceStored: true,
  },
};
