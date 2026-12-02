import React, { useEffect } from 'react';
import type { Session, ParentCloseAction } from '@spawnea/domain';
import { GIT_LOCK_BLOCKED_MARKER } from '@spawnea/domain';
import { AlertTriangle, X, ArrowUpRight, Trash2 } from 'lucide-react';
import { sessionStatusPresentation } from './StatusBadge';

interface CloseParentModalProps {
  isOpen: boolean;
  parentSession: Session | null;
  childrenSessions: Session[];
  gitDirtyBySessionId?: Record<string, boolean>;
  gitUnavailableBySessionId?: Record<string, boolean>;
  gitMissingBySessionId?: Record<string, boolean>;
  gitBranchMismatchBySessionId?: Record<string, { currentBranch: string; recordedBranch: string }>;
  isLoading?: boolean;
  error?: string | null;
  retryAction?: ParentCloseAction;
  onClose: () => void;
  onConfirm: (action: ParentCloseAction, options?: { releaseGitLocks?: boolean }) => void;
}

export function isPossiblyDirtyChild(
  child: Session,
  gitDirtyBySessionId: Record<string, boolean> = {},
  gitUnavailableBySessionId: Record<string, boolean> = {},
  gitMissingBySessionId: Record<string, boolean> = {}
): boolean {
  if (gitMissingBySessionId[child.id] === true) {
    return false;
  }
  return (
    Boolean(child.managedWorktree) &&
    (gitUnavailableBySessionId[child.id] === true || gitDirtyBySessionId[child.id] !== false)
  );
}

