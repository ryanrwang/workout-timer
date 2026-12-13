// --- STATE MANAGEMENT ---
const STATE = {
    groups: [],
    archived: [],
    history: [],
    // Committed workout records. Append-mostly, uniquely id'd, permanent, and
    // synced on their own channel — see the SESSION LOG section below.
    sessions: [],
    deletedSessions: [],
    editingGroupId: null,
    activeWorkout: null,
    // Epoch ms of the last local mutation. Sync compares this against the
    // server's copy so a stale server snapshot can't clobber newer local work.
    updatedAt: 0,
    // groupId -> epoch ms its saved progress was cleared (reset, routine
    // deleted). Without it a merge can't tell "cleared here" from "never
    // existed here", and the other device's older snapshot would come back.
    progressCleared: {},
};

// Date.now() alone collides when two items are created in the same
// millisecond (rapid "+ Add", or an import loop). Group ids are localStorage
// keys and hash-route segments, and will become foreign keys for workout
// history, so they have to be genuinely unique. Base36 keeps them URL-safe.
function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// A single workout session is capped at 12h; a startedAt older than that is a
// leftover from an abandoned session, not a workout still in progress.
const MAX_SESSION_MS = 12 * 60 * 60 * 1000;

// Mirrors $MAX_PAYLOAD_BYTES in api.php. Checked before sending so an
// oversized payload reports itself rather than dying as a silent 413.
const MAX_SYNC_BYTES = 1048576;

const SYNC = {
    token: null,
    name: null,
    code: null,        // access code, shown in Cloud Sync — the login for other devices
    enabled: false,
    _saveTimeout: null,
    _dirty: false,     // unsaved local changes the server hasn't acknowledged
    _inFlight: false,  // a syncSave fetch is currently running
    _pulling: false,   // a background syncPull is running
    // Persisted in `syncState` (see loadSyncState):
    serverAt: null,    // the server copy's updatedAt as this device last saw it
    mainEdited: false, // routines/archive/history changed here since the last confirmed save
    known: false,      // syncState existed — false on a device's first run of this build
};

// How often an open, visible app checks for changes made on another device.
const SYNC_POLL_MS = 15000;
// Cleared-progress markers only need to outlive any device's stale snapshot.
const PROGRESS_CLEARED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// --- DOM ELEMENTS ---
const views = {
    home: document.getElementById('view-home'),
    edit: document.getElementById('view-edit'),
    workout: document.getElementById('view-workout'),
    stats: document.getElementById('view-stats')
};

// Home View
const groupsList = document.getElementById('groups-list');
const createGroupBtn = document.getElementById('create-group-btn');
const backupBtn = document.getElementById('backup-btn');

// Edit View
const editViewTitle = document.getElementById('edit-view-title');
const groupNameInput = document.getElementById('group-name-input');
const editExerciseList = document.getElementById('edit-exercise-list');
const addExerciseBtn = document.getElementById('add-exercise-btn');
const cancelEditBtn = document.getElementById('cancel-edit-btn');

// Exercise Modal
const exerciseModal = document.getElementById('exercise-modal');
const modalTitle = document.getElementById('modal-title');
const saveExModalBtn = document.getElementById('save-ex-modal');
const cancelExModalBtn = document.getElementById('cancel-ex-modal');
const deleteExModalBtn = document.getElementById('delete-ex-modal');
const exInputs = {
    name: document.getElementById('ex-name'),
    link: document.getElementById('ex-link'),
    tool: document.getElementById('ex-tool'),
    weight: document.getElementById('ex-weight'),
    unit: document.getElementById('ex-unit'),
    sets: document.getElementById('ex-sets'),
    reps: document.getElementById('ex-reps'),
    rest: document.getElementById('ex-rest'),
    betweenRest: document.getElementById('ex-between-rest')
};

// Backup Modal
const backupModal = document.getElementById('backup-modal');
const closeBackupBtn = document.getElementById('close-backup');
const exportBtn = document.getElementById('export-btn');
const importFile = document.getElementById('import-file');

// History Modal
const historyModal = document.getElementById('history-modal');
const historyList = document.getElementById('history-list');
const closeHistoryBtn = document.getElementById('close-history');
const clearHistoryBtn = document.getElementById('clear-history');
const viewHistoryBtn = document.getElementById('view-history-btn');

// Workout View
const activeTimerDisplay = document.getElementById('active-timer');
const actionBtn = document.getElementById('action-btn');
const currentExName = document.getElementById('wh-exercise-name');
const currentExMeta = document.getElementById('wh-exercise-meta');
const currentExThumb = document.getElementById('current-exercise-thumb');
const currentExLink = document.getElementById('current-exercise-link');
const whThumb = document.getElementById('wh-thumb');
const targetRepsDisplay = document.getElementById('target-reps-display');
const setsContainer = document.getElementById('sets-container');
const prevExerciseNav = document.getElementById('prev-exercise-nav');
const nextExerciseNav = document.getElementById('next-exercise-nav');
const exercisePills = document.getElementById('exercise-pills');
const workoutHeaderEl = document.getElementById('workout-header');

// Sync DOM
const syncIndicator = document.getElementById('sync-indicator');
const syncModal = document.getElementById('sync-modal');
const syncGuestSection = document.getElementById('sync-guest');
const syncLoggedInSection = document.getElementById('sync-logged-in');
const syncError = document.getElementById('sync-error');

// --- INIT & PERSISTENCE ---

function init() {
    loadData();
    loadSessionLog();
    migrateSessionLog();
    // A workout abandoned by closing the tab leaves a snapshot behind and
    // nothing else. Catch those before they're overwritten by the next run.
    sweepStaleProgress();
    renderHome();
    checkSyncAuth().then(() => restoreFromHash());
}

// Flush any pending sync when the tab is closing or being hidden.
// beforeunload alone is unreliable on iOS Safari, where pagehide and
// visibilitychange->hidden are the events that actually fire on close.
function flushPendingSync() {
    if (!SYNC.enabled) return;

    // sendBeacon can't set headers, so pass token as query param
    const beaconUrl = (action) => SYNC.token
        ? 'api.php?action=' + action + '&token=' + encodeURIComponent(SYNC.token)
        : 'api.php?action=' + action;

    // Browsers cap the total bytes queued for beacons (Chrome: 64 KB) and
    // return false when refused. Ignoring that return value is how a flush
    // fails silently and a finished workout is lost — report it instead. The
    // session log is deliberately NOT part of this payload, which is what
    // keeps it comfortably under the ceiling however long you train.
    if (SYNC._dirty || SYNC._saveTimeout || SYNC._inFlight) {
        clearTimeout(SYNC._saveTimeout);
        SYNC._saveTimeout = null;
        SYNC._dirty = false;
        SYNC._inFlight = false;
        const payload = JSON.stringify(buildSyncPayload());
        // No response comes back, so a stale beacon is just refused; the next
        // pull sees the server moved on and merges instead
        const saveUrl = beaconUrl('save') + (SYNC.serverAt !== null ? '&base=' + SYNC.serverAt : '');
        if (!navigator.sendBeacon(saveUrl, payload)) {
            SYNC._dirty = true; // retry on next change rather than dropping it
            console.warn('Sync flush refused by the browser (payload ' + payload.length + ' bytes) — changes kept for the next save.');
        }
    }

    // Sessions ride their own endpoint and only carry what changed, so this
    // stays a few hundred bytes even after years of training.
    if (hasPendingSessionWork()) {
        clearTimeout(SESSION_SYNC.timeout);
        SESSION_SYNC.timeout = null;
        const push = JSON.stringify(buildSessionPush());
        // Pending ids are only cleared on a confirmed response, and a beacon
        // has none — so leave them set. The merge is keyed by id and skips
        // anything not strictly newer, making a duplicate push a no-op.
        if (!navigator.sendBeacon(beaconUrl('sessions'), push)) {
            console.warn('Session flush refused by the browser — will retry on next sync.');
        }
    }
}

window.addEventListener('beforeunload', flushPendingSync);
window.addEventListener('pagehide', flushPendingSync);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingSync();
});

// --- HASH-BASED STATE MANAGEMENT ---

let _programmaticHashChanges = 0;

