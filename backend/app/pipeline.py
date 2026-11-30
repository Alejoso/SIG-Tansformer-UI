"""
Driving the SIG-Transformer pipeline.

The pipeline is not a monolith: `run_full.sh` orchestrates fourteen scripts
that each run on their own inside a long-lived container, which exists only to
be exec'd into (`command: sleep infinity` in its compose file). So this module
calls the stages directly rather than the shell script, and SIG-Transformer
needs no changes to support it.

Two of its directories are bind-mounted to the host, which is what keeps this
simple: `./logs` holds the run manifests, and `${DATA_DIR}` holds the outputs.
Both are ordinary files to us — progress and results need no Docker API, only
the filesystem.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from datetime import datetime
from dataclasses import dataclass, field
from pathlib import Path

#: Where SIG-Transformer is checked out. A sibling of this repo by default.
PIPELINE_DIR = Path(
    os.environ.get("MAPHEX_PIPELINE_DIR", Path(__file__).resolve().parents[3] / "SIG-Transformer")
)

#: The compose service that holds the Python environment.
APP_SERVICE = "app"


@dataclass(frozen=True)
class Stage:
    """One step of the pipeline, as `run_full.sh` invokes it."""

    #: As numbered in run_full.sh and docs/pipeline.md. Some are fractional —
    #: 10.5 and 12.5 were inserted between existing steps.
    number: float
    key: str
    label: str
    #: Path inside the container.
    script: str
    #: Extra arguments `run_full.sh` passes.
    args: tuple[str, ...] = ()
    #: `run_full.sh` skips these when their output already exists, or unless a
    #: flag turns them on. That is why a finished run logs fewer summaries than
    #: there are stages.
    conditional: bool = False
    #: Needs Postgres, not just the app container.
    needs_db: bool = False
    #: Whether the stage writes a `script_summary` line to the run manifest.
    #: `apply_variable_fixes` does not, so its row in the UI is filled in by
    #: the next stage starting rather than by a summary of its own.
    reports: bool = True
    #: Roughly how long this stage takes, in seconds. Measured from one real
    #: run of the Colombia dataset at H3_RES=8, so these are the right order
    #: of magnitude and nothing more. They exist only to weight the progress
    #: bar: the stages differ by two orders of magnitude, so counting them
    #: equally would park the bar for five minutes on `load_h3_values` alone
    #: (324s of a 765s run) and then jump. A stage that has never been
    #: observed carries a guess, which is still better than treating it as
    #: equal to a one-second rename.
    weight: float = 10.0
    #: Other scripts the engine runs as this same step. Step 3 is
    #: `normalize_dane_mgn.py` for the Colombia (DANE) mesh and
    #: `prepare_mesh.py` for any other mesh, and the manifest names whichever ran.
    aliases: tuple[str, ...] = ()


#: Taken from the table in the pipeline's own docs/pipeline.md, which carries a
#: "condición" column saying exactly when each stage runs. Stages 0-2 are
#: validation, `docker compose up` and the SQL schema; this module does the
#: first two itself and the third is handled by Postgres on first start.
STAGES: tuple[Stage, ...] = (
    Stage(3, "normalize_dane", "Prepare the mesh boundaries",
          "/app/app/pipeline/normalize_dane_mgn.py", conditional=True, weight=60,
          aliases=("/app/app/pipeline/prepare_mesh.py",)),
    Stage(4, "fill_h3", "Build the H3 master table",
          "/app/app/pipeline/fill_h3_from_geojson.py", conditional=True, needs_db=True, weight=119),
    Stage(5, "h3_grid", "Export the H3 grid",
          "/app/app/pipeline/generate_h3_grid.py", conditional=True, needs_db=True, weight=72),
    Stage(6, "h3_tiles", "Generate PMTiles",
          "/app/app/pipeline/generate_h3_tiles.py", conditional=True, needs_db=True, weight=133),
    Stage(7, "lint_filenames", "Clean up file names",
          "/app/app/tools/lint_filenames.py", weight=1),
    Stage(8, "ingest", "Ingest vectors to GeoParquet",
          "/app/app/pipeline/ingest_to_geoparquet.py", weight=13),
    Stage(9, "raster_to_h3", "Sample rasters onto H3 cells",
          "/app/app/pipeline/raster_to_h3.py", weight=4),
    Stage(10, "parquet_to_h3", "Convert vectors to H3",
          "/app/app/pipeline/parquet_to_h3.py", weight=61),
    # Runs on every pass but writes no manifest entry, so it is invisible to
    # anything counting summaries.
    Stage(10.5, "variable_fixes", "Apply per-variable corrections",
          "/app/app/pipeline/apply_variable_fixes.py", reports=False, weight=5),
    Stage(10.6, "prune_stale", "Archive superseded outputs",
          "/app/app/pipeline/prune_stale_outputs.py", conditional=True, weight=5),
    Stage(11, "load_values", "Load H3 values into the database",
          "/app/app/pipeline/load_h3_values.py", needs_db=True, weight=324),
    Stage(12, "render_html", "Render the interactive maps",
          "/app/app/tools/render_html.py", weight=8),
    Stage(12.5, "collect_html", "Collect the verification renders",
          "/app/app/tools/collect_verification_html.py", conditional=True, weight=5),
    Stage(13, "export_master", "Export the master table",
          "/app/app/pipeline/export_hexagonos_csv.py", args=("--limit", "0"), needs_db=True, weight=33),
    # Fills the gaps of the exported master, as the engine project's
    # transform.yaml says. A run driven from here has no engine project, so
    # it finds nothing to fill and finishes at once; the leaves' `absent`
    # scores what is still empty when the model runs.
    Stage(13.5, "fill_master", "Fill the gaps of the master table",
          "/app/app/pipeline/fill_master.py", needs_db=True, weight=38),
)

STAGES_BY_KEY = {stage.key: stage for stage in STAGES}

#: The model, which is separate from ingestion and the one re-run most often
#: while tuning weights.
MCDA_SCRIPT = "/app/MCDA/engine/mcda_score.py"


@dataclass
class PipelineStatus:
    """Whether the pipeline can be driven at all, and what is missing."""

    pipelineDir: str
    pipelineFound: bool
    dockerAvailable: bool
    composeAvailable: bool
    appRunning: bool
    dbRunning: bool
    problems: list[str] = field(default_factory=list)

    @property
    def ready(self) -> bool:
        return not self.problems


def _run(command: list[str], cwd: Path | None = None, timeout: int = 30,
         env: dict[str, str] | None = None):
    try:
        return subprocess.run(
            command, cwd=cwd, capture_output=True, text=True, timeout=timeout,
            check=False, env=env,
        )
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return None


def _running_services() -> set[str]:
    """Which compose services are up, by name."""
    result = _run(["docker", "compose", "ps", "--services", "--filter", "status=running"],
                  cwd=PIPELINE_DIR)
    if result is None or result.returncode != 0:
        return set()
    return {line.strip() for line in result.stdout.splitlines() if line.strip()}


def _explain_blocked(blocked: list[Path]) -> str:
    """
    Why the pipeline cannot write to its own folders, and how to fix it.

    Ownership is checked rather than assumed. Docker-made-it-as-root is the
    usual cause and the fix is a `chown`, but a folder that is already ours
    and merely read-only needs `chmod` — and being sent to the wrong one of
    those is an afternoon gone.
    """
    names = ", ".join(str(path) for path in blocked)
    try:
        theirs = [path for path in blocked if path.stat().st_uid != os.getuid()]
    except OSError:
        theirs = blocked

    if not theirs:
        return (
            f"The pipeline cannot write to {names}. They are yours, so it is their "
            f"permissions rather than their owner — `chmod u+w` on them, or check "
            f"whether they are on a read-only mount."
        )

    owners = sorted({path.owner() for path in theirs if path.exists()})
    whose = f" (owned by {', '.join(owners)})" if owners else ""
    return (
        f"The pipeline cannot write to {names}{whose}. `run_full.sh` creates a folder "
        f"there from the host before any container starts, so a run fails on its first "
        f"line. These are not in the engine's repository, so Docker creates them when "
        f"it starts before anything else has — as root, because the daemon runs as "
        f"root. Fix with: sudo chown -R $(id -un):$(id -gn) {PIPELINE_DIR}"
    )


def status() -> PipelineStatus:
    """
    What is in place and what is not.

    Reported as a list of problems rather than a single boolean so the UI can
    say which thing to fix — "Docker is not running" and "the pipeline is not
    where I expected" need different answers from the user.
    """
    problems: list[str] = []

    found = (PIPELINE_DIR / "docker-compose.yml").is_file()
    if not found:
        problems.append(
            f"No pipeline at {PIPELINE_DIR}. Set MAPHEX_PIPELINE_DIR to where "
            f"SIG-Transformer is checked out."
        )

    docker = shutil.which("docker") is not None
    if not docker:
        problems.append("Docker is not on the PATH. On WSL, enable integration for this distro.")

    compose = False
    if docker:
        result = _run(["docker", "compose", "version"])
        compose = result is not None and result.returncode == 0
        if not compose:
            problems.append("`docker compose` is not available.")

    if found:
        blocked = unwritable_host_folders()
        if blocked:
            problems.append(_explain_blocked(blocked))

    services = _running_services() if (found and compose) else set()
    app_up, db_up = APP_SERVICE in services, "db" in services
    if found and compose and not app_up:
        problems.append("The pipeline containers are not up. Start them before running a stage.")

    return PipelineStatus(
        pipelineDir=str(PIPELINE_DIR),
        pipelineFound=found,
        dockerAvailable=docker,
        composeAvailable=compose,
        appRunning=app_up,
        dbRunning=db_up,
        problems=problems,
    )


#: Folders the pipeline needs on the host, and who makes them.
#:
#: None are in the engine's repository — they are all gitignored — so on a
#: fresh checkout they do not exist. Whatever runs first creates them, and if
#: that is `docker compose up`, Docker creates them as **root**, because the
#: daemon runs as root. After that `run_full.sh` fails on its own first line:
#: it does `mkdir -p logs/<execution_id>` from the host, as the user, before
#: any container is involved.
#:
#: `admin` is listed because the script does `mkdir -p admin/in admin/out`
#: the same way.
HOST_FOLDERS = ("logs", "admin", "toytest")

#: The subset whose ownership actually stops a run, which is not the same
#: list. `toytest` is only touched when TOYTEST=1, and `data` is written from
#: inside the container, where the engine runs as root and permissions do not
#: apply — refusing to process over either would be a refusal with nothing
#: behind it. (A root-owned `data` does stop *adding* data, and `inputs.py`
#: says so at the point where it matters.)
RUN_FOLDERS = ("logs", "admin")


def _host_paths(data_dir: Path | None = None) -> list[Path]:
    return [PIPELINE_DIR / name for name in HOST_FOLDERS] + [data_dir or engine_data_dir()]


def prepare_host_folders(data_dir: Path | None = None) -> None:
    """
    Create what the pipeline needs, as us, before Docker can do it as root.

    Best effort and cheap. Called before `docker compose up`, which is the
    step that would otherwise create these — once they exist, Docker mounts
    them rather than making them.
    """
    for path in _host_paths(data_dir):
        try:
            path.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass  # reported properly by `unwritable_host_folders`


def unwritable_host_folders() -> list[Path]:
    """
    Which of them we cannot write to — the ones that will fail a run.

    Checked before starting rather than discovered during: the script's very
    first action is a host-side mkdir, so this is the difference between a
    clear message and `mkdir: Permission denied` with no context.

    Only the folders a run genuinely needs — see `RUN_FOLDERS`.
    """
    blocked = []
    for path in (PIPELINE_DIR / name for name in RUN_FOLDERS):
        target = path if path.is_dir() else path.parent
        if target.is_dir() and not os.access(target, os.W_OK | os.X_OK):
            blocked.append(path)
    return blocked


def _compose_db_name(fallback: str) -> str:
    """
    The `POSTGRES_DB` the engine's db container was created with.

    Then the engine's `.env`, then `fallback`: what compose would have been
    given anyway when there is no container yet.
    """
    found = _run(["docker", "compose", "ps", "-aq", "db"], cwd=PIPELINE_DIR, timeout=30)
    container = (found.stdout.split() or [""])[0] if found and found.returncode == 0 else ""
    if container:
        inspected = _run(
            ["docker", "inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", container],
            cwd=PIPELINE_DIR, timeout=30,
        )
        if inspected and inspected.returncode == 0:
            for line in inspected.stdout.splitlines():
                if line.startswith("POSTGRES_DB=") and line[len("POSTGRES_DB="):]:
                    return line[len("POSTGRES_DB="):]
    return read_env_file().get("POSTGRES_DB") or fallback


def compose_up(
    data_dir: Path | None = None, *, recreate: bool = False, project_id: str = ""
) -> subprocess.CompletedProcess[str] | None:
    """
    Bring up Postgres and the idle app container, mounted on `data_dir`.

    The folders are made first: this is the call that would otherwise have
    Docker create them as root. See `prepare_host_folders`.

    The mount matters for anything using `compose exec` (the model runner
    does), because the container holds whichever project was mounted last.

    `project_id` is the project the containers are brought up for. compose
    interpolates `DATABASE_URL` into the app container's configuration, and
    `run_full.sh` brings the containers up with the URL it was handed, the
    project's own (`project_database_env`). Bringing them up here with any
    other URL is a configuration change to compose, which recreates the
    container: every switch between processing and a model run would do it.
    With the project's URL both agree, and only a change of project (which
    changes the `/data` mount anyway) recreates it.

    `recreate` is for when `.env` has changed. Compose loads it with
    `env_file:` at container-creation time, so a running container keeps the
    environment it was started with however many times `up -d` is run. Rather
    than depend on compose noticing, the caller that changed the file says so.
    """
    prepare_host_folders(data_dir)
    extra = {"DATA_DIR": str(data_dir)} if data_dir else {}
    if project_id:
        extra.update(project_database_env(project_id))
    env = run_full_env(extra=extra or None)
    env.update(machine_fit(env))
    # `POSTGRES_DB` only reaches the db service (its first database and its
    # healthcheck); the app reads `DATABASE_URL`, set above to this project's
    # database. Handing compose the project's name instead would change the
    # db service's configuration and recreate Postgres for nothing, stopping
    # whatever else was using it. The engine's run_full.sh does the same.
    env["POSTGRES_DB"] = _compose_db_name(env.get("POSTGRES_DB", ""))
    command = ["docker", "compose", "up", "-d"]
    if recreate:
        command.append("--force-recreate")
    return _run(command, cwd=PIPELINE_DIR, timeout=600, env=env)


def read_env_file(env_path: Path | None = None) -> dict[str, str]:
    """
    The pipeline's own `.env`, parsed.

    Compose loads this for the container, but values we need to *compute*
    (DATABASE_URL in particular) are not in it. `env_path` reads another file
    of the same shape instead: a run's `effective_config.env`, say.
    """
    values: dict[str, str] = {}
    env_path = env_path or PIPELINE_DIR / ".env"
    if not env_path.exists():
        return values
    for line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, _, value = line.partition("=")
        name = name.strip()
        if name.startswith("export "):  # bash sources `export NAME=value` too
            name = name[len("export "):].strip()
        values[name] = _shell_value(value.strip(), values)
    return values


_REFERENCE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)")


def _shell_value(raw: str, known: dict[str, str]) -> str:
    """
    One value as the engine's scripts see it once bash has sourced the file:
    quotes removed, a trailing comment dropped, and `${NAME}` replaced by what
    the file set before (or the environment). The engine's own `.env` builds
    `DATABASE_URL` out of `${POSTGRES_DB}` and the rest, so the raw text is
    not a URL anything can connect to.
    """
    if raw[:1] in ("'", '"'):
        quote = raw[0]
        end = raw.find(quote, 1)
        body = raw[1:end] if end > 0 else raw[1:]
        if quote == "'":
            return body
        raw = body
    else:
        raw = raw.split(" #", 1)[0].strip()
    return _REFERENCE.sub(
        lambda match: known.get(match.group(1) or match.group(2),
                                os.environ.get(match.group(1) or match.group(2), "")),
        raw,
    )


#: One `NAME=value` line of a `.env`: what comes before the name (indentation,
#: `export `), the name, the value, and a trailing ` # comment` if any. A `#`
#: inside quotes is part of the value, as bash reads it.
_ENV_LINE = re.compile(
    r"^(?P<lead>\s*(?:export\s+)?)(?P<name>[A-Za-z_][A-Za-z0-9_]*)="
    r"(?P<value>'[^']*'|\"[^\"]*\"|[^#]*?)(?P<comment>\s+#.*)?\s*$"
)


def write_env_values(values: dict[str, str],
                     note: str = "Set by Maphex from the project's settings.") -> bool:
    """
    Set these keys in the pipeline's `.env`. Returns whether anything changed.

    Needed because some of the engine's knobs are only readable inside the
    container, and every route into it leads back to this file: compose
    interpolates `${H3_RES}` into the app service's `environment:` from here,
    and `env_file: .env` supplies the rest, `RENDER_H3_RES` among them.

    `H3_RES` is the one that bites on older engines: their `run_full.sh`
    compared the *host* value against what the last master build recorded
    but never forwarded it to the container, so exporting a different value
    without writing it here rebuilt the master on every run. The current
    engine forwards it (and `run_mcda.sh` forwards `H3_RES` and
    `RENDER_H3_RES` too), but the model's preprocesses and any container
    started with `compose run` still read the file, so it stays the one
    mechanism that covers every path.

    Existing lines are edited in place, keeping their position and the
    comments around them: this is a file the engine's own README explains, and
    rewriting it in our own order would make it unrecognisable to whoever
    wrote it.
    """
    env_path = PIPELINE_DIR / ".env"
    if not env_path.exists():
        return False

    lines = env_path.read_text(encoding="utf-8", errors="replace").splitlines()
    remaining = dict(values)
    changed = False

    for index, line in enumerate(lines):
        match = _ENV_LINE.match(line)
        if match is None or match.group("name") not in remaining:
            continue
        wanted = remaining.pop(match.group("name"))
        # Only the value is ours: the indentation, an `export` and a comment
        # after the value are whoever wrote the line, and stay.
        edited = (f"{match.group('lead')}{match.group('name')}={wanted}"
                  f"{match.group('comment') or ''}")
        if edited != line:
            lines[index] = edited
            changed = True

    # A key the file never had goes at the end, said plainly — someone
    # reading this file should be able to tell which lines are not theirs.
    if remaining:
        changed = True
        lines.append("")
        lines.append(f"# {note}")
        lines += [f"{name}={value}" for name, value in remaining.items()]

    if changed:
        # Written beside it and swapped in: the file holds the engine's
        # credentials, and a write cut off halfway would leave it truncated.
        # The permissions it had are kept (the default for a new file would
        # make it readable by everyone).
        temporary = env_path.with_name(f".{env_path.name}.maphex-tmp")
        temporary.write_text("\n".join(lines) + "\n", encoding="utf-8")
        shutil.copymode(env_path, temporary)
        os.replace(temporary, env_path)
    return changed


def remove_env_values(names: list[str]) -> bool:
    """
    Take these keys out of the pipeline's `.env`, so the engine falls back to
    its own default. Returns whether anything changed. Only the lines that set
    them go: comments and every other line stay where they are.
    """
    env_path = PIPELINE_DIR / ".env"
    if not env_path.exists():
        return False
    lines = env_path.read_text(encoding="utf-8", errors="replace").splitlines()
    kept = [line for line in lines
            if (match := _ENV_LINE.match(line)) is None or match.group("name") not in names]
    if len(kept) == len(lines):
        return False
    temporary = env_path.with_name(f".{env_path.name}.maphex-tmp")
    temporary.write_text("\n".join(kept) + "\n", encoding="utf-8")
    shutil.copymode(env_path, temporary)
    os.replace(temporary, env_path)
    return True


def main_database() -> str:
    """The engine's main database: the `POSTGRES_DB` of its `.env` (`sigdb` if unset)."""
    return read_env_file().get("POSTGRES_DB") or "sigdb"


