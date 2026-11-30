/**
 * Domain types shared by the UI and — eventually — the FastAPI backend.
 *
 * Everything here is what the server is expected to send or accept. Keep this
 * file as the single source of truth: when the backend lands, its Pydantic
 * models should mirror these shapes one-for-one.
 */

/* ── projects ──────────────────────────────────────────────────────────── */

export type ProjectStatus = 'draft' | 'processed';

export interface Project {
  id: string;
  name: string;
  /**
   * Which mesh the engine builds the hexagons over: `dane_colombia`,
   * `natural_earth:<ADM0_A3>`, `geoboundaries:<ISO3>:<ADM0|ADM1|ADM2>` or
   * `file:<upload id>`.
   */
  meshId: string;
  /** Human label for the mesh, e.g. `Uruguay (geoBoundaries ADM1)`. */
  meshLabel: string;
  meshSource: MeshSource;
  /**
   * Only the Colombia (DANE) mesh has a sea. Without one the engine refuses
   * the `sea` fill domain and the model's `offshore` site, so neither is
   * offered.
   */
  meshHasSea: boolean;
  status: ProjectStatus;
  description: string;
  /** Absolute path the engine writes processed files into. */
  outFolder: string;
  variableCount: number;
  hexagonCount: number;
  /** ISO-8601. Rendered as "2 days ago". */
  updatedAt: string;
  /**
   * How many of the project's folders are no longer on disk. Counted by the
   * server on every read, because the whole point of storing a path is that
   * what it points at can move.
   */
  /** Variables the engine will skip because their folder holds no dataset. */
  unreadableVariables: number;
}

export interface NewProjectPayload {
  name: string;
  meshId: string;
  outFolder: string;
  description: string;
  /** An uploaded mesh's columns naming and coding each feature. Empty: the engine finds them. */
  meshNameField?: string;
  meshCodeField?: string;
}

export type MeshSource = 'dane_colombia' | 'natural_earth' | 'geoboundaries' | 'file';

/** geoBoundaries' administrative levels: the country, its first and second divisions. */
export type GeoBoundariesLevel = 'ADM0' | 'ADM1' | 'ADM2';

/**
 * A study area a project can be built on: Colombia from DANE, a country from
 * the engine's Natural Earth 10m set, or an uploaded outline. A country with
 * an ISO code can also be built at geoBoundaries detail, which is a choice
 * made on the country rather than a row of its own.
 */
export interface Mesh {
  id: string;
  label: string;
  continent: string;
  /** ISO 3166-1 alpha-3, where the dataset has one. Norway and France do not. */
  iso: string;
  /** Every name and code this row answers to, joined: what the filter matches. */
  search: string;
  source: MeshSource;
  /** The Natural Earth code (ADM0_A3) the engine is given. */
  country: string;
  /** geoBoundaries is keyed by ISO3, so only a country with one offers it. */
  geoboundaries: boolean;
  /** The one to pick for work in Colombia. */
  recommended: boolean;
  hasSea: boolean;
  /** An upload's own description; empty or absent for the rest. */
  format?: string;
  featureCount?: number | null;
  /** Its columns of text or whole numbers, any of which can name each feature. */
  columns?: string[];
  /**
   * Those that can also code each one: a value for every feature and none
   * repeated. Only these are offered as the code; picking another is refused.
   */
  codeColumns?: string[];
  /** The columns that look like a name and a code. */
  nameField?: string;
  codeField?: string;
  /** What was assumed, or will be left out, when it arrived. */
  notes?: string[];
}

/* ── project data + processing ─────────────────────────────────────────── */

/** The result of asking the server to open a native folder dialog. */
export interface PickedFolder {
  path: string | null;
  /** Set when no dialog could be opened, so the UI can say why. */
  unavailable: string | null;
  /** No dialog exists here at all (Docker): use the in-app browser. */
  browse?: boolean;
}

/** One level of the in-app folder browser. */
export interface FolderListing {
  path: string;
  /** Null at the top of what can be browsed. */
  parent: string | null;
  folders: { name: string; path: string }[];
}

