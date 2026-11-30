"""
Wire models.

These mirror `frontend/src/types.ts` field for field, including the camelCase
names — the UI is the only client, so matching its shape exactly is worth more
than Python naming conventions here.
"""

from __future__ import annotations

from pydantic import BaseModel, Field, field_validator


class Project(BaseModel):
    id: str
    name: str
    meshId: str
    meshLabel: str
    #: dane_colombia | natural_earth | geoboundaries | file. See `meshes.py`.
    meshSource: str = "dane_colombia"
    #: Only the Colombia (DANE) mesh has a sea. Without one, the sea fill
    #: domain and the model's offshore site are not offered, and refused.
    meshHasSea: bool = True
    status: str
    description: str = ""
    outFolder: str = ""
    variableCount: int = 0
    hexagonCount: int = 0
    updatedAt: str = ""
    #: How many of the project's folders are no longer on disk. The UI uses
    #: this to flag a project in the list without fetching its folders.
    #: Variables whose folder is not one dataset the engine can read. It
    #: skips them, so this is worth seeing without opening the project.
    unreadableVariables: int = 0


class NewProjectPayload(BaseModel):
    name: str
    #: `dane_colombia`, `natural_earth:<ADM0_A3>`, `geoboundaries:<ISO3>:<ADM0|ADM1|ADM2>`
    #: or `file:<upload id>`. Checked against what exists by `meshes.resolve`.
    meshId: str
    outFolder: str = ""
    description: str = ""
    #: An uploaded mesh's columns naming and coding each feature. Left empty,
    #: the engine finds them itself.
    meshNameField: str = ""
    meshCodeField: str = ""

    @field_validator("name")
    @classmethod
    def name_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("A project needs a name")
        return value.strip()


class Mesh(BaseModel):
    """
    A study area to build a project on: Colombia from DANE, a Natural Earth
    country, or an uploaded file. See `meshes.py`.
    """

    id: str
    label: str
    continent: str = ""
    #: ISO 3166-1 alpha-3, where Natural Earth has one.
    iso: str = ""
    #: Every name and code this row answers to, joined, so the UI can filter
    #: on one field without knowing which of them exist.
    search: str = ""
    #: dane_colombia | natural_earth | file.
    source: str = "natural_earth"
    #: The Natural Earth code (ADM0_A3) the engine is given.
    country: str = ""
    #: Whether geoBoundaries detail can be offered: it is keyed by ISO3.
    geoboundaries: bool = False
    #: The one to pick for work in Colombia.
    recommended: bool = False
    hasSea: bool = False
    # An upload's own description, empty for the rest.
    format: str = ""
    featureCount: int | None = None
    #: Its columns of text or whole numbers, any of which can name each feature.
    columns: list[str] = Field(default_factory=list)
    #: Those that can also code each one: a value for every feature, none
    #: repeated (the engine's rule). Only these are offered as the code.
    codeColumns: list[str] = Field(default_factory=list)
    #: The columns that look like a name and a code, as suggestions.
    nameField: str = ""
    codeField: str = ""
    #: What was assumed or will be left out, said once when it arrives.
    notes: list[str] = Field(default_factory=list)


class DataFolder(BaseModel):
    id: str
    name: str
    path: str
    fileCount: int = 0
    sizeBytes: int = 0
    state: str = "pending"
    #: False when the recorded path is no longer a directory on this machine.
    #: The UI offers to re-point it or drop the project when this is False.
    exists: bool = True


class AddFoldersPayload(BaseModel):
    #: Absolute paths. The browser cannot read a real path from a file picker,
    #: so the UI sends what the user typed and the server is what validates it.
    paths: list[str] = Field(default_factory=list)


class RelocatePayload(BaseModel):
    path: str


class InspectResult(BaseModel):
    path: str
    exists: bool
    isDirectory: bool
    fileCount: int = 0
    sizeBytes: int = 0
    #: Human-readable reason when the path cannot be used.
    problem: str | None = None


class LayerNode(BaseModel):
    id: str
    label: str
    #: The variable's code, for the rows that have one. The engine reads a
    #: variable's identity out of this, so it is what the model file and the
    #: master table call it — which makes it the name worth showing beside a
    #: label taken from whatever the file happened to be called.
    code: str = ""
    description: str = ""
    #: The variables under a dimension. One level deep and only on the input
    #: side: a dimension is a folder, and a folder is not a layer — it has no
    #: document of its own, it just holds the ones that do.
    children: list["LayerNode"] = Field(default_factory=list)
    hasDocument: bool = True
    #: The file behind this layer, so the UI can name what is on screen.
    filename: str = ""
    #: False when the pipeline logged a problem for this variable. A rendered
    #: layer can still have failed — the pipeline carries on past bad files.
    ok: bool = True


