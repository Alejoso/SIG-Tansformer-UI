"""
Maphex backend.

Projects and their data folders live in CSV here; the layer tree and the
model file are read from the project's own folder; and processing drives the
SIG-Transformer pipeline in Docker. What is left in the frontend's mocks is
the model run and the settings screen. Endpoints are added here as they stop
being pretend.
"""

from __future__ import annotations

import os
import re
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import (
    engine_config,
    document,
    engine_state,
    fsutil,
    inputs,
    meshes,
    model_runs as model_run_store,
    model_status,
    model_store,
    outputs,
    pipeline,
    project_removal,
    run_health,
    runs,
    settings as project_settings,
    store,
    value_columns,
    variable_settings,
)
from .models import (
    EngineConfig,
    ProjectRemovalPlan,
    ProjectRemovalResult,
    MemoryCrash,
    SaveEngineConfigPayload,
    AbortResult,
    ImportCandidate,
    ImportManyPayload,
    ImportOutcome,
    ImportPayload,
    ImportPlan,
    InputVariable,
    Mesh,
    LayerNode,
    LayerTree,
    ModelFile,
    ModelRun,
    ModelRunsRemoval,
    ModelIssue,
    ModelChangedColumn,
    ModelStatus,
    ProjectOptions,
    ProjectSettings,
    NewProjectPayload,
    CreateFolderPayload,
    FolderListing,
    PickFolderPayload,
    PickFolderResult,
    ModelRunPayload,
    PruneRunsPayload,
    PlanImportPayload,
    ProcessPayload,
    Removal,
    PipelineReadiness,
    PipelineRun,
    RunReport,
    PipelineStageState,
    Project,
    SaveModelPayload,
    SaveSettingsPayload,
    RunFile,
    ValueColumnChoice,
    ValueColumnPayload,
    ValueColumnsState,
    VariableProblem,
    VariableSettingsPayload,
)

app = FastAPI(title="Maphex", version="0.1.0")

# Vite proxies /api in dev so this is same-origin, but allowing the dev server
# directly means the UI also works if someone points it straight at uvicorn.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)

#: The names this server is reached by: the browser on this machine, straight
#: or through Vite's proxy (which sends 127.0.0.1, `changeOrigin`), and Docker's
#: published port, which docker-compose.yml binds to 127.0.0.1 only. IPv6's
#: loopback arrives bracketed in a Host header, as `[::1]:8765`.
DEFAULT_ALLOWED_HOSTS = ("localhost", "127.0.0.1", "[::1]", "::1")


def allowed_hosts() -> list[str]:
    """
    The Host headers this server answers: the defaults, and any listed in
    MAPHEX_ALLOWED_HOSTS (comma-separated; `*` for any), for a server reached
    by another name.

    Not left open because this API reads and makes folders and starts the
    engine, and CORS alone does not stop a page elsewhere from talking to it:
    a site can point its own name at 127.0.0.1 (DNS rebinding) and its
    requests are then same-origin. They still say that site's name as their
    Host, and that is what this refuses.
    """
    extra = os.environ.get("MAPHEX_ALLOWED_HOSTS", "")
    return [*DEFAULT_ALLOWED_HOSTS, *(host.strip() for host in extra.split(",") if host.strip())]


app.add_middleware(TrustedHostMiddleware, allowed_hosts=allowed_hosts())


def _mesh_label(row: store.ProjectRow) -> str:
    """
    The label stored when the project was made, so it still reads the same if
    the country list is later swapped for another edition. A project made
    before meshes reached the engine is labelled by the mesh it actually runs
    on (`meshes.legacy_id`): its stored "Colombia" now says "Colombia (DANE)".
    """
    if row.mesh_source.strip() and row.mesh_label:
        return row.mesh_label
    try:
        return meshes.label_of(meshes.spec_of(row))
    except Exception:  # noqa: BLE001 (a label is never worth failing a list over)
        return row.mesh_label or row.mesh_id


def _to_project(row: store.ProjectRow) -> Project:
    # Counted from the engine's input tree rather than from our folder rows:
    # the tree is what gets processed, and it holds data put there by hand
    # as well as data this app copied in.
    variables = inputs.scan(row)
    mesh = meshes.spec_of(row)
    return Project(
        id=row.id,
        name=row.name,
        meshId=mesh.id,
        meshLabel=_mesh_label(row),
        meshSource=mesh.source,
        meshHasSea=mesh.has_sea,
        # From what is on disk rather than from what this app remembers doing:
        # a folder processed from a terminal, or before the store was made, is
        # processed too.
        status="processed" if outputs.has_results(row) else "draft",
        description=row.description,
        outFolder=row.out_folder,
        variableCount=len(variables),
        hexagonCount=0,
        updatedAt=row.updated_at or row.created_at,
        unreadableVariables=sum(1 for variable in variables if variable.problem),
    )


def _require_project(project_id: str) -> store.ProjectRow:
    row = store.find_project(project_id)
    if row is None:
        raise HTTPException(status_code=404, detail=f"No project {project_id}")
    return row


def _main_folder_refusal(folder: Path) -> str:
    return (
        f"This project's folder ({folder}) is the engine's own data folder, which belongs "
        "to the engine's main database. Every project here runs on a database of its own, "
        "and the engine refuses to write a project's master and results into its main "
        "folder. Point the project at a folder of its own."
    )


def _refuse_main_folder(folder: Path | None) -> None:
    """
    Refuse a project on the engine's main data folder, before anything runs.

    Only where the engine takes the folder it is given: an older one
    processes its own folder whatever it is handed, and there a project has
    to point at it (see `start_processing`).
    """
    if folder is not None and pipeline.honours_data_dir() and pipeline.is_main_data_dir(folder):
        raise HTTPException(status_code=400, detail=_main_folder_refusal(folder))


@app.get("/api/health")
def health() -> dict[str, object]:
    return {"ok": True, "store": str(store.DATA_DIR)}


@app.get("/api/meshes")
def list_meshes() -> list[Mesh]:
    """
    The study areas a project can be built on: Colombia from DANE first, then
    every country in the engine's Natural Earth 10m set. geoBoundaries detail
    is a choice made on a country (`geoboundaries` says where it can be), and
    an upload is added with `POST /api/meshes`.
    """
    return [Mesh(**entry) for entry in meshes.catalog()]


@app.post("/api/meshes", status_code=201)
def upload_mesh(file: UploadFile = File(...)) -> Mesh:
    """
    Keep an uploaded outline as a mesh a project can be created on.

    Checked here, before anything is created on it: readable, with polygons
    and a coordinate system. A GeoJSON, a GeoPackage, a GeoParquet, or a
    shapefile zipped with its parts. Nothing about where it is written comes
    from the upload's own names; see `meshes.save_upload`.
    """
    try:
        record = meshes.save_upload(file.filename or "", file.file)
    except meshes.MeshError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    finally:
        file.file.close()
    return Mesh(**meshes.as_mesh(record))


