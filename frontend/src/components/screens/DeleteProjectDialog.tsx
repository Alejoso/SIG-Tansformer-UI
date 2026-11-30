/**
 * Deleting a project, confirmed by typing its name.
 *
 * The dialog says exactly what goes before anything does: the folders the
 * app and the engine made inside the project's folder, and its database.
 * The folder the project was created on is named too, as the thing that
 * stays. Typing the name, exactly, is the confirmation: a click is too easy
 * to give to the wrong card in a grid of similar ones.
 */

import { useEffect, useState } from 'react';
import * as api from '../../api';
import type { Project, ProjectRemovalPlan, ProjectRemovalResult } from '../../types';
import { Dialog } from '../ui/Dialog';
import { Icon } from '../ui/Icon';

interface DeleteProjectDialogProps {
  project: Project;
  onClose: () => void;
  /** Called once the project is gone, with what the removal reported. */
  onDeleted: (result: ProjectRemovalResult) => void;
}

export function DeleteProjectDialog({ project, onClose, onDeleted }: DeleteProjectDialogProps) {
  const [plan, setPlan] = useState<ProjectRemovalPlan | null>(null);
  const [planError, setPlanError] = useState('');
  const [typed, setTyped] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  /** Kept on screen when the deletion left something behind, to say what. */
  const [leftovers, setLeftovers] = useState<ProjectRemovalResult | null>(null);

  useEffect(() => {
    let live = true;
    api
      .planProjectRemoval(project.id)
      .then((found) => {
        if (live) setPlan(found);
      })
      .catch((reason: unknown) => {
        if (live) setPlanError(reason instanceof Error ? reason.message : 'Could not check the project');
      });
    return () => {
      live = false;
    };
  }, [project.id]);

  // Exactly as written: no trimming, no case folding. The point is to read it.
  const confirmed = typed === project.name;

  const remove = async () => {
    if (!confirmed || deleting) return;
    setDeleting(true);
    setError('');
    try {
      const result = await api.deleteProject(project.id);
      if (result.problems.length) setLeftovers(result);
      else onDeleted(result);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete the project');
      setDeleting(false);
    }
  };

  if (leftovers) {
    return (
      <Dialog onClose={() => onDeleted(leftovers)} width="520px" labelledBy="delete-project-title">
        <div className="dialog-title" id="delete-project-title">
          “{project.name}” was deleted
        </div>
        <p className="dialog-body" style={{ margin: 0 }}>
          The project is gone from the list, but not everything could be removed:
        </p>
        <ul className="delete-project-problems">
          {leftovers.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
        <div className="dialog-actions">
          <button type="button" className="btn btn-primary" onClick={() => onDeleted(leftovers)}>
            Close
          </button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      onClose={deleting ? () => undefined : onClose}
      width="520px"
      labelledBy="delete-project-title"
      className="delete-project"
    >
      <div className="dialog-title" id="delete-project-title">
        Delete “{project.name}”?
      </div>

      <p className="dialog-body" style={{ margin: 0 }}>
        This cannot be undone. The project, its processed data, its model and its results are
        removed for good.
      </p>

      {!plan && !planError && (
        <div className="delete-project-loading muted-55">
          <Icon name="spinner" size={15} className="spin" /> Checking what it has…
        </div>
      )}
      {planError && <p className="settings-note is-error">{planError}</p>}

      {plan && (
        <div className="delete-project-list">
          <div className="delete-project-row">
            <Icon name="trash" size={15} />
            <div>
              <strong>Removed</strong>
              <ul>
                {plan.folders.length > 0 ? (
                  plan.folders.map((name) => (
                    <li key={name}>
                      <span className="mono">{name}/</span>
                    </li>
                  ))
                ) : (
                  <li className="muted-55">No folders to remove.</li>
                )}
                <li>
                  the database <span className="mono">{plan.database}</span>
                </li>
              </ul>
            </div>
          </div>
          {plan.folder && (
            <div className="delete-project-row is-kept">
              <Icon name="folder" size={15} />
              <div>
                <strong>Kept</strong>
                <div>
                  The project’s folder, <span className="mono">{plan.folder}</span>, and anything
                  else in it.
                </div>
                {plan.keepFoldersReason && (
                  <div className="delete-project-reason">{plan.keepFoldersReason}</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <label className="delete-project-confirm" htmlFor="delete-project-name">
        Type <strong className="mono">{project.name}</strong> to confirm
      </label>
      <input
        id="delete-project-name"
        className="input"
        value={typed}
        autoComplete="off"
        spellCheck={false}
        disabled={deleting}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void remove();
        }}
      />

      {error && <p className="settings-note is-error">{error}</p>}

      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={deleting}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-danger"
          onClick={remove}
          disabled={!confirmed || deleting || (!plan && !planError)}
        >
          {deleting ? (
            <>
              <Icon name="spinner" size={15} className="spin" /> Deleting…
            </>
          ) : (
            'Delete project'
          )}
        </button>
      </div>
    </Dialog>
  );
}
