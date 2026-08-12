// --- STATE MANAGEMENT ---
const STATE = {
    groups: [],
    archived: [],
    history: [],
    editingGroupId: null,
    activeWorkout: null,
    // Epoch ms of the last local mutation. Sync compares this against the
    // server's copy so a stale server snapshot can't clobber newer local work.
    updatedAt: 0,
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

const SYNC = {
    token: null,
    name: null,
    enabled: false,
    _saveTimeout: null,
    _dirty: false,     // unsaved local changes the server hasn't acknowledged
    _inFlight: false,  // a syncSave fetch is currently running
};

// --- DOM ELEMENTS ---
const views = {
    home: document.getElementById('view-home'),
    edit: document.getElementById('view-edit'),
    workout: document.getElementById('view-workout')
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
const syncDisplayName = document.getElementById('sync-display-name');
const syncError = document.getElementById('sync-error');

// --- INIT & PERSISTENCE ---

function init() {
    loadData();
    renderHome();
    checkSyncAuth().then(() => restoreFromHash());
}

// Flush any pending sync when the tab is closing or being hidden.
// beforeunload alone is unreliable on iOS Safari, where pagehide and
// visibilitychange->hidden are the events that actually fire on close.
function flushPendingSync() {
    if (!SYNC.enabled) return;
    if (!SYNC._dirty && !SYNC._saveTimeout && !SYNC._inFlight) return;
    clearTimeout(SYNC._saveTimeout);
    SYNC._saveTimeout = null;
    SYNC._dirty = false;
    SYNC._inFlight = false;
    const payload = JSON.stringify(buildSyncPayload());
    // sendBeacon can't set headers, so pass token as query param
    const url = SYNC.token
        ? 'api.php?action=save&token=' + encodeURIComponent(SYNC.token)
        : 'api.php?action=save';
    navigator.sendBeacon(url, payload);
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
        }
    }
}

function saveData() {
    STATE.updatedAt = Date.now();
    safeSetItem('workoutTimerData', JSON.stringify({
        groups: STATE.groups,
        archived: STATE.archived,
        history: STATE.history,
        updatedAt: STATE.updatedAt
    }));
    debouncedSyncSave();
}

// Bump the local clock without rewriting groups/archived/history — used by the
// progress writers, which change synced state but not the main data blob.
function touchUpdatedAt() {
    STATE.updatedAt = Date.now();
    safeSetItem('workoutTimerData', JSON.stringify({
        groups: STATE.groups,
        archived: STATE.archived,
        history: STATE.history,
        updatedAt: STATE.updatedAt
    }));
}