# ── projects ──────────────────────────────────────────────────────────────


@app.get("/api/projects")
def list_projects() -> list[Project]:
    # Newest first; a blank timestamp sorts last rather than crashing.
    rows = sorted(store.read_projects(), key=lambda r: r.created_at or "", reverse=True)
    return [_to_project(row) for row in rows]


@app.post("/api/projects", status_code=201)
def create_project(payload: NewProjectPayload) -> Project:
    try:
        mesh = meshes.resolve(payload.meshId, payload.meshNameField, payload.meshCodeField)
    except meshes.MeshError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    # Read the way a run will read it (`outputs.data_dir`).
    if payload.outFolder.strip():
        _refuse_main_folder(
            Path(os.path.expandvars(os.path.expanduser(payload.outFolder.strip())))
        )
    row = store.ProjectRow(
        id=store.new_id("p"),
        name=payload.name,
        mesh_label=meshes.label_of(mesh),
        description=payload.description,
        out_folder=payload.outFolder,
        created_at=store.now(),
        updated_at=store.now(),
        **meshes.store_fields(mesh),
    )
    store.add_project(row)
    # Create the input folder now, while we still can — see `inputs.prepare`.
    inputs.prepare(row)
    # An uploaded mesh goes into the project's folder now, where the engine
    # reads it. Not fatal if it cannot yet (no folder chosen): every run
    # tries again first, and says why it cannot when it still cannot.
    meshes.materialise(row)
    return _to_project(row)


@app.get("/api/projects/{project_id}")
def get_project(project_id: str) -> Project:
    return _to_project(_require_project(project_id))


@app.get("/api/projects/{project_id}/removal")
def plan_project_removal(project_id: str) -> ProjectRemovalPlan:
    """What deleting the project would remove, for the confirmation to name."""
    project = _require_project(project_id)
    return ProjectRemovalPlan(**vars(project_removal.plan(project)))


@app.delete("/api/projects/{project_id}")
def delete_project(project_id: str) -> ProjectRemovalResult:
    """
    Delete a project: what was made for it, then the project itself.

    Inside the folder the project was created on, only the folders this app
    and the engine create go (`project_removal.GENERATED_FOLDERS`: in, out,
    model, config, MCDA, mesh); the folder itself, and anything else in it,
    stays. Its database in the engine is dropped. Then it is forgotten: its
    rows in the CSVs, its settings, and the uploaded mesh it was created on
    once no other project uses it.

    A run still going is refused rather than pulled out from under: it writes
    into those folders and that database.
    """
    row = _require_project(project_id)
    for job in ("pipeline", "model"):
        run = runs.current(project_id, job)
        if run is not None and run.active:
            raise HTTPException(
                status_code=409,
                detail="This project has a run going. Stop it or let it finish, then delete it.",
            )
    removal = project_removal.remove(row)
    if not store.delete_project(project_id):
        raise HTTPException(status_code=404, detail=f"No project {project_id}")
    variable_settings.forget_project(project_id)
    value_columns.forget_project(project_id)
    engine_state.forget(project_id)
    meshes.forget_upload(row)
    return ProjectRemovalResult(**vars(removal))


# ── the rendered layers ───────────────────────────────────────────────────


@app.get("/api/projects/{project_id}/layers")
def list_layers(project_id: str) -> LayerTree:
    """
    What the pipeline has actually rendered for this project.

    Read off disk, not from a database — the pipeline writes its results as
    files and this is the same view a person would get listing the folder.

    Variables come back grouped by dimension, each named by its code: the
    pipeline writes them as a mirror of the input tree, one folder per code,
    a nested one inside its group (`tec/TEC_001_t/TEC_001_sv003`). The model side is a tree
    because its output nests by criterion, and it is empty until a model run
    exists.
    """
    project = _require_project(project_id)

    # Grouped by dimension — the folder the engine reads a variable's
    # dimension out of. A real project has sixty of these across three
    # dimensions, and sixty rows in one list is a list nobody reads.
    by_dimension: dict[str, list[LayerNode]] = {}
    for variable in outputs.scan_variables(project):
        by_dimension.setdefault(variable.dimension, []).append(
            LayerNode(
                id=variable.id,
                label=variable.label,
                code=variable.code,
                # Just the dimension. The heading above it is the code, and
                # the name built from the processed file's own name is not
                # one anybody chose — see the note in `LayerTree`.
                description=variable.dimension,
                filename=variable.filename,
                hasDocument=True,
                ok=variable.ok,
            )
        )

    variables = [
        LayerNode(
            # Prefixed, because a folder and a variable share a namespace
            # here and `social` is both a dimension and the start of every
            # id under it.
            id=f"dim:{dimension}",
            label=dimension,
            description=(
                "1 variable" if len(children) == 1 else f"{len(children)} variables"
            ),
            children=children,
            # A folder is not a layer: selecting it shows nothing, it opens.
            hasDocument=False,
            ok=all(child.ok for child in children),
        )
        for dimension, children in sorted(by_dimension.items())
    ]

    model = outputs.scan_model(project)
    if model is None:
        combined = LayerNode(
            id="model",
            label="Complete model",
            description="No model run yet — apply the model to make one",
            hasDocument=False,
        )
        children: list[LayerNode] = []
    else:
        combined = _to_layer_node(model)
        children = [_to_layer_node(child) for child in model.children]

    return LayerTree(
        model={"combined": combined, "variables": children},
        inputs=variables,
    )


def _to_layer_node(layer: outputs.ModelLayer) -> LayerNode:
    """One of the model's own documents, as the sidebar draws it."""
    return LayerNode(
        id=layer.id,
        label=layer.label,
        description=layer.description,
        filename=layer.filename,
        hasDocument=bool(layer.relpath),
    )