function updateHash(hash) {
    // Assigning location.hash a value equal to the current one fires NO
    // hashchange event. Incrementing the counter in that case leaks a
    // decrement that swallows a later genuine back-button press, so skip.
    const target = String(hash).replace(/^#/, '');
    const current = window.location.hash.replace(/^#/, '');
    let decoded = current;
    try { decoded = decodeURIComponent(current); } catch (e) { /* malformed escape */ }
    if (target === current || target === decoded) return;
    // Track programmatic hash changes by count to avoid race conditions
    _programmaticHashChanges++;
    window.location.hash = target;
}

function restoreFromHash() {
    const hash = window.location.hash.replace('#', '');
    if (!hash || hash === 'home') return;

    const parts = hash.split('/');
    let restored = false;

    if (parts[0] === 'edit' && parts[1]) {
        const groupId = parts[1];
        const group = STATE.groups.find(g => g.id === groupId);
        if (group) {
            restored = true;
            STATE.editingGroupId = groupId;
            startEditing(true); // true = skip hash update (already set)

            // Also restore exercise modal if specified
            if (parts[2] === 'ex' && parts[3] !== undefined) {
                const exIdx = parseInt(parts[3]);
                if (exIdx >= 0 && exIdx < tempExercises.length) {
                    openExerciseModal(exIdx, true);
                }
            }
        }
    } else if (parts[0] === 'stats') {
        // Must flip `restored`, or the fallback below strips the hash and a
        // reload or a shared link lands on home instead
        restored = true;
        openStats(true);
    } else if (parts[0] === 'workout' && parts[1]) {
        const groupId = parts[1];
        const group = STATE.groups.find(g => g.id === groupId);
        if (group && group.exercises.length > 0) {
            restored = true;
            window.startWorkout(groupId, true);
        }
    }

    // Hash named a routine that no longer exists (deleted/shared stale link).
    // Strip it without firing hashchange or touching the programmatic counter.
    if (!restored) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
}

window.addEventListener('hashchange', () => {
    if (_programmaticHashChanges > 0) {
        _programmaticHashChanges--;
        return;
    }

    const hash = window.location.hash.replace('#', '');
    if (!hash || hash === 'home') {
        // Mirror the app-title cleanup: browser-back from an active workout
        // must stop the interval and clear the workout, or a 100ms timer keeps
        // running on the home view and a mid-rest chime can fire there.
        if (STATE.activeWorkout) {
            clearInterval(workoutTimerInterval);
            STATE.activeWorkout = null;
        }
        closeModal(exerciseModal);
        switchView('home', true);
        renderHome();
    } else {
        restoreFromHash();
    }
});

// Wrapper: localStorage.setItem that won't throw on quota-exceeded or
// private-mode failures (data still lives in STATE / on the sync server)
function safeSetItem(key, value) {
    try {
        localStorage.setItem(key, value);
        return true;
    } catch (e) {
        console.warn('localStorage write failed:', key, e);
        return false;
    }
}

function loadData() {
    const data = localStorage.getItem('workoutTimerData');
    if (data) {
        let parsed;
        try {
            parsed = JSON.parse(data);
        } catch (e) {
            // Corrupted blob — start empty rather than bricking init(); the
            // first saveData() overwrites it, so don't delete (keep for forensics)
            console.warn('Corrupted workoutTimerData, starting with empty state:', e);
            return;
        }
        if (parsed && typeof parsed === 'object') {
            STATE.groups = parsed.groups || [];
            STATE.archived = parsed.archived || [];
            STATE.history = parsed.history || [];
            STATE.updatedAt = parsed.updatedAt || 0;
            STATE.progressCleared = (parsed.progressCleared && typeof parsed.progressCleared === 'object') ? parsed.progressCleared : {};
        }
    }
    loadSyncState();
}

function loadSyncState() {
    try {
        const s = JSON.parse(localStorage.getItem('syncState'));
        if (s && typeof s === 'object') {
            SYNC.serverAt = typeof s.serverAt === 'number' ? s.serverAt : null;
            SYNC.mainEdited = !!s.mainEdited;
            SYNC.known = true;
        }
    } catch (e) { /* missing or corrupt — treated as a first run */ }
}

function persistSyncState() {
    SYNC.known = true;
    safeSetItem('syncState', JSON.stringify({ serverAt: SYNC.serverAt, mainEdited: SYNC.mainEdited }));
}

// Local changes the server hasn't confirmed. updatedAt moves on every local
// change and is set to the server's value whenever the two agree.
function hasUnsyncedLocal() {
    return SYNC.serverAt === null || STATE.updatedAt !== SYNC.serverAt;
}

// Write the blob as it stands, leaving updatedAt alone. Bookkeeping writes use
// this directly: marking local as newer when nothing the user did changed
// would make the next startup pull push this copy over a newer one elsewhere.
function persistData() {
    safeSetItem('workoutTimerData', JSON.stringify({
        groups: STATE.groups,
        archived: STATE.archived,
        history: STATE.history,
        progressCleared: STATE.progressCleared,
        updatedAt: STATE.updatedAt
    }));
}

function saveData() {
    STATE.updatedAt = Date.now();
    if (!SYNC.mainEdited) {
        SYNC.mainEdited = true;
        persistSyncState();
    }
    persistData();
    debouncedSyncSave();
}

// Bump the local clock without rewriting groups/archived/history — used by the
// progress writers, which change synced state but not the main data blob.
function touchUpdatedAt() {
    STATE.updatedAt = Date.now();
    persistData();
}

function saveWorkoutProgress() {
    if (!STATE.activeWorkout) return;
    const { group, exIndex, setIndex, startedAt, completedSets, completedRests, completedSetDurations, completedRestDurations, sessionId } = STATE.activeWorkout;
    // The baseline only ever falls: undoing a set (Reset Set, Back) lowers the
    // bar this run has to clear, so redoing that work still counts as a session.
    const doneNow = completedSets.reduce((n, a) => n + (a ? a.length : 0), 0);
    STATE.activeWorkout.baselineSets = Math.min(STATE.activeWorkout.baselineSets || 0, doneNow);
    const timestamp = Date.now();
    // What this device last wrote — a synced snapshot newer than this came
    // from the other device, and the open workout follows it
    STATE.activeWorkout.savedAt = timestamp;
    safeSetItem('workoutProgress_' + group.id, JSON.stringify({
        exIndex, setIndex, startedAt, completedSets, completedRests, completedSetDurations, completedRestDurations,
        // Carried through so a write while the workout is still live can't drop
        // the commit marker and cause the session to be logged a second time
        sessionId: sessionId || null,
        baselineSets: STATE.activeWorkout.baselineSets,
        timestamp
    }));
    touchUpdatedAt();
    debouncedSyncSave();
}

function loadWorkoutProgress(groupId) {
    const data = localStorage.getItem('workoutProgress_' + groupId);
    if (!data) return null;
    try {
        return JSON.parse(data);
    } catch (e) {
        // Corrupted progress — callers all null-guard, so home still renders
        console.warn('Corrupted workout progress for', groupId, e);
        return null;
    }
}

function clearWorkoutProgress(groupId) {
    localStorage.removeItem('workoutProgress_' + groupId);
    const now = Date.now();
    STATE.progressCleared[groupId] = now;
    Object.keys(STATE.progressCleared).forEach(id => {
        if (now - STATE.progressCleared[id] > PROGRESS_CLEARED_TTL_MS) delete STATE.progressCleared[id];
    });
    touchUpdatedAt();
    debouncedSyncSave();
}

// Saved progress is a snapshot of a routine as it was at the time. The routine
// can gain, lose, resize, or reorder exercises afterwards, but every consumer
// (startWorkout, updateWorkoutUI, the action button, renderHome) assumes the
// progress arrays are parallel to group.exercises. An unreconciled snapshot
// throws — a shorter completedSets kills the action button on the new
// exercise, and an out-of-range exIndex makes the routine refuse to open at
// all. Normalize on every read so those arrays are always exactly parallel.
function reconcileProgress(group, saved) {
    const exCount = group.exercises.length;
    const src = (saved && typeof saved === 'object') ? saved : {};

    const toLength = (value, make) => {
        const out = Array.isArray(value) ? value.slice(0, exCount) : [];
        while (out.length < exCount) out.push(make());
        return out;
    };

    const completedSets = toLength(src.completedSets, () => []);
    const completedRests = toLength(src.completedRests, () => []);
    const completedSetDurations = toLength(src.completedSetDurations, () => ({}));
    const completedRestDurations = toLength(src.completedRestDurations, () => ({}));

    group.exercises.forEach((ex, i) => {
        const totalSets = parseInt(ex.sets) || 3;
        const isLast = i === exCount - 1;

        // Drop markers for sets/rests that no longer exist (set count lowered,
        // or an after-exercise rest on what is now the final exercise)
        const sets = (Array.isArray(completedSets[i]) ? completedSets[i] : [])
            .filter(s => Number.isInteger(s) && s >= 1 && s <= totalSets);
        const rests = (Array.isArray(completedRests[i]) ? completedRests[i] : [])
            .filter(r => Number.isInteger(r) && ((r === -1 && !isLast) || (r >= 1 && r < totalSets)));
        completedSets[i] = sets;
        completedRests[i] = rests;

        // Durations are keyed by set/rest number — keep only the surviving ones
        const keep = (durations, valid) => {
            const src2 = (durations && typeof durations === 'object') ? durations : {};
            const out = {};
            valid.forEach(k => { if (src2[k] != null) out[k] = src2[k]; });
            return out;
        };
        completedSetDurations[i] = keep(completedSetDurations[i], sets);
        completedRestDurations[i] = keep(completedRestDurations[i], rests);
    });

    let exIndex = Number.isInteger(src.exIndex) ? src.exIndex : 0;
    exIndex = Math.max(0, Math.min(exIndex, Math.max(0, exCount - 1)));

    const totalAtEx = exCount > 0 ? (parseInt(group.exercises[exIndex].sets) || 3) : 1;
    let setIndex = Number.isInteger(src.setIndex) ? src.setIndex : 1;
    setIndex = Math.max(1, Math.min(setIndex, totalAtEx));

    return {
        exIndex, setIndex,
        completedSets, completedRests,
        completedSetDurations, completedRestDurations,
        startedAt: typeof src.startedAt === 'number' ? src.startedAt : null,
        timestamp: typeof src.timestamp === 'number' ? src.timestamp : null,
        // Set once this snapshot has been committed to the session log. Must
        // survive reconciliation, or a committed workout gets logged twice.
        sessionId: typeof src.sessionId === 'string' ? src.sessionId : null,
        // Sets this run inherited rather than performed — see startWorkout
        baselineSets: typeof src.baselineSets === 'number' ? src.baselineSets : 0
    };
}

// Convenience: read + reconcile in one step. Returns null when nothing is
// stored, so callers can still distinguish "never started" from "reset".
function loadReconciledProgress(group) {
    const saved = loadWorkoutProgress(group.id);
    if (!saved) return null;
    return reconcileProgress(group, saved);
}

// A routine counts as complete when every exercise has all of its sets done.
function isRoutineComplete(group, progress) {
    if (!progress || group.exercises.length === 0) return false;
    return group.exercises.every((ex, i) => {
        const totalSets = parseInt(ex.sets) || 3;
        return (progress.completedSets[i] || []).length >= totalSets;
    });
}

// --- SESSION LOG ---
//
// The permanent record of workouts actually performed. `workoutTimerData`
// holds what you PLAN to do (routines are edited freely, so they can't be
// trusted to say what you lifted last March) and `workoutProgress_{id}` holds
// what you are doing RIGHT NOW (one mutable slot per routine, overwritten by
// the next session). Neither survives as history, which is what this is for.
//
// Every value here is a SNAPSHOT taken at commit time. Renaming a routine or
// changing a weight afterwards cannot rewrite what the log says you did.
//
// Lives in its own localStorage key, and syncs on its own endpoint, for two
// reasons: `saveData()` runs on every keystroke of the routine-name input, so
// the log must stay off that path; and the whole-blob sync would re-upload
// every workout ever recorded on each save, quickly exceeding the ~64 KB
// ceiling the close-the-tab flush depends on.

const SESSION_LOG_KEY = 'workoutSessions';
const SESSION_LOG_VERSION = 1;
const LB_PER_KG = 2.20462;

// Top-level keys this build doesn't recognise are preserved on write, so a
// device running an older build can't silently drop a field a newer one added.
let _sessionLogExtra = {};
// Highest server-assigned _seq this device has seen. The server owns this
// counter, so incremental pulls never depend on two devices' clocks agreeing.
let _sessionSeq = 0;
let _sessionsMigrated = false;
// Ids awaiting a successful push. Persisted, so closing the tab mid-sync
// doesn't strand a workout on this device.
let _pendingSessions = new Set();
let _pendingDeleted = new Set();

// A scalar means "the same for every set"; an array means per-set values.
// The app has no per-set weight/rep entry yet, but shipping this reader in v1
// is what makes adding one a purely additive change — a consumer written
// without it breaks on the first array it meets, and by then the records
// already exist.
function perSet(value, i) {
    return Array.isArray(value) ? value[i] : value;
}

function loadSessionLog() {
    const raw = localStorage.getItem(SESSION_LOG_KEY);
    if (!raw) return;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        // Match loadData: start empty rather than bricking init, and don't
        // delete — the next write overwrites it and the bad copy stays readable
        console.warn('Corrupted workoutSessions, starting with an empty log:', e);
        return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const { v, sessions, deleted, seq, migrated, pending, pendingDeleted, ...extra } = parsed;
    _sessionLogExtra = extra;
    STATE.sessions = Array.isArray(sessions) ? sessions.filter(s => s && typeof s.id === 'string') : [];
    STATE.deletedSessions = Array.isArray(deleted) ? deleted.filter(t => t && typeof t.id === 'string') : [];
    _sessionSeq = typeof seq === 'number' ? seq : 0;
    _sessionsMigrated = migrated === true;
    _pendingSessions = new Set(Array.isArray(pending) ? pending : []);
    _pendingDeleted = new Set(Array.isArray(pendingDeleted) ? pendingDeleted : []);
    sortSessions();
    prunePendingIds();
}

// Persist without queuing a sync — for applying what the server just sent back.
function writeSessionLog() {
    safeSetItem(SESSION_LOG_KEY, JSON.stringify({
        ..._sessionLogExtra,
        v: SESSION_LOG_VERSION,
        seq: _sessionSeq,
        migrated: _sessionsMigrated,
        pending: [..._pendingSessions],
        pendingDeleted: [..._pendingDeleted],
        sessions: STATE.sessions,
        deleted: STATE.deletedSessions
    }));
}

function saveSessionLog() {
    writeSessionLog();
    debouncedSessionSync();
}

// Newest first. The timeline, the summary tiles and every chart read in this
// order, so sorting on write means no consumer ever has to re-sort.
function sortSessions() {
    STATE.sessions.sort((a, b) => (b.end || 0) - (a.end || 0));
}

function hasAnyCompletedSets(progress) {
    return !!progress && progress.completedSets.some(a => a && a.length > 0);
}

function countCompletedSets(progress) {
    if (!progress) return 0;
    return progress.completedSets.reduce((n, a) => n + (a ? a.length : 0), 0);
}

// Freeze the routine's exercises as they are right now, alongside what was
// actually performed.
//
// Duration encoding, used everywhere below: null = the set/rest never
// happened; 0 = it happened but wasn't timed (bulk "Complete Set", or the
// card-menu Complete); a positive number = measured seconds. Consumers
// counting work filter `!= null`; consumers averaging times filter `> 0`.
function sessionExercisesFrom(group, progress) {
    return group.exercises.map((ex, i) => {
        const totalSets = parseInt(ex.sets) || 3;
        const doneSets = progress.completedSets[i] || [];
        const doneRests = progress.completedRests[i] || [];
        const setDur = progress.completedSetDurations[i] || {};
        const restDur = progress.completedRestDurations[i] || {};

        const setSec = [];
        for (let s = 1; s <= totalSets; s++) {
            if (!doneSets.includes(s)) { setSec.push(null); continue; }
            const d = setDur[s];
            setSec.push(typeof d === 'number' && d > 0 ? Math.round(d) : 0);
        }
        const restSec = [];
        for (let r = 1; r < totalSets; r++) {
            if (!doneRests.includes(r)) { restSec.push(null); continue; }
            const d = restDur[r];
            restSec.push(typeof d === 'number' && d > 0 ? Math.round(d) : 0);
        }
        // The after-exercise rest is index -1 in progress; it gets its own
        // field here rather than a magic index into the array.
        let betweenRestSec = null;
        if (doneRests.includes(-1)) {
            const d = restDur[-1];
            betweenRestSec = typeof d === 'number' && d > 0 ? Math.round(d) : 0;
        }

        return {
            name: ex.name,
            tool: ex.tool,
            weight: ex.weight,
            unit: ex.unit || 'lbs',
            reps: ex.reps,
            sets: totalSets,
            rest: parseInt(ex.rest) || 0,
            betweenRest: parseInt(ex.betweenRest) || 0,
            setSec, restSec, betweenRestSec
        };
    });
}

// How deliberately a workout ended, weakest first. Used to stop a later
// bookkeeping commit from overwriting a stronger outcome.
const HOW_RANK = { auto: 0, migrated: 1, complete: 2, finish: 3 };

// --- THE HANDOFF: live progress -> committed record ---
//
// This is the single seam between `workoutProgress_{id}` and the log. Commits
// are an UPSERT keyed by a sessionId stamped back onto the snapshot, so every
// path that can fire twice for one workout (finish then reset, resume then
// finish) updates one record rather than logging the workout twice.
function commitSession(group, how) {
    if (!group || !Array.isArray(group.exercises) || group.exercises.length === 0) return null;
    const progress = loadReconciledProgress(group);
    if (!hasAnyCompletedSets(progress)) return null;

    // Nothing was added on top of what this run inherited, so there is no
    // workout here to record — see baselineSets in startWorkout.
    if (countCompletedSets(progress) <= (Number(progress.baselineSets) || 0)) return null;

    const existingId = progress.sessionId;
    const prior = existingId ? STATE.sessions.find(s => s.id === existingId) : null;
    // A hand-edited record is final. Re-committing from live progress would
    // silently undo the correction the user just made.
    if (prior && prior.edited) return prior;

    const now = Date.now();
    const session = {
        id: prior ? prior.id : uid(),
        // The session ended when the user stopped, not when we noticed
        start: typeof progress.startedAt === 'number' ? progress.startedAt : null,
        end: typeof progress.timestamp === 'number' ? progress.timestamp : now,
        mod: now,
        groupId: group.id,
        name: group.name,
        // Never downgrade how a workout ended. Resetting or reopening a
        // finished routine re-commits its snapshot as 'auto' for bookkeeping,
        // and that must not relabel a deliberate finish as unfinished — which
        // would also hide it behind the untimed/unfinished filter.
        how: (prior && HOW_RANK[prior.how] > (HOW_RANK[how] || 0)) ? prior.how : how,
        ex: sessionExercisesFrom(group, progress)
    };

    upsertSession(session);
    stampSessionId(group.id, session.id);
    return session;
}

function upsertSession(session) {
    const i = STATE.sessions.findIndex(s => s.id === session.id);
    if (i > -1) STATE.sessions[i] = session; else STATE.sessions.push(session);
    _pendingSessions.add(session.id);
    sortSessions();
    saveSessionLog();
}

// Record the commit on the live snapshot, so a later write of that same
// snapshot updates this session instead of logging a second one. finishWorkout
// calls saveWorkoutProgress() while the workout is still live, which rebuilds
// the snapshot from STATE.activeWorkout — so the marker has to live there too
// or the very next write drops it.
function stampSessionId(groupId, sessionId) {
    const raw = loadWorkoutProgress(groupId);
    if (raw && typeof raw === 'object') {
        raw.sessionId = sessionId;
        safeSetItem('workoutProgress_' + groupId, JSON.stringify(raw));
    }
    if (STATE.activeWorkout && STATE.activeWorkout.group.id === groupId) {
        STATE.activeWorkout.sessionId = sessionId;
    }
}

function deleteSession(id) {
    const i = STATE.sessions.findIndex(s => s.id === id);
    if (i === -1) return false;
    STATE.sessions.splice(i, 1);
    // Drop any queued push for it. buildSessionPush resolves ids against
    // STATE.sessions, so an id with no session behind it can never be sent and
    // never cleared — it would sit in the queue forever and keep the sync
    // scheduler rescheduling itself.
    _pendingSessions.delete(id);
    // A tombstone, not just a removal: another device still holding this
    // record would push it straight back on its next sync.
    if (!STATE.deletedSessions.some(t => t.id === id)) {
        STATE.deletedSessions.push({ id, at: Date.now() });
        _pendingDeleted.add(id);
    }
    // Any snapshot still pointing here has to let go, or the next commit
    // resurrects the record under the same id.
    STATE.groups.concat(STATE.archived).forEach(g => {
        const raw = loadWorkoutProgress(g.id);
        if (raw && raw.sessionId === id) {
            delete raw.sessionId;
            safeSetItem('workoutProgress_' + g.id, JSON.stringify(raw));
        }
    });
    saveSessionLog();
    return true;
}

// Union by id; the higher `mod` wins a collision. Tombstones always win, so a
// delete propagates instead of being undone by a device that hadn't heard.
function mergeSessionLog(incomingSessions, incomingDeleted) {
    const tombs = new Map(STATE.deletedSessions.map(t => [t.id, t]));
    (incomingDeleted || []).forEach(t => {
        if (!t || typeof t.id !== 'string') return;
        if (!tombs.has(t.id)) tombs.set(t.id, { id: t.id, at: t.at || 0 });
    });

    const byId = new Map(STATE.sessions.map(s => [s.id, s]));
    (incomingSessions || []).forEach(s => {
        if (!s || typeof s.id !== 'string' || tombs.has(s.id)) return;
        const mine = byId.get(s.id);
        if (mine && (mine.mod || 0) >= (s.mod || 0)) return;
        byId.set(s.id, s);
    });

    tombs.forEach((_, id) => byId.delete(id));
    STATE.sessions = [...byId.values()];
    STATE.deletedSessions = [...tombs.values()];
    sortSessions();
    prunePendingIds();
}

// Drop queued ids with no record behind them. A session deleted on another
// device disappears here via its tombstone, and any push still queued for it
// could then never be sent nor cleared — it would sit in the queue for good,
// keeping the sync scheduler rescheduling itself. Cheap, and makes the queue
// self-healing whatever removed the record.
function prunePendingIds() {
    const live = new Set(STATE.sessions.map(s => s.id));
    _pendingSessions.forEach(id => { if (!live.has(id)) _pendingSessions.delete(id); });
    const tombs = new Set(STATE.deletedSessions.map(t => t.id));
    _pendingDeleted.forEach(id => { if (!tombs.has(id)) _pendingDeleted.delete(id); });
}

// --- MIGRATION ---

const MIGRATE_MATCH_MS = 5 * 60 * 1000;

// Older history entries carry only a formatted string; durationSec came later.
function parseDurationString(str) {
    if (typeof str !== 'string') return 0;
    const parts = str.split(':').map(n => parseInt(n, 10));
    if (!parts.length || parts.some(n => !Number.isFinite(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0];
}

function historyDurationSec(entry) {
    if (entry && typeof entry.durationSec === 'number') return entry.durationSec;
    return parseDurationString(entry && entry.duration);
}

// Runs once per device. Existing installs describe past workouts in two
// half-complete places: STATE.history knows when it happened and how long it
// took but not what was done, and workoutProgress_{id} knows which sets were
// done but not how long it took. Where the two describe the same workout —
// same routine, within minutes — they merge into one record better than either.
//
// Legacy history entries are NOT consumed. They keep rendering in the History
// modal exactly as before; a matched one only gains a sessionId so the stats
// timeline shows that workout once instead of twice.
function migrateSessionLog() {
    if (_sessionsMigrated) return;

    STATE.groups.concat(STATE.archived).forEach(group => {
        if (!Array.isArray(group.exercises) || group.exercises.length === 0) return;
        const progress = loadReconciledProgress(group);
        if (!progress || progress.sessionId || !hasAnyCompletedSets(progress)) return;
        const end = progress.timestamp;
        if (!end) return;

        // Match on id where entries have one — the oldest entries predate it,
        // and name alone breaks as soon as a routine is renamed.
        const match = STATE.history.find(e => e && !e.sessionId
            && (e.groupId ? e.groupId === group.id : e.groupName === group.name)
            && Math.abs(new Date(e.date).getTime() - end) <= MIGRATE_MATCH_MS);

        const durationSec = match ? historyDurationSec(match) : 0;
        const session = {
            id: uid(),
            // The history entry contributes the one thing the snapshot lacks
            start: durationSec > 0 ? end - durationSec * 1000 : null,
            end: end,
            mod: Date.now(),
            groupId: group.id,
            name: group.name,
            how: 'migrated',
            ex: sessionExercisesFrom(group, progress)
        };
        STATE.sessions.push(session);
        _pendingSessions.add(session.id);
        stampSessionId(group.id, session.id);
        if (match) match.sessionId = session.id;
    });

    _sessionsMigrated = true;
    sortSessions();
    saveSessionLog();
    // Persist the sessionId stamps WITHOUT bumping updatedAt: a migration is
    // bookkeeping, not a user edit, and marking local as newer here would make
    // the first startup pull push this device's copy over a genuinely newer
    // one from another device.
    persistData();
}

// A workout abandoned by closing the tab leaves a snapshot and nothing else.
// Anything past the resume window can't still be in progress, so commit it
// before the next run overwrites the only record of it.
function sweepStaleProgress() {
    const now = Date.now();
    STATE.groups.concat(STATE.archived).forEach(group => {
        if (!Array.isArray(group.exercises) || group.exercises.length === 0) return;
        const progress = loadReconciledProgress(group);
        if (!progress || progress.sessionId || !hasAnyCompletedSets(progress)) return;
        const ended = progress.timestamp || progress.startedAt;
        if (!ended || (now - ended) < MAX_SESSION_MS) return;
        commitSession(group, 'auto');
    });
}

// --- READ LAYER ---
//
// Everything the UI consumes goes through these two functions, so the record
// shape has exactly two readers. Charts never touch a raw session — change the
// schema and only this section needs revisiting.

function convertWeight(value, from, to) {
    if (from === to) return value;
    return to === 'kg' ? value / LB_PER_KG : value * LB_PER_KG;
}

// Nothing derived is stored: totals recomputed on read can't drift from the
// records they describe.
function deriveSession(session) {
    let workSec = 0, restSec = 0, setsDone = 0, targetSets = 0, reps = 0, timedSets = 0;
    const volume = { lbs: 0, kg: 0 };

    const exercises = (session.ex || []).map(ex => {
        const unit = ex.unit === 'kg' ? 'kg' : 'lbs';
        let exWork = 0, exRest = 0, exSets = 0, exReps = 0, exVol = 0, exTimed = 0, exMax = 0;

        (ex.setSec || []).forEach((d, i) => {
            if (d === null || d === undefined) return;
            exSets++;
            if (d > 0) { exWork += d; exTimed++; }
            const r = Number(perSet(ex.reps, i)) || 0;
            const w = Number(perSet(ex.weight, i)) || 0;
            exReps += r;
            exVol += w * r;
            if (w > exMax) exMax = w;
        });
        (ex.restSec || []).forEach(d => { if (typeof d === 'number' && d > 0) exRest += d; });
        if (typeof ex.betweenRestSec === 'number' && ex.betweenRestSec > 0) exRest += ex.betweenRestSec;

        const exTargetSets = Number(ex.sets) || (ex.setSec || []).length;
        workSec += exWork; restSec += exRest; setsDone += exSets;
        targetSets += exTargetSets; reps += exReps; timedSets += exTimed;
        volume[unit] += exVol;

        return {
            name: ex.name, tool: ex.tool, unit,
            setsDone: exSets, targetSets: exTargetSets,
            workSec: exWork, restSec: exRest, timedSets: exTimed,
            volume: exVol, reps: exReps, maxWeight: exMax,
            complete: exSets >= exTargetSets
        };
    });

    const start = typeof session.start === 'number' ? session.start : null;
    const end = typeof session.end === 'number' ? session.end : null;
    // Wall-clock when we know it, otherwise the best floor available
    const durationSec = (start && end && end > start)
        ? Math.round((end - start) / 1000)
        : (workSec + restSec);
    // Time in neither a set nor a rest: setup, faffing, scrolling
    const idleSec = Math.max(0, durationSec - workSec - restSec);

    return {
        id: session.id, start, end, how: session.how, name: session.name,
        groupId: session.groupId, edited: !!session.edited,
        durationSec, workSec, restSec, idleSec,
        setsDone, targetSets, reps, volume, exercises,
        timed: timedSets > 0,
        complete: setsDone > 0 && setsDone >= targetSets
    };
}

// Bucket derived sessions by a key function (day / week / month).
function aggregateSessions(derived, keyFn) {
    const buckets = new Map();
    derived.forEach(d => {
        if (!d.end) return;
        const key = keyFn(new Date(d.end));
        let b = buckets.get(key);
        if (!b) {
            b = { key, sessions: 0, durationSec: 0, workSec: 0, restSec: 0, setsDone: 0, reps: 0, volume: { lbs: 0, kg: 0 }, at: d.end };
            buckets.set(key, b);
        }
        b.sessions++;
        b.durationSec += d.durationSec;
        b.workSec += d.workSec;
        b.restSec += d.restSec;
        b.setsDone += d.setsDone;
        b.reps += d.reps;
        b.volume.lbs += d.volume.lbs;
        b.volume.kg += d.volume.kg;
        if (d.end < b.at) b.at = d.end;
    });
    return buckets;
}

// Local calendar day, not UTC — "did I train on Tuesday" is a local question.
function dayKey(date) {
    return date.getFullYear() + '-'
        + String(date.getMonth() + 1).padStart(2, '0') + '-'
        + String(date.getDate()).padStart(2, '0');
}

function monthKey(date) {
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
}

// --- SESSION SYNC ---
// Push only what changed, pull only what's new. The main blob keeps its own
// debounce; this one is separate so a routine edit doesn't drag the log along.

const SESSION_SYNC = { timeout: null, inFlight: false };

// Whether there is anything a push could actually carry. Asking the queue's
// size instead would count ids that no longer resolve to a record.
function hasPendingSessionWork() {
    const push = buildSessionPush();
    return push.sessions.length > 0 || push.deleted.length > 0;
}

function debouncedSessionSync() {
    if (!SYNC.enabled) return;
    if (!hasPendingSessionWork()) return;
    clearTimeout(SESSION_SYNC.timeout);
    SESSION_SYNC.timeout = setTimeout(() => {
        SESSION_SYNC.timeout = null;
        syncSessions();
    }, 800);
}

// Pushed in batches. Normal use queues one session at a time, but relinking an
// account marks the whole log pending, and a lifetime of workouts in one POST
// would exceed the server's 1 MB cap and stall sync permanently. 150 records is
// ~120 KB — comfortably inside the limit, and inside the beacon ceiling too.
const SESSION_PUSH_LIMIT = 150;

function buildSessionPush() {
    return {
        sessions: STATE.sessions.filter(s => _pendingSessions.has(s.id)).slice(0, SESSION_PUSH_LIMIT),
        deleted: STATE.deletedSessions.filter(t => _pendingDeleted.has(t.id)).slice(0, SESSION_PUSH_LIMIT),
        since: _sessionSeq
    };
}

async function syncSessions() {
    if (!SYNC.enabled || SESSION_SYNC.inFlight) return;
    SESSION_SYNC.inFlight = true;
    const payload = buildSessionPush();
    try {
        const resp = await fetch('api.php?action=sessions', {
            method: 'POST',
            headers: getSyncHeaders(),
            body: JSON.stringify(payload),
            credentials: 'same-origin'
        });
        if (!resp.ok) {
            // Leave the pending set intact so the next change retries
            console.warn('Session sync failed:', resp.status);
            return;
        }
        const result = await resp.json();
        payload.sessions.forEach(s => _pendingSessions.delete(s.id));
        payload.deleted.forEach(t => _pendingDeleted.delete(t.id));
        applySessionSync(result);
    } catch (e) {
        console.warn('Session sync network error:', e.message);
    } finally {
        SESSION_SYNC.inFlight = false;
    }
    // More than one batch was queued — keep going until the backlog drains
    if (hasPendingSessionWork()) debouncedSessionSync();
}

// Switching accounts invalidates the pull cursor — _seq counts per account, so
// a cursor from the old one would skip everything the new one already holds.
// Local sessions are queued for push: they're permanent records, and adopting
// an account should absorb what you did before linking, not discard it.
function resetSessionSyncCursor() {
    _sessionSeq = 0;
    STATE.sessions.forEach(s => _pendingSessions.add(s.id));
    STATE.deletedSessions.forEach(t => _pendingDeleted.add(t.id));
    writeSessionLog();
}

function applySessionSync(result) {
    if (!result) return;
    mergeSessionLog(result.sessions, result.deleted);
    if (typeof result.seq === 'number' && result.seq > _sessionSeq) _sessionSeq = result.seq;
    writeSessionLog();
    if (typeof refreshStatsIfVisible === 'function') refreshStatsIfVisible();
}

// --- HELPER: THUMBNAIL LOGIC ---

function getThumbnailUrl(link, customImg) {
    if (customImg && customImg.trim() !== '') return customImg;

    // Auto-detect YouTube only
    if (link) {
        const ytId = extractYoutubeId(link);
        if (ytId) return `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
    }

    // Fallback placeholder
    return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2MCIgaGVpZ2h0PSI2MCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9IiM1NTUiIHN0cm9rZS13aWR0aD0iMSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cmVjdCB4PSIzIiB5PSIzIiB3aWR0aD0iMTgiIGhlaWdodD0iMTgiIHJ4PSIyIiByeT0iMiIvPjxjaXJjbGUgY3g9IjguNSIgY3k9IjguNSIgcj0iMS41Ii8+PHBvbHlsaW5lIHBvaW50cz0iMjEgMTUgMTYgMTAgNSAyMSIvPjwvc3ZnPg==';
}

function extractYoutubeId(url) {
    if (!url) return null;
    const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=)([^#&?]*).*/;
    const match = url.match(regExp);
    return (match && match[2].length === 11) ? match[2] : null;
}

function fetchLinkMetadata(url, index) {
    if (index < 0 || index >= tempExercises.length) return;

    const apiUrl = `https://api.microlink.io?url=${encodeURIComponent(url)}&palette=true&audio=false&video=false&iframe=false`;

    fetch(apiUrl)
        .then(response => {
            if (!response.ok) return;
            return response.json();
        })
        .then(data => {
            if (data && data.status === 'success' && data.data && data.data.image && data.data.image.url) {
                if (tempExercises[index] && tempExercises[index].link === url) {
                    tempExercises[index].img = data.data.image.url;
                    renderEditExercises();
                }
            }
        })
        .catch(() => {});
}

// --- HELPER: HTML ESCAPING ---

// User-entered strings (routine/exercise names, imported or synced data)
// must be escaped before interpolation into innerHTML templates.
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// --- SHARED: MODAL BEHAVIOUR ---
// Every dialog opens and closes through these so keyboard handling lives in
// one place: Escape closes, Tab stays inside the dialog instead of walking
// into the page behind it, and closing returns focus to whatever opened it.
// Visibility is still the `hidden` class — the workout-view edit flow watches
// exercise-modal for exactly that class change.

const _modalStack = [];

// A node is only reachable if it actually renders a box. getClientRects()
// beats offsetParent here because it is also correct for position:fixed.
function isVisible(node) {
    return !!node && typeof node.getClientRects === 'function' && node.getClientRects().length > 0;
}

function focusablesIn(el) {
    const sel = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    // Filters out anything inside a .hidden branch, e.g. the Delete button on
    // the exercise modal in "Add" mode
    return Array.from(el.querySelectorAll(sel)).filter(isVisible);
}

function openModal(el) {
    if (!el || !el.classList.contains('hidden')) return;
    const returnTo = document.activeElement;
    el.classList.remove('hidden');
    _modalStack.push({ el, returnTo });
    const targets = focusablesIn(el);
    if (targets.length) {
        targets[0].focus();
    } else {
        el.setAttribute('tabindex', '-1');
        el.focus();
    }
}

function closeModal(el) {
    if (!el || el.classList.contains('hidden')) return;
    el.classList.add('hidden');
    const idx = _modalStack.findIndex(m => m.el === el);
    if (idx === -1) return;
    const [entry] = _modalStack.splice(idx, 1);
    // Restore focus to whatever opened the dialog. Two ways that can fail: the
    // trigger was removed (deleting an exercise destroys its card) or it is no
    // longer rendered (most of these open from the settings menu, which closes
    // behind the dialog) — focus() is a no-op on a display:none element.
    if (entry.returnTo && document.contains(entry.returnTo) && isVisible(entry.returnTo) && entry.returnTo.focus) {
        entry.returnTo.focus();
    }
    // Focus can still be sitting on a control inside the dialog we just hid, or
    // have dropped to <body>. Either way, park it somewhere real and visible.
    if (el.contains(document.activeElement) || document.activeElement === document.body || !document.activeElement) {
        const fallback = document.getElementById('settings-btn');
        if (fallback) fallback.focus();
    }
}

function isModalOpen() {
    return _modalStack.length > 0;
}

// Closing the exercise modal returns the URL to the edit view it belongs to —
// but only when that view is actually on screen. The same modal is reachable
// mid-workout via "edit current exercise", and rewriting the hash to #edit/...
// there leaves the URL describing a screen the user isn't on, so a reload or a
// back-press would drop them into the editor (or restart the workout).
function restoreEditHash() {
    if (!STATE.editingGroupId) return;
    if (views.edit.classList.contains('hidden')) return;
    updateHash('edit/' + STATE.editingGroupId);
}

document.addEventListener('keydown', (e) => {
    if (!_modalStack.length) return;
    const top = _modalStack[_modalStack.length - 1].el;

    if (e.key === 'Escape') {
        e.preventDefault();
        closeModal(top);
        // The exercise modal doubles as a hash route; keep the URL in step
        if (top === exerciseModal) restoreEditHash();
        return;
    }

    if (e.key !== 'Tab') return;
    const targets = focusablesIn(top);
    if (!targets.length) { e.preventDefault(); return; }
    const first = targets[0];
    const last = targets[targets.length - 1];
    // Wrap at both ends, and pull focus back in if it escaped entirely
    if (!top.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
    }
});

// --- SHARED: PROGRESS PILLS ---

function buildProgressPillsHtml(group, activeExIndex, completedSetsData) {
    // completedSetsData: array of arrays (per-exercise completed set indices), or null
    return group.exercises.map((ex, idx) => {
        const totalSets = parseInt(ex.sets) || 3;
        let dots = '';
        for (let s = 1; s <= totalSets; s++) {
            const done = completedSetsData && completedSetsData[idx] && completedSetsData[idx].includes(s);
            dots += `<span class="progress-dot${done ? ' done' : ''}"></span>`;
        }
        const isActive = idx === activeExIndex;
        return `<span class="progress-pill${isActive ? ' active' : ''}">${escapeHtml(ex.name)}<span class="progress-dots">${dots}</span></span>`;
    }).join('');
}

// --- NAVIGATION ---

function switchView(viewName, skipHash) {
    // Null-tolerant: index.html and script.js are separate files on a plain FTP
    // deploy, so a browser can briefly hold a cached copy of one and not the
    // other. A missing section should cost that section, not throw here and
    // take navigation down with it.
    Object.values(views).forEach(el => { if (el) el.classList.add('hidden'); });
    if (!views[viewName]) return;
    views[viewName].classList.remove('hidden');

    if (!skipHash && viewName === 'home') {
        updateHash('');
    }
}

// --- HOME VIEW LOGIC ---

function renderHome() {
    groupsList.innerHTML = '';

    if (STATE.groups.length === 0) {
        groupsList.innerHTML = '<div class="empty-state">No routines yet. Create one to get started!</div>';
        return;
    }

    // Read + reconcile each routine's progress exactly once per render. This
    // used to run twice per routine (once here, once per card), parsing the
    // same JSON both times — and renderHome fires on every keystroke of the
    // routine-name input.
    const progressByGroup = new Map();
    STATE.groups.forEach(group => progressByGroup.set(group.id, loadReconciledProgress(group)));

    // Find the oldest fully-completed routine (only useful if 2+ exist)
    let oldestGroupId = null;
    let oldestTimestamp = Infinity;
    let completedCount = 0;
    STATE.groups.forEach(group => {
        const saved = progressByGroup.get(group.id);
        if (isRoutineComplete(group, saved) && saved.timestamp) {
            completedCount++;
            if (saved.timestamp < oldestTimestamp) {
                oldestTimestamp = saved.timestamp;
                oldestGroupId = group.id;
            }
        }
    });
    if (completedCount < 2) oldestGroupId = null;

    STATE.groups.forEach((group, idx) => {
        const card = document.createElement('div');
        card.className = 'group-card';
        card.draggable = true;
        card.dataset.index = idx;
        // Click on main area (not buttons/handle) starts workout.
        // closest() so a tap on the handle's inner icon span also counts as the handle.
        card.addEventListener('click', (e) => {
            if (e.target.closest('.drag-handle')) return;
            startWorkout(group.id);
        });

        // Group drag events
        card.addEventListener('dragstart', handleGroupDragStart);
        card.addEventListener('dragover', handleGroupDragOver);
        card.addEventListener('drop', handleGroupDrop);
        card.addEventListener('dragend', handleGroupDragEnd);

        const saved = progressByGroup.get(group.id);
        const completedSetsData = saved ? saved.completedSets : null;
        const pillsHtml = buildProgressPillsHtml(group, -1, completedSetsData);
        const hasProgress = saved && saved.completedSets.some(arr => arr && arr.length > 0);

        // Completion date from saved progress
        const completedDate = saved && saved.timestamp ? new Date(saved.timestamp) : null;
        const allExercisesComplete = isRoutineComplete(group, saved);
        let completedDateHtml = '';
        if (allExercisesComplete && completedDate) {
            const diffMin = Math.floor((Date.now() - completedDate.getTime()) / 60000);
            const ago = formatTimeAgo(completedDate);
            // Color from green → yellow → orange → red over 1–14 days
            const diffDays = diffMin / 1440;
            let agoStyle = '';
            if (diffDays >= 1) {
                const t = Math.min((diffDays - 1) / 13, 1); // 0 at 1d, 1 at 14d
                const hue = 120 - t * 120; // 120 (green) → 0 (red)
                const sat = 80 + t * 20; // 80% → 100%
                const lit = 40 + (1 - Math.abs(t - 0.5) * 2) * 15; // 40% at ends, 55% at middle (yellow brighter)
                agoStyle = ` style="color: hsl(${hue}, ${sat}%, ${lit}%); font-weight: 500"`;
            }
            const oldestSuffix = group.id === oldestGroupId ? ' <span class="card-oldest">(oldest)</span>' : '';
            completedDateHtml = `<span class="card-completed-icon"><span class="material-icons-outlined">check_circle</span></span><span class="card-completed">${completedDate.getFullYear()}/${String(completedDate.getMonth() + 1).padStart(2, '0')}/${String(completedDate.getDate()).padStart(2, '0')} @ ${completedDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }).toLowerCase()} &middot; <span${agoStyle}>${ago}</span>${oldestSuffix}</span>`;
        }

        card.innerHTML = `
            <div class="card-top-row">
                <div class="drag-handle"><span class="material-icons-outlined">drag_indicator</span></div>
                <div class="card-title${completedDateHtml ? ' is-completed' : ''}"><span class="card-name">${escapeHtml(group.name)} <span class="card-count">&bull; ${group.exercises.length}</span></span>${completedDateHtml}</div>
                <div class="card-menu-wrapper">
                    <button class="btn-icon card-menu-btn" data-action="menu"><span class="material-icons-outlined">more_vert</span></button>
                    <div class="card-dropdown-menu hidden">
                        <button class="dropdown-item" data-action="edit"><span class="material-icons-outlined">edit</span> Edit</button>
                        <button class="dropdown-item${hasProgress ? '' : ' disabled'}" data-action="reset" ${hasProgress ? '' : 'disabled'}><span class="material-icons-outlined">restart_alt</span> Reset</button>
                        <button class="dropdown-item" data-action="complete"><span class="material-icons-outlined">check_circle</span> Complete</button>
                        <button class="dropdown-item" data-action="history"><span class="material-icons-outlined">history</span> History</button>
                        <div class="dropdown-divider"></div>
                        <button class="dropdown-item danger-text" data-action="archive"><span class="material-icons-outlined">archive</span> Archive</button>
                    </div>
                </div>
            </div>
            ${pillsHtml ? `<div class="ex-tags">${pillsHtml}</div>` : ''}
        `;

        // Menu actions via delegation — closure over group, no ids/names in
        // attribute JS strings (ids and names are user-controllable via import/sync)
        card.querySelector('.card-menu-wrapper').addEventListener('click', (e) => {
            const btn = e.target.closest('[data-action]');
            if (!btn) return; // non-button clicks keep bubbling to the card (starts workout)
            e.stopPropagation();
            const action = btn.dataset.action;
            if (action === 'menu') {
                toggleCardMenu(btn);
                return;
            }
            if (action === 'edit') editGroup(group.id);
            else if (action === 'reset') resetRoutineProgress(group.id);
            else if (action === 'complete') completeRoutineProgress(group.id);
            else if (action === 'history') openHistoryForWorkout(group.id, group.name);
            else if (action === 'archive') archiveRoutine(group.id);
            closeAllCardMenus();
        });

        // Touch reorder (desktop uses the HTML5 drag handlers above)
        const groupHandle = card.querySelector('.drag-handle');
        if (groupHandle) {
            enableTouchReorder(groupHandle, card, groupsList, '.group-card',
                () => STATE.groups,
                () => { saveData(); renderHome(); });
        }

        groupsList.appendChild(card);
    });
}

// --- GROUP CARD DRAG & DROP ---
let groupDragSrcIndex = null;

function handleGroupDragStart(e) {
    this.classList.add('dragging');
    groupDragSrcIndex = Number(this.dataset.index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', this.dataset.index);
}

function handleGroupDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    return false;
}

function handleGroupDrop(e) {
    e.stopPropagation();
    const dropTarget = e.target.closest('.group-card');
    if (!dropTarget) return;
    const dropIndex = Number(dropTarget.dataset.index);
    if (groupDragSrcIndex !== dropIndex) {
        const draggedItem = STATE.groups[groupDragSrcIndex];
        STATE.groups.splice(groupDragSrcIndex, 1);
        STATE.groups.splice(dropIndex, 0, draggedItem);
        saveData();
        renderHome();
    }
    return false;
}

function handleGroupDragEnd(e) {
    this.classList.remove('dragging');
}

createGroupBtn.addEventListener('click', () => {
    STATE.editingGroupId = null;
    startEditing();
});

// Mobile "+" add button
document.getElementById('create-group-btn-mobile').addEventListener('click', () => {
    STATE.editingGroupId = null;
    startEditing();
});

// Clickable title goes home
document.getElementById('app-title').addEventListener('click', () => {
    if (STATE.activeWorkout) {
        clearInterval(workoutTimerInterval);
        STATE.activeWorkout = null;
    }
    closeModal(exerciseModal);
    switchView('home');
    renderHome();
});

// --- EDIT VIEW LOGIC ---

let tempExercises = [];
let editingExerciseIndex = -1;

function startEditing(skipHash) {
    switchView('edit', true); // we handle hash ourselves
    if (STATE.editingGroupId) {
        const group = STATE.groups.find(g => g.id === STATE.editingGroupId);
        groupNameInput.value = group.name;
        tempExercises = JSON.parse(JSON.stringify(group.exercises)).map(ex => ({
            ...ex,
            betweenRest: ex.betweenRest ?? 120
        }));
        editViewTitle.textContent = 'Edit Routine';
    } else {
        // AUTO-SAVE: Create a new group immediately
        const newId = uid();
        const newGroup = {
            id: newId,
            name: 'New Routine',
            exercises: []
        };
        STATE.groups.push(newGroup);
        STATE.editingGroupId = newId;
        STATE.isNewRoutine = true; // Track that this is a brand new routine

        groupNameInput.value = ''; // Let user type name
        tempExercises = [];
        editViewTitle.textContent = 'New Routine';
        // Don't save yet — wait until name or exercise added
    }
    if (!skipHash) {
        updateHash('edit/' + STATE.editingGroupId);
    }
    renderEditExercises();
}

function persistCurrentGroup() {
    if (!STATE.editingGroupId) return;

    const groupIndex = STATE.groups.findIndex(g => g.id === STATE.editingGroupId);
    if (groupIndex > -1) {
        // Update name if typed, fallback to 'New Routine' if empty
        const name = groupNameInput.value.trim() || 'New Routine';

        // Mutate in place rather than replacing the object. STATE.activeWorkout
        // holds a direct reference to this group; swapping in a fresh object
        // detaches the running workout from the routine it is recording.
        const group = STATE.groups[groupIndex];
        group.name = name;
        group.exercises = tempExercises.slice();

        renderHome(); // Update home list in background
        saveData();   // Save to local storage
    }
}

// Auto-save name on change
groupNameInput.addEventListener('input', persistCurrentGroup);

function renderEditExercises() {
    editExerciseList.innerHTML = '';
    tempExercises.forEach((ex, index) => {
        const thumbUrl = getThumbnailUrl(ex.link, ex.img);

        const div = document.createElement('div');
        div.className = 'exercise-card';
        div.draggable = true; // Enable drag
        div.dataset.index = index;

        // Drag Events
        div.addEventListener('dragstart', handleDragStart);
        div.addEventListener('dragover', handleDragOver);
        div.addEventListener('drop', handleDrop);
        div.addEventListener('dragend', handleDragEnd);

        // Click to edit (ignore if clicking the handle or its inner icon)
        div.onclick = (e) => {
            if (!e.target.closest('.drag-handle')) {
                openExerciseModal(index);
            }
        };

        div.innerHTML = `
            <div class="thumb-wrapper">
                <img src="${escapeHtml(thumbUrl)}" class="ex-thumb" alt="thumb">
                <img src="${escapeHtml(thumbUrl)}" class="thumb-preview" alt="preview">
            </div>
            <div class="ex-info">
                <div class="card-title">${index + 1}. ${escapeHtml(ex.name)}</div>
                <div class="card-meta">${escapeHtml(ex.tool)} • ${escapeHtml(ex.weight)} ${escapeHtml(ex.unit || 'lbs')} • ${escapeHtml(ex.sets)}x${escapeHtml(ex.reps)}</div>
            </div>
            <!-- Drag Handle -->
            <div class="drag-handle"><span class="material-icons-outlined">drag_indicator</span></div>
        `;

        // Touch reorder (desktop uses the HTML5 drag handlers above)
        const exHandle = div.querySelector('.drag-handle');
        if (exHandle) {
            enableTouchReorder(exHandle, div, editExerciseList, '.exercise-card',
                () => tempExercises,
                () => { renderEditExercises(); persistCurrentGroup(); });
        }

        editExerciseList.appendChild(div);
    });
}

// --- DRAG & DROP HANDLERS ---
let dragSrcIndex = null;
let dropIndicator = null;

function getOrCreateIndicator() {
    if (!dropIndicator) {
        dropIndicator = document.createElement('div');
        dropIndicator.className = 'drag-drop-indicator';
    }
    return dropIndicator;
}

function removeIndicator() {
    if (dropIndicator && dropIndicator.parentNode) {
        dropIndicator.parentNode.removeChild(dropIndicator);
    }
}

function handleDragStart(e) {
    this.classList.add('dragging');
    dragSrcIndex = Number(this.dataset.index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/html', this.innerHTML);
}

function handleDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    const card = e.target.closest('.exercise-card');
    if (!card || card.classList.contains('dragging')) return;

    const indicator = getOrCreateIndicator();
    const rect = card.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;

    if (e.clientY < midY) {
        // Insert indicator before this card
        card.parentNode.insertBefore(indicator, card);
    } else {
        // Insert indicator after this card
        card.parentNode.insertBefore(indicator, card.nextSibling);
    }

    return false;
}

function handleDrop(e) {
    e.stopPropagation();
    removeIndicator();

    const dropTarget = e.target.closest('.exercise-card');
    if (!dropTarget) return;

    let dropIndex = Number(dropTarget.dataset.index);

    const rect = dropTarget.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    const insertAfter = e.clientY >= midY;

    if (dragSrcIndex !== dropIndex) {
        const draggedItem = tempExercises[dragSrcIndex];
        tempExercises.splice(dragSrcIndex, 1);

        if (dragSrcIndex < dropIndex) dropIndex--;
        const insertAt = insertAfter ? dropIndex + 1 : dropIndex;

        tempExercises.splice(insertAt, 0, draggedItem);

        renderEditExercises();
        persistCurrentGroup();
    }
    return false;
}

function handleDragEnd(e) {
    this.classList.remove('dragging');
    removeIndicator();
}

// --- TOUCH REORDER (mobile) ---
// The HTML5 drag API doesn't work on touch screens, so reorder via touch
// events instead. Grab a card by its drag handle, drag it, drop into the gap
// the indicator shows. Desktop mouse drag (above) is left untouched.
let touchReorder = null;

function enableTouchReorder(handle, card, listEl, itemSelector, getArr, onReorder) {
    handle.addEventListener('touchstart', (e) => {
        touchReorder = {
            card, listEl, itemSelector, getArr, onReorder,
            srcIndex: Number(card.dataset.index),
            refIndex: null,
            insertAfter: false
        };
        card.classList.add('dragging');
        e.preventDefault(); // claim the gesture: no scroll/selection from the handle
    }, { passive: false });
}

document.addEventListener('touchmove', (e) => {
    if (!touchReorder) return;
    e.preventDefault(); // suppress list scrolling while dragging
    const t = e.touches[0];
    if (!t) return;
    const el = document.elementFromPoint(t.clientX, t.clientY);
    const overCard = el && el.closest(touchReorder.itemSelector);
    // Ignore points outside this list or over the card being dragged
    if (!overCard || overCard === touchReorder.card || !touchReorder.listEl.contains(overCard)) return;

    const indicator = getOrCreateIndicator();
    const rect = overCard.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    if (t.clientY < midY) {
        overCard.parentNode.insertBefore(indicator, overCard);
        touchReorder.insertAfter = false;
    } else {
        overCard.parentNode.insertBefore(indicator, overCard.nextSibling);
        touchReorder.insertAfter = true;
    }
    touchReorder.refIndex = Number(overCard.dataset.index);
}, { passive: false });

function endTouchReorder(commit) {
    if (!touchReorder) return;
    const tr = touchReorder;
    touchReorder = null;
    tr.card.classList.remove('dragging');
    removeIndicator();
    if (!commit || tr.refIndex === null || tr.refIndex === tr.srcIndex) return;

    // Mirror the mouse handleDrop math so touch and desktop reorder identically
    const arr = tr.getArr();
    const item = arr[tr.srcIndex];
    if (item === undefined) return;
    arr.splice(tr.srcIndex, 1);
    let dropIndex = tr.refIndex;
    if (tr.srcIndex < dropIndex) dropIndex--;
    let insertAt = tr.insertAfter ? dropIndex + 1 : dropIndex;
    insertAt = Math.max(0, Math.min(insertAt, arr.length));
    arr.splice(insertAt, 0, item);
    tr.onReorder();
}

document.addEventListener('touchend', () => endTouchReorder(true));
document.addEventListener('touchcancel', () => endTouchReorder(false));

window.editGroup = (id) => {
    STATE.editingGroupId = id;
    startEditing();
};

window.resetRoutineProgress = (groupId) => {
    // Reset means "I'm going to do this again", not "that never happened" —
    // the sets you already did were a real session, so bank them first.
    const group = STATE.groups.find(g => g.id === groupId);
    if (group) commitSession(group, 'auto');
    clearWorkoutProgress(groupId);
    renderHome();
};

window.completeRoutineProgress = (groupId) => {
    const group = STATE.groups.find(g => g.id === groupId);
    if (!group || group.exercises.length === 0) return;
    // Build completed sets for all exercises
    const completedSets = group.exercises.map(ex => {
        const totalSets = parseInt(ex.sets) || 3;
        return Array.from({ length: totalSets }, (_, i) => i + 1);
    });
    const completedRests = group.exercises.map((ex, i) => {
        const rests = [];
        const totalSets = parseInt(ex.sets) || 3;
        if (ex.rest > 0) {
            for (let r = 1; r < totalSets; r++) rests.push(r);
        }
        // Add rest-after-exercise if applicable (not for last exercise)
        const exBetweenRest = parseInt(ex.betweenRest) || 120;
        if (exBetweenRest > 0 && i < group.exercises.length - 1) {
            rests.push(-1);
        }
        return rests;
    });
    // Completing a routine you had partly done finishes THAT session, so keep
    // its id and its start time. Completing one that was already finished is a
    // new session instead, or every later tap would rewrite the first record.
    const prev = loadReconciledProgress(group);
    const continuing = prev && hasAnyCompletedSets(prev) && !isRoutineComplete(group, prev);
    safeSetItem('workoutProgress_' + groupId, JSON.stringify({
        exIndex: group.exercises.length - 1,
        setIndex: parseInt(group.exercises[group.exercises.length - 1].sets) || 3,
        completedSets,
        completedRests,
        // Whatever was genuinely timed before the tap is kept; the sets this
        // synthesises have no durations, which reads as "done, untimed".
        completedSetDurations: continuing ? prev.completedSetDurations : [],
        completedRestDurations: continuing ? prev.completedRestDurations : [],
        startedAt: continuing ? prev.startedAt : null,
        sessionId: continuing ? prev.sessionId : null,
        timestamp: Date.now()
    }));
    touchUpdatedAt();
    debouncedSyncSave();
    commitSession(group, 'complete');
    renderHome();
};

window.openExerciseModal = (index = -1, skipHash) => {
    editingExerciseIndex = index;

    if (index > -1) {
        // Edit Mode
        const ex = tempExercises[index];
        modalTitle.textContent = 'Edit Exercise';
        saveExModalBtn.textContent = 'Update';
        deleteExModalBtn.classList.remove('hidden');

        exInputs.name.value = ex.name;
        exInputs.link.value = ex.link || '';
        exInputs.tool.value = ex.tool;
        exInputs.weight.value = ex.weight;
        exInputs.unit.value = ex.unit || 'lbs';
        exInputs.sets.value = ex.sets;
        exInputs.reps.value = ex.reps;
        exInputs.rest.value = ex.rest;
        exInputs.betweenRest.value = ex.betweenRest ?? 120;

        if (!skipHash) {
            updateHash('edit/' + STATE.editingGroupId + '/ex/' + index);
        }
    } else {
        // Add Mode
        modalTitle.textContent = 'Add Exercise';
        saveExModalBtn.textContent = 'Add';
        deleteExModalBtn.classList.add('hidden');

        exInputs.name.value = '';
        exInputs.link.value = '';
        exInputs.tool.value = 'Dumbbell';
        exInputs.weight.value = 30;
        exInputs.unit.value = 'lbs';
        exInputs.sets.value = 3;
        exInputs.reps.value = 8;
        exInputs.rest.value = 60;
        exInputs.betweenRest.value = 120;
    }

    openModal(exerciseModal);
};

addExerciseBtn.addEventListener('click', () => openExerciseModal(-1));

saveExModalBtn.addEventListener('click', () => {
    const name = exInputs.name.value.trim();
    if (!name) return alert('Name is required');

    const link = exInputs.link.value.trim();

    // Create exercise object
    const exerciseData = {
        name: name,
        link: link,
        img: (editingExerciseIndex > -1 && tempExercises[editingExerciseIndex].img) ? tempExercises[editingExerciseIndex].img : null,
        tool: exInputs.tool.value,
        weight: parseInt(exInputs.weight.value) || 0,
        unit: exInputs.unit.value || 'lbs',
        sets: parseInt(exInputs.sets.value) || 3,
        reps: parseInt(exInputs.reps.value) || 0,
        rest: parseInt(exInputs.rest.value) || 60,
        betweenRest: parseInt(exInputs.betweenRest.value) || 120
    };

    let targetIndex = editingExerciseIndex;

    if (editingExerciseIndex > -1) {
        // Update existing
        exerciseData.id = tempExercises[editingExerciseIndex].id;
        tempExercises[editingExerciseIndex] = exerciseData;
    } else {
        // Create new
        exerciseData.id = uid();
        tempExercises.push(exerciseData);
        targetIndex = tempExercises.length - 1;
    }

    // Trigger metadata fetch 
    if (link && !extractYoutubeId(link)) {
        fetchLinkMetadata(link, targetIndex);
    }

    closeModal(exerciseModal);
    renderEditExercises();
    persistCurrentGroup(); // AUTO-SAVE on add/update
    restoreEditHash();
});

deleteExModalBtn.addEventListener('click', () => {
    if (editingExerciseIndex > -1) {
        tempExercises.splice(editingExerciseIndex, 1);
        closeModal(exerciseModal);
        renderEditExercises();
        persistCurrentGroup(); // AUTO-SAVE on delete
        restoreEditHash();
    }
});

cancelExModalBtn.addEventListener('click', () => {
    closeModal(exerciseModal);
    // Restore hash to edit view
    restoreEditHash();
});

// Click outside modal content to close (without saving)
exerciseModal.addEventListener('click', (e) => {
    if (e.target === exerciseModal) {
        closeModal(exerciseModal);
        restoreEditHash();
    }
});

// 'Done' button - Return to home, discard if empty new routine
cancelEditBtn.addEventListener('click', () => {
    // If new routine with no name and no exercises, discard it
    if (STATE.isNewRoutine && STATE.editingGroupId) {
        const name = groupNameInput.value.trim();
        const hasExercises = tempExercises.length > 0;

        if (!name && !hasExercises) {
            const idx = STATE.groups.findIndex(g => g.id === STATE.editingGroupId);
            if (idx > -1) {
                STATE.groups.splice(idx, 1);
                saveData(); // Commit removal
            }
        }
    }

    STATE.isNewRoutine = false;
    STATE.editingGroupId = null;
    switchView('home');
    renderHome();
});

// Archive routine (Global)
window.archiveRoutine = (id) => {
    if (!id) return;

    // Check if we are editing this group currently
    if (STATE.editingGroupId === id) {
        STATE.editingGroupId = null; // exit edit mode if active
    }

    const idx = STATE.groups.findIndex(g => g.id === id);
    if (idx > -1) {
        const archived = STATE.groups.splice(idx, 1)[0];
        archived.archivedAt = new Date().toISOString();
        STATE.archived.push(archived);
        saveData();

        // If we were in edit view for this group, go home
        const hashId = window.location.hash.split('/')[1];
        if (hashId === id) {
            switchView('home');
        }
        renderHome();
    }
};

// Archive button in edit view
const archiveBtn = document.getElementById('archive-btn');
archiveBtn.addEventListener('click', () => {
    if (STATE.editingGroupId) {
        window.archiveRoutine(STATE.editingGroupId);
    }
});

// --- AUDIO SYSTEM ---

let audioCtx = null;
let audioVolume = 1.0;
let audioMuted = localStorage.getItem('workoutAudioMuted') === 'true';

function getAudioContext() {
    if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    return audioCtx;
}

// iOS Safari starts an AudioContext suspended unless it's created/resumed
// inside a user gesture. The chime fires later, from a timer expiry (not a
// gesture), so prime the context on the first pointer interaction of the
// session. Stays registered (not once) to self-heal after the OS suspends
// audio during a call/Siri interruption.
function unlockAudioContext() {
    try {
        const ctx = getAudioContext();
        if (ctx.state === 'suspended') ctx.resume();
    } catch (e) {
        // best-effort — audio is non-critical
    }
}
document.addEventListener('pointerdown', unlockAudioContext, { capture: true, passive: true });

function playChime() {
    if (audioMuted) return;
    try {
        const ctx = getAudioContext();
        // Belt-and-braces: resume if a prior gesture didn't (also helps
        // desktop Chrome's autoplay policy). No-op on iOS without a gesture.
        if (ctx.state === 'suspended') ctx.resume();
        const gainNode = ctx.createGain();
        gainNode.gain.value = audioVolume;
        gainNode.connect(ctx.destination);

        // 4-note Westminster-style chime
        const frequencies = [659.25, 523.25, 587.33, 392.00]; // E5, C5, D5, G4
        const durations = [0.6, 0.6, 0.6, 1.2]; // note length in seconds
        const spacing = 0.5; // gap between note starts in seconds
        frequencies.forEach((freq, i) => {
            const osc = ctx.createOscillator();
            osc.type = 'sine';
            osc.frequency.value = freq;

            const noteGain = ctx.createGain();
            const startTime = ctx.currentTime + i * spacing;
            noteGain.gain.setValueAtTime(0, startTime);
            noteGain.gain.linearRampToValueAtTime(audioVolume * 0.7, startTime + 0.06);
            noteGain.gain.exponentialRampToValueAtTime(0.001, startTime + durations[i]);

            osc.connect(noteGain);
            noteGain.connect(gainNode);
            osc.start(startTime);
            osc.stop(startTime + durations[i] + 0.1);
        });
    } catch (e) {
        // Audio playback failed silently — non-critical
    }
}

// Settings dropdown toggle
const settingsBtn = document.getElementById('settings-btn');
const settingsMenu = document.getElementById('settings-menu');

settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsMenu.classList.toggle('hidden');
});

document.addEventListener('click', () => {
    settingsMenu.classList.add('hidden');
    closeAllCardMenus();
    if (typeof closeHistoryFilter === 'function') closeHistoryFilter();
});

// Mute toggle (in settings dropdown)
const muteToggle = document.getElementById('mute-toggle');
muteToggle.innerHTML = audioMuted ? '<span class="material-icons-outlined">volume_off</span> Sound Off' : '<span class="material-icons-outlined">volume_up</span> Sound On';

muteToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    audioMuted = !audioMuted;
    muteToggle.innerHTML = audioMuted ? '<span class="material-icons-outlined">volume_off</span> Sound Off' : '<span class="material-icons-outlined">volume_up</span> Sound On';
    safeSetItem('workoutAudioMuted', audioMuted);
});

// Card menu helpers
window.toggleCardMenu = (btn) => {
    const menu = btn.nextElementSibling;
    const wasHidden = menu.classList.contains('hidden');
    closeAllCardMenus();
    if (wasHidden) menu.classList.remove('hidden');
};

window.closeAllCardMenus = () => {
    document.querySelectorAll('.card-dropdown-menu').forEach(m => m.classList.add('hidden'));
};

// --- WORKOUT MODE LOGIC ---

let workoutTimerInterval;

window.startWorkout = (groupId, skipHash) => {
    const group = STATE.groups.find(g => g.id === groupId);
    if (!group || group.exercises.length === 0) return;

    // reconcileProgress guarantees every array is parallel to group.exercises
    // and that exIndex/setIndex are in range, whatever the routine looked like
    // when the snapshot was written.
    const saved = loadWorkoutProgress(groupId);
    const progress = reconcileProgress(group, saved);

    // Resume the original session clock when picking a workout back up, so a
    // session interrupted and resumed reports its true elapsed time rather
    // than restarting from zero. A fully-complete or long-stale snapshot means
    // this is a new session instead.
    const resumable = progress.startedAt
        && (Date.now() - progress.startedAt) < MAX_SESSION_MS
        && !isRoutineComplete(group, progress);

    // Starting a fresh clock means the previous run is over. Bank it before
    // this one writes over its snapshot — this is the "closed the tab, came
    // back days later" case, and the only record of that workout.
    const setsOnEntry = countCompletedSets(progress);
    if (!resumable && setsOnEntry > 0) commitSession(group, 'auto');

    STATE.activeWorkout = {
        group: group,
        exIndex: progress.exIndex,
        setIndex: progress.setIndex,
        state: 'IDLE',
        setStartTime: null,
        restEndTime: null,
        startedAt: resumable ? progress.startedAt : Date.now(),
        // Resuming continues the same session record; a fresh clock is a new
        // run and needs its own.
        sessionId: resumable ? progress.sessionId : null,
        // Sets already on the board when this run began — opening a finished
        // routine carries them over. A run that adds nothing to this isn't a
        // workout, and logging it would duplicate the session just committed.
        baselineSets: resumable ? 0 : setsOnEntry,
        completedSets: progress.completedSets,
        completedRests: progress.completedRests,
        completedSetDurations: progress.completedSetDurations,
        completedRestDurations: progress.completedRestDurations,
        // Sync uses these to tell the other device's newer work from ours
        savedAt: saved ? (saved.timestamp || 0) : 0,
        openedAt: Date.now()
    };

    startWorkoutTimer();
    updateWorkoutUI();
    switchView('workout', true);
    if (!skipHash) {
        updateHash('workout/' + groupId);
    }
};

function startWorkoutTimer() {
    clearInterval(workoutTimerInterval);
    workoutTimerInterval = setInterval(() => {
        if (!STATE.activeWorkout) return;
        const { state, restEndTime, setStartTime } = STATE.activeWorkout;
        if (state === 'REST') {
            const remaining = Math.ceil((restEndTime - Date.now()) / 1000);
            if (remaining <= 0) {
                activeTimerDisplay.textContent = '00:00';
                finishRest(true);
            } else {
                activeTimerDisplay.textContent = formatTimeSeconds(remaining);
            }
        } else if (state === 'WORK' && setStartTime) {
            const elapsed = Math.floor((Date.now() - setStartTime) / 1000);
            activeTimerDisplay.textContent = formatTimeSeconds(elapsed);
        }
        // IDLE: timer stays at 00:00, no counting
    }, 100);
}

function formatTimeSeconds(sec) {
    const h = Math.floor(sec / 3600);
    const mm = Math.floor((sec % 3600) / 60).toString().padStart(2, '0');
    const ss = (sec % 60).toString().padStart(2, '0');
    // Hours only appear past the 1h mark, so the set/rest timer keeps its MM:SS
    // shape while a long session no longer reports "90:00" for an hour and a half.
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatSetDuration(sec) {
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = (sec % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
}

function updateWorkoutUI() {
    if (!STATE.activeWorkout) return; // workout may have been cleared (e.g. async observer after navigating home)
    const { group, exIndex, setIndex, state, completedSets } = STATE.activeWorkout;
    const exercise = group.exercises[exIndex];



    // Collapse header on exercise change (mobile)
    workoutHeaderEl.classList.remove('expanded');

    // Exercise header
    currentExName.textContent = exercise.name;
    currentExMeta.textContent = `${exercise.tool} • ${exercise.weight} ${exercise.unit || 'lbs'}`;

    // Media Logic
    const thumbUrl = getThumbnailUrl(exercise.link, exercise.img);
    if (thumbUrl && !thumbUrl.includes('svg')) {
        currentExThumb.src = thumbUrl;
        currentExThumb.classList.remove('hidden');
        whThumb.src = thumbUrl;
        whThumb.classList.remove('no-thumb');
    } else {
        currentExThumb.classList.add('hidden');
        whThumb.src = '';
        whThumb.classList.add('no-thumb');
    }

    if (exercise.link) {
        currentExLink.href = exercise.link;
        currentExLink.classList.remove('hidden');
    } else {
        currentExLink.classList.add('hidden');
    }

    // Exercise pills navigation — reuse shared progress pills
    exercisePills.innerHTML = buildProgressPillsHtml(group, exIndex, completedSets);
    // Attach click handlers to each pill
    exercisePills.querySelectorAll('.progress-pill').forEach((pill, idx) => {
        pill.style.cursor = 'pointer';
        pill.addEventListener('click', () => {
            STATE.activeWorkout.exIndex = idx;
            STATE.activeWorkout.setIndex = findNextIncompleteSet(idx);
            STATE.activeWorkout.state = 'IDLE';
            STATE.activeWorkout.setStartTime = null;
            activeTimerDisplay.textContent = '00:00';
            updateWorkoutUI();
        });
    });

    // Reps badge — show "Resting" during rest, otherwise reps
    if (state === 'REST') {
        targetRepsDisplay.textContent = 'Resting';
        targetRepsDisplay.classList.add('resting');
    } else {
        targetRepsDisplay.textContent = `${exercise.reps} reps`;
        targetRepsDisplay.classList.remove('resting');
    }

    // Render sets grid with rest cards
    const totalSets = parseInt(exercise.sets) || 3;
    const completed = completedSets[exIndex] || [];
    const completedR = STATE.activeWorkout.completedRests[exIndex] || [];
    const completedD = (STATE.activeWorkout.completedSetDurations && STATE.activeWorkout.completedSetDurations[exIndex]) || {};
    const completedRD = (STATE.activeWorkout.completedRestDurations && STATE.activeWorkout.completedRestDurations[exIndex]) || {};
    setsContainer.innerHTML = '';

    for (let i = 1; i <= totalSets; i++) {
        const card = document.createElement('div');
        card.className = 'set-card';
        card.style.cursor = 'pointer'; // Make it clickable

        // Click handler for set
        card.addEventListener('click', () => {
            jumpToStep(exIndex, 'SET', i);
        });

        if (completed.includes(i)) {
            card.classList.add('completed');
            const dur = completedD[i];
            const display = (dur != null) ? formatSetDuration(dur) : '<span class="material-icons-outlined">check</span>';
            const numClass = (dur != null) ? 'set-number set-duration' : 'set-number';
            card.innerHTML = `<span class="set-label">Set</span><span class="${numClass}">${display}</span><span class="set-check material-icons-outlined">check_circle</span>`;
        } else if (i === setIndex && state === 'WORK') {
            card.classList.add('active');
            card.classList.add('in-progress');
            card.innerHTML = `<span class="set-label">Set</span><span class="set-number">●</span>`;
        } else if (i === setIndex && state !== 'REST') {
            card.classList.add('active');
            card.innerHTML = `<span class="set-label">Set</span><span class="set-number">${i}</span>`;
        } else {
            card.classList.add('pending');
            card.innerHTML = `<span class="set-label">Set</span><span class="set-number">${i}</span>`;
        }
        setsContainer.appendChild(card);

        // Rest card between sets (not after last)
        if (i < totalSets && exercise.rest > 0) {
            const restCard = document.createElement('div');
            restCard.className = 'set-card rest-card';
            restCard.style.cursor = 'pointer'; // Make it clickable

            // Click handler for rest
            restCard.addEventListener('click', () => {
                jumpToStep(exIndex, 'REST', i);
            });

            if (completedR.includes(i)) {
                restCard.classList.add('rest-done');
                const rDur = completedRD[i];
                const rDisplay = (rDur != null) ? formatSetDuration(rDur) : '<span class="material-icons-outlined">check</span>';
                const rNumClass = (rDur != null) ? 'set-number set-duration' : 'set-number';
                restCard.innerHTML = `<span class="set-label">Rest</span><span class="${rNumClass}">${rDisplay}</span><span class="set-check material-icons-outlined">check_circle</span>`;
            } else if (state === 'REST' && completed.includes(i) && !completed.includes(i + 1)) {
                restCard.classList.add('rest-active');
                restCard.innerHTML = `<span class="set-label">Rest</span><span class="set-number">●</span>`;
            } else {
                restCard.innerHTML = `<span class="set-label">Rest</span><span class="set-number">${escapeHtml(exercise.rest)}s</span>`;
            }
            setsContainer.appendChild(restCard);
        }
    }

    // Rest-after-exercise card at end (before next exercise)
    const afterExRest = parseInt(exercise.betweenRest) || 120;
    if (afterExRest > 0 && exIndex < group.exercises.length - 1) {
        const allSetsComplete = completed.length >= totalSets;
        const globalRestCard = document.createElement('div');
        globalRestCard.className = 'set-card rest-card';
        globalRestCard.style.cursor = 'pointer';

        globalRestCard.addEventListener('click', () => {
            jumpToStep(exIndex, 'REST', -1);
        });

        if (completedR.includes(-1)) {
            globalRestCard.classList.add('rest-done');
            const gDur = completedRD[-1];
            const gDisplay = (gDur != null) ? formatSetDuration(gDur) : '<span class="material-icons-outlined">check</span>';
            const gNumClass = (gDur != null) ? 'set-number set-duration' : 'set-number';
            globalRestCard.innerHTML = `<span class="set-label">Rest</span><span class="${gNumClass}">${gDisplay}</span><span class="set-check material-icons-outlined">check_circle</span>`;
        } else if (state === 'REST' && allSetsComplete) {
            globalRestCard.classList.add('rest-active');
            globalRestCard.innerHTML = `<span class="set-label">Rest</span><span class="set-number">●</span>`;
        } else {
            globalRestCard.innerHTML = `<span class="set-label">Rest</span><span class="set-number">${afterExRest}s</span>`;
        }
        setsContainer.appendChild(globalRestCard);
    }



    // Prev/Next exercise nav
    prevExerciseNav.innerHTML = '';
    if (exIndex > 0) {
        const prevBtn = document.createElement('div');
        prevBtn.className = 'set-card nav-card';
        prevBtn.innerHTML = `<span class="set-label">Prev</span><span class="set-number"><span class="material-icons-outlined">arrow_back</span></span>`;
        prevBtn.addEventListener('click', () => {
            STATE.activeWorkout.exIndex--;
            STATE.activeWorkout.setIndex = 1;
            STATE.activeWorkout.state = 'IDLE';
            STATE.activeWorkout.setStartTime = null;
            activeTimerDisplay.textContent = '00:00';
            updateWorkoutUI();
        });
        prevExerciseNav.appendChild(prevBtn);
    }

    nextExerciseNav.innerHTML = '';
    if (exIndex < group.exercises.length - 1) {
        const nextBtn = document.createElement('div');
        nextBtn.className = 'set-card nav-card';
        nextBtn.innerHTML = `<span class="set-label">Next</span><span class="set-number"><span class="material-icons-outlined">arrow_forward</span></span>`;
        nextBtn.addEventListener('click', () => {
            STATE.activeWorkout.exIndex++;
            STATE.activeWorkout.setIndex = 1;
            STATE.activeWorkout.state = 'IDLE';
            STATE.activeWorkout.setStartTime = null;
            activeTimerDisplay.textContent = '00:00';
            updateWorkoutUI();
        });
        nextExerciseNav.appendChild(nextBtn);
    }

    // Button state — unified action button for all states
    const allSetsComplete = completed.length >= totalSets;
    const isLastExercise = exIndex === group.exercises.length - 1;

    if (state === 'IDLE') {
        if (allSetsComplete && isLastExercise) {
            actionBtn.textContent = 'FINISH WORKOUT';
        } else if (allSetsComplete) {
            actionBtn.textContent = 'NEXT EXERCISE';
        } else {
            actionBtn.textContent = `START SET ${setIndex}`;
        }
        actionBtn.classList.remove('secondary');
        actionBtn.classList.add('primary');
        activeTimerDisplay.classList.remove('rest-mode');
        // Flash the timer and button when a set is ready to start
        const shouldFlash = !allSetsComplete;
        activeTimerDisplay.classList.toggle('idle-flash', shouldFlash);
        actionBtn.classList.toggle('idle-flash', shouldFlash);
    } else if (state === 'WORK') {
        actionBtn.textContent = 'END SET';
        actionBtn.classList.remove('primary');
        actionBtn.classList.add('secondary');
        activeTimerDisplay.classList.remove('rest-mode');
        activeTimerDisplay.classList.remove('idle-flash');
        actionBtn.classList.remove('idle-flash');
    } else {
        // REST — show END REST
        actionBtn.textContent = 'END REST';
        actionBtn.classList.remove('primary');
        actionBtn.classList.add('secondary');
        activeTimerDisplay.classList.add('rest-mode');
        activeTimerDisplay.classList.remove('idle-flash');
        actionBtn.classList.remove('idle-flash');
    }
}


function jumpToStep(targetExIndex, type, targetIndex) {
    // 1. Reset timer/state
    STATE.activeWorkout.state = 'IDLE';
    STATE.activeWorkout.setStartTime = null;
    activeTimerDisplay.textContent = '00:00';

    // 2. Update Exercise Index
    STATE.activeWorkout.exIndex = targetExIndex;

    const group = STATE.activeWorkout.group;
    const exercise = group.exercises[targetExIndex];
    const totalSets = parseInt(exercise.sets) || 3;

    // 3. Mark sets/rests as completed or not based on target
    const newCompletedSets = [];
    const newCompletedRests = [];

    // Determine the "cutoff" point
    // If targeting Set 3, Set 1&2 are done. Set 3 is not.
    // If targeting Rest 2, Set 1,2 and Rest 1 are done. Rest 2 is current (active).

    if (type === 'SET') {
        // Before target set
        for (let i = 1; i < targetIndex; i++) {
            newCompletedSets.push(i);
        }

        // Rests before target set
        // Rest 1 comes after Set 1. So if we are at Set 3, Rest 1 and Rest 2 are done.
        for (let i = 1; i < targetIndex; i++) {
            // Check if rest exists for this step
            if (exercise.rest > 0) newCompletedRests.push(i);
        }

        // Set state for the target
        STATE.activeWorkout.setIndex = targetIndex;
        STATE.activeWorkout.state = 'IDLE';

    } else if (type === 'REST') {
        // Target is a rest period
        // If target is Rest 2: Set 1, Set 2 are done. Rest 1 is done.

        // Global rest (-1) implies all sets done
        if (targetIndex === -1) {
            for (let i = 1; i <= totalSets; i++) newCompletedSets.push(i);
            // All normal rests done
            for (let i = 1; i < totalSets; i++) if (exercise.rest > 0) newCompletedRests.push(i);

            STATE.activeWorkout.setIndex = totalSets; // or technically "after" last set

            // Enter Rest
            STATE.activeWorkout.state = 'REST';
            STATE.activeWorkout.restAfterSet = -1;
            const afterExRestVal = parseInt(exercise.betweenRest) || 120;
            STATE.activeWorkout.restEndTime = Date.now() + (afterExRestVal * 1000);

        } else {
            // Normal rest (e.g. Rest 2)
            // Sets up to and including targetIndex are done
            for (let i = 1; i <= targetIndex; i++) newCompletedSets.push(i);

            // Rests before targetIndex are done
            for (let i = 1; i < targetIndex; i++) if (exercise.rest > 0) newCompletedRests.push(i);

            STATE.activeWorkout.setIndex = targetIndex; // associated set

            // Enter Rest
            STATE.activeWorkout.state = 'REST';
            STATE.activeWorkout.restAfterSet = targetIndex;
            STATE.activeWorkout.restEndTime = Date.now() + (exercise.rest * 1000);
        }
    }

    STATE.activeWorkout.completedSets[targetExIndex] = newCompletedSets;
    STATE.activeWorkout.completedRests[targetExIndex] = newCompletedRests;

    // Preserve durations for sets that remain marked complete; drop any that were uncompleted
    const oldDurs = (STATE.activeWorkout.completedSetDurations && STATE.activeWorkout.completedSetDurations[targetExIndex]) || {};
    const newDurs = {};
    newCompletedSets.forEach(s => {
        if (oldDurs[s] != null) newDurs[s] = oldDurs[s];
    });
    if (!STATE.activeWorkout.completedSetDurations) STATE.activeWorkout.completedSetDurations = [];
    STATE.activeWorkout.completedSetDurations[targetExIndex] = newDurs;

    // Same for rest durations
    const oldRDurs = (STATE.activeWorkout.completedRestDurations && STATE.activeWorkout.completedRestDurations[targetExIndex]) || {};
    const newRDurs = {};
    newCompletedRests.forEach(r => {
        if (oldRDurs[r] != null) newRDurs[r] = oldRDurs[r];
    });
    if (!STATE.activeWorkout.completedRestDurations) STATE.activeWorkout.completedRestDurations = [];
    STATE.activeWorkout.completedRestDurations[targetExIndex] = newRDurs;

    saveWorkoutProgress();
    updateWorkoutUI();
}

function findNextIncompleteSet(exIndex) {
    const exercise = STATE.activeWorkout.group.exercises[exIndex];
    const totalSets = parseInt(exercise.sets) || 3;
    const completed = STATE.activeWorkout.completedSets[exIndex] || [];
    for (let i = 1; i <= totalSets; i++) {
        if (!completed.includes(i)) return i;
    }
    return totalSets; // all done
}

actionBtn.addEventListener('click', () => {
    if (!STATE.activeWorkout) return;
    const { group, exIndex, setIndex, state, completedSets } = STATE.activeWorkout;
    const exercise = group.exercises[exIndex];
    const totalSets = parseInt(exercise.sets) || 3;
    const allComplete = completedSets[exIndex].length >= totalSets;

    if (state === 'IDLE') {
        if (allComplete) {
            // All sets done — check for rest-after-exercise before next exercise
            const afterExRestVal1 = parseInt(exercise.betweenRest) || 120;
            const completedR = completedSets[exIndex] ? (STATE.activeWorkout.completedRests[exIndex] || []) : [];
            if (exIndex < group.exercises.length - 1 && afterExRestVal1 > 0 && !completedR.includes(-1)) {
                // Start rest after exercise
                STATE.activeWorkout.state = 'REST';
                STATE.activeWorkout.restAfterSet = -1; // marker for after-exercise rest
                STATE.activeWorkout.restEndTime = Date.now() + (afterExRestVal1 * 1000);
                saveWorkoutProgress();
                updateWorkoutUI();
            } else if (exIndex < group.exercises.length - 1) {
                STATE.activeWorkout.exIndex++;
                STATE.activeWorkout.setIndex = findNextIncompleteSet(exIndex + 1);
                STATE.activeWorkout.state = 'IDLE';
                saveWorkoutProgress();
                updateWorkoutUI();
            } else {
                finishWorkout();
            }
        } else {
            // START SET — transition to WORK
            STATE.activeWorkout.state = 'WORK';
            STATE.activeWorkout.setStartTime = Date.now();
            activeTimerDisplay.textContent = '00:00';
            updateWorkoutUI();
        }
    } else if (state === 'REST') {
        // Skip rest — same as finishRest
        finishRest();
    } else if (state === 'WORK') {
        // END SET — mark complete + record duration
        if (!completedSets[exIndex].includes(setIndex)) {
            completedSets[exIndex].push(setIndex);
        }
        if (STATE.activeWorkout.setStartTime) {
            const durSec = Math.max(0, Math.floor((Date.now() - STATE.activeWorkout.setStartTime) / 1000));
            if (!STATE.activeWorkout.completedSetDurations[exIndex]) STATE.activeWorkout.completedSetDurations[exIndex] = {};
            STATE.activeWorkout.completedSetDurations[exIndex][setIndex] = durSec;
        }
        const nextIncomplete = findNextIncompleteSet(exIndex);
        STATE.activeWorkout.setIndex = nextIncomplete;
        STATE.activeWorkout.setStartTime = null;

        const stillRemaining = completedSets[exIndex].length < totalSets;
        if (stillRemaining && exercise.rest > 0) {
            // Rest between sets
            startRest(setIndex);
        } else if (!stillRemaining) {
            // All sets done — check for rest-after-exercise before next exercise
            const afterExRestVal2 = parseInt(exercise.betweenRest) || 120;
            const completedR = STATE.activeWorkout.completedRests[exIndex] || [];
            if (exIndex < group.exercises.length - 1 && afterExRestVal2 > 0 && !completedR.includes(-1)) {
                // Start rest after exercise
                STATE.activeWorkout.state = 'REST';
                STATE.activeWorkout.restAfterSet = -1;
                STATE.activeWorkout.restEndTime = Date.now() + (afterExRestVal2 * 1000);
                saveWorkoutProgress();
                updateWorkoutUI();
            } else {
                STATE.activeWorkout.state = 'IDLE';
                activeTimerDisplay.textContent = '00:00';
                saveWorkoutProgress();
                updateWorkoutUI();
            }
        } else {
            STATE.activeWorkout.state = 'IDLE';
            activeTimerDisplay.textContent = '00:00';
            saveWorkoutProgress();
            updateWorkoutUI();
        }
    }
});

// SPACE key triggers the action button during active workouts
document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    // Don't intercept when typing in inputs, textareas, or selects
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    // Nor when a dialog is open over the workout view — Space there belongs to
    // whichever button has focus, not to the set timer behind it
    if (isModalOpen()) return;
    // Only trigger during an active workout on the workout view
    if (!STATE.activeWorkout || views.workout.classList.contains('hidden')) return;
    e.preventDefault();
    actionBtn.click();
});

function startRest(afterSetIndex) {
    const { group, exIndex } = STATE.activeWorkout;
    const exercise = group.exercises[exIndex];

    STATE.activeWorkout.state = 'REST';
    STATE.activeWorkout.restAfterSet = afterSetIndex;
    STATE.activeWorkout.restEndTime = Date.now() + (exercise.rest * 1000);
    saveWorkoutProgress();
    updateWorkoutUI();
}

function finishRest(natural = false) {
    if (!STATE.activeWorkout) return;
    const { exIndex, restAfterSet, group } = STATE.activeWorkout;
    const exercise = group.exercises[exIndex];

    // Mark this rest as completed + record actual duration (configured - remaining)
    if (restAfterSet != null && !STATE.activeWorkout.completedRests[exIndex].includes(restAfterSet)) {
        STATE.activeWorkout.completedRests[exIndex].push(restAfterSet);
    }
    if (restAfterSet != null && STATE.activeWorkout.restEndTime) {
        const configured = restAfterSet === -1
            ? (parseInt(exercise.betweenRest) || 120)
            : (parseInt(exercise.rest) || 0);
        const remainingSec = Math.max(0, (STATE.activeWorkout.restEndTime - Date.now()) / 1000);
        const actualDur = Math.max(0, Math.round(configured - remainingSec));
        if (!STATE.activeWorkout.completedRestDurations[exIndex]) STATE.activeWorkout.completedRestDurations[exIndex] = {};
        STATE.activeWorkout.completedRestDurations[exIndex][restAfterSet] = actualDur;
    }

    // Play chime only on natural timer expiry
    if (natural) playChime();

    // If global rest (-1), advance to next exercise
    if (restAfterSet === -1 && exIndex < group.exercises.length - 1) {
        STATE.activeWorkout.exIndex++;
        STATE.activeWorkout.setIndex = findNextIncompleteSet(STATE.activeWorkout.exIndex);
    }

    STATE.activeWorkout.state = 'IDLE';
    STATE.activeWorkout.setStartTime = null;
    STATE.activeWorkout.restAfterSet = null;
    activeTimerDisplay.textContent = '00:00';
    saveWorkoutProgress();
    updateWorkoutUI();
}

// Back button — go back exactly one step (set or rest), including between exercises
document.getElementById('back-btn').addEventListener('click', () => {
    if (!STATE.activeWorkout) return;
    const { group, exIndex, completedSets, completedRests, state } = STATE.activeWorkout;
    const exercise = group.exercises[exIndex];
    const totalSets = parseInt(exercise.sets) || 3;

    if (state === 'REST') {
        const restAfterSet = STATE.activeWorkout.restAfterSet;

        // Determine which set to un-complete
        let setToUncomplete = restAfterSet;
        if (setToUncomplete === -1) {
            // If global rest, it was the last set
            setToUncomplete = parseInt(exercise.sets) || 3;
        }

        // Remove from completed sets
        if (setToUncomplete != null) {
            const sIdx = completedSets[exIndex].indexOf(setToUncomplete);
            if (sIdx >= 0) completedSets[exIndex].splice(sIdx, 1);
            if (STATE.activeWorkout.completedSetDurations[exIndex]) {
                delete STATE.activeWorkout.completedSetDurations[exIndex][setToUncomplete];
            }

            // Also revert set index to this set
            STATE.activeWorkout.setIndex = setToUncomplete;
        }

        // Cancel rest marker if it exists in completedRests (rare but possible if logic changes)
        // actually restAfterSet isn't added to completedRests until finishRest(), so we don't need to remove it from there
        // unless we are in a state where it was pre-added? No, finishRest adds it.
        // But wait, the original code tried to remove it from completedRests?
        // "const rIdx = completedRests[exIndex].indexOf(restAfterSet);"
        // It seems the previous logic assumed it might be there? 
        // Actually, if we are *in* REST, we haven't finished it, so it shouldn't be in completedRests yet.
        // However, let's keep the safety check just in case.
        if (restAfterSet != null) {
            const rIdx = completedRests[exIndex].indexOf(restAfterSet);
            if (rIdx >= 0) completedRests[exIndex].splice(rIdx, 1);
        }

        STATE.activeWorkout.state = 'IDLE';
        STATE.activeWorkout.restAfterSet = null;
        activeTimerDisplay.textContent = '00:00';
    } else if (state === 'WORK') {
        // Cancel current set timer
        STATE.activeWorkout.state = 'IDLE';
        STATE.activeWorkout.setStartTime = null;
        activeTimerDisplay.textContent = '00:00';

        // If there was a rest immediately before this set (i.e. set > 1), go back to it
        if (STATE.activeWorkout.setIndex > 1) {
            const prevSet = STATE.activeWorkout.setIndex - 1;
            // Check if that previous rest was completed
            if (completedRests[exIndex].includes(prevSet)) {
                // Remove it from completed
                const rIdx = completedRests[exIndex].indexOf(prevSet);
                if (rIdx >= 0) completedRests[exIndex].splice(rIdx, 1);
                if (STATE.activeWorkout.completedRestDurations[exIndex]) {
                    delete STATE.activeWorkout.completedRestDurations[exIndex][prevSet];
                }

                // Enter REST state
                STATE.activeWorkout.state = 'REST';
                STATE.activeWorkout.restAfterSet = prevSet;
                STATE.activeWorkout.restEndTime = Date.now() + (exercise.rest * 1000);
                // Note: setIndex stays at current (upcoming) set
            }
        }
    } else {
        // IDLE — undo the last completed step
        // Check if there are completed rests for this exercise that should be undone
        const lastCompletedSet = completedSets[exIndex].length > 0 ? Math.max(...completedSets[exIndex]) : 0;

        // Find the absolute last completed rest
        // Note: global rest is -1. 
        // We need to handle: 
        // 1. Normal rest (e.g. Set 1 -> Rest 1 -> IDLE Set 2)
        // 2. Global rest (e.g. Ex 1 Done -> Global Rest -> IDLE Ex 2)

        const completedRestsForEx = completedRests[exIndex].filter(r => r > 0);
        const hasGlobalRest = completedRests[exIndex].includes(-1);

        const lastNormalRest = completedRestsForEx.length > 0 ? Math.max(...completedRestsForEx) : 0;

        // Scenario 1: Just finished a normal rest (Set X -> Rest X -> We are at Set X+1 IDLE)
        // We want to go back to Rest X
        if (lastNormalRest > 0 && lastNormalRest >= lastCompletedSet) {
            const rIdx = completedRests[exIndex].indexOf(lastNormalRest);
            if (rIdx >= 0) completedRests[exIndex].splice(rIdx, 1);
            if (STATE.activeWorkout.completedRestDurations[exIndex]) {
                delete STATE.activeWorkout.completedRestDurations[exIndex][lastNormalRest];
            }

            // Go to REST state
            STATE.activeWorkout.state = 'REST';
            STATE.activeWorkout.restAfterSet = lastNormalRest;
            STATE.activeWorkout.restEndTime = Date.now() + (exercise.rest * 1000);
            STATE.activeWorkout.setIndex = lastNormalRest + 1; // Ensure we are targeting the next set

        } else if (completedSets[exIndex].length > 0) {
            // Scenario 2: Just finished a set (Set X -> IDLE, no rest yet or rest skipped)
            // Undo that set
            const lastSet = completedSets[exIndex].pop();
            if (STATE.activeWorkout.completedSetDurations[exIndex]) {
                delete STATE.activeWorkout.completedSetDurations[exIndex][lastSet];
            }
            STATE.activeWorkout.setIndex = lastSet;
        } else if (exIndex > 0) {
            // Scenario 3: At start of new exercise (Ex 2 IDLE)
            // Check if we came from a global rest
            // We need to look at PREVIOUS exercise's completed rests to see if -1 is there
            const prevIdx = exIndex - 1;
            const prevGroupRest = completedRests[prevIdx].includes(-1);

            if (prevGroupRest) {
                // Back into Global Rest
                const rIdx = completedRests[prevIdx].indexOf(-1);
                if (rIdx >= 0) completedRests[prevIdx].splice(rIdx, 1);
                if (STATE.activeWorkout.completedRestDurations[prevIdx]) {
                    delete STATE.activeWorkout.completedRestDurations[prevIdx][-1];
                }

                STATE.activeWorkout.exIndex = prevIdx; // Go back to prev ex context (conceptually)
                // actually wait, global rest happens "between" exercises but visually we might want to stay on current?
                // No, global rest card is at end of Prev Ex.

                const prevExercise = group.exercises[prevIdx];
                const prevTotalSets = parseInt(prevExercise.sets) || 3;

                STATE.activeWorkout.state = 'REST';
                STATE.activeWorkout.restAfterSet = -1;
                const afterExRestVal3 = parseInt(prevExercise.betweenRest) || 120;
                STATE.activeWorkout.restEndTime = Date.now() + (afterExRestVal3 * 1000);

                STATE.activeWorkout.setIndex = prevTotalSets; // technically done
            } else {
                // Just go back to previous exercise end state (IDLE at end)
                STATE.activeWorkout.exIndex = prevIdx;
                const prevExercise = group.exercises[prevIdx];
                const prevTotalSets = parseInt(prevExercise.sets) || 3;
                STATE.activeWorkout.setIndex = prevTotalSets;

                // If the previous exercise was fully complete, we might want to un-complete its last set? 
                // That depends on user intent. Standard "Back" usually just undoes navigation.
                // Let's just go to the end of that exercise.
            }
        }
    }
    saveWorkoutProgress();
    updateWorkoutUI();
});

// Complete Set — mark all sets for current exercise as done
document.getElementById('complete-exercise-btn').addEventListener('click', () => {
    if (!STATE.activeWorkout) return;
    const { group, exIndex, completedSets } = STATE.activeWorkout;
    const exercise = group.exercises[exIndex];
    const totalSets = parseInt(exercise.sets) || 3;

    // Mark all sets as completed
    completedSets[exIndex] = Array.from({ length: totalSets }, (_, i) => i + 1);

    // Mark all rests as completed
    const rests = [];
    if (exercise.rest > 0) {
        for (let i = 1; i < totalSets; i++) rests.push(i);
    }
    const exAfterRest = parseInt(exercise.betweenRest) || 120;
    if (exAfterRest > 0 && exIndex < group.exercises.length - 1) {
        rests.push(-1);
    }
    STATE.activeWorkout.completedRests[exIndex] = rests;
    STATE.activeWorkout.setIndex = totalSets;
    STATE.activeWorkout.state = 'IDLE';
    STATE.activeWorkout.setStartTime = null;
    activeTimerDisplay.textContent = '00:00';
    saveWorkoutProgress();
    updateWorkoutUI();
});

// Reset Set — clear all progress for current exercise
document.getElementById('reset-exercise-btn').addEventListener('click', () => {
    if (!STATE.activeWorkout) return;
    const { exIndex } = STATE.activeWorkout;
    STATE.activeWorkout.completedSets[exIndex] = [];
    STATE.activeWorkout.completedRests[exIndex] = [];
    STATE.activeWorkout.completedSetDurations[exIndex] = {};
    STATE.activeWorkout.completedRestDurations[exIndex] = {};
    STATE.activeWorkout.setIndex = 1;
    STATE.activeWorkout.state = 'IDLE';
    STATE.activeWorkout.setStartTime = null;
    activeTimerDisplay.textContent = '00:00';
    saveWorkoutProgress();
    updateWorkoutUI();
});

// Edit current exercise from workout view
let _workoutEditObserver = null;

document.getElementById('edit-current-exercise').addEventListener('click', () => {
    if (!STATE.activeWorkout) return;
    const { group, exIndex } = STATE.activeWorkout;

    // Disconnect any previous observer to prevent leaks
    if (_workoutEditObserver) {
        _workoutEditObserver.disconnect();
        _workoutEditObserver = null;
    }

    // Switch to edit context so the modal works
    STATE.editingGroupId = group.id;
    tempExercises = [...group.exercises];

    openExerciseModal(exIndex, true); // skipHash = true

    // Watch for modal close via MutationObserver
    _workoutEditObserver = new MutationObserver(() => {
        if (exerciseModal.classList.contains('hidden')) {
            group.exercises = [...tempExercises];
            saveData();
            updateWorkoutUI();
            _workoutEditObserver.disconnect();
            _workoutEditObserver = null;
        }
    });
    _workoutEditObserver.observe(exerciseModal, { attributes: true, attributeFilter: ['class'] });
});

function finishWorkout() {
    if (!STATE.activeWorkout) return;
    clearInterval(workoutTimerInterval);

    const { group, startedAt } = STATE.activeWorkout;
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));

    // durationSec is the machine-readable value; the formatted string stays so
    // entries written here still render in older builds reading `duration`.
    // STATE.history is left exactly as it was — only a deliberate FINISH writes
    // to it, so the legacy History modal behaves as it always has while the
    // session log below records every way a workout can end.
    const historyEntry = {
        date: new Date().toISOString(),
        groupId: group.id,
        groupName: group.name,
        durationSec: elapsedSeconds,
        duration: formatTimeSeconds(elapsedSeconds)
    };
    STATE.history.unshift(historyEntry);
    saveWorkoutProgress(); // preserve completed sets so home shows them (and stamps sessionId)
    // Commit AFTER the snapshot is written — commitSession reads it back
    const session = commitSession(group, 'finish');
    // Ties the legacy entry to its session so the timeline shows one workout,
    // not two. Belt-and-braces only: history and sessions travel on different
    // sync channels and can arrive out of step, so the timeline also matches
    // on name + time.
    if (session) historyEntry.sessionId = session.id;
    saveData();

    // The session is over. Leaving activeWorkout set kept a stale routine
    // reference alive and let later writes reopen finished progress.
    STATE.activeWorkout = null;

    switchView('home');
    renderHome();
}