/**
 * One variable in the engine's input tree.
 *
 * The pipeline does not take a list of folders: it walks `<DATA_DIR>/in` and
 * reads each variable's dimension and code out of the path
 * (`in/09_regulatorio/REG_001/file.csv`). So this is not a record of what
 * someone added — it is what is actually there, and what will actually run.
 */
export interface InputVariable {
  /**
   * `<dimension>/<CODE>`, or deeper for a nested one
   * (`tec/TEC_001_t/TEC_001_sv003`): both its identity and where it lives.
   */
  id: string;
  dimension: string;
  /** The folder holding the dataset, which the master-table column is named after. */
  code: string;
  /** The folders between the dimension and the code (`TEC_001_t`), if any. */
  group: string;
  filename: string;
  /** GPKG, CSV, SHP… as the engine labels formats. */
  format: string;
  sizeBytes: number;
  fileCount: number;
  /** Where it was copied from. Empty for data put there by hand. */
  source: string;
  /** The source folder has moved. The copy still works, so this is a note. */
  sourceMissing: boolean;
  /** Set when the folder holds nothing the engine can read: it will be skipped. */
  problem: string;
  /**
   * Not a failure, but worth knowing: several datasets in one folder, which
   * the engine makes a column of each, named after the folder and the file.
   */
  note: string;
  /**
   * Results with no input behind them.
   *
   * The pipeline loads every `.h3.parquet` under `out/`, so one of these is
   * still a column in the master table and a leaf the model can score. They
   * come from an input deleted outside this app.
   */
  processedOnly: boolean;
  /**
   * How the engine fills this variable's empty hexagons while processing: a
   * chain of methods (`spatial, median`), a number, or `none`.
   */
  fill: string;
  /**
   * Where the fill applies: hexagons in a municipality, the rest, or both.
   * What is still empty after it is scored by the model's `absent`, which
   * is set in the model file, leaf by leaf.
   */
  fillDomain: FillDomain;
  /** True while those two are the default for its kind of file. */
  settingsDefault: boolean;
}

/** `land` is every hexagon in a municipality, `sea` the rest. */
export type FillDomain = 'all' | 'land' | 'sea';

/** A variable's fill, as the Data screen edits it. */
export interface VariableSettings {
  fill: string;
  fillDomain: FillDomain;
}

/** What removing a variable took away. */
export interface Removal {
  id: string;
  inputFiles: number;
  /**
   * Files deleted from `out/`. Non-zero means processed results went too —
   * which is the point: the engine rebuilds its database from `out/`, so a
   * variable whose output survived would come back on the next run.
   */
  outputFiles: number;
}

/** What adding a folder would copy, and where, worked out before it happens. */
/** One variable a folder of variables would add. */
export interface ImportCandidate {
  /** The folder to copy from. Several datasets in one folder share it. */
  source: string;
  /** What to call it in the list: the folder it came from, or the file. */
  label: string;
  filename: string;
  format: string;
  sizeBytes: number;
  files: string[];
  /** Suggested, and editable before anything is copied. */
  code: string;
  /** Why this one cannot be added. The others still can. */
  problem: string;
  /**
   * The folders it is filed under between the dimension and its code, kept
   * from where it came from (`TEC_001_t`). Empty for a flat one.
   */
  group: string;
  /** Suggested from the kind of file, and editable before it is added. */
  fill: string;
  fillDomain: FillDomain;
}

/** What adding a folder of variables did. */
export interface ImportOutcome {
  added: InputVariable[];
  failed: { source: string; code: string; problem: string }[];
}

export interface ImportPlan {
  source: string;
  filename: string;
  format: string;
  sizeBytes: number;
  /** The dataset, then any companion files that must travel with it. */
  files: string[];
  dimension: string;
  code: string;
  problem: string;
  /** Suggested from the kind of file, and editable before it is added. */
  fill: string;
  fillDomain: FillDomain;
  /**
   * Set when the folder holds several variables rather than one — subfolders
   * with a dataset each, or several datasets side by side. The single fields
   * above stay empty then, and these are what to show.
   */
  variables: ImportCandidate[];
}