@app.api_route("/api/projects/{project_id}/layers/{node_id}/document", methods=["GET", "HEAD"])
def get_layer_document(project_id: str, node_id: str, request: Request) -> Response:
    """
    The rendered HTML for one layer, with the opacity control and legend added.

    Streamed from disk: these are megabytes of pydeck document and the
    browser displays them in an iframe, so there is nothing to be gained by
    reading one into memory first. `document` holds back only the last few
    kilobytes, which is where that chrome goes.

    HEAD is declared alongside GET because the UI asks that way before
    pointing an iframe at it — an iframe loads an error page as readily as a
    document, so existence has to be checked separately. FastAPI does not add
    HEAD to a GET route on its own, and without it the check 405s and every
    layer looks missing. It is answered with headers alone: Starlette would
    otherwise send the whole body for it, so every layer opened would cost
    its megabytes twice.
    """
    project = _require_project(project_id)
    path = outputs.document_path(project, node_id) or outputs.model_document_path(
        project, node_id
    )
    if path is None:
        raise HTTPException(status_code=404, detail=f"No rendered layer {node_id}")
    if request.method == "HEAD":
        return Response(media_type="text/html")
    return StreamingResponse(
        document.with_controls(path),
        media_type="text/html",
        # No content-length: the body is longer than the file by the control
        # added to it, and announcing the file's size would truncate it.
        headers={"cache-control": "no-cache"},
    )


# ── processing ────────────────────────────────────────────────────────────


def _to_run(state: runs.RunState) -> PipelineRun:
    return PipelineRun(
        projectId=state.projectId,
        status=state.status,
        executionId=state.executionId,
        percent=state.percent,
        statusText=state.statusText,
        stages=[PipelineStageState(**vars(stage)) for stage in state.stages],
        startedAt=state.startedAt,
        finishedAt=state.finishedAt,
        error=state.error,
        hexagonCount=state.hexagonCount,
        skippedFiles=state.skippedFiles,
        erroredFiles=state.erroredFiles,
        reset=state.reset,
        resetReason=state.resetReason,
        rebuildEverything=state.rebuildEverything,
        logTail=state.logTail,
        report=RunReport(**state.report) if state.report else None,
    )


@app.get("/api/pipeline")
def pipeline_readiness() -> PipelineReadiness:
    """
    Whether the engine could be driven right now.

    Asked before offering to process, because every reason it cannot be is
    something only the user can fix — Docker not running, WSL integration
    off, the pipeline checked out somewhere else. A generic failure once the
    run has started would be far harder to act on.
    """
    status = pipeline.status()
    return PipelineReadiness(
        ready=status.ready,
        pipelineDir=status.pipelineDir,
        dataDir=str(pipeline.engine_data_dir()),
        perProjectData=pipeline.honours_data_dir(),
        pipelineFound=status.pipelineFound,
        dockerAvailable=status.dockerAvailable,
        composeAvailable=status.composeAvailable,
        appRunning=status.appRunning,
        dbRunning=status.dbRunning,
        problems=status.problems,
    )


@app.post("/api/pipeline/up")
def pipeline_up() -> PipelineReadiness:
    """
    Start Postgres and the engine container.

    Separate from processing so the wait happens once, visibly, rather than
    inside the first run — the containers take a few seconds the first time
    and `run_full.sh` would do it silently.
    """
    result = pipeline.compose_up()
    if result is None:
        raise HTTPException(status_code=503, detail="Could not run `docker compose up`.")
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()[-600:]
        raise HTTPException(status_code=503, detail=detail or "`docker compose up` failed.")
    return pipeline_readiness()


@app.post("/api/projects/{project_id}/process", status_code=202)
def start_processing(project_id: str, payload: ProcessPayload | None = None) -> PipelineRun:
    """
    Start a full pipeline pass over the project's folder.

    Returns immediately with the run's starting state: the pass takes minutes,
    so the UI polls rather than waits. 202 rather than 201 because what comes
    back describes work that has been accepted, not a finished thing.

    `rebuildEverything` forces the H3 master, grid and tiles to be rebuilt
    too — minutes of work the script otherwise decides on for itself, and an
    escape hatch rather than the normal path.
    """
    project = _require_project(project_id)

    status = pipeline.status()
    if not status.ready:
        raise HTTPException(status_code=503, detail=" ".join(status.problems))

    folder = outputs.data_dir(project)
    if folder is None or not folder.is_dir():
        raise HTTPException(
            status_code=400,
            detail="This project's folder is missing. Point it somewhere that exists first.",
        )

    # Older checkouts of the pipeline assign over the DATA_DIR they are
    # given, so a project pointed anywhere else would have its run read and
    # write one folder while the map and the model file read another — and
    # nothing would say so, because the run would succeed and the layers
    # simply would not change. Refuse that, naming both paths. Where the
    # script does honour it, any folder works and this does not apply.
    if not pipeline.honours_data_dir():
        engine_folder = pipeline.engine_data_dir()
        if folder.resolve() != engine_folder.resolve():
            raise HTTPException(
                status_code=400,
                detail=(
                    f"This copy of the pipeline only processes {engine_folder}, so this "
                    f"project's folder ({folder}) would be ignored — the run would write "
                    "somewhere the map never reads. Point the project there, or update "
                    "the pipeline: run_full.sh needs DATA_DIR=\"${DATA_DIR:-${ROOT_DIR}/data}\" "
                    "so the override it already advertises takes effect."
                ),
            )

    _refuse_main_folder(folder)
    _refuse_engine_without_mesh(project)

    # An uploaded mesh has to be in the project's folder before the engine
    # looks for it there.
    _require_mesh(project)

    # Create what the run needs as us, in case nothing has yet — otherwise
    # `run_full.sh`'s own `docker compose up` makes them as root and its very
    # next line, a host-side mkdir, fails.
    pipeline.prepare_host_folders(folder)

    # Set the engine to this project's resolutions. They live in its `.env`
    # because that is the only place the container reads them from, and a
    # container already running keeps the environment it started with — so a
    # change means recreating it before the run can see it.
    if project_settings.apply_to_engine(project):
        up = pipeline.compose_up(folder if pipeline.honours_data_dir() else None, recreate=True,
                                 project_id=project.id)
        if up is not None and up.returncode != 0:
            detail = (up.stderr or up.stdout or "").strip()[-400:]
            raise HTTPException(
                status_code=503,
                detail=(
                    detail
                    or "The resolution changed, but the engine's container could not be restarted."
                ),
            )

    # How each variable's gaps are filled is set per variable on the Data
    # screen; the engine reads it from a transform.yaml in the project folder
    # (step 13.5), which is rewritten here so it always matches the screen.
    try:
        variable_settings.write_transform(project, inputs.scan(project))
    except variable_settings.SettingsError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error

    # Each project has a database of its own (`pipeline.project_database`), so
    # a run clears its tables only when this project's own record says it must.
    reset, reason = engine_state.plan_reload(project)

    try:
        run = runs.start(
            project,
            folder if pipeline.honours_data_dir() else None,
            reset=reset,
            reset_reason=reason,
            rebuild_everything=payload.rebuildEverything if payload else False,
            extra_env=_engine_env(project),
        )
    except RuntimeError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _to_run(run.snapshot())