// Reset All button — clears progress for all routines
function resetAllProgress() {
    if (!confirm('Reset progress for all routines? Completed sets shown on the home screen will be cleared.')) return;
    STATE.groups.forEach(group => {
        commitSession(group, 'auto'); // bank the work before wiping the board
        clearWorkoutProgress(group.id);
    });
    renderHome();
}
document.getElementById('reset-all-btn-desktop').addEventListener('click', resetAllProgress);
document.getElementById('reset-all-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    settingsMenu.classList.add('hidden');
    resetAllProgress();
});

// --- BACKUP LOGIC ---

backupBtn.addEventListener('click', () => openModal(backupModal));

// The Import control is a <label> pointing at a hidden file input, so a click
// works but Enter/Space did nothing. With tabindex it can be reached; wire the
// keys a real button would respond to.
document.querySelector('label[for="import-file"]').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    importFile.click();
});
closeBackupBtn.addEventListener('click', () => closeModal(backupModal));
backupModal.addEventListener('click', (e) => {
    if (e.target === backupModal) closeModal(backupModal);
});

exportBtn.addEventListener('click', () => {
    const now = new Date();
    const ts = now.getFullYear() + '_'
        + String(now.getMonth() + 1).padStart(2, '0') + '_'
        + String(now.getDate()).padStart(2, '0') + '_'
        + String(now.getHours()).padStart(2, '0')
        + String(now.getMinutes()).padStart(2, '0');
    const filename = `workout_backup_${ts}.json`;
    const progress = {};
    STATE.groups.forEach(g => {
        const p = loadWorkoutProgress(g.id);
        if (p) progress[g.id] = p;
    });

    // Write globalRest on each group for backward compatibility with older versions
    const exportGroups = STATE.groups.map(g => ({
        ...g,
        globalRest: g.exercises.length > 0
            ? (parseInt(g.exercises[0].betweenRest) || 120)
            : 120
    }));

    const exportData = {
        groups: exportGroups,
        archived: STATE.archived,
        history: STATE.history,
        progress: progress,
        // The sync login, so a backup is also a way back into the account
        syncCode: SYNC.code || undefined,
        // Without this a backup would omit your entire training record, which
        // is the one part of the data that can't be reconstructed
        sessions: {
            v: SESSION_LOG_VERSION,
            sessions: STATE.sessions,
            deleted: STATE.deletedSessions
        }
    };
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(exportData));
    const downloadAnchorNode = document.createElement('a');
    downloadAnchorNode.setAttribute("href", dataStr);
    downloadAnchorNode.setAttribute("download", filename);
    document.body.appendChild(downloadAnchorNode);
    downloadAnchorNode.click();
    downloadAnchorNode.remove();
});