def project_database(project_id: str) -> str:
    """
    The database a project runs on: one of its own, `<main>_maphex_<id>`.

    Every project gets one, so two projects never share a master table: a
    second project can neither merge its variables into the first's, delete
    them, nor rebuild the master for another mesh. The engine creates it on the
    first run and refuses to load a project folder into the main database.
    Postgres folds names to lower case and allows 63 characters, so the id is
    reduced to its letters and digits.
    """
    suffix = re.sub(r"[^a-z0-9]", "", project_id.lower())
    if suffix.startswith("p") and len(suffix) > 1:
        suffix = suffix[1:]
    return f"{main_database()}_maphex_{suffix}"[:63]


def project_database_env(project_id: str) -> dict[str, str]:
    """`POSTGRES_DB` and `DATABASE_URL` for every engine call of a project."""
    database = project_database(project_id)
    return {"POSTGRES_DB": database, "DATABASE_URL": database_url(database)}


def database_url(database: str | None = None) -> str:
    """
    The connection string the DB stages expect, for `database` (a project's,
    see `project_database`) or else the main one.

    `run_full.sh` builds this when it is not already set, and the container
    does not get it from compose, so driving stages directly means building
    it here too, by the same rule, or anything touching Postgres fails with
    "DATABASE_URL no configurada".
    """
    url = _base_database_url()
    if not database:
        return url
    base, sep, query = url.partition("?")
    return base.rsplit("/", 1)[0] + "/" + database + (f"?{query}" if sep else "")