def _engine_env(project: store.ProjectRow) -> dict[str, str]:
    """
    What every run of this project passes to the engine besides its data
    folder: the project's switches (CSVs, keeping the machine awake), where
    its model and model runs are, so the engine's model status at the end of
    a run checks this project's model, its mesh (`MESH_*`) and its own
    database (`POSTGRES_DB`, `DATABASE_URL`). Both runners get the same, so
    processing and the model agree on the area and read the same master.
    """
    return {
        **project_settings.option_env(project),
        **model_status.env(project),
        **meshes.env_for(project),
        # Its own database: see `pipeline.project_database`.
        **pipeline.project_database_env(project.id),
    }


def _refuse_engine_without_mesh(project: store.ProjectRow) -> None:
    """
    Refuse a run the engine would quietly do on Colombia (DANE): a project on
    another mesh, on an engine from before meshes; or one that takes its sea,
    on an engine that cannot add it.
    """
    spec = meshes.spec_of(project)
    if spec.source != meshes.DANE and not pipeline.engine_knows_meshes():
        raise HTTPException(
            status_code=400,
            detail=(
                f"The engine at {pipeline.PIPELINE_DIR} does not know meshes yet: it is an "
                "older version, and it would build Colombia (DANE) whatever this project's "
                f"mesh is ({project.mesh_label or spec.id}). Update the engine to its latest "
                "main branch, then run again."
            ),
        )
    if spec.sea and not pipeline.engine_knows_sea():
        raise HTTPException(
            status_code=400,
            detail=(
                f"The engine at {pipeline.PIPELINE_DIR} cannot add a country's sea yet: it "
                "is an older version. Update the engine to its latest main branch, or "
                "create the project without its sea."
            ),
        )


def _require_mesh(project: store.ProjectRow) -> None:
    """Refuse a run whose uploaded mesh cannot be put where the engine reads it."""
    problem = meshes.materialise(project)
    if problem:
        raise HTTPException(status_code=400, detail=problem)


@app.get("/api/projects/{project_id}/process")
def get_processing(project_id: str) -> PipelineRun | None:
    """
    How far the run has got.

    Polled rather than pushed. An SSE stream would be a better fit for a
    thirteen-minute job, but this is a local server on a loopback connection
    and a poll every second costs nothing, while reconnecting a dropped
    stream is real work. The shape here is already the shape a stream would
    send, so swapping the transport later touches neither side's logic.

    Answers for a run this server never started, too: the pipeline runs in
    its own process group and outlives a backend restart, so when nothing is
    held in memory the engine's logs are read instead.
    """
    project = _require_project(project_id)
    run = runs.current_or_adopted(project)
    # `null`, not 404: a project that has never been processed is the normal
    # state, not an error. A 404 here would be handled fine in code and still
    # logged as a failed request by the browser, so every fresh project would
    # open with errors in the console for people to wonder about.
    return None if run is None else _to_run(run.snapshot())


@app.post("/api/projects/{project_id}/process/abort")
def abort_processing(project_id: str) -> AbortResult:
    """
    Stop a run that is going.

    The engine keeps whatever it had already written: it loads variable by
    variable and commits as it goes, so a stopped run leaves partial output
    rather than rolling back. Processing again picks up from there.
    """
    _require_project(project_id)
    run = runs.current(project_id)
    if run is None:
        raise HTTPException(status_code=404, detail="No run for this project.")
    return AbortResult(detail=run.abort())


# ── the data the engine will read ─────────────────────────────────────────


@app.get("/api/projects/{project_id}/inputs")
def list_inputs(project_id: str) -> list[InputVariable]:
    """
    The variables in the project's input tree.

    Read from disk, not from our own records: the pipeline walks that tree,
    so it is the only thing that decides what gets processed. Data someone
    dropped in by hand appears here too, which is the point — the screen
    should show what will actually run, not what we remember adding.
    """
    project = _require_project(project_id)
    rows = variable_settings.stored(project.id)
    return [_input(project, variable, rows) for variable in inputs.scan(project)]


def _input(project, variable, rows=None) -> InputVariable:
    """A variable from the input tree, with its fill attached."""
    settings = variable_settings.settings_for(project.id, variable.id, variable.format, rows)
    return InputVariable(
        **vars(variable),
        fill=settings.fill,
        fillDomain=settings.fillDomain,
        settingsDefault=settings.isDefault,
    )


def _defaults(file_format: str) -> dict[str, object]:
    """The suggested fill for a file that is about to be added."""
    suggested = variable_settings.defaults_for(file_format)
    return {"fill": suggested.fill, "fillDomain": suggested.fillDomain}


def _wanted_settings(item, project: store.ProjectRow) -> tuple[str, str] | None:
    """
    The fill a request row asked for, checked, or None for the default.

    Raises `variable_settings.SettingsError` when it would not be accepted,
    so the row is refused before anything is copied. That includes the sea
    on a mesh that has none.
    """
    if item.fill is None and item.fillDomain is None:
        return None
    return variable_settings.check(
        item.fill if item.fill is not None else variable_settings.NO_FILL,
        item.fillDomain or variable_settings.DEFAULT_FILL_DOMAIN,
        has_sea=meshes.has_sea(project),
    )


@app.get("/api/projects/{project_id}/inputs/dimensions")
def list_dimensions(project_id: str) -> list[str]:
    """The dimension folders that already exist, to offer rather than make people type."""
    project = _require_project(project_id)
    return inputs.dimensions(project)


@app.get("/api/projects/{project_id}/problems")
def list_problems(project_id: str) -> list[VariableProblem]:
    """
    Variables the engine could not finish, with the reason it gave.

    Read off disk rather than out of the run that produced them. The run
    reports a count — "4 files could not be processed" — and that number is
    gone as soon as the next one starts, while the reason is still in the
    folder where the output should have been. It also means this survives a
    reload, and a project opened a week later still says what is wrong with
    it.
    """
    project = _require_project(project_id)
    # Read once: it walks every log of the last run.
    crash = run_health.memory_crash(project)
    found = outputs.scan_problems(project) + run_health.missing_problems(project, crash)
    for problem in found:
        # The current engine says so in the variable's own log, whichever run
        # it was: the file's worker died even when it ran alone.
        if problem.status == "error" and run_health.KILLED_ALONE in problem.reason:
            problem.cause = "memory"
        # A variable that stopped partway in the very run that lost workers to
        # the system most likely stopped for that. One whose log is from an
        # earlier run stopped for some other reason, and is not blamed on it.
        elif (crash and problem.status == "unfinished"
              and problem.executionId == crash.executionId):
            problem.cause = "memory"
    found.sort(key=lambda problem: problem.id)
    return [VariableProblem(**vars(problem)) for problem in found]