importFile.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
        try {
            const parsed = JSON.parse(event.target.result);
            if (parsed.groups && Array.isArray(parsed.groups)) {
                if (!confirm('This will replace all your current routines, history, and progress. Your workout records will be merged, not replaced. Continue?')) {
                    importFile.value = '';
                    return;
                }
                // Migrate: seed betweenRest on exercises that don't have it
                STATE.groups = parsed.groups.map(g => ({
                    ...g,
                    exercises: (g.exercises || []).map(ex => ({
                        ...ex,
                        betweenRest: ex.betweenRest ?? (parseInt(g.globalRest) || 120)
                    }))
                }));
                STATE.archived = parsed.archived || [];
                STATE.history = parsed.history || [];

                // Clear existing progress
                Object.keys(localStorage).forEach(key => {
                    if (key.startsWith('workoutProgress_')) localStorage.removeItem(key);
                });

                // Restore progress if present
                if (parsed.progress) {
                    Object.keys(parsed.progress).forEach(groupId => {
                        safeSetItem('workoutProgress_' + groupId, JSON.stringify(parsed.progress[groupId]));
                    });
                }

                // Workout records MERGE rather than replace. Everything else in
                // an import is a snapshot you can rebuild; the session log is
                // permanent history, so an import must never be able to erase it.
                if (parsed.sessions && typeof parsed.sessions === 'object') {
                    const incoming = Array.isArray(parsed.sessions)
                        ? parsed.sessions                       // tolerate a bare array
                        : parsed.sessions.sessions;
                    mergeSessionLog(incoming, parsed.sessions.deleted);
                    STATE.sessions.forEach(s => _pendingSessions.add(s.id));
                    STATE.deletedSessions.forEach(t => _pendingDeleted.add(t.id));
                    saveSessionLog();
                }

                saveData();
                renderHome();
                closeModal(backupModal);
                alert('Data loaded successfully!');
            } else {
                alert('Invalid file format');
            }
        } catch (err) {
            alert('Error parsing file');
            importFile.value = '';
        }
    };
    reader.readAsText(file);
});