export type ProcessingPhase = 'empty' | 'processing' | 'done';

/** How one stage of the pipeline ended, or that it has not run. */
export type StageStatus = 'pending' | 'running' | 'ok' | 'skipped' | 'failed' | 'aborted';

/**
 * One step of the engine's pipeline.
 *
 * `number` is the step's number in the engine's own documentation, fractional
 * included — 10.5 and 12.5 were inserted between existing steps and keeping
 * their real numbers means a question about "step 11" has one answer in the
 * UI and in the engine's docs.
 */
export interface PipelineStage {
  number: number;
  key: string;
  label: string;
  status: StageStatus;
  /** The stage's own counts, in its own words. Empty until it reports. */
  detail: string;
  durationSeconds: number | null;
}

/** A run of the engine, as the backend sees it. */
export interface PipelineRun {
  projectId: string;
  status: 'starting' | 'running' | 'done' | 'failed' | 'aborted';
  /** The engine's id for the run, e.g. `2026-10-15_20-31_rf_001`. */
  executionId: string;
  /** 0–100, weighted by how long each stage takes rather than counting them. */
  percent: number;
  statusText: string;
  stages: PipelineStage[];
  startedAt: number;
  finishedAt: number | null;
  error: string;
  hexagonCount: number | null;
  /**
   * Input files the engine skipped or failed on and carried on past.
   *
   * These matter more than they look: the engine deliberately does not abort
   * a run over one damaged file, so it can finish successfully with variables
   * missing. A run that says "done" with a non-zero count here did not do
   * everything it was asked to.
   */
  skippedFiles: number;
  erroredFiles: number;
  /**
   * Whether this run clears the engine's per-project tables first, and why.
   *
   * The pipeline has one database and nothing in it is scoped to a project,
   * so switching projects — or removing a variable — means the previous
   * rows have to go before new ones are loaded.
   */
  reset: boolean;
  resetReason: string;
  /** The H3 master is being rebuilt too: minutes rather than seconds. */
  rebuildEverything: boolean;
  /** The tail of the engine's output, for when something goes wrong. */
  logTail: string[];
  /** The engine's own report of the run, once it has ended. */
  report: RunReport | null;
}

/**
 * The engine's final report of a run (`logs/<id>/run_report.yaml`).
 *
 * `with_errors` is a run that exited cleanly but whose results the engine
 * itself flags (a leaf with no column, hexagons left without a value),
 * which no exit code says.
 */
export interface RunReport {
  status: 'ok' | 'failed' | 'with_errors' | string;
  path: string;
  duration: string;
  /** The first few, as `script: message`. The file has every one. */
  errors: string[];
  errorCount: number;
  warningCount: number;
}

/** One file a model run wrote. */
export interface RunFile {
  /** Relative to the run's folder. */
  path: string;
  sizeBytes: number;
  kind: 'report' | 'table' | 'map' | 'archive' | 'other';
}

/**
 * Whether the engine can be driven at all.
 *
 * Every reason it cannot be is something only the user can fix — Docker not
 * running, WSL integration switched off, the pipeline checked out somewhere
 * else — so the problems come back as sentences to show rather than a flag.
 */
export interface PipelineReadiness {
  ready: boolean;
  pipelineDir: string;
  /** The folder the engine processes when a project does not choose one. */
  dataDir: string;
  /**
   * Whether each project can keep its data in its own folder.
   *
   * False on a pipeline checkout whose `run_full.sh` assigns over the
   * `DATA_DIR` it is given — there, a project has to point at `dataDir`.
   */
  perProjectData: boolean;
  pipelineFound: boolean;
  dockerAvailable: boolean;
  composeAvailable: boolean;
  appRunning: boolean;
  dbRunning: boolean;
  problems: string[];
}

/* ── the layer tree ────────────────────────────────────────────────────── */