@app.get("/api/projects/{project_id}/memory-crash")
def memory_crash(project_id: str) -> MemoryCrash | None:
    """
    Whether the last run lost files to the system killing the engine's
    processes (for memory, nearly always), and what to change about it.

    The current engine names each file whose worker died even when it ran
    alone; an older one wrote "A process in the process pool was terminated
    abruptly" once per file it gave up on, naming none of them, and reported
    the stage as a success. Null when the last run had none of it.
    """
    crash = run_health.memory_crash(_require_project(project_id))
    if crash is None:
        return None
    return MemoryCrash(**{**vars(crash), "stages": [vars(stage) for stage in crash.stages]})


@app.post("/api/projects/{project_id}/inputs/plan")
def plan_import(project_id: str, payload: PlanImportPayload) -> ImportPlan:
    """
    What adding this folder would do.

    A dry run, so the copy is never a surprise: it names the dataset it
    found, the companion files that have to travel with it, and where it
    would land. Problems come back here rather than as a failed import.
    """
    project = _require_project(project_id)
    found = inputs.plan(project, payload.path, payload.dimension)
    # `vars` is shallow, so the nested candidates would arrive as dataclasses
    # and Pydantic would refuse them.
    return ImportPlan(
        **{key: value for key, value in vars(found).items() if key != "variables"},
        **(_defaults(found.format) if found.format else {}),
        variables=[
            ImportCandidate(**vars(item), **_defaults(item.format)) for item in found.variables
        ],
    )


@app.post("/api/projects/{project_id}/inputs", status_code=201)
def add_input(project_id: str, payload: ImportPayload) -> InputVariable:
    """
    Copy a folder's dataset into the project as one variable.

    Copied, not moved or referenced. The pipeline reads its own tree and
    nothing else, so a path recorded elsewhere is not input to anything —
    and the copy means the project survives the source being unplugged.
    """
    project = _require_project(project_id)
    try:
        wanted = _wanted_settings(payload, project)
    except variable_settings.SettingsError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    try:
        variable = inputs.import_folder(project, payload.path, payload.dimension, payload.code)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    if wanted is not None:
        variable_settings.save(project.id, variable.id, *wanted, file_format=variable.format)
    return _input(project, variable)


@app.post("/api/projects/{project_id}/inputs/batch", status_code=201)
def add_inputs(project_id: str, payload: ImportManyPayload) -> ImportOutcome:
    """
    Copy several variables out of one folder, in the order they were listed.

    A folder of variables rather than a folder that is one: subfolders with
    a dataset each, or several datasets side by side. `plan` works out which
    of those it is and what to call each one; this does the copying.

    Always 201, even when some failed. The request was carried out — what it
    did is in the body — and the alternative, a status that says the whole
    thing failed because one of eleven folders had two shapefiles in it,
    would be worse than useless.
    """
    project = _require_project(project_id)
    # A row whose fill or absent would not be accepted is refused before its
    # copy, like any other row that cannot be added; the rest go ahead.
    refused, accepted, wanted = [], [], []
    for item in payload.variables:
        try:
            settings = _wanted_settings(item, project)
        except variable_settings.SettingsError as error:
            refused.append({"source": item.source, "code": item.code, "problem": str(error)})
            continue
        accepted.append(vars(item))
        wanted.append(settings)
    outcome = inputs.import_many(project, payload.dimension, accepted)
    by_row = {id(row): settings for row, settings in zip(accepted, wanted)}
    for variable, row in zip(outcome.added, outcome.added_items):
        settings = by_row.get(id(row))
        if settings is not None:
            variable_settings.save(project.id, variable.id, *settings, file_format=variable.format)
    rows = variable_settings.stored(project.id)
    return ImportOutcome(
        added=[_input(project, variable, rows) for variable in outcome.added],
        failed=refused + outcome.failed,
    )


# `{code:path}`: a nested variable's code is the rest of its path under the
# dimension (`TEC_001_t/TEC_001_sv003`), separators and all.


@app.put("/api/projects/{project_id}/inputs/{dimension}/{code:path}/settings")
def save_input_settings(
    project_id: str, dimension: str, code: str, payload: VariableSettingsPayload
) -> InputVariable:
    """
    Set how a variable's gaps are filled while processing. Takes effect on the
    next run; already processed results keep the fill they were made with.
    What is still empty after it is scored by the model's `absent`, which is
    set in the model file.
    """
    project = _require_project(project_id)
    variable = _find_input(project, dimension, code)
    try:
        variable_settings.save(project.id, variable.id, payload.fill, payload.fillDomain,
                               file_format=variable.format, has_sea=meshes.has_sea(project))
    except variable_settings.SettingsError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    return _input(project, variable)


@app.delete("/api/projects/{project_id}/inputs/{dimension}/{code:path}/settings")
def reset_input_settings(project_id: str, dimension: str, code: str) -> InputVariable:
    """Back to the default fill for the variable's kind of file."""
    project = _require_project(project_id)
    variable = _find_input(project, dimension, code)
    variable_settings.reset(project.id, variable.id)
    return _input(project, variable)


@app.get("/api/projects/{project_id}/inputs/value-columns")
def get_value_columns(project_id: str) -> ValueColumnsState:
    """
    Files the engine will not transform until someone says which of their
    columns is the value, and the ones that already have a column chosen.

    Asked of the engine itself (its read-only `value_columns.py`, run in its
    image), so the candidates and the first value of each are what the
    ingest sees. Takes a second or a few, and is cached until the input tree
    or a choice changes. When the engine cannot be asked, `available` is
    false and `error` says why, rather than failing the screen.
    """
    project = _require_project(project_id)
    return ValueColumnsState(**value_columns.state(project).as_dict())


@app.put("/api/projects/{project_id}/inputs/{dimension}/{code:path}/value-column")
def choose_value_column(
    project_id: str, dimension: str, code: str, payload: ValueColumnPayload
) -> ValueColumnChoice:
    """
    Say which column is a variable's value (or one file's, for a folder of
    several). Checked against the engine's candidates; written into the
    project's `transform.yaml` as `value_columns`, and the engine reprocesses
    that file on the next run.
    """
    project = _require_project(project_id)
    variable = _find_input(project, dimension, code)
    try:
        value_columns.choose(project, variable.id, payload.column, payload.file)
    except value_columns.ChoiceError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except value_columns.Unavailable as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    return ValueColumnChoice(variableId=variable.id, file=payload.file, column=payload.column.strip())