// --- HISTORY MODAL LOGIC ---

const historyFilterEl = document.getElementById('history-filter');
const historyFilterBtn = document.getElementById('history-filter-btn');
const historyFilterLabel = document.getElementById('history-filter-label');
const historyFilterOptions = document.getElementById('history-filter-options');
let historyFilterValue = 'all';

function formatTimeAgo(date) {
    const diffMin = Math.floor((Date.now() - date.getTime()) / 60000);
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    if (diffMin < 1440) return `${Math.floor(diffMin / 60)}h ${diffMin % 60}m ago`;
    return `${Math.floor(diffMin / 1440)}d ${Math.floor((diffMin % 1440) / 60)}h ago`;
}

function toggleHistoryFilter() {
    const isOpen = !historyFilterOptions.classList.contains('hidden');
    if (isOpen) {
        historyFilterOptions.classList.add('hidden');
        historyFilterEl.classList.remove('open');
    } else {
        historyFilterOptions.classList.remove('hidden');
        historyFilterEl.classList.add('open');
    }
}

function closeHistoryFilter() {
    historyFilterOptions.classList.add('hidden');
    historyFilterEl.classList.remove('open');
}

historyFilterBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleHistoryFilter();
});

function selectHistoryFilter(value, label) {
    historyFilterValue = value;
    historyFilterLabel.textContent = label;
    closeHistoryFilter();
    renderHistory();
}

