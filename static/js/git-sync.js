// Automatic periodic pull and push, and the manual Ctrl+S sync.
// Classic script: shares the page's global scope with the other editor scripts (see editor_page.rs for the load order).

// -------------------------------------------------------------
// Automatic periodic Git sync (Auto Pull & Push)
// -------------------------------------------------------------
let isAutoSyncing = false;
let autoSyncTimer = null;
let autoSyncPending = false;

function withAutoSyncTabLock(work) {
  if (!navigator.locks || typeof navigator.locks.request !== 'function') return work();
  const user = typeof currentUser !== 'undefined' && currentUser ? currentUser : {};
  const provider = typeof user.provider === 'string' ? user.provider : 'github';
  const lockName = `neoleaf-auto-sync:${provider}:${projectId || ''}`;
  return navigator.locks.request(lockName, { ifAvailable: true }, lock => lock ? work() : null);
}

async function performAutoSync() {
  if (isAutoSyncing) { autoSyncPending = true; return; }
  if (conflictState !== null) {
    console.debug('Auto-sync skipped: conflict resolution in progress.');
    return;
  }
  if (!projectConfig || !projectConfig.autoSync) return;

  try {
    await withAutoSyncTabLock(async () => {
      if (isAutoSyncing || !projectConfig || !projectConfig.autoSync) return;
      isAutoSyncing = true;
      try {
        if (!window.BrowserGit || !(await BrowserGit.isCloned())) return;

        // Persist the editor snapshot before fetching: otherwise a pull can replace unsaved text.
        if (window.collabActive) {
          if (typeof window.flushCollabLocal !== 'function' || !(await window.flushCollabLocal())) {
            throw new Error('Could not save the current file in the browser.');
          }
        } else if (isDirty) {
          await saveCurrentFile();
          if (isDirty) throw new Error('Could not save the current file in the browser.');
        }

        if (typeof window.unresolvedGitMergeConflicts === 'function'
          && (await window.unresolvedGitMergeConflicts()).length) {
          updateStatus('error', T('Resolve the marked merge lines before syncing.'));
          return;
        }

        await checkGitStatus();
        const hasRemote = gitStatusState && gitStatusState.behind > 0;
        if (hasRemote) {
          let pullResult;
          if (typeof window.autoPullOnOpen === 'function') pullResult = await window.autoPullOnOpen({ mergeLocalChanges: true });
          else await gitPull();
          if (conflictState !== null) return;
          if (pullResult && pullResult.conflicts) return;
          await checkGitStatus();
          // Overlapping local and incoming changes need the existing review flow.
          if (gitStatusState && gitStatusState.behind > 0) return;
        }

        // Do not publish a newer editor value that was typed while the network pull was running.
        if (isDirty) return;
        if (typeof window.unresolvedGitMergeConflicts === 'function'
          && (await window.unresolvedGitMergeConflicts()).length) {
          updateStatus('error', T('Resolve the marked merge lines before syncing.'));
          return;
        }
        const status = await BrowserGit.status();
        const hasLocal = status.uncommitted || (gitStatusState && gitStatusState.ahead > 0);
        if (hasLocal) {
          console.log('Auto-sync: local changes detected. Running Git Push...');
          updateStatus('saving', 'Auto-sync: pushing local changes (Push)...');
          if (status.uncommitted) await BrowserGit.push(formatDefaultCommitMsg());
          else await BrowserGit.push();
          updateStatus('saved', 'Auto-sync completed successfully!');
          await checkGitStatus();
        }
      } finally {
        isAutoSyncing = false;
      if (autoSyncPending) {
        autoSyncPending = false;
        setTimeout(performAutoSync, 0);
      }
      }
    });
  } catch (err) {
    console.warn('Error during auto-sync:', err);
    updateStatus('error', T('Error syncing: ') + (err.message || err));
  }
}

function initAutoSync() {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
  if (projectConfig && projectConfig.autoSync) {
    const mins = Math.max(1, parseInt(projectConfig.autoSyncInterval, 10) || 5);
    const ms = mins * 60 * 1000;
    console.log(`Auto-sync enabled with an interval of ${mins} minute(s)`);
    autoSyncTimer = setInterval(performAutoSync, ms);
  }
}
window.initAutoSync = initAutoSync;
window.performAutoSync = performAutoSync;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') performAutoSync();
});
window.addEventListener('online', performAutoSync);

// -------------------------------------------------------------
// Manual sync by shortcut (Ctrl+S / Cmd+S: Pull & Push)
// -------------------------------------------------------------
async function syncPullPush() {
  if (isAutoSyncing) {
    updateStatus('saving', 'Sync already in progress...');
    return;
  }
  if (conflictState !== null) {
    updateStatus('error', 'Resolve the Git conflicts before syncing');
    return;
  }

  isAutoSyncing = true;
  updateStatus('saving', 'Syncing with GitHub...');

  try {
    // 1. Save the current file in the browser if there are unsaved edits
    if (isDirty) {
      await saveCurrentFile();
    }

    if (typeof window.unresolvedGitMergeConflicts === 'function'
      && (await window.unresolvedGitMergeConflicts()).length) {
      updateStatus('error', T('Resolve the marked merge lines before syncing.'));
      return;
    }

    // 2. Always check first whether the remote repository has changes
    await checkGitStatus();

    const hasRemote = gitStatusState && (gitStatusState.behind > 0);
    if (hasRemote) {
      updateStatus('saving', 'Pulling remote changes (Pull)...');
      const pullResult = typeof window.autoPullOnOpen === 'function'
        ? await window.autoPullOnOpen({ mergeLocalChanges: true })
        : await gitPull();
      if (conflictState !== null || (pullResult && pullResult.conflicts)) {
        // Conflict detected in the pull: the conflict dialog was already opened by gitPull()
        return;
      }
      await checkGitStatus();
    }

    // 3. Check whether there are local changes to push
    if (isDirty) {
      await saveCurrentFile();
      await checkGitStatus();
    }

    if (typeof window.unresolvedGitMergeConflicts === 'function'
      && (await window.unresolvedGitMergeConflicts()).length) {
      updateStatus('error', T('Resolve the marked merge lines before syncing.'));
      return;
    }

    const hasLocal = isDirty || (gitStatusState && (gitStatusState.ahead > 0 || gitStatusState.uncommitted_changes > 0));
    if (hasLocal) {
      updateStatus('saving', 'Pushing local changes (Push)...');
      const msg = formatDefaultCommitMsg();

      if (window.BrowserGit && await BrowserGit.isCloned()) {
        await BrowserGit.push(msg);
      }

      await checkGitStatus();
      updateStatus('saved', 'Synced: Push sent successfully!');
    } else {
      if (hasRemote) {
        updateStatus('saved', 'Synced: Pull completed!');
      } else {
        updateStatus('saved', 'Synced: everything up to date');
      }
    }
  } catch (err) {
    console.warn('Error during Ctrl+S sync:', err);
    updateStatus('error', 'Error syncing: ' + (err.message || err));
  } finally {
    isAutoSyncing = false;
  }
}
window.syncPullPush = syncPullPush;

window.addEventListener('collab-git-pushed', () => {
  const notice = projectConfig && projectConfig.autoSync
    ? T('A collaborator pushed changes. Pulling them now...')
    : T('A collaborator pushed changes. Click Pull to update this project.');
  if (typeof window.neoToast === 'function') window.neoToast(notice);
  if (projectConfig && projectConfig.autoSync) performAutoSync();
});

window.addEventListener('keydown', function (e) {
  if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    syncPullPush();
  }
});