class VariableProblem(BaseModel):
    """A variable the engine could not finish, and what it said about it."""

    id: str
    dimension: str
    code: str
    #: `error` when the engine said so, `unfinished` when it simply never got
    #: to the end, `missing` when it was in the last run and left nothing.
    status: str
    stage: str = ""
    stageLabel: str = ""
    #: The engine's own reason, as it wrote it — in Spanish, because that is
    #: what it says and translating it would be inventing detail.
    reason: str = ""
    source: str = ""
    executionId: str = ""
    #: `memory` when that run lost workers to the system (see `MemoryCrash`).
    cause: str = ""


class KilledStage(BaseModel):
    script: str
    label: str
    failed: int
    workers: int | None = None
    workersSetting: str | None = None


class MemoryCrash(BaseModel):
    """The last run lost files to the system killing the engine's workers."""

    executionId: str
    stages: list[KilledStage] = Field(default_factory=list)
    memoryLimit: str = "8g"
    #: Engine settings to change, in the order to try them.
    settings: list[str] = Field(default_factory=list)


class LayerTree(BaseModel):
    model: dict[str, object]
    inputs: list[LayerNode]


class ModelRun(BaseModel):
    """One past run of the model, and what it is costing."""

    id: str
    sizeBytes: int
    modifiedAt: float
    #: The one the map draws. Every other run is already unreachable from
    #: the app, which is the reason this list exists.
    current: bool
    documentCount: int
    #: The engine's verdict from the run's own `run_report.yaml`: ok, failed
    #: or with_errors. Empty for runs older than the report.
    status: str = ""
    errorCount: int = 0


class RunFile(BaseModel):
    """One file a model run wrote."""

    #: Relative to the run's folder.
    path: str
    sizeBytes: int
    #: report, table, map, archive or other.
    kind: str


class ModelRunsRemoval(BaseModel):
    removed: list[str] = Field(default_factory=list)
    freedBytes: int = 0
    #: Asked for but not there. Not an error — the outcome is the one wanted.
    missing: list[str] = Field(default_factory=list)


class PruneRunsPayload(BaseModel):
    """How many of the newest runs to keep. Clamped at 1 by the server."""

    keep: int = 1


class ProjectOptions(BaseModel):
    """
    Switches passed to the engine with every run. None changes a result; the
    ones that cost disk or time are off by default. See `settings.Options`.
    """

    #: The master table as CSV too (`EXPORT_CSV`).
    masterCsv: bool = False
    #: The model's criteria and subcriteria tables as CSV too (`MCDA_TABLES_CSV`).
    modelTablesCsv: bool = False
    #: Keep the machine awake while a run is going (`KEEP_AWAKE`).
    keepAwake: bool = False
    #: Score statistics per model run (`MCDA_STATS_CSV`).
    scoreStatsCsv: bool = False
    #: The H3 code in the map tooltips (`MAP_TOOLTIP_H3`); on by default.
    mapTooltipH3: bool = True


class ProjectSettings(BaseModel):
    """
    The engine knobs a project carries.

    Two resolutions, and the switches in `options`. The rest of what the
    dialog used to show was either decoration or, in the case of a pipeline
    version, a list of names for a thing the engine does not have.
    """

    #: H3 resolution the values are computed and stored at. Changing it means
    #: the whole master table is rebuilt and everything reprocessed.
    processingResolution: int
    #: H3 resolution the engine draws its maps at. Changing it means the maps
    #: are drawn again; the data is untouched.
    mapResolution: int
    #: Shown, not offered: the engine works in WGS 84 throughout.
    coordinateSystem: str = "EPSG:4326"
    #: True while this project has never set them and is following whatever
    #: the engine's own `.env` says.
    followingEngine: bool = False
    #: Whether anything has been processed yet. Changing a resolution only
    #: matters if there are results sitting at the old one — on an empty
    #: project it is just a choice, and saying "you must reprocess" would be
    #: telling someone to redo work they have not done.
    hasResults: bool = False
    #: The switches. Kept apart from the resolutions because saving them must
    #: not pin the resolutions, which `followingEngine` is about.
    options: ProjectOptions = Field(default_factory=ProjectOptions)


class SaveSettingsPayload(BaseModel):
    processingResolution: int
    mapResolution: int


class ModelChangedColumn(BaseModel):
    """A master-table column that changed, and what it is to the model."""

    column: str
    #: score, exclusion, alert, informative or unused.
    role: str = ""
    leaves: list[str] = Field(default_factory=list)