function buildHistoryFilterOptions() {
    historyFilterOptions.innerHTML = '';
    const items = [{ value: 'all', label: 'All Workouts' }];
    // Collect known workout names from current + archived groups
    const knownNames = new Set();
    STATE.groups.forEach(g => knownNames.add(g.name));
    STATE.archived.forEach(g => knownNames.add(g.name));
    // Add options for workouts that appear in history
    const historyNames = new Set();
    STATE.history.forEach(e => historyNames.add(e.groupName));
    const sortedNames = [...historyNames].sort((a, b) => a.localeCompare(b));
    sortedNames.forEach(name => items.push({ value: name, label: name }));
    // Add "Other" if any history entries don't match known workouts
    const hasOther = STATE.history.some(e => !knownNames.has(e.groupName));
    if (hasOther) items.push({ value: '__other__', label: 'Other' });

    items.forEach(item => {
        const btn = document.createElement('button');
        btn.className = 'history-filter-option' + (item.value === historyFilterValue ? ' active' : '');
        btn.textContent = item.label;
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            selectHistoryFilter(item.value, item.label);
        });
        historyFilterOptions.appendChild(btn);
    });

    // If current value no longer exists, reset to all
    if (!items.some(i => i.value === historyFilterValue)) {
        historyFilterValue = 'all';
        historyFilterLabel.textContent = 'All Workouts';
    }
}

function renderHistory() {
    historyList.innerHTML = '';
    buildHistoryFilterOptions();
    const knownNames = new Set();
    STATE.groups.forEach(g => knownNames.add(g.name));
    STATE.archived.forEach(g => knownNames.add(g.name));
    const filtered = STATE.history.filter(entry => {
        if (historyFilterValue === 'all') return true;
        if (historyFilterValue === '__other__') return !knownNames.has(entry.groupName);
        return entry.groupName === historyFilterValue;
    });
    if (filtered.length === 0) {
        historyList.innerHTML = '<div class="empty-state">No workout history yet.</div>';
        clearHistoryBtn.classList.add('hidden');
        return;
    }
    clearHistoryBtn.classList.remove('hidden');
    filtered.forEach(entry => {
        const div = document.createElement('div');
        div.className = 'history-entry';
        const d = new Date(entry.date);
        const dateStr = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        const timeStr = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
        const ago = formatTimeAgo(d);
        div.innerHTML = `
            <div class="history-entry-header">
                <span class="card-title">${escapeHtml(entry.groupName)}</span>
                <span class="card-meta">${escapeHtml(entry.duration)}</span>
            </div>
            <div class="card-meta">${dateStr} at ${timeStr} &middot; <span class="history-entry-ago">${ago}</span></div>
        `;
        historyList.appendChild(div);
    });
}

window.openHistoryForWorkout = (groupId, groupName) => {
    historyFilterValue = groupName;
    historyFilterLabel.textContent = groupName;
    renderHistory();
    openModal(historyModal);
};

viewHistoryBtn.addEventListener('click', () => {
    historyFilterValue = 'all';
    historyFilterLabel.textContent = 'All Workouts';
    renderHistory();
    openModal(historyModal);
});

closeHistoryBtn.addEventListener('click', () => closeModal(historyModal));

historyModal.addEventListener('click', (e) => {
    if (e.target === historyModal) closeModal(historyModal);
});

clearHistoryBtn.addEventListener('click', () => {
    if (!confirm('Clear all workout history? This cannot be undone.')) return;
    STATE.history = [];
    saveData();
    renderHistory();
});

// Delete All Data button logic
const deleteAllDataBtn = document.getElementById('delete-all-data-btn');
if (deleteAllDataBtn) {
    deleteAllDataBtn.addEventListener('click', async () => {
        if (!confirm('WARNING: This will permanently delete ALL routines, history, and settings. This cannot be undone. Are you sure?')) return;

        // localStorage.clear() touches neither the HttpOnly wt_token cookie nor
        // the JS wt_sync_token fallback cookie, so a synced account stayed
        // authenticated across the reload and the next startup pull restored
        // everything that was just deleted. Unlink on all three paths first.
        // The server-side copy is left intact and is still reachable with the
        // device link — this clears the data off this device.
        if (SYNC.enabled || SYNC.token) {
            clearTimeout(SYNC._saveTimeout);
            SYNC._saveTimeout = null;
            SYNC._dirty = false;
            SYNC.enabled = false;
            try {
                await fetch('api.php?action=logout', {
                    headers: getSyncHeaders(),
                    credentials: 'same-origin'
                });
            } catch (e) { /* offline — the local clears below still apply */ }
            SYNC.token = null;
            SYNC.name = null;
        }
        clearSyncToken(); // drops the wt_sync_token / wt_sync_name JS cookies

        localStorage.clear();
        STATE.groups = [];
        STATE.archived = [];
        STATE.history = [];
        STATE.activeWorkout = null;
        STATE.editingGroupId = null;

        // Re-init with defaults if needed, or just reload to flush everything
        alert('All data has been deleted.');
        location.reload();
    });
}

// --- ARCHIVE MODAL LOGIC ---

const archiveModal = document.getElementById('archive-modal');
const archiveList = document.getElementById('archive-list');
const closeArchiveBtn = document.getElementById('close-archive');
const viewArchiveBtn = document.getElementById('view-archive-btn');

function renderArchive() {
    archiveList.innerHTML = '';
    // Reset select-all checkbox on each render
    const selectAllCb = document.getElementById('archive-select-all');
    if (selectAllCb) selectAllCb.checked = false;

    if (STATE.archived.length === 0) {
        archiveList.innerHTML = '<div class="empty-state">No archived routines.</div>';
        document.getElementById('archive-bulk-actions').classList.add('hidden');
        return;
    }
    document.getElementById('archive-bulk-actions').classList.remove('hidden');
    STATE.archived.forEach((group, idx) => {
        const div = document.createElement('div');
        div.className = 'history-entry archive-entry';
        const d = group.archivedAt ? new Date(group.archivedAt) : null;
        const dateStr = d ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
        div.innerHTML = `
            <div class="archive-entry-row">
                <input type="checkbox" class="archive-checkbox" data-idx="${idx}">
                <div class="archive-entry-info">
                    <span class="card-title">${escapeHtml(group.name)}</span>
                    ${dateStr ? `<span class="card-meta">Archived ${dateStr}</span>` : ''}
                </div>
                <div class="archive-entry-actions">
                    <button class="btn secondary small" onclick="restoreFromArchive(${idx})">Restore</button>
                    <button class="btn danger-outline small" onclick="deleteFromArchive(${idx})">Delete</button>
                </div>
            </div>
        `;
        archiveList.appendChild(div);
    });
}

window.restoreFromArchive = (idx) => {
    if (idx < 0 || idx >= STATE.archived.length) return;
    const group = STATE.archived.splice(idx, 1)[0];
    delete group.archivedAt;
    STATE.groups.push(group);
    saveData();
    renderArchive();
    renderHome();
};

window.deleteFromArchive = (idx) => {
    if (idx < 0 || idx >= STATE.archived.length) return;
    if (!confirm(`Permanently delete "${STATE.archived[idx].name}"? This cannot be undone.`)) return;
    const removed = STATE.archived.splice(idx, 1)[0];
    if (removed) {
        // Deleting the routine doesn't undo the workouts — sessions snapshot
        // the name, so they stand on their own once the routine is gone
        commitSession(removed, 'auto');
        clearWorkoutProgress(removed.id); // free the orphaned progress key
    }
    saveData();
    renderArchive();
};

// Bulk actions
document.getElementById('bulk-restore-btn').addEventListener('click', () => {
    const checked = getCheckedArchiveIndexes();
    if (checked.length === 0) return;
    // Process in reverse to preserve indexes
    checked.sort((a, b) => b - a).forEach(idx => {
        const group = STATE.archived.splice(idx, 1)[0];
        delete group.archivedAt;
        STATE.groups.push(group);
    });
    saveData();
    renderArchive();
    renderHome();
});

document.getElementById('bulk-delete-btn').addEventListener('click', () => {
    const checked = getCheckedArchiveIndexes();
    if (checked.length === 0) return;
    if (!confirm(`Permanently delete ${checked.length} routine(s)? This cannot be undone.`)) return;
    checked.sort((a, b) => b - a).forEach(idx => {
        const removed = STATE.archived.splice(idx, 1)[0];
        if (removed) {
            commitSession(removed, 'auto');
            clearWorkoutProgress(removed.id); // free the orphaned progress key
        }
    });
    saveData();
    renderArchive();
});

function getCheckedArchiveIndexes() {
    return Array.from(archiveList.querySelectorAll('.archive-checkbox:checked')).map(cb => Number(cb.dataset.idx));
}

// Select / Deselect All toggle
document.getElementById('archive-select-all').addEventListener('change', (e) => {
    const checked = e.target.checked;
    archiveList.querySelectorAll('.archive-checkbox').forEach(cb => cb.checked = checked);
});

viewArchiveBtn.addEventListener('click', () => {
    renderArchive();
    openModal(archiveModal);
});

closeArchiveBtn.addEventListener('click', () => closeModal(archiveModal));

archiveModal.addEventListener('click', (e) => {
    if (e.target === archiveModal) closeModal(archiveModal);
});

// --- CLOUD SYNC LOGIC ---

function showSyncError(msg) {
    syncError.textContent = msg;
    syncError.classList.remove('hidden');
    setTimeout(() => syncError.classList.add('hidden'), 4000);
}

// Helper: persist sync token to localStorage + JS cookie (cookie fallback)
function saveSyncToken(token, name) {
    if (token) {
        safeSetItem('syncToken', token);
        if (name) safeSetItem('syncName', name);
        // Also set a JS-accessible cookie as fallback if localStorage is lost (e.g. origin change)
        document.cookie = 'wt_sync_token=' + token + ';path=/;max-age=' + (365 * 86400) + ';samesite=Lax';
        if (name) document.cookie = 'wt_sync_name=' + encodeURIComponent(name) + ';path=/;max-age=' + (365 * 86400) + ';samesite=Lax';
    }
}
// The access code is only for showing and backing up — auth still rides the
// token. Kept locally so it shows while the server is unreachable.
function setSyncCode(code) {
    if (!code) return;
    SYNC.code = code;
    safeSetItem('syncCode', code);
    document.getElementById('sync-code-display').textContent = code;
}
function clearSyncToken() {
    localStorage.removeItem('syncToken');
    localStorage.removeItem('syncName');
    localStorage.removeItem('syncCode');
    localStorage.removeItem('syncState');
    SYNC.serverAt = null;
    SYNC.mainEdited = false;
    SYNC.known = false;
    document.cookie = 'wt_sync_token=;path=/;max-age=0';
    document.cookie = 'wt_sync_name=;path=/;max-age=0';
}
function getStoredSyncToken() {
    // Try localStorage first, fall back to JS cookie
    let token = localStorage.getItem('syncToken');
    let name = localStorage.getItem('syncName');
    if (token) return { token, name };
    // Fallback: read from JS cookie
    const cookies = document.cookie.split(';').reduce((acc, c) => {
        const [k, ...v] = c.trim().split('=');
        acc[k] = v.join('=');
        return acc;
    }, {});
    token = cookies['wt_sync_token'] || null;
    name = cookies['wt_sync_name'] ? decodeURIComponent(cookies['wt_sync_name']) : null;
    if (token) {
        // Restore to localStorage for next time
        safeSetItem('syncToken', token);
        if (name) safeSetItem('syncName', name);
    }
    return { token, name };
}
function getSyncHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (SYNC.token) headers['Authorization'] = 'Bearer ' + SYNC.token;
    return headers;
}

function updateSyncUI() {
    if (SYNC.enabled) {
        syncIndicator.classList.remove('hidden');
        syncGuestSection.classList.add('hidden');
        syncLoggedInSection.classList.remove('hidden');
        document.getElementById('sync-code-display').textContent = SYNC.code || '…';
    } else {
        syncIndicator.classList.add('hidden');
        syncGuestSection.classList.remove('hidden');
        syncLoggedInSection.classList.add('hidden');
    }
}

function setSyncingState(syncing) {
    if (syncing) {
        syncIndicator.classList.add('syncing');
        syncIndicator.querySelector('.material-icons-outlined').textContent = 'sync';
    } else {
        syncIndicator.classList.remove('syncing');
        // Don't paint over an unresolved problem with a reassuring tick
        if (syncIndicator.classList.contains('sync-problem')) return;
        syncIndicator.querySelector('.material-icons-outlined').textContent = 'cloud_done';
    }
}

// A failure the user needs to know about. showSyncError alone isn't enough —
// it writes into the sync modal, which is closed almost all of the time.
function setSyncProblem(msg) {
    syncIndicator.classList.remove('hidden');
    syncIndicator.classList.add('sync-problem');
    syncIndicator.title = msg;
    syncIndicator.querySelector('.material-icons-outlined').textContent = 'cloud_off';
    showSyncError(msg);
}

function clearSyncProblem() {
    if (!syncIndicator.classList.contains('sync-problem')) return;
    syncIndicator.classList.remove('sync-problem');
    syncIndicator.title = 'Cloud Sync';
    syncIndicator.querySelector('.material-icons-outlined').textContent = 'cloud_done';
}

function buildSyncPayload() {
    const progress = {};
    STATE.groups.forEach(g => {
        const p = loadWorkoutProgress(g.id);
        if (p) progress[g.id] = p;
    });
    return {
        groups: STATE.groups,
        archived: STATE.archived,
        history: STATE.history,
        progress: progress,
        progressCleared: STATE.progressCleared,
        updatedAt: STATE.updatedAt
    };
}

// Groups arriving from the server or a backup may predate per-exercise
// betweenRest: seed it from the legacy globalRest.
function migrateGroups(groups) {
    return (groups || []).map(g => ({
        ...g,
        exercises: (g.exercises || []).map(ex => ({
            ...ex,
            betweenRest: ex.betweenRest ?? (parseInt(g.globalRest) || 120)
        }))
    }));
}

function markSynced(serverAt) {
    SYNC.serverAt = serverAt;
    if (STATE.updatedAt === serverAt) SYNC.mainEdited = false;
    persistSyncState();
}

// The server's copy changed and this device has nothing unsaved: take it.
function adoptServerCopy(data, serverAt) {
    STATE.groups = migrateGroups(data.groups);
    STATE.archived = data.archived || [];
    STATE.history = data.history || [];
    STATE.progressCleared = (data.progressCleared && typeof data.progressCleared === 'object') ? data.progressCleared : {};

    Object.keys(localStorage).forEach(key => {
        if (key.startsWith('workoutProgress_')) localStorage.removeItem(key);
    });
    if (data.progress) {
        Object.keys(data.progress).forEach(groupId => {
            safeSetItem('workoutProgress_' + groupId, JSON.stringify(data.progress[groupId]));
        });
    }

    // Adopt the server's clock so the next comparison is against what we just
    // applied, not the local edit that this pull superseded.
    STATE.updatedAt = serverAt || Date.now();
    persistData();
    SYNC.mainEdited = false;
    SYNC.serverAt = serverAt;
    persistSyncState();
}

// Both sides changed since they last agreed. Routines, archive and history
// have no per-item clocks, so that part goes to whichever side was edited —
// this device if it edited them, otherwise the server. Workout progress is
// stamped per routine, so each routine keeps its newest snapshot or clear.
function mergeServerCopy(data, serverAt) {
    // A device's first run of this build has no record of its own edits —
    // fall back to the old rule, newer updatedAt wins
    const keepLocalMain = SYNC.known ? SYNC.mainEdited : STATE.updatedAt > serverAt;
    if (!keepLocalMain) {
        STATE.groups = migrateGroups(data.groups);
        STATE.archived = data.archived || [];
        STATE.history = data.history || [];
    }

    const serverProgress = data.progress || {};
    const serverCleared = (data.progressCleared && typeof data.progressCleared === 'object') ? data.progressCleared : {};
    const ids = new Set([
        ...Object.keys(serverProgress),
        ...Object.keys(serverCleared),
        ...Object.keys(STATE.progressCleared),
        ...Object.keys(localStorage).filter(k => k.startsWith('workoutProgress_')).map(k => k.slice('workoutProgress_'.length))
    ]);
    ids.forEach(id => {
        const local = loadWorkoutProgress(id);
        const remote = serverProgress[id] || null;
        const lt = local ? (local.timestamp || 0) : -1;
        const rt = remote ? (remote.timestamp || 0) : -1;
        const snap = lt >= rt ? local : remote;
        const snapTs = Math.max(lt, rt);
        const clearTs = Math.max(STATE.progressCleared[id] || 0, serverCleared[id] || 0);
        if (snap && snapTs > clearTs) {
            if (snap === remote) safeSetItem('workoutProgress_' + id, JSON.stringify(remote));
        } else if (local) {
            localStorage.removeItem('workoutProgress_' + id);
        }
        if (clearTs > 0) STATE.progressCleared[id] = clearTs;
    });

    // The merged copy is new to both sides: give it a clock neither has seen,
    // and remember the server's as the base the upload replaces
    STATE.updatedAt = Math.max(Date.now(), serverAt + 1);
    persistData();
    SYNC.serverAt = serverAt;
    persistSyncState();
    debouncedSyncSave();
}

// An open workout after the data underneath it changed. A sync replaces every
// group object, so re-point it at the new one. If the other device logged sets
// after this one last did, pick up from there (that's switching devices
// mid-workout); otherwise this device's live position stands.
function followActiveWorkout() {
    const aw = STATE.activeWorkout;
    if (!aw) return;
    const fresh = STATE.groups.find(g => g.id === aw.group.id);
    const endHere = () => {
        clearInterval(workoutTimerInterval);
        STATE.activeWorkout = null;
        switchView('home');
    };
    if (!fresh || fresh.exercises.length === 0) return endHere(); // routine deleted elsewhere

    const snap = loadWorkoutProgress(fresh.id);
    if (snap && (snap.timestamp || 0) > (aw.savedAt || 0)) {
        const p = reconcileProgress(fresh, snap);
        Object.assign(aw, {
            group: fresh,
            exIndex: p.exIndex,
            setIndex: p.setIndex,
            completedSets: p.completedSets,
            completedRests: p.completedRests,
            completedSetDurations: p.completedSetDurations,
            completedRestDurations: p.completedRestDurations,
            startedAt: snap.startedAt || aw.startedAt,
            sessionId: snap.sessionId || aw.sessionId,
            baselineSets: snap.baselineSets ?? aw.baselineSets,
            // A set or rest timing here was overtaken by the other device
            state: 'IDLE',
            setStartTime: null,
            restEndTime: null,
            savedAt: snap.timestamp || 0
        });
        activeTimerDisplay.textContent = '00:00';
    } else if (!snap && (STATE.progressCleared[fresh.id] || 0) > Math.max(aw.savedAt || 0, aw.openedAt || 0)) {
        return endHere(); // reset on the other device after this one opened it
    } else {
        const p = reconcileProgress(fresh, aw);
        aw.group = fresh;
        aw.exIndex = p.exIndex;
        aw.setIndex = p.setIndex;
        aw.completedSets = p.completedSets;
        aw.completedRests = p.completedRests;
        aw.completedSetDurations = p.completedSetDurations;
        aw.completedRestDurations = p.completedRestDurations;
    }
    updateWorkoutUI();
}