def _base_database_url() -> str:
    """The URL of the database this server is set to (its env, then the engine's `.env`)."""
    env = read_env_file()
    # A POSTGRES_DB set where this server runs wins over the file, as it does
    # for `run_full.sh`: the engine then treats it as a database of its own,
    # next to the main one (and creates it), and the URL has to follow it or
    # the Python stages would write to the main database.
    wanted_db = os.environ.get("POSTGRES_DB", "").strip()
    if os.environ.get("DATABASE_URL"):
        return os.environ["DATABASE_URL"]
    if env.get("DATABASE_URL"):
        url = env["DATABASE_URL"]
        if wanted_db and wanted_db != env.get("POSTGRES_DB"):
            base, _, query = url.partition("?")
            url = base.rsplit("/", 1)[0] + "/" + wanted_db + (f"?{query}" if query else "")
        return url

    env.update({key: os.environ[key] for key in ("POSTGRES_USER", "POSTGRES_PASSWORD",
                                                   "POSTGRES_DB", "DB_HOST", "DB_PORT")
                if os.environ.get(key)})
    user = env.get("POSTGRES_USER", "")
    password = env.get("POSTGRES_PASSWORD", "")
    database = env.get("POSTGRES_DB", "")
    # Inside the compose network the host is the service name, not localhost.
    host = env.get("DB_HOST", "db")
    port = env.get("DB_PORT", "5432")
    return f"postgresql://{user}:{password}@{host}:{port}/{database}"