/**
 * One entry in what the engine rendered.
 *
 * The model side is flat: the whole model, then one map per criterion. The
 * input side is one level deep — a folder per dimension holding the
 * variables in it, which is how they sit on disk and the only way sixty of
 * them are findable.
 */
/** A column the engine could take as a file's value, with the first value it found. */
export interface ValueColumnCandidate {
  name: string;
  dtype: string;
  sample: string | number | boolean | null;
}

/**
 * A file with several value columns, as the engine's own check sees it. The
 * engine will not transform it until one is chosen (`needsChoice`).
 */
export interface ValueColumnSource {
  /** The variable on the Data screen (`soc/SOC_028_s`). */
  variableId: string;
  /** The engine's key for it in `value_columns`. */
  code: string;
  /** Relative to the project's `in/`. */
  path: string;
  file: string;
  layer: string | null;
  geoColumns: string[];
  candidates: ValueColumnCandidate[];
  needsChoice: boolean;
  chosen: string | null;
  /** The engine's own reason (Spanish), when it has one. */
  error: string | null;
  /** Built by the engine itself, with a column chosen there: nothing to choose. */
  fixedBy: string | null;
}

export interface ValueColumnsState {
  /** False when the engine's check could not be run; `error` says why. */
  available: boolean;
  error: string;
  sources: ValueColumnSource[];
}

/**
 * A variable the engine could not finish.
 *
 * The run only ever reported a count — "4 files could not be processed" —
 * which named nothing and was gone by the next run. The engine writes the
 * reason into the folder where the output should have been, so this is read
 * from there and survives a reload.
 */
export interface VariableProblem {
  /** `<dimension>/<CODE>`, the same id the Data screen uses. */
  id: string;
  dimension: string;
  code: string;
  /**
   * `error` when the engine said so, `unfinished` when it just stopped,
   * `missing` when it was in the last run and left nothing at all, and
   * `notBuilt` when the engine's corrections step (10.5) was to build it and
   * did not.
   */
  status: 'error' | 'unfinished' | 'missing' | 'notBuilt';
  /** The stage it stopped at, in the engine's own word for it. */
  stage: string;
  /** And in English. */
  stageLabel: string;
  /**
   * The engine's own reason, as it wrote it. Spanish, because that is what
   * it says — translating it would be inventing detail.
   */
  reason: string;
  /** The file it was reading. */
  source: string;
  executionId: string;
  /** `memory` when that run lost worker processes to the system. */
  cause?: string;
}

/** One engine stage that lost worker processes to the system. */
export interface KilledStage {
  script: string;
  label: string;
  /** Files it gave up on because of it. */
  failed: number;
  /** How many it read at once, when its log says. */
  workers: number | null;
  /** The engine setting that lowers that. */
  workersSetting: string | null;
}

/** The last run lost files to the system killing the engine's processes. */
export interface MemoryCrash {
  executionId: string;
  stages: KilledStage[];
  /** The engine's memory as set now. */
  memoryLimit: string;
  /** Engine settings worth changing, in the order to try them. */
  settings: string[];
}

export interface LayerNode {
  /** Unique across the whole tree; this is the selection key and the URL key. */
  id: string;
  label: string;
  /**
   * The variable's code, on the rows that have one.
   *
   * The label comes from the file the engine processed, which is whatever it
   * happened to be called. The code is what the model file and the master
   * table know it by, so it is the one to find a variable with.
   */
  code?: string;
  /** One line of plain-language context, shown over the map. */
  description?: string;
  /**
   * False when the engine produced no document for this node, e.g. a grouping
   * that exists only to hold children. Such a row still opens, but selecting
   * it shows nothing.
   */
  /**
   * The variables under a dimension. Only the input side has them, and only
   * one level: a dimension is a folder, and a folder is not a layer.
   */
  children?: LayerNode[];
  hasDocument: boolean;
  /** The file behind this layer, so the frame can name what is on screen. */
  filename?: string;
  /**
   * False when the pipeline logged a problem for this layer.
   *
   * A rendered layer can still have failed: the pipeline deliberately carries
   * on past a bad file rather than losing a long run, so its presence is not
   * proof it is sound.
   */
  ok?: boolean;
}