// `force` = the user explicitly asked for the server's copy (signing in).
function applySyncData(data, force) {
    if (!data) return;
    const serverAt = typeof data.updatedAt === 'number' ? data.updatedAt : 0;

    // Our own upload coming back — a sendBeacon flush gets no response to
    // confirm it, so this is where it's found to have landed
    if (!force && serverAt && serverAt === STATE.updatedAt) {
        markSynced(serverAt);
        return;
    }

    // Only overwrite if server actually has data; don't nuke local data with empty server state
    const hasServerData = (data.groups && data.groups.length > 0) ||
                          (data.archived && data.archived.length > 0) ||
                          (data.history && data.history.length > 0);
    const hasLocalData = STATE.groups.length > 0 || STATE.archived.length > 0 || STATE.history.length > 0;
    if (!hasServerData && hasLocalData) {
        SYNC.serverAt = serverAt;
        persistSyncState();
        debouncedSyncSave();
        return;
    }

    if (force || !hasUnsyncedLocal()) {
        adoptServerCopy(data, serverAt);
    } else {
        mergeServerCopy(data, serverAt);
    }
    followActiveWorkout();
    renderHome();
}

async function syncSave() {
    if (!SYNC.enabled) return;
    setSyncingState(true);
    // Clear dirty BEFORE building the payload: any edit landing during the
    // fetch re-sets _dirty, so a success response can't mask a newer change.
    SYNC._dirty = false;
    SYNC._inFlight = true;
    try {
        const sentAt = STATE.updatedAt;
        const body = JSON.stringify(buildSyncPayload());
        // api.php rejects anything over 1 MB. Sessions sync separately so this
        // payload shouldn't grow, but a silent 413 would stop sync forever with
        // nothing on screen to say so — surface it instead of logging quietly.
        if (body.length > MAX_SYNC_BYTES) {
            SYNC._dirty = true;
            setSyncProblem('Your data is too large to sync (' + Math.round(body.length / 1024) + ' KB). Nothing has been lost on this device.');
            console.warn('Sync payload over the server limit:', body.length, 'bytes');
            return;
        }
        // `base` lets the server refuse an upload built from a copy it has
        // since moved past — the stale-device-overwrites-newer-one case
        const base = SYNC.serverAt !== null ? '&base=' + SYNC.serverAt : '';
        const resp = await fetch('api.php?action=save' + base, {
            method: 'POST',
            headers: getSyncHeaders(),
            body: body,
            credentials: 'same-origin'
        });
        if (resp.status === 409) {
            // Another device saved first. Merge its copy in; that queues a
            // fresh upload against the new base.
            const result = await resp.json().catch(() => ({}));
            if (result.data) applySyncData(result.data, false);
            else SYNC._dirty = true;
            clearSyncProblem();
        } else if (!resp.ok) {
            SYNC._dirty = true; // server rejected — keep trying on next change/flush
            const err = await resp.json().catch(() => ({}));
            if (resp.status === 413) {
                setSyncProblem('The server refused your data as too large. Nothing has been lost on this device.');
            }
            console.warn('Sync save failed:', err.error || resp.status);
        } else {
            markSynced(sentAt);
            clearSyncProblem();
        }
    } catch (e) {
        // Network error — silent, localStorage is the fallback
        SYNC._dirty = true;
        console.warn('Sync save network error:', e.message);
    } finally {
        SYNC._inFlight = false;
        setSyncingState(false);
    }
}

function debouncedSyncSave() {
    if (!SYNC.enabled) return;
    SYNC._dirty = true;
    clearTimeout(SYNC._saveTimeout);
    SYNC._saveTimeout = setTimeout(() => {
        SYNC._saveTimeout = null; // null after firing so flush checks reflect reality
        syncSave();
    }, 500);
}

// `force` pulls the server's copy even when local looks newer — only for an
// explicit sign-in, where adopting the account is the whole point. `quiet`
// skips the spinning indicator, for the background poll.
async function syncLoad(force, quiet) {
    if (!SYNC.enabled) return;
    if (!quiet) setSyncingState(true);
    const baseAtStart = SYNC.serverAt;
    try {
        const since = (!force && SYNC.serverAt !== null) ? '&since=' + SYNC.serverAt : '';
        const resp = await fetch('api.php?action=load' + since, {
            headers: getSyncHeaders(),
            credentials: 'same-origin'
        });
        if (!resp.ok) return;
        const result = await resp.json();
        // A save landed while this was in flight: the response describes the
        // server before it, and applying it would roll that save back
        if (SYNC.serverAt !== baseAtStart) return;
        if (result.unchanged) {
            // Nothing new there — push anything here it hasn't got yet
            if (hasUnsyncedLocal() && !SYNC._saveTimeout && !SYNC._inFlight) debouncedSyncSave();
            return;
        }
        if (result.data) {
            applySyncData(result.data, force);
        } else {
            // A brand-new account: nothing stored yet
            SYNC.serverAt = 0;
            persistSyncState();
            if (STATE.groups.length || STATE.archived.length || STATE.history.length) debouncedSyncSave();
        }
    } catch (e) {
        console.warn('Sync load network error:', e.message);
    } finally {
        if (!quiet) setSyncingState(false);
    }
}

// Background check for the other device's changes. Without it an app left
// open (a phone in a pocket, a PC tab) never sees them, and its next save
// would upload its stale copy over them.
async function syncPull() {
    if (!SYNC.enabled || SYNC._pulling || document.visibilityState !== 'visible') return;
    // An upload in progress goes first; if it's stale the server says so and
    // the 409 path merges
    if (SYNC._saveTimeout || SYNC._inFlight) return;
    SYNC._pulling = true;
    try {
        await syncLoad(false, true);
        await syncSessions();
    } finally {
        SYNC._pulling = false;
    }
}

setInterval(syncPull, SYNC_POLL_MS);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncPull();
});
window.addEventListener('online', syncPull);
// Restored from the back/forward cache: no load event, no visibility change
window.addEventListener('pageshow', (e) => { if (e.persisted) syncPull(); });

function extractTokenFromUrl() {
    const params = new URLSearchParams(window.location.search);
    return params.get('u');
}

async function checkSyncAuth() {
    // 1. Check for URL token (new device link)
    const urlToken = extractTokenFromUrl();
    if (urlToken) {
        // Clean the URL
        const cleanUrl = window.location.origin + window.location.pathname + window.location.hash;
        window.history.replaceState({}, '', cleanUrl);

        // Old device link: show the token + PIN form it still needs
        openModal(syncModal);
        document.getElementById('sync-token-input').value = urlToken;
        document.getElementById('sync-legacy').classList.remove('hidden');
        updateSyncUI();
        return;
    }

    // 2. Try cookie-based auth first, then localStorage/cookie token fallback
    const stored = getStoredSyncToken();
    const storedToken = stored.token;
    const storedName = stored.name;
    const headers = {};
    if (storedToken) headers['Authorization'] = 'Bearer ' + storedToken;

    try {
        const resp = await fetch('api.php?action=check', {
            headers,
            credentials: 'same-origin'
        });
        if (resp.ok) {
            const result = await resp.json();
            SYNC.token = result.token;
            SYNC.name = result.name;
            SYNC.enabled = true;
            saveSyncToken(result.token, result.name);
            setSyncCode(result.code);
            updateSyncUI();
            // Load data from server on startup
            await syncLoad();
            // Sessions ride their own endpoint — one round trip that pushes
            // anything recorded offline and pulls what other devices added
            await syncSessions();
        } else if (storedToken) {
            // Cookie failed but we have a localStorage token — clear stale token
            clearSyncToken();
        }
    } catch (e) {
        // Server unreachable — if we have cached data, stay with localStorage
        if (storedToken && storedName) {
            SYNC.token = storedToken;
            SYNC.name = storedName;
            SYNC.code = localStorage.getItem('syncCode');
            // Don't enable sync (server is down), but at least show the indicator
        }
    }
}

// --- SYNC MODAL EVENTS ---

document.getElementById('sync-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    settingsMenu.classList.add('hidden');
    updateSyncUI();
    syncError.classList.add('hidden');
    openModal(syncModal);
});

document.getElementById('close-sync').addEventListener('click', () => closeModal(syncModal));
syncModal.addEventListener('click', (e) => {
    if (e.target === syncModal) closeModal(syncModal);
});

// Shared by sign-in and register: adopt the account the server just returned
function adoptSyncAccount(result) {
    SYNC.token = result.token;
    SYNC.name = result.name;
    SYNC.enabled = true;
    saveSyncToken(result.token, result.name);
    setSyncCode(result.code);
    resetSessionSyncCursor();
    // A different account's server copy: nothing about the old base applies
    SYNC.serverAt = null;
    persistSyncState();
    updateSyncUI();
}

// Typing "abcdefghk" shows "abc-def-ghk". Only letters survive, lowercased.
const syncCodeInput = document.getElementById('sync-code-input');
syncCodeInput.addEventListener('input', () => {
    const letters = syncCodeInput.value.toLowerCase().replace(/[^a-z]/g, '').slice(0, 9);
    syncCodeInput.value = letters.replace(/(.{3})(?=.)/g, '$1-');
});
syncCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('sync-code-login-btn').click();
});

// Sign in with an access code
document.getElementById('sync-code-login-btn').addEventListener('click', async () => {
    const code = syncCodeInput.value.trim();
    if (code.replace(/[^a-z]/gi, '').length !== 9) {
        return showSyncError('Codes are 9 letters, like abc-def-ghk');
    }
    try {
        const resp = await fetch('api.php?action=code-login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
            credentials: 'same-origin'
        });
        const result = await resp.json();
        if (!resp.ok) return showSyncError(result.error || 'Sign-in failed');

        adoptSyncAccount(result);
        syncCodeInput.value = '';
        // Load data from server (replaces local) — explicit, so force the pull
        await syncLoad(true);
        // Sessions merge rather than being replaced: they're permanent records,
        // so signing in absorbs both sides instead of discarding one
        await syncSessions();
    } catch (e) {
        showSyncError('Network error — check your connection');
    }
});

// Register — nothing to fill in; the access code is the whole account
document.getElementById('sync-register-btn').addEventListener('click', async () => {
    try {
        const resp = await fetch('api.php?action=register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
            credentials: 'same-origin'
        });
        const result = await resp.json();
        if (!resp.ok) return showSyncError(result.error || 'Registration failed');

        adoptSyncAccount(result);

        // Upload current local data to server
        await syncSave();
        await syncSessions();
    } catch (e) {
        showSyncError('Network error — check your connection');
    }
});

// Login (link device)
document.getElementById('sync-login-btn').addEventListener('click', async () => {
    let tokenInput = document.getElementById('sync-token-input').value.trim();
    const pin = document.getElementById('sync-login-pin').value;

    // Extract token from URL if user pasted a full link
    try {
        const url = new URL(tokenInput);
        const params = new URLSearchParams(url.search);
        if (params.get('u')) tokenInput = params.get('u');
    } catch (e) {
        // Not a URL, treat as raw token
    }

    if (!tokenInput) return showSyncError('Token or link is required');
    if (!pin) return showSyncError('PIN is required');

    try {
        const resp = await fetch('api.php?action=login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: tokenInput, pin }),
            credentials: 'same-origin'
        });
        const result = await resp.json();
        if (!resp.ok) return showSyncError(result.error || 'Login failed');

        adoptSyncAccount({ token: tokenInput, name: result.name, code: result.code });
        document.getElementById('sync-legacy').classList.add('hidden');

        // Load data from server (replaces local) — explicit, so force the pull
        await syncLoad(true);
        // Sessions merge rather than being replaced: they're permanent records,
        // so linking an account absorbs both sides instead of discarding one
        await syncSessions();
    } catch (e) {
        showSyncError('Network error — check your connection');
    }
});

// Copy access code. The clipboard API needs HTTPS; elsewhere the code is
// user-select: all, so a tap selects it for a manual copy.
document.getElementById('sync-copy-code').addEventListener('click', () => {
    if (!SYNC.code) return;
    const btn = document.getElementById('sync-copy-code');
    const done = (label) => {
        btn.textContent = label;
        setTimeout(() => btn.textContent = 'Copy', 2000);
    };
    if (!navigator.clipboard) return done('Select it');
    navigator.clipboard.writeText(SYNC.code).then(() => done('Copied!'), () => done('Select it'));
});

// Replace the access code — the old one stops working everywhere
document.getElementById('sync-new-code').addEventListener('click', async () => {
    if (!confirm('Make a new access code? The old one will stop working. Devices already signed in stay signed in.')) return;
    try {
        const resp = await fetch('api.php?action=newcode', {
            method: 'POST',
            headers: getSyncHeaders(),
            credentials: 'same-origin'
        });
        const result = await resp.json();
        if (!resp.ok) return showSyncError(result.error || 'Could not make a new code');
        setSyncCode(result.code);
    } catch (e) {
        showSyncError('Network error — check your connection');
    }
});

// Sync now
document.getElementById('sync-now-btn').addEventListener('click', async () => {
    await syncSave();
    await syncLoad();
    await syncSessions();
    const btn = document.getElementById('sync-now-btn');
    const orig = btn.textContent;
    btn.textContent = 'Synced!';
    setTimeout(() => btn.textContent = orig, 2000);
});

// Logout
document.getElementById('sync-logout-btn').addEventListener('click', async () => {
    try {
        await fetch('api.php?action=logout', {
            headers: getSyncHeaders(),
            credentials: 'same-origin'
        });
    } catch (e) {}
    SYNC.token = null;
    SYNC.name = null;
    SYNC.code = null;
    SYNC.enabled = false;
    clearSyncToken();
    resetSessionSyncCursor(); // next login re-pulls from scratch and merges
    updateSyncUI();
});

// Sync indicator click opens sync modal
syncIndicator.addEventListener('click', () => {
    updateSyncUI();
    syncError.classList.add('hidden');
    openModal(syncModal);
});

// --- COLLAPSIBLE WORKOUT HEADER (mobile) with text FLIP ---
const workoutHeaderHero = document.getElementById('workout-header-hero');

workoutHeaderHero.addEventListener('click', (e) => {
    // Don't toggle if clicking the edit button
    if (e.target.closest('.wh-edit-btn')) return;
    // Only toggle on mobile
    if (window.innerWidth > 600) return;

    const textEl = currentExName;
    const metaEl = currentExMeta;

    // FIRST – capture positions before toggle
    const nameFirst = textEl.getBoundingClientRect();
    const metaFirst = metaEl.getBoundingClientRect();

    // Toggle state
    workoutHeaderEl.classList.toggle('expanded');

    // LAST – read new positions
    const nameLast = textEl.getBoundingClientRect();
    const metaLast = metaEl.getBoundingClientRect();

    // INVERT + PLAY for name
    const ndx = nameFirst.left - nameLast.left;
    const ndy = nameFirst.top - nameLast.top;
    if (Math.abs(ndx) > 1 || Math.abs(ndy) > 1) {
        textEl.animate([
            { transform: `translate(${ndx}px, ${ndy}px)` },
            { transform: 'translate(0, 0)' }
        ], { duration: 280, easing: 'cubic-bezier(.4,0,.2,1)' });
    }

    // INVERT + PLAY for meta
    const mdx = metaFirst.left - metaLast.left;
    const mdy = metaFirst.top - metaLast.top;
    if (Math.abs(mdx) > 1 || Math.abs(mdy) > 1) {
        metaEl.animate([
            { transform: `translate(${mdx}px, ${mdy}px)` },
            { transform: 'translate(0, 0)' }
        ], { duration: 280, easing: 'cubic-bezier(.4,0,.2,1)' });
    }
});

// --- STATS VIEW ---
//
// Everything here reads through deriveSession / aggregateSessions and never
// touches a raw record, so the log's shape has exactly two consumers.
// Charts are hand-rolled SVG: no library, no CDN, and colours come from CSS
// classes so the theme's custom properties stay the single source of truth.

const statsTiles = document.getElementById('stats-tiles');
const statsHeatmap = document.getElementById('stats-heatmap');
const statsHeatmapNote = document.getElementById('stats-heatmap-note');
const statsWeekly = document.getElementById('stats-weekly');
const statsExerciseChart = document.getElementById('stats-exercise-chart');
const statsExerciseSelect = document.getElementById('stats-exercise-select');
const statsTimeline = document.getElementById('stats-timeline');
const statsLoadMore = document.getElementById('stats-load-more');
const statsEmpty = document.getElementById('stats-empty');
const statsBody = document.getElementById('stats-body');
const statsUnitToggle = document.getElementById('stats-unit-toggle');
const sessionModal = document.getElementById('session-modal');
const sessionEditBody = document.getElementById('session-edit-body');

const STATS_PAGE = 50;
const HEATMAP_WEEKS = 26;
const WEEKLY_WEEKS = 12;

const STATS = {
    unit: localStorage.getItem('statsUnit') === 'kg' ? 'kg' : 'lbs',
    showPartial: true,
    weeklyMetric: 'sessions',
    exercise: null,
    shown: STATS_PAGE,
    expanded: new Set(),
    editingId: null
};

function openStats(skipHash) {
    if (!views.stats) return; // markup not present (see switchView)
    // Mirrors the app-title handler: leaving a workout running would keep a
    // 100ms interval alive behind this view, and a rest could chime here.
    // Progress is persisted continuously, so nothing is lost by stopping.
    if (STATE.activeWorkout) {
        clearInterval(workoutTimerInterval);
        STATE.activeWorkout = null;
    }
    closeModal(exerciseModal);
    STATS.shown = STATS_PAGE;
    switchView('stats', true);
    if (!skipHash) updateHash('stats');
    renderStats();
}

function refreshStatsIfVisible() {
    if (views.stats && !views.stats.classList.contains('hidden')) renderStats();
}

// --- timeline source ---

// Legacy history entries have no structure to show, but they are still real
// workouts, so they appear alongside sessions as low-detail rows.
function legacyEntry(e) {
    const at = new Date(e.date).getTime();
    const durationSec = historyDurationSec(e);
    return {
        id: null, legacy: true, edited: false,
        name: e.groupName || 'Workout', groupId: e.groupId || null,
        how: 'legacy', start: durationSec > 0 ? at - durationSec * 1000 : null, end: at,
        durationSec, workSec: 0, restSec: 0, idleSec: 0,
        setsDone: 0, targetSets: 0, reps: 0,
        volume: { lbs: 0, kg: 0 }, exercises: [],
        timed: durationSec > 0, complete: true
    };
}

function buildTimelineEntries() {
    const sessions = STATE.sessions.map(deriveSession);
    const legacy = STATE.history.filter(e => {
        if (!e || !e.date) return false;
        const at = new Date(e.date).getTime();
        if (!Number.isFinite(at)) return false;
        if (e.sessionId && sessions.some(s => s.id === e.sessionId)) return false;
        // The marker travels on the main blob and sessions on their own
        // channel, so they can arrive out of step — fall back to matching the
        // workout itself rather than showing it twice.
        return !sessions.some(s => s.end && s.name === e.groupName
            && Math.abs(s.end - at) <= MIGRATE_MATCH_MS);
    }).map(legacyEntry);
    return sessions.concat(legacy).sort((a, b) => (b.end || 0) - (a.end || 0));
}

// "Partial" = nothing was timed, or the routine wasn't finished. Kept visible
// by default because they're still training, hideable because they skew averages.
function isPartial(d) {
    return !d.timed || !d.complete;
}

function visibleEntries() {
    const all = buildTimelineEntries();
    return STATS.showPartial ? all : all.filter(d => !isPartial(d));
}

// --- units + formatting ---

function volumeIn(vol, unit) {
    return unit === 'kg'
        ? vol.kg + convertWeight(vol.lbs, 'lbs', 'kg')
        : vol.lbs + convertWeight(vol.kg, 'kg', 'lbs');
}

function formatVolume(v) {
    if (v >= 10000) return (v / 1000).toFixed(v >= 100000 ? 0 : 1) + 'k';
    return Math.round(v).toLocaleString();
}

function formatDurationShort(sec) {
    if (!sec) return '0m';
    const h = Math.floor(sec / 3600);
    const m = Math.round((sec % 3600) / 60);
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return `${Math.max(1, m)}m`;
}

function weekStart(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - d.getDay());
    return d;
}

// --- render ---

function renderStats() {
    const entries = visibleEntries();
    const hasAny = buildTimelineEntries().length > 0;
    statsEmpty.classList.toggle('hidden', hasAny);
    statsBody.classList.toggle('hidden', !hasAny);
    statsUnitToggle.textContent = STATS.unit;
    if (!hasAny) return;

    renderStatsTiles(entries);
    renderHeatmap(entries);
    renderWeekly(entries);
    renderExerciseChart(entries);
    renderTimeline(entries);
}

function renderStatsTiles(entries) {
    const now = Date.now();
    const weekAgo = weekStart(new Date()).getTime();
    const monthAgo = now - 30 * 86400000;

    const sum = (list) => list.reduce((acc, d) => {
        acc.sessions++;
        acc.sec += d.durationSec;
        acc.volume += volumeIn(d.volume, STATS.unit);
        acc.reps += d.reps;
        return acc;
    }, { sessions: 0, sec: 0, volume: 0, reps: 0 });

    const thisWeek = sum(entries.filter(d => d.end >= weekAgo));
    const last30 = sum(entries.filter(d => d.end >= monthAgo));
    const all = sum(entries);

    const tile = (label, value, sub) =>
        `<div class="stats-tile"><span class="stats-tile-label">${escapeHtml(label)}</span>`
        + `<span class="stats-tile-value">${escapeHtml(value)}</span>`
        + `<span class="stats-tile-sub">${escapeHtml(sub)}</span></div>`;

    statsTiles.innerHTML = [
        tile('This week', thisWeek.sessions + (thisWeek.sessions === 1 ? ' session' : ' sessions'), formatDurationShort(thisWeek.sec) + ' trained'),
        tile('Last 30 days', last30.sessions + (last30.sessions === 1 ? ' session' : ' sessions'), formatDurationShort(last30.sec) + ' trained'),
        tile('All time', all.sessions + (all.sessions === 1 ? ' session' : ' sessions'), formatDurationShort(all.sec) + ' trained'),
        // Bodyweight work lifts nothing, so reps sit alongside volume rather
        // than being invisible in it
        tile('Total lifted', formatVolume(all.volume) + ' ' + STATS.unit, all.reps.toLocaleString() + ' reps')
    ].join('');
}