@app.delete("/api/projects/{project_id}/inputs/{dimension}/{code:path}/value-column")
def clear_value_column(
    project_id: str, dimension: str, code: str, file: str | None = None
) -> ValueColumnChoice:
    """Forget a variable's value column (one file's with `?file=`). It is left out again."""
    project = _require_project(project_id)
    variable = _find_input(project, dimension, code)
    value_columns.clear(project.id, variable.id, file or None)
    return ValueColumnChoice(variableId=variable.id, file=file or "", column=None)


def _find_input(project, dimension: str, code: str):
    identifier = f"{dimension}/{code}"
    for variable in inputs.scan(project):
        if variable.id == identifier:
            return variable
    raise HTTPException(status_code=404, detail=f"No variable {identifier} in this project.")


@app.delete("/api/projects/{project_id}/inputs/{dimension}/{code:path}")
def remove_input(project_id: str, dimension: str, code: str) -> Removal:
    """
    Take a variable out of the project, input and results together.

    Both: the engine rebuilds its database from `out/`, so a variable whose
    output survives is loaded straight back on the next run — see
    `inputs.remove`. The folder it was copied from is untouched.

    Returns what went, so the UI can say how much rather than guess.
    """
    project = _require_project(project_id)
    try:
        removal = inputs.remove(project, f"{dimension}/{code}")
    except ValueError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    variable_settings.reset(project.id, f"{dimension}/{code}")
    value_columns.clear(project.id, f"{dimension}/{code}")
    return Removal(**vars(removal))


# ── running the model ─────────────────────────────────────────────────────


@app.post("/api/projects/{project_id}/model/run", status_code=202)
def start_model_run(project_id: str, payload: ModelRunPayload | None = None) -> PipelineRun:
    """
    Score the model over the project's hexagons.

    A second kind of run, watched exactly like processing: `MCDA/run_mcda.sh`
    is the same shape as `run_full.sh`, a script that execs Python in the
    container and prints as it goes.

    Its results go to the *project's* folder rather than the engine's own
    `MCDA/runs/`, which every project would otherwise share.
    """
    project = _require_project(project_id)
    payload = _choose_model(project, payload or ModelRunPayload())
    _refuse_offshore(project, payload)

    status = pipeline.status()
    if not status.ready:
        raise HTTPException(status_code=503, detail=" ".join(status.problems))

    folder = outputs.data_dir(project)
    if folder is None or not folder.is_dir():
        raise HTTPException(status_code=400, detail="This project has no folder.")
    if not outputs.scan_variables(project):
        raise HTTPException(
            status_code=400,
            detail=(
                "Nothing has been processed yet. The model scores the hexagons the "
                "pipeline produced, so run Process first."
            ),
        )
    _refuse_main_folder(folder)
    _refuse_engine_without_mesh(project)
    # The model scores the master in the project's own database, which the
    # engine creates on the project's first processing run; the model runner
    # does not, and would stop on "database does not exist". A project
    # processed before each had a database of its own has none yet either.
    if not engine_state.is_processed(project.id):
        raise HTTPException(
            status_code=400,
            detail=(
                "This project's database has not been built yet. Each project runs on a "
                "database of its own, made by its first processing run, and the model "
                "scores the hexagons in it. Run Process first, then the model."
            ),
        )

    options = payload or ModelRunPayload()
    _require_mesh(project)
    # The container execs against whatever DATA_DIR was mounted last, so it
    # has to be pointed at this project before the model reads anything.
    pipeline.prepare_host_folders(folder)
    # Same as processing: the render resolution is only readable inside the
    # container, and `run_mcda.sh` forwards nothing but the execution id.
    recreate = project_settings.apply_to_engine(project)
    up = pipeline.compose_up(
        folder if pipeline.honours_data_dir() else None, recreate=recreate, project_id=project.id
    )
    if up is None or up.returncode != 0:
        detail = (up.stderr or up.stdout or "").strip()[-400:] if up else ""
        raise HTTPException(
            status_code=503, detail=detail or "Could not start the engine's containers."
        )

    # Every pipeline run exports another master table. The engine's model
    # runner takes the newest one and hands it to every step, so the older
    # exports can stay where they are.

    # The id is ours, not the script's: `--out` has to name the folder, and
    # the script only announces its own id once it is running. It honours an
    # EXECUTION_ID from the environment, so both agree.
    # The engine has no model of its own to fall back on: its models live in
    # its projects, and this run deliberately loads none of them (see
    # `pipeline.NO_ENGINE_PROJECT`). So the project's model file is the only
    # config there is.
    if not options.useProjectModel:
        raise HTTPException(
            status_code=400,
            detail=(
                "The engine has no default model to score with. The project's own "
                "model file is the one that runs."
            ),
        )
    # Applied before the Model screen was ever opened (the Map's notice can do
    # that), the file does not exist yet: it is written from the project's data
    # first, as opening the screen would.
    model_store.read_model(project)
    execution_id = pipeline.new_execution_id()
    config = model_store.container_model_path(project)
    arguments = pipeline.model_arguments(
        config=config,
        site=options.site,
        out=f"/data/{outputs.MCDA_RUNS_DIRNAME}/{execution_id}",
        render=options.render,
        model=options.model,
    )
    try:
        run = runs.start_model(
            project,
            folder,
            arguments=arguments,
            skip_preprocesses=options.skipPreprocesses,
            execution_id=execution_id,
            extra_env=_engine_env(project),
        )
    except RuntimeError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _to_run(run.snapshot())


def _choose_model(project: store.ProjectRow, options: ModelRunPayload) -> ModelRunPayload:
    """
    Which model of the file runs, for a file in the engine's project format.

    Such a file holds several models under `models:` and the engine runs one
    per call (`--model`), so one is chosen here: the one asked for, or the
    first in the file. Its name is its domain, so the site follows it: a run
    of `onshore` with `--site both` would score the sea with land's model.
    A loose file has no names, and nothing changes.
    """
    path = model_store.model_path(project)
    try:
        text = path.read_text(encoding="utf-8") if path.is_file() else ""
    except OSError:
        text = ""
    names = model_store.model_names(text)
    if not names:
        return options.model_copy(update={"model": None})
    if options.model and options.model not in names:
        raise HTTPException(
            status_code=400,
            detail=f"The model file has no `{options.model}` model (it has {', '.join(names)}).",
        )
    chosen = options.model or names[0]
    return options.model_copy(update={"model": chosen, "site": chosen})