def stage_command(
    stage: Stage, execution_id: str, project_id: str, settings: dict[str, str] | None = None
) -> list[str]:
    """
    The exact command for one stage of a project's run.

    Built rather than run so it can be shown, logged and tested without
    starting anything — the pipeline takes hours, and a wrong command is
    cheaper to catch here. A stage that touches Postgres is pointed at the
    project's own database (`project_database`), never the main one: the
    engine refuses to load a project folder there.
    """
    command = ["docker", "compose", "exec", "-T", "-e", f"EXECUTION_ID={execution_id}"]
    if stage.needs_db:
        command += ["-e", f"DATABASE_URL={database_url(project_database(project_id))}"]
    for name, value in (settings or {}).items():
        command += ["-e", f"{name}={value}"]
    command += [APP_SERVICE, "python", stage.script, *stage.args]
    return command


def mcda_command(config: str, site: str, master: str, execution_id: str) -> list[str]:
    """
    The model run.

    `--master` is required: when more than one master table exists the engine
    refuses to choose, and lists the options in its error.
    """
    return [
        "docker", "compose", "exec", "-T", "-e", f"EXECUTION_ID={execution_id}",
        APP_SERVICE, "python", MCDA_SCRIPT,
        "--config", config, "--site", site, "--master", master,
    ]


