"""
Deleting a project: what this app and the engine made for it, and nothing else.

A project points at a folder the user chose. That folder is theirs: it may
hold other things, it may be a folder they use for other work, and it is
never removed. What goes is what this app and the engine wrote inside it:

    in/      the variables copied into the project (`inputs.py`)
    out/     the engine's results, written as root from its container
    model/   the model file (`model_store.py`)
    config/  the project's transform settings
    MCDA/    the model runs (`outputs.MCDA_RUNS_DIRNAME`)
    mesh/    the copy of an uploaded mesh (`meshes.PROJECT_MESH_DIRNAME`)

and the project's own database in the engine (`pipeline.project_database`).

Two things make a folder unsafe to clear, and both keep it: another project
pointing at the same folder (or inside one of the folders above), whose data
would go with it; and a folder that is no folder at all (`/`, the home
folder), which no project should have but an old one might.
"""

from __future__ import annotations

import os
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path

from . import meshes, model_store, outputs, pipeline, store

#: The folders this app and the engine create inside a project's folder, and
#: the only ones a deletion touches. Top-level names only: `MCDA/runs` goes
#: as `MCDA`, which holds nothing else.
GENERATED_FOLDERS: tuple[str, ...] = tuple(
    dict.fromkeys(
        (
            "in",
            "out",
            model_store.MODEL_DIRNAME.split("/")[0],
            "config",
            outputs.MCDA_RUNS_DIRNAME.split("/")[0],
            meshes.PROJECT_MESH_DIRNAME,
        )
    )
)


@dataclass
class RemovalPlan:
    """What deleting a project would remove, shown before it is confirmed."""

    #: The project's folder, which stays.
    folder: str = ""
    #: The generated folders found in it, which go.
    folders: list[str] = field(default_factory=list)
    #: The project's database in the engine, which goes.
    database: str = ""
    #: Why the folders are kept, when they are (shared with another project).
    keepFoldersReason: str = ""


@dataclass
class RemovalResult:
    removedFolders: list[str] = field(default_factory=list)
    keptFolders: list[str] = field(default_factory=list)
    database: str = ""
    databaseDropped: bool = False
    #: What could not be done, in words. The project is forgotten either way.
    problems: list[str] = field(default_factory=list)


def _resolved(path: Path) -> Path:
    try:
        return path.resolve()
    except OSError:
        return path.absolute()


def _is_inside(path: Path, parent: Path) -> bool:
    return path == parent or parent in path.parents


def _unsafe_folder(folder: Path) -> str:
    """Why a project folder is not one to clear, or ''."""
    resolved = _resolved(folder)
    home = _resolved(Path(os.path.expanduser("~")))
    if resolved == Path(resolved.anchor) or resolved == home or len(resolved.parts) < 3:
        return f"{folder} is not a project's own folder"
    return ""


def _sharing(project: store.ProjectRow, folder: Path) -> list[str]:
    """
    Other projects whose data lives where this deletion would reach.

    The same folder, or a folder inside one of the generated ones (a project
    created in `<this>/out/...` would go with `out/`).
    """
    own = _resolved(folder)
    reach = [own / name for name in GENERATED_FOLDERS]
    names = []
    for other in store.read_projects():
        if other.id == project.id:
            continue
        other_dir = outputs.data_dir(other)
        if other_dir is None:
            continue
        theirs = _resolved(other_dir)
        if theirs == own or any(_is_inside(theirs, path) for path in reach):
            names.append(other.name)
    return names


def plan(project: store.ProjectRow) -> RemovalPlan:
    result = RemovalPlan(database=pipeline.project_database(project.id))
    folder = outputs.data_dir(project)
    if folder is None:
        return result
    result.folder = str(folder)
    unsafe = _unsafe_folder(folder)
    shared = _sharing(project, folder)
    if unsafe:
        result.keepFoldersReason = unsafe
    elif shared:
        result.keepFoldersReason = (
            f"{', '.join(shared)} use{'s' if len(shared) == 1 else ''} the same folder, so "
            "nothing in it is removed."
        )
    else:
        result.folders = [name for name in GENERATED_FOLDERS if (folder / name).exists()]
    return result


def _remove_folders(folder: Path, names: list[str]) -> tuple[list[str], list[str]]:
    """
    Remove the generated folders. Returns (removed, problems).

    `out/` and `MCDA/` belong to root (the engine writes them from its
    container), so the container removes them; whatever it could not reach
    is tried as the user, which is enough for `in/`, `model/` and `config/`.
    """
    problems: list[str] = []
    if not names:
        return [], problems
    for name in names:
        # Fixed names from GENERATED_FOLDERS, never user input; checked anyway.
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", name) or name in (".", ".."):
            return [], [f"refusing to remove {name!r}"]

    if pipeline.can_remove_as_root():
        why = pipeline.remove_many_as_root(folder, names)
        if why:
            problems.append(f"The engine's container could not remove everything: {why}")

    for name in names:
        path = folder / name
        if path.exists():
            shutil.rmtree(path, ignore_errors=True)

    removed = [name for name in names if not (folder / name).exists()]
    left = [name for name in names if (folder / name).exists()]
    if left:
        problems.append(
            "Could not remove " + ", ".join(f"{name}/" for name in left) + f" in {folder}. "
            "They belong to root (the engine's container wrote them); remove them with "
            f"`sudo rm -rf` on each."
        )
    return removed, problems


def _drop_database(database: str) -> str:
    """
    Drop the project's database. Returns '' on success, or why not.

    Through the engine's db container, as its own user, connected to the main
    database (a database cannot drop itself). `WITH (FORCE)` closes whatever
    connections are still open on it (Postgres 13 and later).
    """
    if not re.fullmatch(r"[a-z0-9_]+", database) or database == pipeline.main_database():
        return f"refusing to drop {database!r}"
    env = pipeline.read_env_file()
    user = env.get("POSTGRES_USER") or os.environ.get("POSTGRES_USER") or "postgres"
    result = pipeline._run(  # noqa: SLF001 - the module's own subprocess wrapper
        [
            "docker", "compose", "exec", "-T", "db",
            "psql", "-U", user, "-d", pipeline.main_database(), "-v", "ON_ERROR_STOP=1",
            "-c", f'DROP DATABASE IF EXISTS "{database}" WITH (FORCE)',
        ],
        cwd=pipeline.PIPELINE_DIR,
        timeout=120,
    )
    if result is None:
        return "could not reach Docker"
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()[-300:]
        return detail or "the database container refused"
    return ""


def remove(project: store.ProjectRow) -> RemovalResult:
    """
    Remove what was made for the project: its generated folders and its
    database. Forgetting the project itself is the caller's, done whatever
    this reports, so a folder that could not be cleared never leaves a
    project behind that cannot be deleted.
    """
    prepared = plan(project)
    result = RemovalResult(database=prepared.database)

    folder = outputs.data_dir(project)
    if folder is not None and prepared.folders:
        result.removedFolders, problems = _remove_folders(folder, prepared.folders)
        result.problems.extend(problems)
    if prepared.keepFoldersReason:
        result.keptFolders = [name for name in GENERATED_FOLDERS if folder and (folder / name).exists()]
        result.problems.append(f"Folders kept: {prepared.keepFoldersReason}")

    why = _drop_database(prepared.database)
    if why:
        result.problems.append(f"The database {prepared.database} was not removed: {why}")
    else:
        result.databaseDropped = True
    return result