def _refuse_offshore(project: store.ProjectRow, options: ModelRunPayload) -> None:
    """
    The engine refuses `offshore` on a mesh with no sea, as a run's site or a
    leaf's. Said here first, in words, and before anything is started. The
    model file is only read when it exists: a new project's is written from
    its data, every leaf `site: both`.
    """
    if meshes.has_sea(project):
        return
    if options.site == "offshore":
        raise HTTPException(status_code=400, detail=f"The model cannot run offshore. {meshes.NO_SEA}")
    path = model_store.model_path(project)
    if not path.is_file():
        return
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return
    offshore = model_store.offshore_leaves(text)
    if offshore:
        many = len(offshore) != 1
        raise HTTPException(
            status_code=400,
            detail=(
                f"{len(offshore)} lea{'ves' if many else 'f'} in the model {'are' if many else 'is'} "
                f"`site: offshore` ({', '.join(offshore[:5])}). {meshes.NO_SEA}"
            ),
        )


@app.get("/api/projects/{project_id}/model/run")
def get_model_run(project_id: str) -> PipelineRun | None:
    """How far the model run has got, or null if one has never been started."""
    _require_project(project_id)
    run = runs.current(project_id, "model")
    return None if run is None else _to_run(run.snapshot())


@app.post("/api/projects/{project_id}/model/run/abort")
def abort_model_run(project_id: str) -> AbortResult:
    """Stop a model run, the same way processing is stopped."""
    _require_project(project_id)
    run = runs.current(project_id, "model")
    if run is None:
        raise HTTPException(status_code=404, detail="No model run for this project.")
    return AbortResult(detail=run.abort())


@app.get("/api/projects/{project_id}/model/status")
def get_model_status(project_id: str) -> ModelStatus:
    """
    Whether the model's last run still describes the data: the engine's own
    check (`out/model_status.json`, written after processing and after each
    model run) and whether the model file changed since the last Apply.
    """
    found = model_status.status(_require_project(project_id))
    return ModelStatus(
        **{key: value for key, value in vars(found).items() if key != "changed"},
        changed=[ModelChangedColumn(**vars(item)) for item in found.changed],
    )


# ── past model runs ───────────────────────────────────────────────────────


@app.get("/api/projects/{project_id}/model/runs")
def list_model_runs(project_id: str) -> list[ModelRun]:
    """
    Every model run on disk, newest first, with what it costs.

    Worth being able to see: each Apply writes another whole set of rendered
    maps and nothing removes them, while only the newest is ever drawn.
    """
    project = _require_project(project_id)
    return [ModelRun(**vars(run)) for run in outputs.model_runs(project)]


@app.get("/api/projects/{project_id}/model/runs/{run_id}/files")
def list_model_run_files(project_id: str, run_id: str) -> list[RunFile]:
    """
    What one run wrote: its report and record (`run_report.yaml`,
    `run.yaml`), the tables (`aggregate/mcda_aggregate.h3.parquet`,
    `criteria/criteria.csv`...), the zip and the maps. Reports first.
    """
    project = _require_project(project_id)
    files = outputs.model_run_files(project, run_id)
    if files is None:
        raise HTTPException(status_code=404, detail=f"No model run {run_id}.")
    return [RunFile(**vars(entry)) for entry in files]


@app.get("/api/projects/{project_id}/model/runs/{run_id}/files/{relative:path}")
def get_model_run_file(project_id: str, run_id: str, relative: str, download: bool = False):
    """
    One file of a run, to open or to download (`?download=true`). Text
    files (reports, CSV) open as text in the browser; the rest download.
    """
    project = _require_project(project_id)
    path = outputs.model_run_file(project, run_id, relative)
    if path is None:
        raise HTTPException(status_code=404, detail=f"No file {relative} in run {run_id}.")
    return _file_response(path, download)


#: Files the browser can show as they are, as plain text.
_TEXT_SUFFIXES = {".yaml", ".yml", ".txt", ".csv", ".json", ".jsonl", ".env"}


def _file_response(path: Path, download: bool) -> FileResponse:
    if path.suffix.lower() in _TEXT_SUFFIXES and not download:
        return FileResponse(path, media_type="text/plain; charset=utf-8")
    return FileResponse(path, filename=path.name)


@app.get("/api/runs/{execution_id}/report")
def get_run_report(execution_id: str, download: bool = False):
    """
    The engine's final report of a run, by its id: stage times, results,
    errors, warnings and the parameters it ran with. Every run writes one,
    the processing and the model alike, even when it fails.
    """
    if not _EXECUTION_ID.fullmatch(execution_id):
        raise HTTPException(status_code=400, detail="Not a run id.")
    path = pipeline.report_path(execution_id)
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"Run {execution_id} has no report.")
    return _file_response(path, download)


#: The engine's run ids: `2026-11-03_09-48_mcda_475`, `..._rf_473`.
_EXECUTION_ID = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}_[a-z0-9]+_[0-9]+")


@app.post("/api/projects/{project_id}/model/runs/prune")
def prune_model_runs(project_id: str, payload: PruneRunsPayload | None = None) -> ModelRunsRemoval:
    """
    Remove all but the newest `keep` runs.

    One call rather than one per run: the container route costs seconds to
    start. `keep` is clamped at 1 — a clean-up that left nothing to look at
    would be a strange thing to call a clean-up.
    """
    project = _require_project(project_id)
    keep = max(1, payload.keep if payload else 1)
    doomed = model_run_store.prunable(project, keep)
    if not doomed:
        return ModelRunsRemoval()
    try:
        return ModelRunsRemoval(**vars(model_run_store.remove(project, doomed)))
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@app.delete("/api/projects/{project_id}/model/runs/{run_id}")
def remove_model_run(project_id: str, run_id: str) -> ModelRunsRemoval:
    """
    Remove one run, whichever it is.

    Including the one the map is showing: the next newest takes over, which
    is what the map would have shown before this one existed. Nothing is
    lost that Apply would not write again.
    """
    project = _require_project(project_id)
    try:
        return ModelRunsRemoval(**vars(model_run_store.remove(project, [run_id])))
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


# ── the model file ────────────────────────────────────────────────────────


def _describe_model(project: store.ProjectRow, text: str, created: bool = False) -> ModelFile:
    """Pair the file with what is wrong with it, so one round trip tells all."""
    syntax = [ModelIssue(**issue) for issue in model_store.parse_errors(text)]
    structure = [
        ModelIssue(**issue)
        for issue in model_store.structure_errors(text)
        + model_store.mesh_errors(text, meshes.has_sea(project))
    ]
    return ModelFile(
        path=str(model_store.model_path(project)),
        text=text,
        created=created,
        syntaxErrors=syntax,
        structureErrors=structure,
    )


@app.get("/api/projects/{project_id}/model")
def get_model(project_id: str) -> ModelFile:
    """
    The project's model file, created from the default if it is not there yet.

    The text comes back exactly as stored — comments, spacing and key order
    intact — because the editor is a text editor and round-tripping through a
    parser would quietly rewrite what someone typed.
    """
    project = _require_project(project_id)
    text, created = model_store.read_model(project)
    return _describe_model(project, text, created)