# ── where a run reports from ──────────────────────────────────────────────


def manifest_path(execution_id: str) -> Path:
    """Host-side path to a run's manifest, via the bind-mounted logs folder."""
    log_dir = Path(os.environ.get("MAPHEX_PIPELINE_LOG_DIR", PIPELINE_DIR / "logs"))
    return log_dir / execution_id / "run_manifest.jsonl"


#: The final report both runners write for every run, finished or not:
#: stage times, results, errors, warnings and the parameters it ran with.
REPORT_FILE = "run_report.yaml"
#: How many of its errors to carry into the run's state. The file has them all.
REPORT_ERRORS = 10


def report_path(execution_id: str) -> Path:
    """Host-side path to a run's final report."""
    return manifest_path(execution_id).parent / REPORT_FILE


def read_report(execution_id: str) -> dict | None:
    """
    The engine's own verdict on a run, from its `run_report.yaml`.

    Worth reading even when the script exits 0: the report says `with_errors`
    when the run finished but something in its results is wrong (a leaf with
    no column, hexagons left without a value), which no exit code shows.
    None when there is no report, which is the case for engines older than
    the report itself.
    """
    path = report_path(execution_id) if execution_id else None
    if path is None or not path.is_file():
        return None
    from ruamel.yaml import YAML  # noqa: PLC0415 - only needed once a run ends

    try:
        data = YAML(typ="safe").load(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:  # noqa: BLE001 - a half-written or odd file is just "no report"
        return None
    if not isinstance(data, dict):
        return None
    summary = data.get("summary") or {}
    errors = [
        f"{item.get('script', '?')}: {item.get('message', '')}".strip()
        for item in (data.get("errors") or [])
        if isinstance(item, dict)
    ]
    return {
        "status": str(data.get("status", "")),
        "path": str(path),
        "duration": str(data.get("duration") or ""),
        "errors": errors[:REPORT_ERRORS],
        "errorCount": int(summary.get("errors") or len(errors)),
        "warningCount": int(summary.get("warnings") or 0),
    }


# ── running the whole pipeline ────────────────────────────────────────────
#
# The stage list above exists to *name* the steps and to re-run one on its
# own. A full pass goes through `run_full.sh` instead, and deliberately so:
# the script is not a thin loop over the stages, it is where the decisions
# live. Whether to rebuild the H3 master is a comparison between the H3
# resolution, the bbox flag and the mtime of the normalised boundaries
# against what the `pipeline_state` table recorded last time; when that says
# rebuild, the script truncates seven tables and turns on three force flags
# that the stages then read. Reimplementing it here would mean keeping a copy
# of someone else's rules in step with theirs, and a copy that drifted would
# not fail loudly — it would quietly skip the master rebuild, or truncate
# when it should not have. So the script stays in charge and this module
# watches it work.

#: The model's own stages. `MCDA/run_mcda.sh` is the same shape as
#: `run_full.sh` — a shell script that execs four Python scripts in the
#: container — so it is driven the same way, by watching what it prints.
#:
#: The three preprocesses compute what the exclusions need: distances to the
#: nearest feature, which cells a variable covers at all, and the masks that
#: rule a cell out. Then the model scores. `SKIP_PREP=1` skips the first
#: three when their inputs have not changed.
MODEL_SCRIPT = "MCDA/run_mcda.sh"

MODEL_STAGES: tuple[Stage, ...] = (
    Stage(1, "distances", "Measure distances to the nearest feature",
          "/app/MCDA/engine/distance_to_nearest.py", weight=60),
    Stage(2, "presence", "Work out where each variable has data",
          "/app/MCDA/engine/presence_mask.py", weight=30),
    Stage(3, "exclusions", "Build the exclusion masks",
          "/app/MCDA/engine/generate_exclusion_masks.py", weight=30),
    Stage(4, "score", "Score every hexagon",
          "/app/MCDA/engine/mcda_score.py", weight=120),
)

#: `run_mcda.sh` announces each one as `==> python /app/MCDA/engine/<name>.py`,
#: so unlike the pipeline there is no prose to match — the script path is the
#: marker, and it cannot drift the way a log sentence can.
MODEL_MARKERS: tuple[tuple[str, str, str], ...] = tuple(
    (stage.script, stage.key, "running") for stage in MODEL_STAGES
)


RUN_SCRIPT = "run_full.sh"

#: What the script prints as it reaches each stage, as (substring, stage key,
#: status) — matched case-insensitively against its stdout.
#:
#: This is screen-scraping another team's log lines, so it is written to fail
#: softly. Progress and per-stage results come from the run manifest, which
#: records the canonical script name; these markers only supply the live
#: "what is happening now" label and the skip notices, which the manifest has
#: no entry for. If upstream rewords a line, that label goes quiet and
#: everything else still works.
STAGE_LOG_MARKERS: tuple[tuple[str, str, str], ...] = (
    ("normalizando shapefiles dane", "normalize_dane", "running"),
    ("geojson normalizados ya existen", "normalize_dane", "skipped"),
    ("preparando la malla", "normalize_dane", "running"),
    ("llenando h3", "fill_h3", "running"),
    ("tabla maestro ya tiene", "fill_h3", "skipped"),
    ("generando malla h3", "h3_grid", "running"),
    ("malla h3 ya existe", "h3_grid", "skipped"),
    ("generando pmtiles", "h3_tiles", "running"),
    ("pmtiles ya existe", "h3_tiles", "skipped"),
    ("limpiando nombres de archivos", "lint_filenames", "running"),
    ("ingesta vectorial", "ingest", "running"),
    ("procesando rasters a h3", "raster_to_h3", "running"),
    ("convirtiendo parquets vectoriales", "parquet_to_h3", "running"),
    ("aplicando correcciones de variables", "variable_fixes", "running"),
    ("archivando salidas obsoletas", "prune_stale", "running"),
    ("sincronizando valores h3", "load_values", "running"),
    ("generando renders html", "render_html", "running"),
    ("recopilando renders html", "collect_html", "running"),
    ("exportando tabla maestra", "export_master", "running"),
    ("rellenando huecos de la tabla maestra", "fill_master", "running"),
)


def match_stage_line(line: str) -> tuple[str, str] | None:
    """Which stage a line of the script's output is about, if any."""
    lowered = line.lower()
    for marker, key, status in STAGE_LOG_MARKERS:
        if marker in lowered:
            return key, status
    return None


#: The script announces the id it generated. We cannot choose it: the script
#: sets EXECUTION_ID unconditionally at startup, so we read it back rather
#: than passing one in.
EXECUTION_ID_MARKER = "Execution ID:"


def match_execution_id(line: str) -> str | None:
    if EXECUTION_ID_MARKER not in line:
        return None
    return line.split(EXECUTION_ID_MARKER, 1)[1].strip() or None


def run_full_command() -> list[str]:
    """
    How to invoke a full pass.

    Called through bash explicitly rather than relying on the execute bit,
    which does not survive every way this repo gets onto a machine.
    """
    return ["bash", RUN_SCRIPT]


def honours_data_dir() -> bool:
    """
    Whether the pipeline uses a `DATA_DIR` we hand it, or assigns over it.

    Read from the script rather than assumed, because the two cases need
    opposite behaviour and getting it wrong is silent: passing an override to
    a script that discards it means the run processes one folder while the UI
    reads another, and nothing anywhere says so. Checked by looking for the
    default-assignment form, which is what makes the override real:

        DATA_DIR="${DATA_DIR:-${ROOT_DIR}/data}"

    An older checkout has the bare `DATA_DIR="${ROOT_DIR}/data"` instead, and
    then a project has to point at the engine's own folder.
    """
    try:
        text = (PIPELINE_DIR / RUN_SCRIPT).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    return 'DATA_DIR="${DATA_DIR:-' in text


#: The engine's step that prepares a mesh other than Colombia (DANE). An
#: engine without it ignores `MESH_*` and builds Colombia whatever it is given.
MESH_SCRIPT = Path("app") / "pipeline" / "prepare_mesh.py"


def engine_knows_meshes() -> bool:
    """
    Whether the engine builds the mesh it is given (`MESH_SOURCE`).

    Read from its checkout, as `honours_data_dir` is, because the failure is
    silent: an engine from before meshes builds Colombia (DANE) whatever the
    project says, so a Peru project draws Colombian data in Colombia and
    Greek data reads as outside the mesh.
    """
    return (PIPELINE_DIR / MESH_SCRIPT).is_file()


def engine_knows_sea() -> bool:
    """Whether the engine can add a country's sea (`MESH_SEA=eez`)."""
    try:
        text = (PIPELINE_DIR / MESH_SCRIPT).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    return "EEZ_WFS" in text


def engine_data_dir() -> Path:
    """
    The folder the engine will actually process. Not the project's.

    `run_full.sh` lists `DATA_DIR` among the variables it accepts from the
    environment, and then, twenty lines later, assigns over it:

        if [[ "${TOYTEST}" == "1" ]]; then
          DATA_DIR="${ROOT_DIR}/toytest/data"
        else
          DATA_DIR="${ROOT_DIR}/data"
        fi

    So the override is declared but discarded, and a run always works on the
    folder inside the pipeline's own checkout. That is worth knowing rather
    than working around: passing `DATA_DIR` and believing it took effect is
    how a run silently processes one folder while the UI reads another.

    A one-line change upstream — `DATA_DIR="${DATA_DIR:-${ROOT_DIR}/data}"` —
    would make the declared override real, and is what per-project data
    folders need.
    """
    env = read_env_file()
    if env.get("TOYTEST") == "1":
        return PIPELINE_DIR / "toytest" / "data"
    return PIPELINE_DIR / "data"


def main_data_dir() -> Path:
    """
    The engine's main data folder, which belongs to its main database.

    As the engine works it out for the rule it enforces on every run
    (`project_require_own_folder` in its `app/tools/project_env.sh`): the
    `DATA_DIR` of its `.env`, relative to its checkout unless absolute, or
    `./data` when `.env` sets none. Not `engine_data_dir`, which is what an
    older engine processes whatever it is given.
    """
    raw = read_env_file().get("DATA_DIR", "").strip()
    if not raw:
        return PIPELINE_DIR / "data"
    if raw.startswith("/"):
        return Path(raw)
    return PIPELINE_DIR / (raw[2:] if raw.startswith("./") else raw)


def is_main_data_dir(folder: Path) -> bool:
    """
    Whether `folder` is the engine's main data folder, symlinks followed.

    Every project here runs on a database of its own, and the engine refuses
    a run whose database is not the main one but whose folder is the main
    one (its master and model status would land in the production data). It
    says so in Spanish halfway through the run; this lets the app say it
    first. Compared on real paths, as the engine does with `realpath -m`.
    """
    try:
        return folder.resolve() == main_data_dir().resolve()
    except (OSError, RuntimeError):
        return False


def reload_env(*, reset: bool, rebuild_everything: bool = False) -> dict[str, str]:
    """
    The flags that decide how much of the database a run throws away.

    `.env` here sets `FORCE_MASTER_REBUILD=1`, which is a hammer: it truncates
    seven tables *and* rebuilds the H3 master, the grid and the PMTiles. Those
    three take 288 of a 340-second run and depend on the boundaries in
    `admin/`, not on the project — so they are rebuilt every time for nothing.

    They are separable:

    * `H3_VALUES_FULL_REBUILD=1` empties `variables` and `archivo_valores`
      and loads every result again, and leaves the master and the files on
      disk alone. That is what a project whose database we cannot vouch for
      needs.
    * `RESET_FILES=1` is not that: it also empties `archivos`, the engine's
      record of what each output on disk was made from, and forces every
      file to be ingested, sampled and converted to H3 again. A project whose
      last run died then reprocessed everything on the next run, which made
      that one slower and likelier to die too. It is left to the terminal.
    * `FORCE_MASTER_REBUILD=1` is only for when the master itself is wrong;
      and the script already detects that on its own, comparing H3_RES, the
      bbox flag and the boundaries against `pipeline_state`.

    So the master rebuild is turned off and left to the script's own
    judgement, and the project's tables are reloaded only when
    `engine_state` says they have to be.
    """
    if rebuild_everything:
        return {"FORCE_MASTER_REBUILD": "1"}
    return {
        # Off, not absent: `.env` sets it, and a value here wins.
        "FORCE_MASTER_REBUILD": "0",
        "RESET_FILES": "0",
        "H3_VALUES_FULL_REBUILD": "1" if reset else "0",
    }


#: Set but empty, so neither runner loads a project of the engine's own.
#:
#: The engine keeps its projects in `projects/<name>/` and its `.env` may
#: name a default one (`PROJECT=colombia`). Loaded, that project would bring
#: its own data folder, database, region and fill rules into a run that is
#: about this app's project. Both runners read an empty `PROJECT` as "no
#: project" (`run_mcda.sh` also has `--no-project`), and then everything
#: comes from `.env` and from what is passed here, `DATA_DIR` first.
NO_ENGINE_PROJECT = {"PROJECT": ""}


#: The engine's own fit of the container sizes to this machine. `run_full.sh`
#: and `run_mcda.sh` apply it themselves; `compose_up` is the one place that
#: starts the containers without them, so it asks the same script.
MACHINE_FIT_SCRIPT = Path("app") / "tools" / "machine_resources.py"
#: What it may hand back: the sizes compose reads, and nothing else.
MACHINE_FIT_KEYS = frozenset({
    "APP_CPUS", "APP_MEM_LIMIT", "DB_CPUS", "DB_MEM_LIMIT", "PG_SHARED_BUFFERS",
    "MAX_APP_CPUS", "MAX_APP_MEMORY", "MAX_WORKERS",
})


def machine_fit(env: dict[str, str]) -> dict[str, str]:
    """
    The container sizes the engine lowers to what Docker has here
    (`FIT_TO_MACHINE`, on unless `.env` says 0), as `KEY: value` for the
    environment of `docker compose up`. Empty when nothing needs lowering,
    the engine is older than the script, or it fails: then compose uses
    `.env` as written, which is what it did before.
    """
    script = PIPELINE_DIR / MACHINE_FIT_SCRIPT
    python = shutil.which("python3") or shutil.which("python")
    if not script.is_file() or python is None:
        return {}
    try:
        result = subprocess.run([python, str(script), "--env", "--quiet"], cwd=PIPELINE_DIR,
                                env=env, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return {}
    if result.returncode != 0:
        return {}
    fitted: dict[str, str] = {}
    for line in result.stdout.splitlines():
        key, sep, value = line.partition("=")
        if sep and key.strip() in MACHINE_FIT_KEYS and value.strip():
            fitted[key.strip()] = value.strip()
    return fitted


def run_full_env(*, skip_build: bool = True, extra: dict[str, str] | None = None) -> dict[str, str]:
    """
    The environment for a full pass.

    `SKIP_BUILD=1` by default: left off, the script runs `docker compose up
    --build` on every pass, so clicking Process would rebuild the image. The
    image is ours to manage — `compose_up` and the setup path do that — and a
    rebuild in the middle of what the user thinks is a data run would just
    look like a hang.

    `DATA_DIR` is passed by the caller, but only once `honours_data_dir`
    says the script will use it — see `engine_data_dir`.
    """
    env = dict(os.environ)
    env.update(NO_ENGINE_PROJECT)
    if skip_build:
        env["SKIP_BUILD"] = "1"
    # Unbuffered, or the script's children trickle out in 4 KB blocks and the
    # progress label lags minutes behind the work.
    env["PYTHONUNBUFFERED"] = "1"
    # compose interpolates `DATABASE_URL` into the container at `up` time, and
    # it is not in `.env` — `run_full.sh` builds it from the Postgres settings
    # for itself. Anything that does not, like the model runner, gets a
    # container with an empty one and fails on "Could not parse SQLAlchemy URL
    # from string ''". Set here so every path has it.
    env.setdefault("DATABASE_URL", database_url())
    env.update(extra or {})
    return env


#: Kills whatever the pipeline is running inside the container.
#:
#: `docker compose exec` does not forward signals to the process it started,
#: so stopping the client leaves the Python running — it would keep writing to
#: the database after the UI said the run had stopped. The image has no pkill,
#: so this walks /proc. The pattern is matched against the full command line,
#: which for every stage contains `/app/app/`.
KILL_SNIPPET = r"""
killed=0
for p in /proc/[0-9]*; do
  pid=${p#/proc/}
  [ "$pid" = "$$" ] && continue
  cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null) || continue
  case "$cmd" in
    *"/app/app/"*|*"/app/MCDA/"*)
      kill -TERM "$pid" 2>/dev/null && killed=$((killed+1)) ;;
  esac
done
echo "killed=$killed"
"""


def remove_as_root(data_dir: Path, relative: str) -> str:
    """
    Delete something inside a project's data folder from inside the container.

    Needed because the pipeline runs as root — the daemon does — so
    everything under `out/` belongs to root, and the server, running as the
    user, cannot remove it however much it owns the folder above. Chowning is
    not a fix either: the next run writes root-owned files again.

    `compose run` rather than `exec`, with DATA_DIR set: the long-lived
    container is mounted on whichever project ran last, which is not
    necessarily the one being edited. `--no-deps` keeps it from starting
    Postgres for a `rm`.

    Returns "" on success, or why not. `relative` is built from the validated
    dimension and code, which cannot contain a separator or a quote.
    """
    result = _run(
        [
            "docker", "compose", "run", "--rm", "--no-deps",
            "--entrypoint", "sh", APP_SERVICE,
            "-c", f'rm -rf "/data/{relative}"',
        ],
        cwd=PIPELINE_DIR,
        timeout=120,
        env=run_full_env(extra={"DATA_DIR": str(data_dir)}),
    )
    if result is None:
        return "could not reach Docker"
    if result.returncode != 0:
        return (result.stderr or result.stdout or "").strip()[-200:] or "the container refused"
    return ""


def remove_many_as_root(data_dir: Path, relatives: list[str]) -> str:
    """
    Delete several things in one container, rather than one container each.

    `compose run` takes a few seconds to start, so removing a handful of
    model runs one call at a time would spend most of its time starting
    containers. Returns "" on success, or why not.

    Every path is checked by the caller against what is on disk before it
    gets here — `outputs.model_run_path` only returns folders it just
    listed — which is a stronger guarantee than quoting.
    """
    if not relatives:
        return ""
    for relative in relatives:
        if '"' in relative or "'" in relative or relative.startswith("/") or ".." in relative:
            return f"refusing to remove {relative!r}"
    targets = " ".join(f'"/data/{relative}"' for relative in relatives)
    result = _run(
        [
            "docker", "compose", "run", "--rm", "--no-deps",
            "--entrypoint", "sh", APP_SERVICE,
            "-c", f"rm -rf {targets}",
        ],
        cwd=PIPELINE_DIR,
        timeout=300,
        env=run_full_env(extra={"DATA_DIR": str(data_dir)}),
    )
    if result is None:
        return "could not reach Docker"
    if result.returncode != 0:
        return (result.stderr or result.stdout or "").strip()[-200:] or "the container refused"
    return ""


def can_remove_as_root() -> bool:
    """Whether the container route is available at all."""
    return status().composeAvailable


# ── the two things that can be run ────────────────────────────────────────


@dataclass(frozen=True)
class Job:
    """
    One runnable script and how to follow it.

    The pipeline and the model are the same shape — a shell script that
    execs Python in the container and prints as it goes — so `runs.Run`
    drives either, and this is the difference between them.
    """

    key: str
    #: Shown while it starts, before any stage has reported.
    label: str
    script: str
    stages: tuple[Stage, ...]
    markers: tuple[tuple[str, str, str], ...]

    def command(self) -> list[str]:
        return ["bash", self.script]

    def match(self, line: str) -> tuple[str, str] | None:
        lowered = line.lower()
        for marker, key, status in self.markers:
            if marker.lower() in lowered:
                return key, status
        return None


PIPELINE_JOB = Job(
    key="pipeline",
    label="Starting the pipeline",
    script=RUN_SCRIPT,
    stages=STAGES,
    markers=STAGE_LOG_MARKERS,
)

MODEL_JOB = Job(
    key="model",
    label="Starting the model",
    script=MODEL_SCRIPT,
    stages=MODEL_STAGES,
    markers=MODEL_MARKERS,
)


def new_execution_id(prefix: str = "mcda") -> str:
    """
    An id in the engine's own format: `2026-10-19_21-30_mcda_004`.

    Generated here rather than left to the script because `--out` has to name
    the folder, and the script only announces its id after it has started.
    `run_mcda.sh` takes `EXECUTION_ID` from the environment when it is set,
    so the two agree.
    """
    log_dir = manifest_path("x").parent.parent
    existing = 0
    if log_dir.is_dir():
        existing = sum(1 for f in log_dir.iterdir() if f.is_dir())
    stamp = datetime.now().strftime("%Y-%m-%d_%H-%M")
    return f"{stamp}_{prefix}_{existing + 1:03d}"


def model_env(
    data_dir: Path | None,
    *,
    skip_preprocesses: bool = False,
    extra: dict[str, str] | None = None,
) -> dict[str, str]:
    """
    The environment for a model run.

    No `SKIP_BUILD` here — `run_mcda.sh` does not build anything, it execs
    into the container that is already up. Which means the container has to
    be mounted on this project first: it uses `compose exec`, not `run`, so
    whatever `DATA_DIR` was mounted last is what it would read.
    """
    env = dict(os.environ)
    env.update(NO_ENGINE_PROJECT)
    env["PYTHONUNBUFFERED"] = "1"
    env.setdefault("DATABASE_URL", database_url())
    if data_dir:
        env["DATA_DIR"] = str(data_dir)
    if skip_preprocesses:
        env["SKIP_PREP"] = "1"
    env.update(extra or {})
    return env


def model_arguments(
    *, config: str | None, site: str, out: str, render: bool = True,
    model: str | None = None,
) -> list[str]:
    """
    What to pass the model.

    `--out` matters more than it looks: left off, results go to
    `MCDA/runs/` inside the engine's own checkout, shared by every project —
    the same mistake the database made. Pointed at the project's folder they
    stay with the project, and `outputs.scan_model_runs` already looks there.
    """
    arguments = ["--site", site, "--out", out]
    if config:
        arguments += ["--config", config]
    if model:
        # A file with several models runs one of them; the engine refuses to guess.
        arguments += ["--model", model]
    if not render:
        arguments.append("--no-render")
    return arguments


def kill_in_container() -> str:
    """
    Stop the pipeline inside the container. Returns what happened, for the log.

    Best-effort by nature: if the container is already gone there is nothing
    to kill, which is the same outcome by a different route.
    """
    result = _run(
        ["docker", "compose", "exec", "-T", APP_SERVICE, "sh", "-c", KILL_SNIPPET],
        cwd=PIPELINE_DIR,
        timeout=30,
    )
    if result is None:
        return "could not reach the container to stop the pipeline"
    if result.returncode != 0:
        return (result.stderr or result.stdout or "").strip()[:200]
    return (result.stdout or "").strip()