class ModelStatus(BaseModel):
    """
    Whether the model's last run still describes the data. See
    `model_status`: the engine's own check of the master, and whether the
    model file changed since the last Apply.
    """

    #: rerun, remask, alerts_only, informative_only, up_to_date, never_run or
    #: unknown.
    status: str
    engineStatus: str = ""
    configChanged: bool = False
    lastRun: str = ""
    checkedAt: str = ""
    masterRun: str = ""
    changed: list[ModelChangedColumn] = Field(default_factory=list)
    reason: str = ""


class ModelIssue(BaseModel):
    message: str
    #: 1-based, when the parser gives a position.
    line: int | None = None
    column: int | None = None
    #: `error` when the engine would crash on this or silently drop the leaf;
    #: `warning` when it runs anyway but probably not as intended — weights
    #: that do not add to 1, a key it does not read. The engine itself only
    #: warns about its config, so neither kind blocks a run.
    severity: str = "error"


class ModelFile(BaseModel):
    #: Absolute path on the machine running the server, so the UI can say where
    #: it is writing rather than naming a file that could be anywhere.
    path: str
    text: str
    #: True when the file did not exist and was seeded with the default.
    created: bool = False
    syntaxErrors: list[ModelIssue] = Field(default_factory=list)
    structureErrors: list[ModelIssue] = Field(default_factory=list)


class SaveModelPayload(BaseModel):
    text: str


class PickFolderPayload(BaseModel):
    #: Where the dialog should open. Usually whatever is already in the field,
    #: so the user does not restart from home every time.
    startAt: str | None = None


class PickFolderResult(BaseModel):
    path: str | None = None
    #: Set when no native dialog could be opened, so the UI can say why
    #: instead of silently doing nothing.
    unavailable: str | None = None
    #: True when there is simply no dialog here (in Docker, say), as opposed to
    #: one that failed: the UI then opens its own folder browser instead.
    browse: bool = False


class FolderEntry(BaseModel):
    name: str
    path: str


class CreateFolderPayload(BaseModel):
    #: The folder to create it in: the one the browser is showing.
    parent: str
    #: One name, not a path.
    name: str


class FolderListing(BaseModel):
    """One level of the in-app folder browser."""

    path: str
    #: None at the top of what can be browsed.
    parent: str | None = None
    folders: list[FolderEntry] = Field(default_factory=list)


class PipelineStageState(BaseModel):
    number: float
    key: str
    label: str
    #: pending | running | ok | skipped | failed | aborted
    status: str
    #: The stage's own counts, in its own words — "variables db 12,
    #: archivo valores db 9096593". Not curated into fixed fields: each stage
    #: reports different things and upstream adds counters.
    detail: str = ""
    durationSeconds: float | None = None


class RunReport(BaseModel):
    """
    The engine's own report of a finished run (`logs/<id>/run_report.yaml`).

    `status` is ok, failed or with_errors: the last one is a run that exited
    cleanly but whose results the engine itself flags, which no exit code
    says.
    """

    status: str
    path: str
    duration: str = ""
    #: The first few, as `script: message`. The file has every one.
    errors: list[str] = Field(default_factory=list)
    errorCount: int = 0
    warningCount: int = 0


class PipelineRun(BaseModel):
    projectId: str
    #: starting | running | done | failed | aborted
    status: str
    #: The engine's own id for the run, once it has announced one.
    executionId: str = ""
    percent: int = 0
    statusText: str = ""
    stages: list[PipelineStageState] = Field(default_factory=list)
    startedAt: float = 0.0
    finishedAt: float | None = None
    error: str = ""
    hexagonCount: int | None = None
    #: Input files the engine skipped or failed on and carried on past. A run
    #: can finish successfully with variables missing; these are what say so.
    skippedFiles: int = 0
    erroredFiles: int = 0
    #: True when this run clears the project's tables first, and why. Each
    #: project has a database of its own; within it, removing a variable or a
    #: run that did not finish means the previous rows have to go before new
    #: ones are loaded.
    reset: bool = True
    resetReason: str = ""
    #: True when the H3 master is being rebuilt too: minutes, not seconds.
    rebuildEverything: bool = False
    #: The last few hundred lines of the engine's output.
    logTail: list[str] = Field(default_factory=list)
    #: The engine's final report, once the run has ended and written one.
    report: RunReport | None = None