@app.put("/api/projects/{project_id}/model")
def save_model(project_id: str, payload: SaveModelPayload) -> ModelFile:
    """
    Write the file.

    Saving does not require the document to be valid. Refusing to save work in
    progress would mean losing it, and the errors come back in the response
    either way.
    """
    project = _require_project(project_id)
    model_store.write_model(project, payload.text)
    store.touch_project(project_id)
    return _describe_model(project, payload.text)


@app.post("/api/projects/{project_id}/model/apply")
def apply_model(project_id: str, payload: SaveModelPayload) -> ModelFile:
    """
    Write the file so the run can read it.

    Only the write: the Model screen calls `start_model_run` straight after,
    which is what actually scores it. Kept separate because the engine reads
    the file off disk inside its container, so it has to land there first.
    """
    project = _require_project(project_id)
    model_store.write_model(project, payload.text)
    store.touch_project(project_id)
    return _describe_model(project, payload.text)


# ── settings ──────────────────────────────────────────────────────────────


def _describe_settings(project: store.ProjectRow) -> ProjectSettings:
    resolutions = project_settings.of(project)
    return ProjectSettings(
        processingResolution=resolutions.processing,
        mapResolution=resolutions.render,
        coordinateSystem=project_settings.COORDINATE_SYSTEM,
        # Nothing has been chosen here, so these are the engine's own numbers
        # and the screen can say so rather than implying someone picked them.
        followingEngine=not (project.h3_res or project.render_h3_res),
        hasResults=bool(outputs.scan_variables(project)),
        options=ProjectOptions(**vars(project_settings.options_of(project))),
    )


@app.get("/api/settings")
def get_engine_settings() -> ProjectSettings:
    """
    What the engine is configured with, for a project that does not exist yet.

    The New project screen needs these before there is anything to attach
    them to: the resolution has to be chosen before the first run, not after
    it, and after it is where the only other way in would put you.
    """
    resolutions = project_settings.engine_defaults()
    return ProjectSettings(
        processingResolution=resolutions.processing,
        mapResolution=resolutions.render,
        coordinateSystem=project_settings.COORDINATE_SYSTEM,
        followingEngine=True,
        # There is no project yet, so there is nothing at the old resolution
        # to redo.
        hasResults=False,
    )


@app.get("/api/engine/config")
def get_engine_config() -> EngineConfig:
    """Every setting of the engine's `.env`, with its default (see `engine_config`)."""
    return EngineConfig(**engine_config.describe())


@app.put("/api/engine/config")
def save_engine_config(payload: SaveEngineConfigPayload) -> EngineConfig:
    """
    Write the settings changed into the engine's `.env`.

    Not while anything is running: the runners read the file as they start,
    and the database settings recreate its container on the next run.
    """
    if runs.anything_running():
        raise HTTPException(
            status_code=409,
            detail="A run is going. Change the engine's settings once it has finished.",
        )
    try:
        return EngineConfig(**engine_config.save(payload.changes))
    except engine_config.ConfigError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.get("/api/projects/{project_id}/settings")
def get_settings(project_id: str) -> ProjectSettings:
    """
    What this project will run at.

    Blank in the store means "whatever the engine is configured with", so
    this reads the engine's `.env` for those — the honest answer to "what
    resolution is this?" before anyone has chosen one.
    """
    return _describe_settings(_require_project(project_id))


@app.put("/api/projects/{project_id}/settings")
def save_settings(project_id: str, payload: SaveSettingsPayload) -> ProjectSettings:
    """
    Store them. They reach the engine when a run starts, not here.

    Deliberately: applying them means writing the engine's `.env` and
    recreating its container, which is not something saving a dialog should
    do to a run someone else has going.
    """
    project = _require_project(project_id)

    for value, what in (
        (payload.processingResolution, "Processing resolution"),
        (payload.mapResolution, "Map resolution"),
    ):
        if not project_settings.MIN_RESOLUTION <= value <= project_settings.MAX_RESOLUTION:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"{what} must be between {project_settings.MIN_RESOLUTION} and "
                    f"{project_settings.MAX_RESOLUTION}. H3 does not define any others."
                ),
            )

    saved = project_settings.save(
        project,
        project_settings.Resolutions(
            processing=payload.processingResolution, render=payload.mapResolution
        ),
    )
    return _describe_settings(saved)


@app.put("/api/projects/{project_id}/settings/options")
def save_options(project_id: str, payload: ProjectOptions) -> ProjectSettings:
    """
    Store the project's switches. Apart from the resolutions, so that turning
    one on does not pin the resolutions to whatever the engine says today.
    They reach the engine with the next run.
    """
    project = _require_project(project_id)
    saved = project_settings.save_options(
        project, project_settings.Options(**payload.model_dump())
    )
    return _describe_settings(saved)


@app.delete("/api/projects/{project_id}/settings")
def clear_settings(project_id: str) -> ProjectSettings:
    """
    Back to the engine's own configuration, rather than a pinned number, and
    every switch off.

    "Default values" in the settings dialog.
    """
    return _describe_settings(project_settings.clear(_require_project(project_id)))


# ── filesystem ────────────────────────────────────────────────────────────


@app.post("/api/fs/pick-folder")
def pick_folder(payload: PickFolderPayload | None = None) -> PickFolderResult:
    """
    Open a folder chooser on this machine.

    Blocks until the dialog is answered, so the request is as long as the user
    is slow — bounded by a timeout in fsutil. FastAPI runs sync endpoints in a
    worker thread, so the rest of the API keeps serving meanwhile.
    """
    return fsutil.pick_folder(payload.startAt if payload else None)


@app.get("/api/fs/folders")
def list_folders(path: str | None = None) -> FolderListing:
    """
    One level of the in-app folder browser: the subfolders of `path`.

    For when `pick-folder` says there is no dialog here (in Docker, notably).
    """
    try:
        return fsutil.list_folders(path)
    except fsutil.FolderError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.post("/api/fs/folders")
def create_folder(payload: CreateFolderPayload) -> FolderListing:
    """
    Make a new folder from the in-app browser, and open it.

    Only `FolderError` becomes a 400 with its text: that is the sentence
    written for the dialog. Anything else is a bug, and its text is not for
    the browser.
    """
    try:
        return fsutil.create_folder(payload.parent, payload.name)
    except fsutil.FolderError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


# ── the built frontend ────────────────────────────────────────────────────

_DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"
if _DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=_DIST / "assets"), name="assets")

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(_DIST / "index.html")