/** Which side of the project the map sidebar is showing. */
export type MapMode = 'input' | 'model';

/**
 * Everything the engine rendered for a project.
 *
 * Kept as one response because the engine generates it in a single pass, and
 * because the UI needs all of it to decide what to show first.
 *
 * The two sides are shaped differently on purpose. The model is hierarchical —
 * a variable can be built from other variables — so it arrives as a tree. The
 * inputs are one uploaded folder per variable, so they are flat and stay flat.
 */
export interface LayerTree {
  model: {
    /**
     * The single document holding the whole model. There is only ever one:
     * it already contains everything in one place.
     */
    combined: LayerNode;
    /** The model's variables, nested wherever one is composed of others. */
    variables: LayerNode[];
  };
  /** The uploaded variables, one per folder. Never nested. */
  inputs: LayerNode[];
}

/* ── model (the tunable YAML) ──────────────────────────────────────────── */

/* ── the model file's own shape ─────────────────────────────────────────── */

/**
 * How a leaf's values become a score from 1 to 5.
 *
 * These are the engine's, from the `leaf_score` dispatch in
 * `MCDA/engine/mcda_score.py` — not a set this app invented:
 *
 * - `range` — your own cuts, `bins` of `[from, to, score]`, read as
 *   `(from, to]`. `null` is unbounded.
 * - `map` — an exact value to a score, for categories.
 * - `direct` — the value already is a 1-5 score.
 * - `minmax` — the range present in the data, stretched onto 1-5.
 * - `zscore` — the same, around the mean: z of -2..2 becomes 1..5.
 */
export type LeafType = 'range' | 'map' | 'direct' | 'minmax' | 'zscore';

/** Which half of the country a leaf covers. The sea and the land score apart. */
export type Site = 'both' | 'onshore' | 'offshore';

/**
 * One variable being scored.
 *
 * Read out of the file for the diagram to draw, so every field is what the
 * text says rather than what it should say — a missing weight stays null
 * instead of becoming a default, because the diagram's job is to show what
 * is written.
 */
export interface ModelLeaf {
  /** The engine's label for it, hyphenated: `SOE-001`. */
  code: string;
  /** The master-table column holding the values. This is what gets scored. */
  column: string;
  site: Site;
  type: LeafType;
  /** Its share of the subgroup, or null when the file does not say. */
  weight: number | null;
  /** Cuts on a `range` leaf, entries on a `map` one. Zero for the rest. */
  steps: number;
  /** `direction: cost` — a high value scores low. */
  inverted: boolean;
  /** The score of a hexagon with no value for it, when the file sets one. */
  absent: number | null;
}

/** A group of leaves that answer the same question. */
export interface ModelSubgroup {
  key: string;
  /** The readable name, when the file gives one. */
  name: string;
  weight: number | null;
  /** `agg: min`: the worst leaf decides, rather than the average. */
  worstWins: boolean;
  /** What a hexagon the variable does not cover scores, when it sets that. */
  absent: number | null;
  /** It normalizes its own spread instead of averaging weighted leaves. */
  normalized: boolean;
  leaves: ModelLeaf[];
}

export interface ModelCriterion {
  key: string;
  name: string;
  weight: number | null;
  subgroups: ModelSubgroup[];
}

/**
 * The whole model, as the diagram reads it.
 *
 * Zoning is counted rather than detailed: it does not score anything, it
 * rules hexagons out, so it belongs in the caption and not in the tree.
 */
export interface ModelConfig {
  criteria: ModelCriterion[];
  /** Columns whose mere presence excludes a hexagon. */
  excludedColumns: number;
  /** Rules excluding by a threshold on a continuous variable. */
  excludedThresholds: number;
  /** Codes kept whatever else is dropped. */
  prioritized: number;
}


/**
 * One past run of the model.
 *
 * Every Apply writes another whole set of rendered maps — the model, each
 * criterion, each subcriterion — and nothing removes them, while only the
 * newest is ever drawn.
 */