class PipelineReadiness(BaseModel):
    """Whether a run could start at all, and what to fix if not."""

    ready: bool
    pipelineDir: str
    #: The folder the engine processes when a project does not choose one.
    dataDir: str = ""
    #: True when the pipeline honours a DATA_DIR, so each project can keep its
    #: data in its own folder. False on an older checkout, where a project has
    #: to point at `dataDir` itself.
    perProjectData: bool = False
    pipelineFound: bool
    dockerAvailable: bool
    composeAvailable: bool
    appRunning: bool
    dbRunning: bool
    problems: list[str] = Field(default_factory=list)


class AbortResult(BaseModel):
    #: What was actually stopped, which is not always everything — see
    #: `Run.abort`.
    detail: str


class InputVariable(BaseModel):
    """One variable in the engine's input tree, as the pipeline will see it."""

    #: `<dimension>/<CODE>`, or deeper for a nested variable
    #: (`tec/TEC_001_t/TEC_001_sv003`): both its identity and where it lives.
    id: str
    dimension: str
    #: The folder holding the dataset, which the master-table column is
    #: named after.
    code: str
    filename: str = ""
    format: str = ""
    sizeBytes: int = 0
    fileCount: int = 0
    #: Where it was copied from. Empty for data put there by hand.
    source: str = ""
    #: The source folder has moved. Informational — the data is already in
    #: the project, so nothing is broken.
    sourceMissing: bool = False
    #: Set when the folder holds nothing the engine can read.
    problem: str = ""
    #: Not a failure, but worth knowing: several datasets in one folder,
    #: which the engine makes a column of each.
    note: str = ""
    #: The folders between the dimension and the code (`TEC_001_t`), if any.
    group: str = ""
    #: Results with no input behind them. Still a column in the master table
    #: and a leaf the model can score, so worth seeing and removing.
    processedOnly: bool = False
    #: How the engine fills this variable's empty hexagons while processing:
    #: a chain of methods (`spatial, median`), a number, or `none`. See
    #: `variable_settings`.
    fill: str = "none"
    #: Where the fill applies: `all`, `land` (hexagons in a municipality) or
    #: `sea`. A domain is only ever filled from itself. What is still empty
    #: after it is scored by the model's `absent`, set in the model file.
    fillDomain: str = "all"
    #: True while the two above are the default for its kind of file.
    settingsDefault: bool = True


class ImportCandidate(BaseModel):
    """One variable a folder of variables would add."""

    source: str
    label: str
    filename: str = ""
    format: str = ""
    sizeBytes: int = 0
    files: list[str] = Field(default_factory=list)
    code: str = ""
    #: Why this one cannot be added. The others still can.
    problem: str = ""
    #: The folders it is filed under between the dimension and its code,
    #: kept from where it came from (`TEC_001_t`). Empty for a flat one.
    group: str = ""
    #: Suggested from the kind of file, and editable before it is added.
    fill: str = "none"
    #: Where the fill applies: `all`, `land` (hexagons in a municipality) or
    #: `sea`. A domain is only ever filled from itself.
    fillDomain: str = "all"


class ImportPlan(BaseModel):
    """What adding a folder would copy, and where, before anything is written."""

    source: str
    filename: str = ""
    format: str = ""
    sizeBytes: int = 0
    files: list[str] = Field(default_factory=list)
    dimension: str = ""
    code: str = ""
    problem: str = ""
    #: Suggested from the kind of file, and editable before it is added.
    fill: str = "none"
    fillDomain: str = "all"
    #: Set when the folder holds several variables rather than one. The
    #: single fields above stay empty then, and these are what to show.
    variables: list[ImportCandidate] = Field(default_factory=list)


class ModelRunPayload(BaseModel):
    """Options for a model run."""

    #: onshore | offshore | both — the engine scores leaves per site.
    site: str = "both"
    #: Which entry of `models:` to run, when the file holds several (the
    #: engine's project format). Its name is its domain, so it also sets the
    #: site. Left out, the first model in the file runs; a loose file ignores it.
    model: str | None = None
    #: Use the project's own model file as the config. The engine has no
    #: default model any more, so this is the only option and the route
    #: refuses `false`.
    useProjectModel: bool = True
    #: Skip the three preprocesses when their inputs have not changed.
    skipPreprocesses: bool = False
    #: The engine renders its own maps. Worth keeping on — it is what the
    #: Model side of the map shows.
    render: bool = True


class ProcessPayload(BaseModel):
    """Options for a run. Everything defaults to the cheap, correct choice."""

    #: Rebuild the H3 master, grid and tiles as well. The script decides this
    #: for itself when the resolution or the boundaries change, so this is for
    #: when you believe it is wrong.
    rebuildEverything: bool = False