function renderHeatmap(entries) {
    const CELL = 12, GAP = 3, STEP = CELL + GAP, LEFT = 24, TOP = 16;
    const byDay = new Map();
    entries.forEach(d => {
        if (!d.end) return;
        const k = dayKey(new Date(d.end));
        const cur = byDay.get(k) || { sessions: 0, sec: 0 };
        cur.sessions++;
        cur.sec += d.durationSec;
        byDay.set(k, cur);
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const end = new Date(today);
    end.setDate(end.getDate() + (6 - end.getDay())); // end of the current week
    const start = new Date(end);
    start.setDate(start.getDate() - (HEATMAP_WEEKS * 7 - 1));

    // Shade by where a day sits in the distribution, not as a fraction of the
    // busiest day: sessions cluster around a usual length, so scaling off the
    // max collapses everything into one or two shades, and a single marathon
    // session would wash the rest of the year out.
    const totals = [...byDay.values()].map(v => v.sec).sort((a, b) => a - b);
    const cut = (p) => totals.length ? totals[Math.min(totals.length - 1, Math.floor(totals.length * p))] : 0;
    const breaks = [cut(0.25), cut(0.5), cut(0.75)];

    const width = LEFT + HEATMAP_WEEKS * STEP;
    const height = TOP + 7 * STEP;
    let cells = '', months = '';
    let lastMonth = -1;

    for (let w = 0; w < HEATMAP_WEEKS; w++) {
        for (let dow = 0; dow < 7; dow++) {
            const date = new Date(start);
            date.setDate(date.getDate() + w * 7 + dow);
            if (date > today) continue;
            const hit = byDay.get(dayKey(date));
            // Empty, then one step per quartile of the days actually trained
            let level = 0;
            if (hit) {
                level = hit.sec > breaks[2] ? 4 : hit.sec > breaks[1] ? 3 : hit.sec > breaks[0] ? 2 : 1;
            }
            const x = LEFT + w * STEP, y = TOP + dow * STEP;
            const label = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
                + (hit ? ` — ${hit.sessions} session${hit.sessions === 1 ? '' : 's'}, ${formatDurationShort(hit.sec)}` : ' — rest day');
            cells += `<rect class="hm-cell hm-l${level}" x="${x}" y="${y}" width="${CELL}" height="${CELL}" rx="2"><title>${escapeHtml(label)}</title></rect>`;
        }
        const first = new Date(start);
        first.setDate(first.getDate() + w * 7);
        if (first.getMonth() !== lastMonth) {
            lastMonth = first.getMonth();
            months += `<text class="chart-label" x="${LEFT + w * STEP}" y="10">${first.toLocaleDateString(undefined, { month: 'short' })}</text>`;
        }
    }

    // Mon / Wed / Fri only — seven labels at this size is unreadable
    let dayLabels = '';
    [[1, 'M'], [3, 'W'], [5, 'F']].forEach(([dow, ch]) => {
        dayLabels += `<text class="chart-label" x="0" y="${TOP + dow * STEP + CELL - 2}">${ch}</text>`;
    });

    statsHeatmap.innerHTML = `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="Training calendar, last ${HEATMAP_WEEKS} weeks">${months}${dayLabels}${cells}</svg>`;

    const trained = byDay.size;
    statsHeatmapNote.textContent = `${trained} day${trained === 1 ? '' : 's'} in the last ${HEATMAP_WEEKS} weeks`;
}

function renderWeekly(entries) {
    const W = 320, H = 120, LEFT = 30, BOTTOM = 18, TOP = 6;
    const buckets = aggregateSessions(entries, d => dayKey(weekStart(d)));

    const weeks = [];
    const cursor = weekStart(new Date());
    for (let i = WEEKLY_WEEKS - 1; i >= 0; i--) {
        const d = new Date(cursor);
        d.setDate(d.getDate() - i * 7);
        const b = buckets.get(dayKey(d));
        let value = 0;
        if (b) {
            value = STATS.weeklyMetric === 'sessions' ? b.sessions
                : STATS.weeklyMetric === 'duration' ? b.durationSec / 60
                    : volumeIn(b.volume, STATS.unit);
        }
        weeks.push({ date: d, value });
    }

    const max = Math.max(1, ...weeks.map(w => w.value));
    const plotW = W - LEFT, plotH = H - BOTTOM - TOP;
    const slot = plotW / weeks.length;
    const barW = Math.max(4, slot * 0.6);

    const fmt = (v) => STATS.weeklyMetric === 'sessions' ? String(Math.round(v))
        : STATS.weeklyMetric === 'duration' ? formatDurationShort(Math.round(v * 60))
            : formatVolume(v) + ' ' + STATS.unit;

    let bars = '', labels = '';
    weeks.forEach((w, i) => {
        const h = max > 0 ? (w.value / max) * plotH : 0;
        const x = LEFT + i * slot + (slot - barW) / 2;
        const y = TOP + plotH - h;
        bars += `<rect class="chart-bar${w.value > 0 ? '' : ' empty'}" x="${x}" y="${y}" width="${barW}" height="${Math.max(w.value > 0 ? 2 : 1, h)}" rx="2">`
            + `<title>${escapeHtml('Week of ' + w.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' — ' + fmt(w.value))}</title></rect>`;
        if (i % 3 === 0) {
            labels += `<text class="chart-label" x="${LEFT + i * slot + slot / 2}" y="${H - 5}" text-anchor="middle">${w.date.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })}</text>`;
        }
    });

    const axis = `<text class="chart-label" x="0" y="${TOP + 8}">${escapeHtml(fmt(max))}</text>`
        + `<line class="chart-axis" x1="${LEFT}" y1="${TOP + plotH}" x2="${W}" y2="${TOP + plotH}" />`;

    statsWeekly.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="Weekly training">${axis}${bars}${labels}</svg>`;
}

function renderExerciseChart(entries) {
    // Distinct exercise names, most recently trained first
    const names = [];
    entries.forEach(d => d.exercises.forEach(ex => {
        if (ex.setsDone > 0 && !names.includes(ex.name)) names.push(ex.name);
    }));

    if (!names.length) {
        statsExerciseSelect.innerHTML = '';
        statsExerciseSelect.classList.add('hidden');
        statsExerciseChart.innerHTML = '<div class="empty-state">No exercise data yet.</div>';
        return;
    }
    statsExerciseSelect.classList.remove('hidden');
    if (!STATS.exercise || !names.includes(STATS.exercise)) STATS.exercise = names[0];
    statsExerciseSelect.innerHTML = names
        .map(n => `<option value="${escapeHtml(n)}"${n === STATS.exercise ? ' selected' : ''}>${escapeHtml(n)}</option>`)
        .join('');

    // Oldest first so the line reads left to right
    const points = [];
    entries.slice().reverse().forEach(d => {
        const ex = d.exercises.find(e => e.name === STATS.exercise && e.setsDone > 0);
        if (!ex || !d.end) return;
        points.push({
            at: d.end,
            weight: convertWeight(ex.maxWeight, ex.unit, STATS.unit),
            volume: convertWeight(ex.volume, ex.unit, STATS.unit)
        });
    });

    if (points.length < 1) {
        statsExerciseChart.innerHTML = '<div class="empty-state">No sets recorded for this exercise.</div>';
        return;
    }

    const W = 320, H = 130, LEFT = 34, RIGHT = 6, TOP = 8, BOTTOM = 18;
    const plotW = W - LEFT - RIGHT, plotH = H - TOP - BOTTOM;
    const maxW = Math.max(1, ...points.map(p => p.weight));
    const maxV = Math.max(1, ...points.map(p => p.volume));
    const x = (i) => points.length === 1 ? LEFT + plotW / 2 : LEFT + (i / (points.length - 1)) * plotW;
    const y = (v) => TOP + plotH - (v / maxW) * plotH;

    // Volume as faint bars behind, on its own scale — the shapes are what
    // matter here, not a shared axis
    const barW = Math.max(3, Math.min(14, plotW / points.length * 0.5));
    let bars = '';
    points.forEach((p, i) => {
        const h = (p.volume / maxV) * plotH;
        bars += `<rect class="chart-bar faint" x="${x(i) - barW / 2}" y="${TOP + plotH - h}" width="${barW}" height="${Math.max(1, h)}" rx="2"></rect>`;
    });

    const line = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.weight).toFixed(1)}`).join(' ');
    let dots = '';
    points.forEach((p, i) => {
        const when = new Date(p.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        dots += `<circle class="chart-dot" cx="${x(i).toFixed(1)}" cy="${y(p.weight).toFixed(1)}" r="3">`
            + `<title>${escapeHtml(`${when} — ${Math.round(p.weight)} ${STATS.unit}, ${formatVolume(p.volume)} ${STATS.unit} volume`)}</title></circle>`;
    });

    const axis = `<text class="chart-label" x="0" y="${TOP + 8}">${Math.round(maxW)} ${escapeHtml(STATS.unit)}</text>`
        + `<line class="chart-axis" x1="${LEFT}" y1="${TOP + plotH}" x2="${W - RIGHT}" y2="${TOP + plotH}" />`
        + `<text class="chart-label" x="${LEFT}" y="${H - 5}">${escapeHtml(new Date(points[0].at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</text>`
        + `<text class="chart-label" x="${W - RIGHT}" y="${H - 5}" text-anchor="end">${escapeHtml(new Date(points[points.length - 1].at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</text>`;

    statsExerciseChart.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="Progress for ${escapeHtml(STATS.exercise)}">`
        + `${axis}${bars}<path class="chart-line" d="${line}" fill="none" />${dots}</svg>`;
}

const HOW_LABEL = { finish: 'Finished', complete: 'Marked complete', auto: 'Unfinished', migrated: 'Imported', legacy: 'History' };

function renderTimeline(entries) {
    statsTimeline.innerHTML = '';
    if (!entries.length) {
        statsTimeline.innerHTML = '<div class="empty-state">Nothing matches this filter.</div>';
        statsLoadMore.classList.add('hidden');
        return;
    }

    // Paged rather than rendering thousands of rows of innerHTML at once
    const page = entries.slice(0, STATS.shown);
    page.forEach(d => statsTimeline.appendChild(buildTimelineRow(d)));
    statsLoadMore.classList.toggle('hidden', entries.length <= STATS.shown);
    statsLoadMore.textContent = `Load more (${entries.length - STATS.shown} older)`;
}

function buildTimelineRow(d) {
    const row = document.createElement('div');
    row.className = 'session-row' + (isPartial(d) ? ' is-partial' : '');
    const when = new Date(d.end);
    const dateStr = when.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const timeStr = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const vol = volumeIn(d.volume, STATS.unit);

    const badges = [];
    if (d.how !== 'finish') badges.push(`<span class="session-badge">${escapeHtml(HOW_LABEL[d.how] || d.how)}</span>`);
    if (d.edited) badges.push('<span class="session-badge">Edited</span>');

    const facts = [];
    if (d.durationSec) facts.push(formatTimeSeconds(d.durationSec));
    if (d.setsDone) facts.push(`${d.setsDone} set${d.setsDone === 1 ? '' : 's'}`);
    if (vol > 0) facts.push(`${formatVolume(vol)} ${STATS.unit}`);

    row.innerHTML = `
        <div class="session-head" role="button" tabindex="0">
            <div class="session-head-main">
                <span class="session-name">${escapeHtml(d.name)}</span>
                <span class="session-when">${escapeHtml(dateStr)} at ${escapeHtml(timeStr)}</span>
            </div>
            <div class="session-head-side">
                <span class="session-facts">${facts.map(escapeHtml).join(' &middot; ')}</span>
                ${badges.join('')}
                <span class="material-icons-outlined session-chevron">expand_more</span>
            </div>
        </div>
        <div class="session-detail hidden"></div>
    `;

    const head = row.querySelector('.session-head');
    const detail = row.querySelector('.session-detail');
    const toggle = () => {
        const open = detail.classList.toggle('hidden');
        row.classList.toggle('open', !open);
        if (!open && !detail.dataset.built) {
            detail.innerHTML = buildSessionDetailHtml(d);
            detail.dataset.built = '1';
            const editBtn = detail.querySelector('[data-action="edit-session"]');
            if (editBtn) editBtn.addEventListener('click', () => openSessionEditor(d.id));
        }
        if (d.id) {
            if (open) STATS.expanded.delete(d.id); else STATS.expanded.add(d.id);
        }
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        toggle();
    });
    if (d.id && STATS.expanded.has(d.id)) toggle();
    return row;
}

function buildSessionDetailHtml(d) {
    if (d.legacy) {
        return '<p class="stats-note">Recorded before detailed tracking existed — only the date and duration were saved.</p>';
    }

    const split = [];
    if (d.workSec) split.push(`${formatDurationShort(d.workSec)} working`);
    if (d.restSec) split.push(`${formatDurationShort(d.restSec)} resting`);
    if (d.idleSec) split.push(`${formatDurationShort(d.idleSec)} idle`);

    const rows = d.exercises.map((ex, i) => {
        const src = (STATE.sessions.find(s => s.id === d.id) || {}).ex || [];
        const raw = src[i] || {};
        const chips = [];
        (raw.setSec || []).forEach((sec, si) => {
            if (sec === null || sec === undefined) {
                chips.push(`<span class="chip chip-skip" title="Not performed">–</span>`);
            } else {
                chips.push(`<span class="chip chip-set" title="Set ${si + 1}">${sec > 0 ? escapeHtml(formatSetDuration(sec)) : '&check;'}</span>`);
            }
            const rest = (raw.restSec || [])[si];
            if (rest !== undefined && rest !== null) {
                const over = raw.rest > 0 ? rest - raw.rest : 0;
                const title = raw.rest > 0 ? `Rest after set ${si + 1} — target ${raw.rest}s (${over >= 0 ? '+' : ''}${over}s)` : `Rest after set ${si + 1}`;
                chips.push(`<span class="chip chip-rest" title="${escapeHtml(title)}">${rest > 0 ? escapeHtml(formatSetDuration(rest)) : '&check;'}</span>`);
            }
        });
        if (raw.betweenRestSec !== null && raw.betweenRestSec !== undefined) {
            const over = raw.betweenRest > 0 ? raw.betweenRestSec - raw.betweenRest : 0;
            const title = raw.betweenRest > 0 ? `Rest after exercise — target ${raw.betweenRest}s (${over >= 0 ? '+' : ''}${over}s)` : 'Rest after exercise';
            chips.push(`<span class="chip chip-rest after" title="${escapeHtml(title)}">${raw.betweenRestSec > 0 ? escapeHtml(formatSetDuration(raw.betweenRestSec)) : '&check;'}</span>`);
        }

        const load = raw.weight ? `${escapeHtml(String(perSet(raw.weight, 0)))} ${escapeHtml(ex.unit)} &times; ${escapeHtml(String(perSet(raw.reps, 0)))}` : `${escapeHtml(String(perSet(raw.reps, 0) || 0))} reps`;
        return `<div class="session-ex">
            <div class="session-ex-head">
                <span class="session-ex-name">${escapeHtml(ex.name)}</span>
                <span class="session-ex-meta">${ex.setsDone}/${ex.targetSets} sets &middot; ${load}</span>
            </div>
            <div class="session-chips">${chips.join('')}</div>
        </div>`;
    }).join('');

    return `${split.length ? `<p class="stats-note">${escapeHtml(split.join(' · '))}</p>` : ''}
        ${rows || '<p class="stats-note">No exercises recorded.</p>'}
        <div class="session-detail-actions">
            <button class="btn secondary small" data-action="edit-session">Edit or delete</button>
        </div>`;
}

// --- session editor ---

function toLocalInputValue(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Empty input = the set never happened; 0 = happened but untimed. Keeping both
// expressible is what lets the editor round-trip a record without inventing data.
function parseDurationInput(value) {
    const s = String(value).trim();
    if (s === '') return null;
    const n = Math.round(Number(s));
    return Number.isFinite(n) && n >= 0 ? n : null;
}

function openSessionEditor(id) {
    const session = STATE.sessions.find(s => s.id === id);
    if (!session) return;
    STATS.editingId = id;

    const exRows = (session.ex || []).map((ex, i) => {
        const sets = (ex.setSec || []).map((sec, si) => `
            <label class="sess-set">
                <span>Set ${si + 1}</span>
                <input type="number" min="0" step="1" data-ex="${i}" data-set="${si}"
                    value="${sec === null || sec === undefined ? '' : escapeHtml(String(sec))}" placeholder="–">
            </label>`).join('');
        const rests = (ex.restSec || []).map((sec, si) => `
            <label class="sess-set rest">
                <span>Rest ${si + 1}</span>
                <input type="number" min="0" step="1" data-ex="${i}" data-rest="${si}"
                    value="${sec === null || sec === undefined ? '' : escapeHtml(String(sec))}" placeholder="–">
            </label>`).join('');
        const after = `
            <label class="sess-set rest">
                <span>After</span>
                <input type="number" min="0" step="1" data-ex="${i}" data-between="1"
                    value="${ex.betweenRestSec === null || ex.betweenRestSec === undefined ? '' : escapeHtml(String(ex.betweenRestSec))}" placeholder="–">
            </label>`;
        return `<div class="sess-ex">
            <div class="sess-ex-top">
                <input type="text" class="sess-ex-name" data-ex="${i}" data-field="name" value="${escapeHtml(ex.name || '')}">
                <div class="sess-ex-load">
                    <label><span>Weight</span><input type="number" step="any" data-ex="${i}" data-field="weight" value="${escapeHtml(String(Array.isArray(ex.weight) ? ex.weight[0] : (ex.weight ?? 0)))}"></label>
                    <label><span>Reps</span><input type="number" min="0" step="1" data-ex="${i}" data-field="reps" value="${escapeHtml(String(Array.isArray(ex.reps) ? ex.reps[0] : (ex.reps ?? 0)))}"></label>
                </div>
            </div>
            <div class="sess-sets">${sets}${rests}${after}</div>
        </div>`;
    }).join('');

    sessionEditBody.innerHTML = `
        <div class="sess-meta">
            <label><span>Routine</span><input type="text" id="sess-name" value="${escapeHtml(session.name || '')}"></label>
            <label><span>Date &amp; time</span><input type="datetime-local" id="sess-when" value="${escapeHtml(toLocalInputValue(session.end || Date.now()))}"></label>
        </div>
        <p class="stats-note">Times are in seconds. Leave a box empty for a set or rest that didn't happen; enter 0 for one that happened but wasn't timed.</p>
        ${exRows || '<p class="stats-note">No exercises recorded.</p>'}
    `;
    openModal(sessionModal);
}

function saveSessionEdits() {
    const session = STATE.sessions.find(s => s.id === STATS.editingId);
    if (!session) return;

    const nameEl = document.getElementById('sess-name');
    const whenEl = document.getElementById('sess-when');
    const updated = JSON.parse(JSON.stringify(session));

    updated.name = (nameEl.value || '').trim() || session.name;

    const newEnd = new Date(whenEl.value).getTime();
    if (Number.isFinite(newEnd)) {
        // Shift the start with it so the recorded duration survives a date fix
        const span = (session.start && session.end) ? session.end - session.start : null;
        updated.end = newEnd;
        updated.start = span !== null ? newEnd - span : session.start;
    }

    sessionEditBody.querySelectorAll('input[data-ex]').forEach(input => {
        const i = Number(input.dataset.ex);
        const ex = updated.ex && updated.ex[i];
        if (!ex) return;
        if (input.dataset.field === 'name') {
            ex.name = input.value.trim() || ex.name;
        } else if (input.dataset.field === 'weight') {
            const n = Number(input.value);
            if (Number.isFinite(n)) ex.weight = n;
        } else if (input.dataset.field === 'reps') {
            const n = Math.round(Number(input.value));
            if (Number.isFinite(n) && n >= 0) ex.reps = n;
        } else if (input.dataset.set !== undefined) {
            ex.setSec[Number(input.dataset.set)] = parseDurationInput(input.value);
        } else if (input.dataset.rest !== undefined) {
            ex.restSec[Number(input.dataset.rest)] = parseDurationInput(input.value);
        } else if (input.dataset.between !== undefined) {
            ex.betweenRestSec = parseDurationInput(input.value);
        }
    });

    updated.edited = true;   // commitSession leaves hand-edited records alone
    updated.mod = Date.now(); // higher mod wins the merge on every other device
    upsertSession(updated);
    closeModal(sessionModal);
    STATS.editingId = null;
    renderStats();
}

// --- wiring ---
// Guarded as a block: every listener below targets markup added alongside this
// code, and an unguarded getElementById(...).addEventListener on a stale cached
// index.html would throw at load and stop the rest of script.js running.
if (views.stats && sessionModal) {

document.getElementById('view-stats-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    settingsMenu.classList.add('hidden');
    openStats();
});

document.getElementById('stats-back-btn').addEventListener('click', () => {
    switchView('home');
    renderHome();
});

statsUnitToggle.addEventListener('click', () => {
    STATS.unit = STATS.unit === 'lbs' ? 'kg' : 'lbs';
    safeSetItem('statsUnit', STATS.unit);
    renderStats();
});

document.getElementById('stats-show-partial').addEventListener('change', (e) => {
    STATS.showPartial = e.target.checked;
    STATS.shown = STATS_PAGE;
    renderStats();
});

document.getElementById('stats-weekly-metric').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-metric]');
    if (!btn) return;
    STATS.weeklyMetric = btn.dataset.metric;
    document.querySelectorAll('#stats-weekly-metric .stats-seg-btn')
        .forEach(b => b.classList.toggle('active', b === btn));
    renderWeekly(visibleEntries());
});

statsExerciseSelect.addEventListener('change', () => {
    STATS.exercise = statsExerciseSelect.value;
    renderExerciseChart(visibleEntries());
});

statsLoadMore.addEventListener('click', () => {
    STATS.shown += STATS_PAGE;
    renderTimeline(visibleEntries());
});

document.getElementById('save-session-btn').addEventListener('click', saveSessionEdits);
document.getElementById('cancel-session-btn').addEventListener('click', () => {
    closeModal(sessionModal);
    STATS.editingId = null;
});
document.getElementById('close-session-modal').addEventListener('click', () => {
    closeModal(sessionModal);
    STATS.editingId = null;
});
sessionModal.addEventListener('click', (e) => {
    if (e.target === sessionModal) {
        closeModal(sessionModal);
        STATS.editingId = null;
    }
});
document.getElementById('delete-session-btn').addEventListener('click', () => {
    if (!STATS.editingId) return;
    if (!confirm('Delete this workout record? This cannot be undone.')) return;
    deleteSession(STATS.editingId);
    closeModal(sessionModal);
    STATS.editingId = null;
    renderStats();
});

} // end stats wiring guard

// Start
init();