export interface ModelRun {
  id: string;
  sizeBytes: number;
  /** Seconds since the epoch, from the folder itself. */
  modifiedAt: number;
  /** The one the map draws. Every other run is unreachable from the app. */
  current: boolean;
  documentCount: number;
  /**
   * The engine's verdict from the run's own `run_report.yaml`: ok, failed or
   * with_errors. Empty for runs older than the report.
   */
  status: string;
  errorCount: number;
}

/** What a clean-up took away. */
export interface ModelRunsRemoval {
  removed: string[];
  freedBytes: number;
  /** Asked for but not there. Not an error — the outcome is the one wanted. */
  missing: string[];
}

/** One thing wrong with the model file. */
export interface ModelIssue {
  message: string;
  /** 1-based, when the parser gives a position. */
  line: number | null;
  column: number | null;
  /**
   * `error` when the engine would crash on this or quietly drop the leaf;
   * `warning` when it runs anyway but probably not as meant. The engine only
   * warns about its own config, so neither kind blocks Apply — only YAML that
   * does not parse does.
   */
  severity: 'error' | 'warning';
}

/**
 * The model file as it sits on disk.
 *
 * The text is what was typed — comments, spacing and key order intact. It is
 * never round-tripped through a parser on the way to or from the editor,
 * because that would quietly rewrite someone's file.
 */
export interface ModelFile {
  /** Absolute path on the machine running the server. */
  path: string;
  text: string;
  /** True when the file did not exist and was seeded with the default. */
  created: boolean;
  /** The document does not parse. */
  syntaxErrors: ModelIssue[];
  /** It parses, but does not describe a model the engine could run. */
  structureErrors: ModelIssue[];
}

export interface ModelExample {
  id: string;
  title: string;
  blurb: string;
  /**
   * Where the snippet belongs. A `criterion` block is a list item and goes at
   * the end of `criteria:`; a `top` block is its own key and goes at the end
   * of the file. Pasting either in the other's place would not parse, which
   * is why this is carried rather than guessed from the text.
   */
  scope: 'criterion' | 'top';
  /** Shown in the dialog, and inserted into the editor verbatim. */
  yaml: string;
}

/* ── advanced settings ─────────────────────────────────────────────────── */

/**
 * The engine knobs a project carries.
 *
 * Two of them. There used to be a `pipelineVersion` as well, offering a
 * choice between three invented version strings for a thing the engine does
 * not have.
 */
/** The pair a person actually chooses. The rest of the settings are readouts. */
export type Resolutions = Pick<ProjectSettings, 'processingResolution' | 'mapResolution'>;

/**
 * Switches passed to the engine with every run of the project. Off unless
 * turned on: each costs disk or time, and none changes a result.
 */
export interface ProjectOptions {
  /** The master table as CSV too (`EXPORT_CSV`). Gigabytes on a real project. */
  masterCsv: boolean;
  /** The model's criteria and subcriteria tables as CSV too (`MCDA_TABLES_CSV`). */
  modelTablesCsv: boolean;
  /** Hold off sleep while a run is going (`KEEP_AWAKE`). */
  keepAwake: boolean;
  /** Each model run also writes the statistics of its scores (`MCDA_STATS_CSV`). */
  scoreStatsCsv: boolean;
  /** The H3 code of the hexagon under the cursor in every map's tooltip (`MAP_TOOLTIP_H3`). On by default. */
  mapTooltipH3: boolean;
}

