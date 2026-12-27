import { useNavigate } from 'react-router-dom';
import { useSync } from '../state/SyncContext';

/// One calm line about entries that exist only on this device. Nothing when everything is synced.
export function SyncStatusBar() {
  const navigate = useNavigate();
  const { pendingCount, problemCount, syncing, online, syncNow } = useSync();

  if (problemCount > 0) {
    return (
      <button className="sync-bar sync-bar--problem" onClick={() => navigate('/sync')}>
        Couldn't sync {problemCount} {problemCount === 1 ? 'entry' : 'entries'}. Tap to review.
      </button>
    );
  }
  if (pendingCount === 0) return null;

  const noun = pendingCount === 1 ? 'entry' : 'entries';
  return (
    <div className="sync-bar" role="status">
      <span>
        {syncing
          ? `Syncing ${pendingCount} ${noun}…`
          : online
            ? `${pendingCount} ${noun} saved on this device, waiting to sync.`
            : `${pendingCount} ${noun} saved offline. We'll sync automatically when you're back online.`}
      </span>
      {online && !syncing && (
        <button className="link-button" onClick={() => void syncNow()}>
          Sync now
        </button>
      )}
    </div>
  );
}