export function CloseParentModal({
  isOpen,
  parentSession,
  childrenSessions,
  gitDirtyBySessionId = {},
  gitUnavailableBySessionId = {},
  gitMissingBySessionId = {},
  gitBranchMismatchBySessionId = {},
  isLoading = false,
  error = null,
  retryAction = 'close-all',
  onClose,
  onConfirm,
}: CloseParentModalProps): React.JSX.Element | null {
  const lockBlocked = Boolean(error?.includes(GIT_LOCK_BLOCKED_MARKER)) && retryAction !== 'leave-children';
  const displayError = error ? error.replace(GIT_LOCK_BLOCKED_MARKER, '').replace(/\s{2,}/g, ' ').trim() : error;
  const modalRef = React.useRef<HTMLDivElement>(null);
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  // Initial focus on open or when loading finishes
  useEffect(() => {
    if (!isOpen || !parentSession || isLoading) return;

    const timer = setTimeout(() => {
      if (typeof document === 'undefined') return;
      const active = document.activeElement;
      if (modalRef.current && (!modalRef.current.contains(active) || active === modalRef.current)) {
        const primaryButton = modalRef.current.querySelector<HTMLElement>(
          '[data-testid="parent-close-leave-children-button"]'
        );
        if (primaryButton && !primaryButton.hasAttribute('disabled')) {
          primaryButton.focus();
        } else {
          const firstFocusable = modalRef.current.querySelector<HTMLElement>(
            'button:not([disabled])'
          );
          firstFocusable?.focus();
        }
      }
    }, 0);

    return () => clearTimeout(timer);
  }, [isOpen, parentSession, isLoading]);

  // Keyboard navigation: Escape to close, Tab to cycle focus within modal
  useEffect(() => {
    if (!isOpen || !parentSession) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!isLoading) onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && modalRef.current) {
        const elements = modalRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        if (elements.length === 0) {
          e.preventDefault();
          modalRef.current.focus();
          return;
        }
        const first = elements[0];
        const last = elements[elements.length - 1];
        const active = document.activeElement;
        if (active === modalRef.current || !modalRef.current.contains(active)) {
          e.preventDefault();
          if (e.shiftKey) last.focus();
          else first.focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, parentSession, isLoading]);

  if (!isOpen || !parentSession) return null;

  const possiblyDirtyChildren = childrenSessions.filter((c) =>
    isPossiblyDirtyChild(c, gitDirtyBySessionId, gitUnavailableBySessionId, gitMissingBySessionId)
  );
  const dirtyChildrenCount = possiblyDirtyChildren.length;
  const unverifiedChildrenCount = possiblyDirtyChildren.filter(
    (c) => gitUnavailableBySessionId[c.id] === true || gitDirtyBySessionId[c.id] === undefined
  ).length;

  return (
    <div
      ref={modalRef}
      role="dialog"
      aria-modal="true"
      aria-busy={isLoading}
      tabIndex={-1}
      aria-labelledby="close-parent-modal-title"
      data-testid="close-parent-modal"
      className="fixed inset-0 bg-black/70 backdrop-blur-xs flex items-center justify-center z-50 p-4"
    >
      <div className="bg-[#161b22] border border-[#30363d] rounded-xl w-full max-w-md shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#30363d] bg-[#0d1117]">
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div>
              <h2 id="close-parent-modal-title" className="text-sm font-semibold text-white">Parent Session Has Children</h2>
              <p className="text-[11px] text-zinc-400">
                {childrenSessions.length} active child {childrenSessions.length === 1 ? 'session' : 'sessions'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            data-testid="close-parent-modal-cancel-x"
            disabled={isLoading}
            aria-label="Close dialog"
            className="text-zinc-400 hover:text-zinc-200 p-1 rounded-md hover:bg-[#21262d] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-xs text-zinc-300">
            <span className="font-semibold text-white">{parentSession.name}</span> has{' '}
            <span className="font-medium text-amber-300">{childrenSessions.length} child session{childrenSessions.length === 1 ? '' : 's'}</span>.
            How would you like to handle them?
          </p>

          <div className="space-y-2 max-h-36 overflow-y-auto pr-1">
            {childrenSessions.map((child) => (
              <div
                key={child.id}
                className="flex items-center justify-between px-3 py-1.5 rounded bg-[#0d1117] border border-[#30363d] text-xs"
              >
                <div className="flex items-center gap-2 truncate">
                  <span className="font-mono text-[10px] text-purple-400 font-medium px-1 rounded bg-purple-500/10 border border-purple-500/20 shrink-0">
                    {child.childAlias || 'child'}
                  </span>
                  <span className="text-zinc-200 truncate">{child.name}</span>
                  {child.managedWorktree && gitMissingBySessionId[child.id] && (
                    <span className="text-[9px] px-1 py-0.2 rounded bg-zinc-500/10 text-zinc-400 border border-zinc-500/30 shrink-0">
                      Worktree absent
                    </span>
                  )}
                  {child.managedWorktree && !gitMissingBySessionId[child.id] && gitBranchMismatchBySessionId[child.id] && (
                    <span className="text-[9px] px-1 py-0.2 rounded bg-amber-500/10 text-amber-300 border border-amber-500/30 shrink-0">
                      Branch mismatch ({gitBranchMismatchBySessionId[child.id].currentBranch})
                    </span>
                  )}
                  {child.managedWorktree && !gitMissingBySessionId[child.id] && !gitBranchMismatchBySessionId[child.id] && gitDirtyBySessionId[child.id] && (
                    <span className="text-[9px] px-1 py-0.2 rounded bg-amber-500/10 text-amber-300 border border-amber-500/30 shrink-0">
                      Uncommitted changes
                    </span>
                  )}
                </div>
                {child.status === 'working' || child.status === 'idle' || child.status === 'needs_input' ? (
                  <span className={`text-[10px] ml-2 ${sessionStatusPresentation[child.status].icon}`}>
                    {sessionStatusPresentation[child.status].label}
                  </span>
                ) : (
                  <span className="text-[10px] text-zinc-500 capitalize ml-2">{child.status}</span>
                )}
              </div>
            ))}
          </div>

          {dirtyChildrenCount > 0 && (
            <p className="text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/20 rounded px-2.5 py-1.5">
              {unverifiedChildrenCount > 0
                ? dirtyChildrenCount === 1
                  ? '1 child may have uncommitted changes and will prompt for finalization.'
                  : `${dirtyChildrenCount} children may have uncommitted changes and will prompt for finalization.`
                : dirtyChildrenCount === 1
                  ? '1 child has uncommitted changes and will prompt for finalization.'
                  : `${dirtyChildrenCount} children have uncommitted changes and will prompt for finalization.`}
            </p>
          )}

          {isLoading && (
            <div role="status" className="flex items-center gap-2 p-3 rounded-lg bg-zinc-800/60 border border-[#30363d] text-xs text-zinc-300">
              <span className="w-3.5 h-3.5 border-2 border-zinc-400 border-t-transparent rounded-full animate-spin shrink-0" />
              <span>Closing sessions…</span>
            </div>
          )}

          {error && (
            <div role="alert" className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300 space-y-2">
              <p className="leading-snug">{displayError}</p>
              {lockBlocked && (
                <div className="p-2 rounded bg-amber-500/10 border border-amber-500/30 text-amber-100 space-y-1">
                  <p className="font-semibold text-amber-300">Git lock files are blocking a child worktree close</p>
                  <p>
                    A Git lock usually remains after an interrupted Git command. Removing it while another Git command
                    is still running in that worktree can corrupt that command&apos;s work. Make sure nothing else is using it.
                  </p>
                  <p>
                    Spawnea stops each child. For managed worktrees being closed, it moves the lock files to
                    <code className="mx-1">.git/spawnea-lock-backups/</code>
                    in the repository. Preserved mismatched worktrees are not unlocked. Task branches are kept.
                  </p>
                </div>
              )}
              <div className="flex justify-end gap-2">
                {/checked out on|not recorded branch|mismatch/i.test(error) && (
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => onConfirm('close-all-preserve-mismatched')}
                    data-testid="parent-close-preserve-mismatched-button"
                    className="px-3 py-1 rounded bg-amber-600/30 hover:bg-amber-600/50 border border-amber-500/40 text-xs text-amber-100 font-medium transition-colors cursor-pointer disabled:opacity-50"
                  >
                    Close & Preserve Worktree
                  </button>
                )}
                {lockBlocked && (
                  <button
                    type="button"
                    disabled={isLoading}
                    onClick={() => onConfirm(retryAction, { releaseGitLocks: true })}
                    data-testid="parent-close-release-locks-button"
                    className="px-3 py-1 rounded bg-amber-600/30 hover:bg-amber-600/50 border border-amber-500/40 text-xs text-amber-100 font-medium transition-colors cursor-pointer disabled:opacity-50"
                  >
                    Back Up Locks, Unlock &amp; Retry
                  </button>
                )}
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={() => onConfirm(retryAction)}
                  className="px-3 py-1 rounded bg-rose-600/30 hover:bg-rose-600/50 border border-rose-500/40 text-xs text-rose-100 font-medium transition-colors cursor-pointer disabled:opacity-50"
                >
                  Retry
                </button>
              </div>
            </div>
          )}
          <div className="pt-2 border-t border-[#30363d] flex flex-col gap-2">
            {(Boolean(error && /checked out on|not recorded branch|mismatch/i.test(error)) ||
              childrenSessions.some((c) => gitBranchMismatchBySessionId[c.id])) && (
              <button
                type="button"
                data-testid="parent-close-preserve-mismatched-action"
                onClick={() => onConfirm('close-all-preserve-mismatched')}
                disabled={isLoading}
                className="flex items-center justify-between px-4 py-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 transition-colors cursor-pointer text-left"
              >
                <div>
                  <div className="text-xs font-medium flex items-center gap-1.5">
                    <Trash2 className="w-3.5 h-3.5 text-amber-400" />
                    Close & Preserve Worktrees
                  </div>
                  <div className="text-[11px] text-zinc-400 mt-0.5">
                    Stops sessions while preserving mismatched worktrees, branches, and all files.
                  </div>
                </div>
              </button>
            )}

            <button
              type="button"
              data-testid="parent-close-leave-children-button"
              onClick={() => onConfirm('leave-children')}
              disabled={isLoading}
              className="flex items-center justify-between px-4 py-2.5 rounded-lg border border-purple-500/30 bg-purple-500/10 hover:bg-purple-500/20 text-purple-300 transition-colors cursor-pointer text-left"
            >
              <div>
                <div className="text-xs font-medium flex items-center gap-1.5">
                  <ArrowUpRight className="w-3.5 h-3.5 text-purple-400" />
                  Leave Children
                </div>
                <div className="text-[11px] text-zinc-400 mt-0.5">
                  Promotes child sessions to standalone root sessions.
                </div>
              </div>
            </button>

            <button
              type="button"
              data-testid="parent-close-all-button"
              onClick={() => onConfirm('close-all')}
              disabled={isLoading}
              className="flex items-center justify-between px-4 py-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 transition-colors cursor-pointer text-left"
            >
              <div>
                <div className="text-xs font-medium flex items-center gap-1.5">
                  <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                  Close All
                </div>
                <div className="text-[11px] text-zinc-400 mt-0.5">
                  Closes the parent and all child sessions (worktree changes prompted).
                </div>
              </div>
            </button>

            <button
              type="button"
              data-testid="parent-close-cancel-button"
              disabled={isLoading}
              onClick={onClose}
              className="w-full py-2 text-xs font-medium text-zinc-400 hover:text-white bg-[#21262d] hover:bg-[#30363d] rounded-lg transition-colors cursor-pointer text-center mt-1"
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