function saveWorkoutProgress() {
    if (!STATE.activeWorkout) return;
    const { group, exIndex, setIndex, startedAt, completedSets, completedRests, completedSetDurations, completedRestDurations } = STATE.activeWorkout;
    safeSetItem('workoutProgress_' + group.id, JSON.stringify({
        exIndex, setIndex, startedAt, completedSets, completedRests, completedSetDurations, completedRestDurations,
        timestamp: Date.now()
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
        timestamp: typeof src.timestamp === 'number' ? src.timestamp : null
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
    Object.values(views).forEach(el => el.classList.add('hidden'));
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
    safeSetItem('workoutProgress_' + groupId, JSON.stringify({
        exIndex: group.exercises.length - 1,
        setIndex: parseInt(group.exercises[group.exercises.length - 1].sets) || 3,
        completedSets,
        completedRests,
        timestamp: Date.now()
    }));
    touchUpdatedAt();
    debouncedSyncSave();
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

    STATE.activeWorkout = {
        group: group,
        exIndex: progress.exIndex,
        setIndex: progress.setIndex,
        state: 'IDLE',
        setStartTime: null,
        restEndTime: null,
        startedAt: resumable ? progress.startedAt : Date.now(),
        completedSets: progress.completedSets,
        completedRests: progress.completedRests,
        completedSetDurations: progress.completedSetDurations,
        completedRestDurations: progress.completedRestDurations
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
    STATE.history.unshift({
        date: new Date().toISOString(),
        groupId: group.id,
        groupName: group.name,
        durationSec: elapsedSeconds,
        duration: formatTimeSeconds(elapsedSeconds)
    });
    saveWorkoutProgress(); // preserve completed sets so home shows them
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
        progress: progress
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
                if (!confirm('This will replace all your current routines, history, and progress. Continue?')) {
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
    if (removed) clearWorkoutProgress(removed.id); // free the orphaned progress key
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
        if (removed) clearWorkoutProgress(removed.id); // free the orphaned progress key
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
function clearSyncToken() {
    localStorage.removeItem('syncToken');
    localStorage.removeItem('syncName');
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
        syncDisplayName.textContent = SYNC.name;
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
        syncIndicator.querySelector('.material-icons-outlined').textContent = 'cloud_done';
    }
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
        updatedAt: STATE.updatedAt
    };
}

// `force` = the user explicitly asked for the server's copy (Link This Device).
function applySyncData(data, force) {
    if (!data) return;

    // Only overwrite if server actually has data; don't nuke local data with empty server state
    const hasServerData = (data.groups && data.groups.length > 0) ||
                          (data.archived && data.archived.length > 0) ||
                          (data.history && data.history.length > 0);
    const hasLocalData = STATE.groups.length > 0 || STATE.archived.length > 0 || STATE.history.length > 0;

    if (!hasServerData && hasLocalData) {
        // Server is empty but we have local data — push local to server instead of wiping
        debouncedSyncSave();
        return;
    }

    // A startup pull must not discard newer local work. The realistic case is
    // finishing a workout offline: the debounced save never reached the server,
    // so the server still holds an older snapshot. Push local instead.
    // Legacy server data has no updatedAt (reads as 0) and loses to any local
    // change, which is the safe direction — nothing local is destroyed.
    const serverUpdatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : 0;
    if (!force && hasLocalData && STATE.updatedAt > serverUpdatedAt) {
        console.warn('Local data is newer than the server copy — pushing local instead of overwriting.');
        debouncedSyncSave();
        return;
    }

    // Migrate older server data: seed betweenRest from legacy globalRest
    // (mirrors the import migration so synced + imported data behave alike)
    STATE.groups = (data.groups || []).map(g => ({
        ...g,
        exercises: (g.exercises || []).map(ex => ({
            ...ex,
            betweenRest: ex.betweenRest ?? (parseInt(g.globalRest) || 120)
        }))
    }));
    STATE.archived = data.archived || [];
    STATE.history = data.history || [];

    // Clear old progress and restore from server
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
    STATE.updatedAt = serverUpdatedAt || Date.now();

    // Update localStorage main data
    safeSetItem('workoutTimerData', JSON.stringify({
        groups: STATE.groups,
        archived: STATE.archived,
        history: STATE.history,
        updatedAt: STATE.updatedAt
    }));

    // A sync landing mid-workout replaces every group object, detaching the
    // running session from the routine it is recording. Re-point it at the new
    // object, reconciled against the (possibly reshaped) exercise list. The
    // live session is the source of position here, not the server's snapshot —
    // the user should keep their place rather than being yanked to another set.
    if (STATE.activeWorkout) {
        const fresh = STATE.groups.find(g => g.id === STATE.activeWorkout.group.id);
        if (fresh && fresh.exercises.length > 0) {
            const p = reconcileProgress(fresh, STATE.activeWorkout);
            STATE.activeWorkout.group = fresh;
            STATE.activeWorkout.exIndex = p.exIndex;
            STATE.activeWorkout.setIndex = p.setIndex;
            STATE.activeWorkout.completedSets = p.completedSets;
            STATE.activeWorkout.completedRests = p.completedRests;
            STATE.activeWorkout.completedSetDurations = p.completedSetDurations;
            STATE.activeWorkout.completedRestDurations = p.completedRestDurations;
            updateWorkoutUI();
        } else {
            // The routine was deleted on another device — end the session
            clearInterval(workoutTimerInterval);
            STATE.activeWorkout = null;
            switchView('home');
        }
    }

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
        const resp = await fetch('api.php?action=save', {
            method: 'POST',
            headers: getSyncHeaders(),
            body: JSON.stringify(buildSyncPayload()),
            credentials: 'same-origin'
        });
        if (!resp.ok) {
            SYNC._dirty = true; // server rejected — keep trying on next change/flush
            const err = await resp.json().catch(() => ({}));
            console.warn('Sync save failed:', err.error || resp.status);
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
// explicit "Link This Device", where adopting the account is the whole point.
async function syncLoad(force) {
    if (!SYNC.enabled) return;
    setSyncingState(true);
    try {
        const resp = await fetch('api.php?action=load', {
            headers: getSyncHeaders(),
            credentials: 'same-origin'
        });
        if (!resp.ok) return;
        const result = await resp.json();
        if (result.data) {
            applySyncData(result.data, force);
        }
    } catch (e) {
        console.warn('Sync load network error:', e.message);
    } finally {
        setSyncingState(false);
    }
}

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

        // Show modal with token pre-filled for PIN entry
        openModal(syncModal);
        document.getElementById('sync-token-input').value = urlToken;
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
            updateSyncUI();
            // Load data from server on startup
            await syncLoad();
        } else if (storedToken) {
            // Cookie failed but we have a localStorage token — clear stale token
            clearSyncToken();
        }
    } catch (e) {
        // Server unreachable — if we have cached data, stay with localStorage
        if (storedToken && storedName) {
            SYNC.token = storedToken;
            SYNC.name = storedName;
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

// Register
document.getElementById('sync-register-btn').addEventListener('click', async () => {
    const name = document.getElementById('sync-name').value.trim();
    const pin = document.getElementById('sync-pin').value;

    if (!name) return showSyncError('Name is required');
    if (pin.length < 4) return showSyncError('PIN must be at least 4 characters');

    try {
        const resp = await fetch('api.php?action=register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, pin }),
            credentials: 'same-origin'
        });
        const result = await resp.json();
        if (!resp.ok) return showSyncError(result.error || 'Registration failed');

        SYNC.token = result.token;
        SYNC.name = result.name;
        SYNC.enabled = true;
        saveSyncToken(result.token, result.name);
        updateSyncUI();

        // Upload current local data to server
        await syncSave();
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

        SYNC.token = tokenInput;
        SYNC.name = result.name;
        SYNC.enabled = true;
        saveSyncToken(tokenInput, result.name);
        updateSyncUI();

        // Load data from server (replaces local) — explicit, so force the pull
        await syncLoad(true);
    } catch (e) {
        showSyncError('Network error — check your connection');
    }
});

// Copy device link
document.getElementById('sync-copy-link').addEventListener('click', () => {
    if (!SYNC.token) return;
    const link = window.location.origin + window.location.pathname + '?u=' + SYNC.token;
    navigator.clipboard.writeText(link).then(() => {
        const btn = document.getElementById('sync-copy-link');
        const orig = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => btn.textContent = orig, 2000);
    });
});

// Sync now
document.getElementById('sync-now-btn').addEventListener('click', async () => {
    await syncSave();
    await syncLoad();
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
    SYNC.enabled = false;
    clearSyncToken();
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

// Start
init();