export interface ProjectSettings {
  /**
   * H3 resolution the engine converts the source data at. This is the
   * resolution the values are actually computed and stored at, so changing it
   * rebuilds the whole master table and reprocesses everything.
   */
  processingResolution: number;
  /**
   * H3 resolution the engine draws its maps at. Kept separate from the
   * processing resolution so a heavy mesh can be drawn at a coarser, faster
   * grid without recomputing anything — changing it only redraws.
   *
   * Finer than `processingResolution` shows no more detail, because none was
   * computed.
   */
  mapResolution: number;
  /** Shown, not offered: the engine works in WGS 84 throughout. */
  coordinateSystem: string;
  /**
   * True while this project has never set them, and is following whatever
   * the engine's own `.env` is configured with. Worth saying on screen: the
   * numbers are real either way, but nobody here chose them.
   */
  followingEngine: boolean;
  /**
   * Whether anything has been processed yet.
   *
   * Changing a resolution only matters if there are results sitting at the
   * old one. On an empty project it is just a choice.
   */
  hasResults: boolean;
  /**
   * The switches. Apart from the resolutions: saving them does not pin the
   * resolutions, which is what `followingEngine` is about.
   */
  options: ProjectOptions;
}

/**
 * Whether the model's last run still describes the data, strongest first:
 * `rerun` (a scored column changed, or the model file did), `remask` (only
 * exclusions), `alerts_only`, `informative_only` (only leaves weighted zero),
 * `up_to_date`. And `never_run`, and `unknown` when the engine has not
 * checked yet.
 */
export type ModelStatusLevel =
  | 'rerun'
  | 'remask'
  | 'alerts_only'
  | 'informative_only'
  | 'up_to_date'
  | 'never_run'
  | 'unknown';

/** A master-table column that changed, and what it is to the model. */
export interface ModelChangedColumn {
  column: string;
  /** score, exclusion, alert, informative or unused. */
  role: string;
  /** The leaves reading it, by code. */
  leaves: string[];
}

export interface ModelStatus {
  status: ModelStatusLevel;
  /** What the engine's own check says, or empty without one. */
  engineStatus: string;
  /** The model file differs from the one the last run used. */
  configChanged: boolean;
  /** The newest run, which the map draws. */
  lastRun: string;
  /** When the engine last checked, and against which processing run's master. */
  checkedAt: string;
  masterRun: string;
  changed: ModelChangedColumn[];
  /** In a sentence. */
  reason: string;
}

/** H3 defines resolutions 0 (coarsest) through 15 (finest). */
export const MIN_H3_RESOLUTION = 0;
export const MAX_H3_RESOLUTION = 15;

/** Path into the variable tree: child indices from the root down. */
export type ModelPath = number[];


/* ── the engine's own configuration (its .env) ─────────────────────────── */

export type EngineSettingKind =
  | 'int'
  | 'float'
  | 'flag'
  | 'dockerSize'
  | 'pgSize'
  | 'pgDuration'
  | 'choice'
  | 'path'
  | 'text';

/** One setting of the engine's `.env`: what it is now and by default. */
export interface EngineSetting {
  key: string;
  label: string;
  description: string;
  kind: EngineSettingKind;
  choices: string[];
  minimum: number | null;
  maximum: number | null;
  /** Blank allowed: the engine works it out (the workers of a stage). */
  optional: boolean;
  /** Why it is shown and not offered; empty when it can be changed. */
  readOnly: string;
  /** The password: never sent, only whether it is set. */
  secret: boolean;
  value: string;
  isSet: boolean;
  /** The engine's default; empty for one that is off or worked out by default. */
  default: string;
  isDefault: boolean;
}

export interface EngineSection {
  title: string;
  /** When a change here takes effect. */
  applies: string;
  settings: EngineSetting[];
}

export interface EngineConfig {
  envFile: string;
  envExists: boolean;
  sections: EngineSection[];
}

/** What deleting a project would remove (GET /api/projects/{id}/removal). */
export interface ProjectRemovalPlan {
  /** The folder the project was created on. It stays. */
  folder: string;
  /** The folders inside it that this app and the engine made, which go. */
  folders: string[];
  /** The project's own database in the engine, which goes. */
  database: string;
  /** Why the folders are kept, when they are (another project uses the folder). */
  keepFoldersReason: string;
}

/** What deleting a project removed (DELETE /api/projects/{id}). */
export interface ProjectRemovalResult {
  removedFolders: string[];
  keptFolders: string[];
  database: string;
  databaseDropped: boolean;
  problems: string[];
}
