/**
 * Which project is open, and the way to another one, from any screen.
 *
 * Lives in the header so it is there on Data, Map and Model alike. The menu
 * lists the other projects to jump straight to, and the full project list
 * for anything more (a new project, settings, removing one). Switching keeps
 * you on the same step: someone comparing two projects' maps wants the
 * other map, not the other project's first screen.
 */

import { useEffect, useRef, useState } from 'react';
import * as api from '../api';
import { useApp, type Screen } from '../state/app-context';
import type { Project } from '../types';
import { Icon } from './ui/Icon';

/** The steps that belong to a project; anything else lands on Data. */
const PROJECT_SCREENS: Screen[] = ['data', 'map', 'tune'];

export function ProjectSwitcher({ project }: { project: Project }) {
  const { screen, goTo, openProject } = useApp();
  const [open, setOpen] = useState(false);
  const [others, setOthers] = useState<Project[] | null>(null);
  const root = useRef<HTMLDivElement>(null);

  // Fetched each time it opens: projects are added and renamed elsewhere.
  useEffect(() => {
    if (!open) return;
    let live = true;
    api
      .listProjects()
      .then((all) => {
        if (live) setOthers(all.filter((item) => item.id !== project.id));
      })
      .catch(() => {
        if (live) setOthers([]);
      });
    return () => {
      live = false;
    };
  }, [open, project.id]);

  // Closed by a click anywhere else, or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const switchTo = (next: Project) => {
    setOpen(false);
    openProject(next, PROJECT_SCREENS.includes(screen) ? screen : 'data');
  };

  return (
    <div className="project-switcher" ref={root}>
      <button
        type="button"
        className="project-switcher-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Change project"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="project-switcher-label">Project</span>
        <strong className="project-switcher-name">{project.name}</strong>
        <Icon name="chevronRight" size={13} className="project-switcher-chevron" />
      </button>

      {open && (
        <div className="project-menu" role="menu">
          <div className="project-menu-current">
            <span className="project-menu-kicker">You are in</span>
            <strong>{project.name}</strong>
            <span className="muted-55">{project.meshLabel}</span>
          </div>

          {others === null ? (
            <div className="project-menu-note muted-55">Loading projects…</div>
          ) : others.length > 0 ? (
            <div className="project-menu-list">
              <span className="project-menu-kicker">Switch to</span>
              {others.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className="project-menu-item"
                  onClick={() => switchTo(item)}
                >
                  <Icon name="hexagon" size={14} color="var(--color-accent-500)" />
                  <span className="project-menu-item-name">{item.name}</span>
                  <span className="project-menu-item-mesh muted-55">{item.meshLabel}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="project-menu-note muted-55">No other projects yet.</div>
          )}

          <button
            type="button"
            role="menuitem"
            className="project-menu-all"
            onClick={() => {
              setOpen(false);
              goTo('projects');
            }}
          >
            <Icon name="folder" size={14} />
            All projects
          </button>
        </div>
      )}
    </div>
  );
}