class Removal(BaseModel):
    """What removing a variable took away, so the UI can say it plainly."""

    id: str
    inputFiles: int
    #: Files deleted from `out/`. Non-zero means processed results went too —
    #: which is the point: the engine rebuilds its database from `out/`, so a
    #: variable whose output survives comes back on the next run.
    outputFiles: int


class PlanImportPayload(BaseModel):
    path: str
    #: The dimension being considered, which decides the suggested code.
    dimension: str = ""


class ImportPayload(BaseModel):
    path: str
    dimension: str
    code: str
    #: Left out, the defaults for the kind of file.
    fill: str | None = None
    fillDomain: str | None = None


class VariableSettingsPayload(BaseModel):
    """A variable's fill, as the Data screen edits it."""

    fill: str
    fillDomain: str = "all"


class ValueColumnCandidate(BaseModel):
    """A column the engine could take as a file's value, with its first value."""

    name: str
    dtype: str = ""
    sample: object = None


class ValueColumnSource(BaseModel):
    """A file with several value columns, as the engine's own check sees it."""

    variableId: str
    #: The engine's key for the variable in `value_columns`.
    code: str
    #: Relative to the project's `in/`.
    path: str
    file: str
    layer: str | None = None
    geoColumns: list[str] = Field(default_factory=list)
    candidates: list[ValueColumnCandidate] = Field(default_factory=list)
    #: The engine will not transform it until a column is chosen.
    needsChoice: bool = False
    chosen: str | None = None
    #: The engine's own reason (Spanish), when it has one.
    error: str | None = None
    #: The engine builds this one itself, with a column chosen there.
    fixedBy: str | None = None


class ValueColumnsState(BaseModel):
    """Which files need a value column chosen, and which have one."""

    #: False when the engine's check could not be run; `error` says why.
    available: bool
    error: str = ""
    sources: list[ValueColumnSource] = Field(default_factory=list)


class ValueColumnPayload(BaseModel):
    """The value column of a variable, or of one of its files."""

    column: str
    #: Which file, when the variable's folder holds several. Left out for one.
    file: str = ""


class ValueColumnChoice(BaseModel):
    variableId: str
    file: str = ""
    column: str | None = None


class ImportItem(BaseModel):
    """One row of a batch: where to copy from, and what to file it under."""

    source: str
    code: str
    #: Which dataset, when the folder holds more than one. Empty otherwise.
    filename: str = ""
    #: The folders between the dimension and the code, as `plan` found them.
    group: str = ""
    #: Left out, the defaults for the kind of file.
    fill: str | None = None
    fillDomain: str | None = None


class ImportManyPayload(BaseModel):
    dimension: str
    variables: list[ImportItem] = Field(default_factory=list)


class ImportFailure(BaseModel):
    source: str
    code: str
    problem: str


class ImportOutcome(BaseModel):
    """What adding a folder of variables actually did."""

    added: list[InputVariable] = Field(default_factory=list)
    #: A batch does not stop at the first failure: the others are fine, and
    #: re-picking the folder to retry the rest would be worse than being told
    #: which one to look at.
    failed: list[ImportFailure] = Field(default_factory=list)


# ── the engine's own configuration (`engine_config`) ──────────────────────


class EngineSetting(BaseModel):
    """One setting of the engine's `.env`: what it is now and by default."""

    key: str
    label: str
    description: str
    #: int, float, flag, dockerSize, pgSize, pgDuration, choice, path or text.
    kind: str
    choices: list[str] = Field(default_factory=list)
    minimum: float | None = None
    maximum: float | None = None
    optional: bool = False
    #: Why it is shown and not offered; empty when it can be changed.
    readOnly: str = ""
    #: The password: its value is never sent, only whether it is set.
    secret: bool = False
    value: str = ""
    isSet: bool = False
    default: str = ""
    isDefault: bool = True


class EngineSection(BaseModel):
    title: str
    #: When a change here takes effect.
    applies: str
    settings: list[EngineSetting]


class EngineConfig(BaseModel):
    envFile: str
    envExists: bool
    sections: list[EngineSection]


class SaveEngineConfigPayload(BaseModel):
    #: Setting name to its new value; null puts the engine's default back.
    changes: dict[str, str | None]


class ProjectRemovalPlan(BaseModel):
    """What deleting a project would remove (`project_removal.plan`)."""

    folder: str = ""
    folders: list[str] = []
    database: str = ""
    keepFoldersReason: str = ""


class ProjectRemovalResult(BaseModel):
    """What deleting a project removed, and what it could not."""

    removedFolders: list[str] = []
    keptFolders: list[str] = []
    database: str = ""
    databaseDropped: bool = False
    problems: list[str] = []
