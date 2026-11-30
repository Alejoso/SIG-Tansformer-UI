import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../../api';
import { useApp } from '../../state/app-context';
import type {
  ImportCandidate,
  ImportPlan,
  InputVariable,
  MemoryCrash,
  ValueColumnSource,
  ValueColumnsState,
  VariableProblem,
  VariableSettings,
  PipelineRun,
  PipelineStage,
} from '../../types';
import { Dialog } from '../ui/Dialog';
import { RunReportLine } from '../variables/RunReportLine';
import { VariableSettingsFields } from '../variables/VariableSettingsFields';
import { ValueColumnSelect } from '../variables/ValueColumnSelect';
import { sourceLabel } from '../../lib/value-columns';
import { describeSettings, settingsOf } from '../../lib/variable-settings';
import { formatSize } from '../../lib/format';
import * as modelRun from '../../lib/model-run';
import { runOutcome } from '../../lib/run-outcome';
import { FolderBrowser } from '../ui/FolderBrowser';
import { Icon } from '../ui/Icon';
import { EngineSettingsDialog } from './EngineSettingsDialog';
import { SettingsDialog } from './SettingsDialog';

/* The mockup said "up to ten", and that was right when the list was a record
   of folders someone had pointed at. It is now the engine's input tree, which
   already holds twelve here and has no limit of its own — so a cap would do
   nothing but refuse real data. The count is shown; nothing is blocked. */

/** Chosen in the dimension list to type a new one instead of picking. */
const NEW_DIMENSION = '\u0000new';

/*
 * What the server will make of a typed dimension and code.
 *
 * Cosmetic only — `inputs.py` normalises for real, and is the authority. This
 * exists so the "Copied to…" line shows the path that will actually be
 * created rather than the keystrokes: files are named `SOE-001.gpkg` and
 * folders `10-Socioeconomico`, while the engine reads `SOE_001` under
 * `10_socioeconomico`, and silently landing somewhere other than what was
 * previewed is worse than not previewing at all.
 */
/**
 * A folder name as the engine's lint leaves it, the same as `engine_name` on
 * the server (a copy of `sanitize_name` in the engine's
 * `app/tools/lint_filenames.py`): no accents, `&` and `@` spelled out,
 * anything else that is not a letter or digit one underscore, all lower case,
 * and then a leading `abc_123` back in capitals. A dot is an underscore here,
 * as on the server, so the result is the same before and after the lint.
 */
const engineFolderName = (name: string): string => {
  const base = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\./g, '_')
    .toLowerCase()
    .replace(/&/g, ' y ')
    .replace(/@/g, ' at ')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return base.replace(/^[a-z]{3}_[0-9]{3}(?=_|$)/, (code) => code.toUpperCase());
};

const canonicalDimension = (name: string): string => engineFolderName(name);

const canonicalCode = (raw: string): string => {
  const cleaned = engineFolderName(raw);
  // The tail is kept, in lower case as the lint leaves it: `SOE_001_poblacion`
  // is a code the engine reads, and the server's `normalise_code` does the
  // same. This only previews where the variable will land, so the two have
  // to agree.
  const match = /^([A-Za-z]{3})_?([0-9]{1,3})(?:_(.+))?$/.exec(cleaned);
  if (!match) return cleaned;
  const base = `${match[1].toUpperCase()}_${match[2].padStart(3, '0')}`;
  return match[3] ? `${base}_${match[3].toLowerCase()}` : base;
};

/** Where a variable lands under its dimension: its group, if any, then its code. */
const landing = (group: string, code: string): string =>
  group ? `${group}/${canonicalCode(code)}` : canonicalCode(code);

/**
 * What this run is doing differently, if anything.
 *
 * Most runs reuse the H3 master and only load what changed, which takes
 * under a minute. The ones that clear the database first, or rebuild the
 * master, take considerably longer — and without a word about it that reads
 * as the app being slow at random rather than doing more work.
 */
function runNote(run: PipelineRun): string {
  if (run.rebuildEverything) {
    return 'Rebuilding the H3 master as well as your data — this takes several minutes.';
  }
  if (run.reset && run.resetReason) {
    return `Reloading this project's database from its converted files, because ${run.resetReason}.`;
  }
  return 'Loading what changed. Data is locked until it finishes.';
}

/** `1m 04s`, `12s` — how long a run took, from its own timestamps. */
function formatDuration(run: { startedAt: number; finishedAt: number | null }): string {
  const seconds = Math.max(0, Math.round((run.finishedAt ?? Date.now() / 1000) - run.startedAt));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

/**
 * One step of the engine's pipeline.
 *
 * Both the numbers and the skips are shown rather than tidied away. A step
 * that says "skipped — already up to date" is the engine explaining why a
 * fifteen-minute job finished in two, and without it the run looks like it
 * silently did nothing.
 */
function StageRow({ stage }: { stage: PipelineStage }) {
  const mark =
    stage.status === 'running' ? (
      <Icon name="spinner" size={13} color="var(--color-accent)" className="spin" />
    ) : stage.status === 'ok' ? (
      <Icon name="check" size={13} color="var(--color-accent-2-800)" strokeWidth={3} />
    ) : stage.status === 'failed' ? (
      <Icon name="close" size={13} color="var(--color-accent-700)" strokeWidth={3} />
    ) : (
      <span className="stage-dot" />
    );

  return (
    <li className={`stage-row is-${stage.status}`}>
      <span className="stage-mark">{mark}</span>
      <span className="stage-label">{stage.label}</span>
      <span className="stage-detail muted-55">
        {stage.status === 'skipped' && (stage.detail || 'Skipped')}
        {stage.status === 'aborted' && 'Not run'}
        {(stage.status === 'ok' || stage.status === 'failed') && stage.detail}
      </span>
      {stage.durationSeconds != null && (
        <span className="stage-time muted-55">{Math.round(stage.durationSeconds)}s</span>
      )}
    </li>
  );
}

export function DataScreen() {
  const { project, goTo, showHints, showToast } = useApp();
  const [showSettings, setShowSettings] = useState(false);
  const projectId = project?.id ?? '';

  /** What the engine will actually read, straight from its input tree. */
  const [variables, setVariables] = useState<InputVariable[]>([]);
  const [dimensions, setDimensions] = useState<string[]>([]);
  /** The engine run, straight from the backend. Null until one is started. */
  const [run, setRun] = useState<PipelineRun | null>(null);
  const [showComplete, setShowComplete] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [starting, setStarting] = useState(false);
  /** Why the engine cannot be driven, when it cannot. */
  const [blocked, setBlocked] = useState<string[]>([]);
  /** Expanded by default while running: the stage list is the interesting part. */
  const [showStages, setShowStages] = useState(true);

  /**
   * Variables the engine could not finish, with the reason it gave.
   *
   * Read off disk, so this is what is wrong with the project right now
   * rather than what the last run happened to print — and it is still here
   * after a reload.
   */
  const [problems, setProblems] = useState<VariableProblem[]>([]);
  /**
   * The problems request failed, so `problems` is empty for want of an
   * answer rather than because nothing is wrong: the screen says it could
   * not check instead of reading that as "All done".
   */
  const [problemsUnknown, setProblemsUnknown] = useState(false);
  /** The last run lost files to the system killing the engine's workers. */
  const [memoryCrash, setMemoryCrash] = useState<MemoryCrash | null>(null);
  /** The reload the problems above came from: older ones predate the last run. */
  const [problemsToken, setProblemsToken] = useState(-1);
  const [engineSettingsOpen, setEngineSettingsOpen] = useState(false);

  /**
   * Files with several value columns, as the engine's own check sees them:
   * the ones it will not transform until a column is chosen, and the ones
   * that have one. Null until asked, or when the engine could not be.
   */
  const [valueColumns, setValueColumns] = useState<ValueColumnsState | null>(null);
  /** Asking the engine which files need a value column, before a run. */
  const [checkingColumns, setCheckingColumns] = useState(false);
  /**
   * The dialog before processing, when some files still need a value
   * column: what each was given, by `sourceKey`.
   */
  const [columnPrompt, setColumnPrompt] = useState<{
    sources: ValueColumnSource[];
    picks: Record<string, string>;
    error: string;
    saving: boolean;
  } | null>(null);
  /** The value columns being edited under a variable's row, by file. */
  const [columnDraft, setColumnDraft] = useState<Record<string, string>>({});

  /** The folder being added, and what the server would do with it. */
  const [draftPath, setDraftPath] = useState('');
  const [planned, setPlanned] = useState<{ path: string; result: ImportPlan } | null>(null);
  const [adding, setAdding] = useState(false);
  /** The folder dialog blocks this request for as long as it is open. */
  const [browsing, setBrowsing] = useState(false);
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);

  /** Where the new variable will go. Both are editable before adding. */
  const [dimension, setDimension] = useState('');
  const [newDimension, setNewDimension] = useState('');
  const [code, setCode] = useState('');
  const [addError, setAddError] = useState('');
  /**
   * Codes for a folder that holds several variables, keyed by where each
   * comes from.
   *
   * Kept apart from `code` rather than replacing it: the single case is the
   * one used constantly and has its own control, and folding both through
   * one list to save a branch would rewrite the part that works.
   */
  const [batchCodes, setBatchCodes] = useState<Record<string, string>>({});
  /** Rows the user has unticked. Everything else in the batch is coming. */
  const [batchSkipped, setBatchSkipped] = useState<Record<string, boolean>>({});
  /**
   * The fill for each row of a batch, once changed. A row not in here
   * keeps what the server suggested for its kind of file.
   */
  const [batchSettings, setBatchSettings] = useState<Record<string, VariableSettings>>({});
  /** The same for a single variable: null until changed from the suggestion. */
  const [singleSettings, setSingleSettings] = useState<VariableSettings | null>(null);
  /** The added variable whose fill is being edited, and the draft. */
  const [editing, setEditing] = useState<{ id: string; value: VariableSettings } | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  /**
   * Whether the dimension on screen is the user's choice rather than ours.
   *
   * Without this the server's suggestion wins forever: choosing "New
   * dimension…" leaves the name empty, an empty name is indistinguishable
   * from "nothing chosen yet", and the next plan — which arrives 350ms
   * later, about as long as it takes to move the mouse to the field —
   * suggests the dimension the project already has and puts it back. The
   * field vanished under the cursor.
   */
  const [dimensionTouched, setDimensionTouched] = useState(false);
  /**
   * The variable being removed, if any.
   *
   * Removal is not instant any more: results written by the pipeline belong
   * to root, so deleting them starts a container, which takes a few seconds.
   * Without this the row just sits there and the obvious thing to do is
   * click again.
   */
  /**
   * Dimensions opened or closed by hand. Anything not in here follows the
   * default below.
   */
  const [openDimensions, setOpenDimensions] = useState<Record<string, boolean>>({});

  const [removing, setRemoving] = useState<string | null>(null);

  /**
   * The dimension the new variable will go under.
   *
   * Declared here, above the effects, because the import plan depends on it:
   * the suggested code is the next free one *within a dimension*, so changing
   * the dimension has to re-ask.
   */
  const chosenDimension = dimension === NEW_DIMENSION ? newDimension.trim() : dimension;

  /** A row's identity: several datasets can share one source folder. */
  const rowKey = (candidate: ImportCandidate) => `${candidate.source}::${candidate.filename}`;

  const unwatch = useRef<(() => void) | null>(null);

  /** Bumped to reread the input tree after something changes it. */
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  /** Ask the engine again which files need a value column. */
  const refreshValueColumns = useCallback(async (): Promise<ValueColumnsState | null> => {
    if (!projectId) return null;
    try {
      const found = await api.getValueColumns(projectId);
      setValueColumns(found);
      return found;
    } catch {
      setValueColumns(null);
      return null;
    }
  }, [projectId]);

  // Apart from the list: it runs the engine's check, which takes a second or
  // a few, and the list should not wait for it.
  useEffect(() => {
    void refreshValueColumns();
  }, [refreshValueColumns, reloadToken]);

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    Promise.all([
      api.listInputs(projectId),
      api.listDimensions(projectId),
      api.listProblems(projectId).catch(() => null),
      api.getMemoryCrash(projectId).catch(() => null),
    ])
      .then(([list, dims, found, crash]) => {
        if (!live) return;
        setVariables(list);
        setDimensions(dims);
        setProblems(found ?? []);
        setProblemsUnknown(found === null);
        setMemoryCrash(crash);
        setProblemsToken(reloadToken);
        // Default to the dimension already in use, so the common case —
        // another variable alongside the others — needs no choice at all.
        // Not `|| ''`: a select whose value matches no option still *shows*
        // its first option, and changing nothing fires no event — so state
        // stayed empty, the new-dimension box never appeared and Add was
        // disabled with nothing saying why. With no dimensions yet, the only
        // option is "New dimension…", so that is what state must say.
        setDimension((current) => current || dims[0] || NEW_DIMENSION);
      })
      .catch((error: unknown) => {
        if (live) {
          showToast(error instanceof Error ? error.message : 'Could not read this project’s data');
          // Answered, if not well: the finish dialog says it could not check
          // rather than "Checking…" for good.
          setProblemsUnknown(true);
          setProblemsToken(reloadToken);
        }
      });
    return () => {
      live = false;
    };
  }, [projectId, reloadToken, showToast]);

  // Never leave the progress stream open behind us.
  useEffect(() => () => unwatch.current?.(), []);

  /**
   * A different folder is a different question: its dimension is suggested
   * afresh from its name rather than carried over from the last one.
   */
  useEffect(() => {
    setDimensionTouched(false);
    setNewDimension('');
  }, [draftPath]);

  /**
   * Ask the server what adding this folder would do, a beat after typing stops.
   *
   * A dry run rather than a plain existence check: copying into the engine's
   * tree is the one thing this screen does to a directory, so what will be
   * copied and where is shown before the button is pressed. The browser
   * cannot read an absolute path out of a file picker either way, so what is
   * in the box is just text until the server has looked at it.
   */
  useEffect(() => {
    const path = draftPath.trim();
    if (!path) return;

    let live = true;
    const timer = setTimeout(async () => {
      try {
        // Only a dimension the user picked is sent. Sending whatever the
        // control holds made the last one used (or the first one the project
        // had) stick to every folder after it: a `social/` folder went into
        // `ambiental` because that was on screen, not because anyone chose it.
        const result = await api.planImport(
          projectId,
          path,
          dimensionTouched ? chosenDimension : '',
        );
        if (!live) return;
        setPlanned({ path, result });
        // The server suggests the next free code for that dimension; keep
        // whatever the user has typed over it.
        setCode((current) => current || result.code);

        // A suggested dimension is only ever offered into an untouched
        // control. Once the choice is the user's it is theirs, including
        // the choice to be in the middle of typing a new one.
        if (dimensionTouched) return;
        if (!result.dimension) {
          setDimension(NEW_DIMENSION);
        } else if (dimensions.includes(result.dimension)) {
          setDimension(result.dimension);
        } else {
          // Not one of the existing ones, so it has to show as "New
          // dimension…" or the select and the state would disagree.
          setNewDimension((typed) => typed || result.dimension);
          setDimension(NEW_DIMENSION);
        }
      } catch {
        if (live) setPlanned(null);
      }
    }, 350);

    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftPath, projectId, dimension, dimensions, dimensionTouched]);

  /**
   * What the server said about the folder currently in the box.
   *
   * Tagged with the path it describes and compared during render, so a
   * cleared or edited box shows "checking" immediately rather than briefly
   * showing a verdict about the previous path.
   */
  const plan = planned?.path === draftPath.trim() ? planned.result : null;
  const checking = draftPath.trim().length > 0 && plan === null;

  /**
   * The screen's three states, derived from the run rather than tracked
   * alongside it — one source of truth means the buttons cannot disagree
   * with the progress bar.
   */
  const running = run?.status === 'starting' || run?.status === 'running';
  // A variable not finished yet while a run is going is one the run has not
  // reached: the per-variable fixes and the render come late, so mid-run every
  // variable they build would read as stopped partway. Only a finished run says so.
  // While a run is going, what has not finished yet is not a problem yet.
  const shownProblems = running ? problems.filter((p) => p.status === 'error') : problems;
  const shownCrash = running ? null : memoryCrash;
  /**
   * Files the engine named as having died even when read alone: the current
   * engine retries what a dead worker left behind one at a time, and says
   * which did not fit. An older one named none of them.
   */
  const namedMemory = shownProblems.filter((p) => p.status === 'error' && p.cause === 'memory');
  /** The memory advice shows for a crash in the last run, or for a file named as above. */
  const showMemory = shownCrash !== null || namedMemory.length > 0;
  /**
   * The settings to open on. Without the run's crash, from the reasons: the
   * engine names the stage's setting in each, as `(INGEST_WORKERS=1)`.
   */
  const memorySettings =
    shownCrash?.settings ??
    [
      'APP_MEM_LIMIT',
      ...namedMemory.flatMap((p) => /\(([A-Z0-9_]+)=1\)/.exec(p.reason)?.[1] ?? []),
    ].filter((key, index, all) => all.indexOf(key) === index);
  /** The biggest of what the crash cost, which is usually what caused it. */
  const crashVictims = showMemory
    ? shownProblems
        .filter((p) => p.cause === 'memory')
        .map((p) => ({ problem: p, size: variables.find((v) => v.id === p.id)?.sizeBytes ?? 0 }))
        .sort((a, b) => b.size - a.size)
    : [];
  const phase = running ? 'processing' : run?.status === 'done' ? 'done' : 'empty';
  /**
   * A model run counts as the engine being busy too.
   *
   * The server refuses a second run whatever starts it — one database, one
   * container — so without this the Process button would still look live
   * and answer with an error. Now that a model run does not hold the screen
   * it started on, this is the screen you are most likely to be on while
   * one is going.
   */
  const applying = modelRun.useModelRun();
  const modelRunning =
    applying?.projectId === projectId &&
    (applying.run.status === 'starting' || applying.run.status === 'running');
  const locked = running || modelRunning;
  /**
   * The problems are from after the run: the reload it triggers has come
   * back. Until then the list is the one from before it started.
   */
  const problemsCurrent = problemsToken === reloadToken;
  /**
   * What the finish dialog says: counted in variables this run left out,
   * from the problems list, and "Checking…" until that list is from after
   * the run (see `runOutcome`). The run's own `erroredFiles` is files, not
   * variables: when the engine runs out of memory every file left in its
   * pool counts, including ones whose results from an earlier run are still
   * there. It is only the fallback when the list could not be read.
   */
  const outcome = runOutcome(run, problemsUnknown ? null : problems, problemsCurrent);
  const { someFailed, failed: failedVariables, memory: memoryVictims } = outcome;
  /**
   * The variables, under the dimension each belongs to.
   *
   * Grouped here rather than by the server, which sends this screen a flat
   * list on purpose — it is the list of what is on disk, and this is the one
   * screen that can act on each of them.
   */
  const dimensionGroups = useMemo(() => {
    const groups = new Map<string, InputVariable[]>();
    for (const variable of variables) {
      const inside = groups.get(variable.dimension);
      if (inside) inside.push(variable);
      else groups.set(variable.dimension, [variable]);
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [variables]);

  /**
   * Open by hand, or by default when there is only one dimension to look at.
   *
   * The same rule as the map's sidebar: with several, the point of the
   * folders is seeing the dimensions, and opening one that is sixty deep
   * hides the rest.
   */
  const isDimensionOpen = (name: string) =>
    openDimensions[name] ?? dimensionGroups.length === 1;

  const toggleDimension = (name: string) =>
    setOpenDimensions((current) => ({ ...current, [name]: !isDimensionOpen(name) }));

  /**
   * Each variable's files with several value columns, one per file: the
   * layers of one file share its choice, as the engine keys it by file.
   */
  const columnSources = useMemo(() => {
    const byVariable = new Map<string, ValueColumnSource[]>();
    for (const source of valueColumns?.sources ?? []) {
      const list = byVariable.get(source.variableId) ?? [];
      const same = list.findIndex((other) => other.file === source.file);
      if (same < 0) list.push(source);
      else if (source.needsChoice) list[same] = source;
      byVariable.set(source.variableId, list);
    }
    return byVariable;
  }, [valueColumns]);

  /** True when the engine will leave one of the variable's files out until a column is chosen. */
  const needsColumn = (variableId: string) =>
    (columnSources.get(variableId) ?? []).some((source) => source.needsChoice);

  /** `TEC_008_at` alone, or `vias.shp: tipo, datos.xlsx: total` for a folder of several. */
  const chosenColumns = (variableId: string): string => {
    const chosen = (columnSources.get(variableId) ?? []).filter((source) => source.chosen);
    if (chosen.length === 0) return '';
    if (chosen.length === 1 && (columnSources.get(variableId) ?? []).length === 1) {
      return chosen[0].chosen ?? '';
    }
    return chosen.map((source) => `${source.file}: ${source.chosen}`).join(', ');
  };

  /** Open a variable's settings, its value columns as they are stored. */
  const openEditor = (variable: InputVariable) => {
    setSettingsError('');
    setEditing({ id: variable.id, value: settingsOf(variable) });
    setColumnDraft(
      Object.fromEntries(
        (columnSources.get(variable.id) ?? []).map((source) => [source.file, source.chosen ?? '']),
      ),
    );
  };

  /**
   * From a problem to its fix: open the variable's dimension and its
   * settings, where the value column is chosen, and bring them into view.
   */
  const openColumnFix = (variableId: string) => {
    const variable = variables.find((v) => v.id === variableId);
    if (!variable) return;
    setOpenDimensions((current) => ({ ...current, [variable.dimension]: true }));
    openEditor(variable);
    window.setTimeout(() => {
      document
        .querySelector('.variable-settings-editor')
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 60);
  };

  /** Variables whose folder is not one readable dataset — the engine will skip them. */
  const unreadable = variables.filter((v) => v.problem && !v.processedOnly);
  /** Results with no input: the engine still loads them, so they are worth seeing. */
  const orphaned = variables.filter((v) => v.processedOnly);
  /** The rows of a folder that holds several variables, if it does. */
  const batch = plan?.variables ?? [];
  /** The ones that are actually coming: readable, and not unticked. */
  const batchWanted = batch.filter(
    (candidate) => !candidate.problem && !batchSkipped[rowKey(candidate)],
  );
  const batchDuplicates = (() => {
    const seen = new Map<string, number>();
    for (const candidate of batchWanted) {
      const key = canonicalCode(batchCodes[rowKey(candidate)] ?? candidate.code);
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return new Set([...seen].filter(([, n]) => n > 1).map(([key]) => key));
  })();

  const canAdd =
    !locked &&
    plan !== null &&
    !plan.problem &&
    Boolean(chosenDimension) &&
    (batch.length > 0
      ? batchWanted.length > 0 &&
        batchDuplicates.size === 0 &&
        batchWanted.every((candidate) => (batchCodes[rowKey(candidate)] ?? candidate.code).trim())
      : Boolean(code));

  /**
   * Copy the chosen folder into the project as a variable.
   *
   * The server does the copying — the browser never sees the files — and
   * refuses anything it cannot place, so its message is shown as-is rather
   * than reduced to "could not add".
   */
  /**
   * Copy a whole folder of variables in, and say what happened to each.
   *
   * One request: the server does them in order and reports per variable, so
   * a folder with one bad member still adds the rest and names the one to
   * look at. Doing it here, one call per row, would show the same thing
   * half-done if the page were closed in the middle.
   */
  const addBatch = async () => {
    if (!canAdd) return;
    setAdding(true);
    setAddError('');
    try {
      const outcome = await api.addInputs(
        projectId,
        chosenDimension,
        batchWanted.map((candidate) => ({
          source: candidate.source,
          code: batchCodes[rowKey(candidate)] ?? candidate.code,
          filename: candidate.filename,
          group: candidate.group,
          ...(batchSettings[rowKey(candidate)] ?? settingsOf(candidate)),
        })),
      );
      reload();
      if (outcome.added.length) {
        setOpenDimensions((current) => ({ ...current, [chosenDimension]: true }));
        setDraftPath('');
        setPlanned(null);
        setBatchCodes({});
        setBatchSkipped({});
        setBatchSettings({});
        setDimensionTouched(false);
      }
      if (outcome.failed.length) {
        setAddError(
          `Added ${outcome.added.length} of ${outcome.added.length + outcome.failed.length}. ` +
            outcome.failed.map((f) => `${f.code}: ${f.problem}`).join(' · '),
        );
      } else {
        showToast(
          `${outcome.added.length} variable${outcome.added.length === 1 ? '' : 's'} added`,
        );
      }
    } catch (error) {
      setAddError(error instanceof Error ? error.message : 'Could not add that folder');
    } finally {
      setAdding(false);
    }
  };

  const addVariable = async () => {
    if (!canAdd) return;
    setAdding(true);
    setAddError('');
    try {
      const added = await api.addInput(
        projectId,
        draftPath,
        chosenDimension,
        code,
        singleSettings ?? (plan ? settingsOf(plan) : undefined),
      );
      setDraftPath('');
      setPlanned(null);
      setCode('');
      setSingleSettings(null);
      setNewDimension('');
      setDimension(added.dimension);
      setDimensionTouched(false);
      // Open the dimension it went into: a variable added into a shut
      // folder has nowhere to appear, and "did that work?" is the next
      // question.
      setOpenDimensions((current) => ({ ...current, [added.dimension]: true }));
      reload();
      showToast(`${added.filename} added as ${added.id}`);
    } catch (error) {
      setAddError(error instanceof Error ? error.message : 'Could not add that folder');
    } finally {
      setAdding(false);
    }
  };

  const browse = async () => {
    setBrowsing(true);
    try {
      const picked = await api.pickFolder(draftPath);
      if (picked.path) setDraftPath(picked.path);
      // No dialog here at all (Docker): browse in the app instead.
      else if (picked.browse) setFolderBrowserOpen(true);
      else if (picked.unavailable) showToast(picked.unavailable);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not open a folder chooser');
    } finally {
      setBrowsing(false);
    }
  };

  /**
   * Take a variable out of the project, input and results together.
   *
   * The confirmation says so in those words. The results have to go — the
   * engine rebuilds its database from `out/`, so a variable whose output
   * survived would come back on the next run — but deleting someone's
   * processed data on a button called "remove" is not something to do
   * quietly.
   */
  const removeVariable = async (variable: InputVariable) => {
    const sure = window.confirm(
      `Remove ${variable.id} from this project?\n\n` +
        `This deletes the project's copy of ${variable.filename} and anything the ` +
        'engine made from it — its hexagons and its map. It leaves the master table ' +
        'and the model on the next run.\n\n' +
        `${variable.source ? 'The folder it was copied from is not touched.' : ''}`,
    );
    if (!sure) return;
    setRemoving(variable.id);
    try {
      const gone = await api.removeInput(projectId, variable.id);
      reload();
      showToast(
        gone.outputFiles > 0
          ? `${gone.id} removed, with ${gone.outputFiles} processed file${gone.outputFiles === 1 ? '' : 's'}`
          : `${gone.id} removed`,
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not remove it');
    } finally {
      setRemoving(null);
    }
  };

  // A different folder is a different file: its suggestion replaces any
  // fill chosen for the previous one.
  useEffect(() => {
    setSingleSettings(null);
    setBatchSettings({});
  }, [draftPath]);

  /**
   * Save an added variable's fill. It takes effect on the next
   * run: what was already processed keeps the fill it was made with.
   */
  const saveSettings = async (variable: InputVariable, value: VariableSettings | null) => {
    setSavingSettings(true);
    setSettingsError('');
    try {
      // The value columns first: a column the engine would not take stops
      // here, with its reason, before anything else is saved.
      let columnsChanged = false;
      for (const source of columnSources.get(variable.id) ?? []) {
        if (source.fixedBy) continue;
        const wanted = columnDraft[source.file] ?? '';
        if (wanted === (source.chosen ?? '')) continue;
        if (wanted) await api.chooseValueColumn(projectId, variable.id, wanted, source.file);
        else await api.clearValueColumn(projectId, variable.id, source.file);
        columnsChanged = true;
      }
      if (columnsChanged) void refreshValueColumns();
      const saved = value
        ? await api.saveVariableSettings(projectId, variable.id, value)
        : await api.resetVariableSettings(projectId, variable.id);
      setVariables((current) => current.map((v) => (v.id === saved.id ? saved : v)));
      setEditing(null);
      showToast(
        value
          ? `${variable.id}: saved. Process again for it to take effect.`
          : `${variable.id}: back to the defaults`,
      );
    } catch (error) {
      // The server's reason, as it says it: it names the method or the score
      // it would not accept.
      setSettingsError(error instanceof Error ? error.message : 'Could not save that');
    } finally {
      setSavingSettings(false);
    }
  };

  /**
   * Follow a run to its end, and react when it gets there.
   *
   * Used both for a run this screen started and for one it found already
   * going, so the two paths cannot drift apart.
   */
  const follow = useCallback(
    (initial: PipelineRun) => {
      setRun(initial);
      unwatch.current?.();
      unwatch.current = api.watchProcessing(
        projectId,
        (tick) => {
          setRun(tick);
          if (tick.status === 'starting' || tick.status === 'running') return;

          unwatch.current = null;
          if (tick.status === 'done') setShowComplete(true);
          // The engine has just written new layers, or stopped partway: the
          // folder list and the problems panel show what it made of each one,
          // and what it never reached (hidden while the run was still going).
          reload();
        },
        (error) => showToast(error.message),
      );
    },
    [projectId, reload, showToast],
  );

  /**
   * Pick a run back up after a reload.
   *
   * The engine takes about a quarter of an hour, which is long enough that
   * the user will navigate away, reload, or come back tomorrow. The backend
   * holds the run, so asking once on mount is the difference between that
   * being fine and the screen claiming nothing is happening while the engine
   * is halfway through.
   */
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    api
      .getProcessing(projectId)
      .then((existing) => {
        if (!live || !existing) return;
        if (existing.status === 'starting' || existing.status === 'running') follow(existing);
        else setRun(existing);
      })
      .catch(() => {
        // Nothing to resume is the normal case, and a backend that cannot be
        // reached is already reported by the folder list.
      });
    return () => {
      live = false;
    };
  }, [projectId, follow]);

  /** A source's identity in the dialog: a variable can hold several files. */
  const sourceKey = (source: ValueColumnSource) => `${source.variableId}::${source.file}`;

  /**
   * Process, after a look at the files first.
   *
   * The engine rejects a file with several value columns until one is
   * chosen, so before it transforms anything the engine's own check is asked
   * which files those are. If there are any, the dialog offers each one's
   * columns; the run starts from there, with or without a choice. When the
   * check cannot be run, the run goes ahead: the engine still says which
   * files it left out, in the problems panel.
   */
  const startProcessing = async () => {
    if (locked || starting || checkingColumns || variables.length === 0) return;
    setBlocked([]);
    setCheckingColumns(true);
    const found = await refreshValueColumns();
    setCheckingColumns(false);
    const pending: ValueColumnSource[] = [];
    for (const source of found?.available ? found.sources : []) {
      if (source.needsChoice && !pending.some((other) => sourceKey(other) === sourceKey(source))) {
        pending.push(source);
      }
    }
    if (pending.length > 0) {
      setColumnPrompt({ sources: pending, picks: {}, error: '', saving: false });
      return;
    }
    await launch();
  };

  /** The choices made in the dialog, saved; then the run. */
  const processWithColumns = async () => {
    if (!columnPrompt || columnPrompt.saving) return;
    const { sources, picks } = columnPrompt;
    setColumnPrompt({ ...columnPrompt, saving: true, error: '' });
    try {
      for (const source of sources) {
        const column = picks[sourceKey(source)];
        if (column) await api.chooseValueColumn(projectId, source.variableId, column, source.file);
      }
    } catch (error) {
      // The server's reason, as it says it: a column it would not take, or
      // the engine out of reach.
      const message = error instanceof Error ? error.message : 'Could not save that';
      setColumnPrompt((current) => current && { ...current, saving: false, error: message });
      return;
    }
    setColumnPrompt(null);
    // Shown at once rather than after another look at the engine, which is
    // about to be busy; the next look after the run says what it made of them.
    setValueColumns((current) =>
      current && {
        ...current,
        sources: current.sources.map((source) => {
          const column = picks[sourceKey(source)];
          return column ? { ...source, chosen: column, needsChoice: false, error: null } : source;
        }),
      },
    );
    await launch();
  };

  const launch = async () => {
    setStarting(true);
    setBlocked([]);
    try {
      follow(await api.startProcessing(projectId));
    } catch (error) {
      // The backend refuses with the reason — Docker not running, the folder
      // gone, another project already processing — and each one is something
      // the user can act on, so it is shown rather than reduced to a toast.
      const message = error instanceof Error ? error.message : 'Could not start the engine';
      setBlocked([message]);
    } finally {
      setStarting(false);
    }
  };

  /**
   * Stop a run that is already going.
   *
   * Goes back to the pre-run state: the folders are still there and Process
   * is the obvious next move. What the engine already wrote stays on disk —
   * it commits variable by variable — so this is a stop, not an undo, and the
   * backend says in as many words what it managed to stop.
   */
  const abort = async () => {
    if (!running || aborting) return;
    setAborting(true);
    try {
      const { detail } = await api.abortProcessing(projectId);
      unwatch.current?.();
      unwatch.current = null;
      setRun(null);
      showToast(detail ? `Stopped — ${detail}` : 'Stopped');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not stop the run');
    } finally {
      setAborting(false);
    }
  };

  const processHint =
    variables.length === 0
      ? 'Add at least one folder to continue.'
      : unreadable.length > 0
        ? `${unreadable.length} of these will be skipped — the engine reads one dataset per variable.`
        : phase === 'empty'
          ? 'This converts every location into a hexagon. You can keep working after it starts.'
          : 'Your data is being converted.';

  /** Put the path on the clipboard, for a terminal or a file manager. */
  const copyFolder = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      showToast('Path copied');
    } catch {
      // Clipboard access can be refused outright; saying so beats a button
      // that looks like it worked.
      showToast('Could not copy — select the path and copy it by hand');
    }
  };

  /** One variable's row. Lifted out so the grouping above it stays readable. */
  const variableRow = (variable: InputVariable) => (
            <div key={variable.id} className="variable-item">
              <div
                className={`folder-row${locked ? ' is-locked' : ''}${
                  variable.problem ? ' is-unreadable' : ''
                }${variable.processedOnly ? ' is-unreadable' : ''}${
                  removing === variable.id ? ' is-going' : ''
                }`}
              >
                <Icon
                  name="file"
                  size={18}
                  color={
                    variable.problem ? 'var(--color-accent)' : 'var(--color-accent-600)'
                  }
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="folder-name">
                    {/* A nested variable's group (`TEC_001_t`), quieter than
                        the code: the code is the column, the group only
                        where it sits. */}
                    {variable.group && (
                      <span className="mono variable-group muted-50">{variable.group}/</span>
                    )}
                    <span className="mono variable-code">{variable.code}</span>
                    {variable.filename || 'nothing readable'}
                  </div>
                  {/* The dimension used to lead this line. The folder above
                      says it now, on every row inside it, so repeating it
                      here was the same word three deep. */}
                  {!variable.processedOnly && !variable.problem && (
                    <div className="folder-meta muted-50 variable-settings-summary">
                      {describeSettings(variable)}
                      {variable.settingsDefault && ' (default)'}
                    </div>
                  )}
                  {variable.note && (
                    <div className="folder-meta muted-50 variable-note">{variable.note}</div>
                  )}
                  {/* Which column is the value, for a file with several:
                      missing (the engine leaves the file out) or chosen. */}
                  {needsColumn(variable.id) ? (
                    <div className="folder-meta variable-value-column is-missing">
                      Several value columns: not transformed until a value column is chosen.
                    </div>
                  ) : chosenColumns(variable.id) ? (
                    <div className="folder-meta muted-50 variable-value-column">
                      Value column: <span className="mono">{chosenColumns(variable.id)}</span>
                    </div>
                  ) : null}
                  {(variable.processedOnly || variable.source) && (
                    <div className="folder-meta muted-50">
                      {variable.processedOnly && 'results only'}
                      {variable.processedOnly && variable.source && ' · '}
                      {variable.source && (
                        <>
                          {'from '}
                          <span className="mono" title={variable.source}>
                            {variable.source.split('/').pop()}
                          </span>
                          {/* The copy is what gets processed, so a moved
                              source is worth noting and nothing more. */}
                          {variable.sourceMissing && ' (moved since)'}
                        </>
                      )}
                    </div>
                  )}
                </div>

                {removing === variable.id ? (
                  <span className="muted-55" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
                    Removing variable…
                  </span>
                ) : variable.processedOnly ? (
                  <span className="tag folder-missing-tag" title={variable.problem}>
                    No input
                  </span>
                ) : variable.problem ? (
                  <span className="tag folder-missing-tag" title={variable.problem}>
                    Will be skipped
                  </span>
                ) : needsColumn(variable.id) && !locked ? (
                  <button
                    type="button"
                    className="tag folder-missing-tag value-column-tag"
                    aria-label={`Choose value column for ${variable.id}`}
                    onClick={() => openEditor(variable)}
                  >
                    Choose value column
                  </button>
                ) : needsColumn(variable.id) ? (
                  <span className="tag folder-missing-tag">Needs a value column</span>
                ) : (
                  <span className="muted-55" style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
                    {variable.format} · {formatSize(variable.sizeBytes)}
                  </span>
                )}

                {!locked && !variable.processedOnly && !variable.problem && (
                  <button
                    type="button"
                    className="btn btn-icon btn-secondary"
                    aria-label={`Fill for ${variable.id}`}
                    aria-expanded={editing?.id === variable.id}
                    title="How its gaps are filled"
                    onClick={() => {
                      if (editing?.id === variable.id) {
                        setSettingsError('');
                        setEditing(null);
                      } else {
                        openEditor(variable);
                      }
                    }}
                    disabled={removing !== null || savingSettings}
                    style={{ width: 30, height: 30, borderColor: 'transparent' }}
                  >
                    <Icon name="sliders" size={15} />
                  </button>
                )}

                {/* One at a time: each removal starts its own container, and
                    two at once would have them racing over the same tree. */}
                {!locked && (
                  <button
                    type="button"
                    className="btn btn-icon btn-secondary"
                    aria-label={
                      removing === variable.id
                        ? `Removing ${variable.id}`
                        : `Remove ${variable.id}`
                    }
                    onClick={() => removeVariable(variable)}
                    disabled={removing !== null}
                    style={{ width: 30, height: 30, borderColor: 'transparent' }}
                  >
                    {removing === variable.id ? (
                      <Icon name="spinner" size={15} className="spin" />
                    ) : (
                      <Icon name="close" size={15} />
                    )}
                  </button>
                )}
              </div>

              {/* The fill, edited in place under the row it belongs
                  to. Saved per variable; the next run uses them. */}
              {editing?.id === variable.id && (
                <div className="variable-settings-editor">
                  {(columnSources.get(variable.id) ?? []).length > 0 && (
                    <div className="value-column-editor">
                      <div className="value-column-head">
                        <strong>Value column</strong>
                        <span className="muted-55">
                          {(columnSources.get(variable.id) ?? []).length === 1
                            ? 'This file has'
                            : 'These files have'}{' '}
                          more than one column that could be the value. The engine makes one
                          value per hexagon, so it needs to know which; until then the file is
                          not transformed.
                        </span>
                      </div>
                      {(columnSources.get(variable.id) ?? []).map((source) =>
                        source.fixedBy ? (
                          <div key={source.file} className="value-column-row muted-55">
                            <span className="mono">{sourceLabel(source)}</span>
                            handled by the engine ({source.fixedBy})
                          </div>
                        ) : (
                          <div key={source.file} className="value-column-row">
                            <span className="mono value-column-file">{sourceLabel(source)}</span>
                            <ValueColumnSelect
                              source={source}
                              value={columnDraft[source.file] ?? ''}
                              emptyLabel="Not chosen: not transformed"
                              disabled={savingSettings}
                              onChange={(column) =>
                                setColumnDraft((current) => ({ ...current, [source.file]: column }))
                              }
                            />
                            {source.error && (
                              <span className="value-column-error">{source.error}</span>
                            )}
                          </div>
                        ),
                      )}
                    </div>
                  )}
                  <VariableSettingsFields
                    hasSea={project?.meshHasSea ?? true}
                    idPrefix={`edit-${variable.id.replace(/[^A-Za-z0-9]/g, '-')}`}
                    value={editing.value}
                    disabled={savingSettings}
                    onChange={(value) => setEditing({ id: variable.id, value })}
                  />
                  <div className="variable-settings-actions">
                    {!variable.settingsDefault && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={savingSettings}
                        onClick={() => saveSettings(variable, null)}
                      >
                        Default values
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={savingSettings}
                      onClick={() => {
                        setEditing(null);
                        setSettingsError('');
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={savingSettings}
                      onClick={() => saveSettings(variable, editing.value)}
                    >
                      {savingSettings ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                  {settingsError && <div className="path-add-error">{settingsError}</div>}
                  <div className="muted-55" style={{ fontSize: 11.5 }}>
                    Used from the next run. What is already processed keeps the fill it was
                    made with. Whatever is still empty after it is scored by each leaf's{' '}
                    <code>absent</code>, in the model file.
                  </div>
                </div>
              )}
            </div>
  );

  return (
    <div className="screen data-screen">
      <div className="screen-body">
        <h1 className="data-title">Add your data</h1>
        <p className="data-lede muted">
          One folder per variable, or a folder of them to add several at once. Each is copied
          into the project and becomes a layer you can look at on the map.
        </p>

        {/* Where "the project" actually is. Everything the engine reads and
            writes for this project lives under here — `in/` for what you add,
            `out/` for what it makes, `model/model.yaml`, `MCDA/runs/` — and
            until it is on screen the only way to find it is the projects
            list. The full path is in the title too, since a long one is
            clipped. */}
        {project && (
          <div className="project-facts">
            {project.outFolder && (
              <div className="project-folder">
                <Icon name="folder" size={14} color="var(--color-accent-600)" />
                <span className="project-folder-label muted-55">Project folder</span>
                <span className="project-folder-path mono" title={project.outFolder}>
                  {project.outFolder}
                </span>
                <button
                  type="button"
                  className="project-folder-copy"
                  onClick={() => copyFolder(project.outFolder)}
                >
                  <Icon name="copy" size={13} />
                  Copy
                </button>
              </div>
            )}
            {/* The area the engine builds the hexagons over. Said here
                because it decides what the fills below can offer: only
                Colombia from DANE has a sea. */}
            <div className="project-folder project-mesh-fact">
              <Icon name="hexagon" size={14} color="var(--color-accent-600)" />
              <span className="project-folder-label muted-55">Mesh</span>
              <span className="project-folder-path" title={project.meshLabel}>
                {project.meshLabel}
              </span>
            </div>
          </div>
        )}
        {project && !project.meshHasSea && (
          <p className="project-mesh-note muted-55">
            This mesh has no sea: fills cover the whole mesh, and the model has no offshore site.
            Onshore and offshore need two projects.
          </p>
        )}

        {orphaned.length > 0 && (
          <div className="folder-alert">
            <div className="folder-alert-body">
              <strong>
                {orphaned.length === 1
                  ? 'One variable has results but no input'
                  : `${orphaned.length} variables have results but no input`}
              </strong>
              <span className="muted-55">
                The engine loads every result it finds, so {orphaned.length === 1 ? 'it is' : 'they are'}{' '}
                still in the master table and the model. Remove{' '}
                {orphaned.length === 1 ? 'it' : 'them'} below, or add the data back under the same
                code.
              </span>
            </div>
          </div>
        )}

        {unreadable.length > 0 && (
          <div className="folder-alert">
            <div className="folder-alert-body">
              <strong>
                {unreadable.length === 1
                  ? 'One variable has nothing the engine can read'
                  : `${unreadable.length} variables have nothing the engine can read`}
              </strong>
              <span className="muted-55">
                The engine takes one dataset per variable and names the variable after it. These
                will be skipped: {unreadable.map((v) => v.id).join(', ')}.
              </span>
            </div>
          </div>
        )}

        {/* Paths are typed or browsed for, never dropped: a browser will not
            reveal a real path from a file picker, and the server is the one
            that has to find the folder in order to copy it. */}
        <div className={`path-add${locked ? ' is-locked' : ''}`}>
          <label className="path-add-label" htmlFor="folder-path">
            Folder holding a variable — or several
          </label>
          <div className="field-row">
            <input
              id="folder-path"
              className="input"
              value={draftPath}
              disabled={locked}
              placeholder="/home/you/data/wind_atlas_2024"
              onChange={(e) => {
                setDraftPath(e.target.value);
                setAddError('');
              }}
              onKeyDown={(e) => {
                // Whichever of the two the folder turned out to be.
                if (e.key === 'Enter' && canAdd) void (batch.length ? addBatch() : addVariable());
              }}
              style={{ flex: 1 }}
            />
            <button
              type="button"
              className="btn btn-secondary"
              onClick={browse}
              disabled={locked || browsing}
              style={{ gap: 7, flex: 'none' }}
            >
              {browsing ? (
                <Icon name="spinner" size={15} className="spin" />
              ) : (
                <Icon name="folder" size={15} />
              )}
              {browsing ? 'Choosing…' : 'Browse'}
            </button>
          </div>

          {/* What the copy would do, before it does it. */}
          {plan && !plan.problem && (
            <div className="import-plan">
              {batch.length === 0 ? (
                <div className="import-plan-file">
                  <Icon name="file" size={15} color="var(--color-accent-600)" />
                  <span className="mono">{plan.filename}</span>
                  <span className="tag tag-accent-2">{plan.format}</span>
                  <span className="muted-55">{formatSize(plan.sizeBytes)}</span>
                  {plan.files.length > 1 && (
                    <span
                      className="muted-55"
                      title={plan.files.join(', ')}
                    >
                      + {plan.files.length - 1} companion{plan.files.length === 2 ? '' : 's'}
                    </span>
                  )}
                </div>
              ) : (
                <div className="import-plan-file">
                  <Icon name="folder" size={15} color="var(--color-accent-600)" />
                  {/* Counts what can be added, not what is listed: a folder
                      the pipeline cannot read is shown with its reason, and
                      counting it here would promise a variable that is not
                      coming. */}
                  <strong>
                    {batch.filter((c) => !c.problem).length} variables in this folder
                  </strong>
                  <span className="muted-55">
                    {formatSize(
                      batch.filter((c) => !c.problem).reduce((n, c) => n + c.sizeBytes, 0),
                    )}{' '}
                    · all into one dimension
                  </span>
                  {batch.some((c) => c.problem) && (
                    <span className="muted-55">
                      · {batch.filter((c) => c.problem).length} cannot be
                    </span>
                  )}
                </div>
              )}

              <div className="import-plan-where">
                <label htmlFor="variable-dimension">Dimension</label>
                <select
                  id="variable-dimension"
                  className="input"
                  /* Belt and braces for the bug above: anything not in the
                     list is the "new dimension" case, so the shown option
                     and the state always agree. */
                  value={dimensions.includes(dimension) ? dimension : NEW_DIMENSION}
                  onChange={(e) => {
                    setDimension(e.target.value);
                    setDimensionTouched(true);
                    // The code is the next free one *within* a dimension, so
                    // it has to be re-asked for rather than carried over.
                    setCode('');
                  }}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {dimensions.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                  <option value={NEW_DIMENSION}>New dimension…</option>
                </select>

                {dimension === NEW_DIMENSION && (
                  <input
                    className="input"
                    value={newDimension}
                    placeholder="11_ambiental"
                    aria-label="New dimension name"
                    onChange={(e) => {
                      setNewDimension(e.target.value);
                      setDimensionTouched(true);
                    }}
                    style={{ flex: 1, minWidth: 0 }}
                  />
                )}

                {batch.length === 0 && (
                  <>
                    <label htmlFor="variable-code">Code</label>
                    <input
                      id="variable-code"
                      className="input mono"
                      value={code}
                      placeholder="REG_007"
                      onChange={(e) => setCode(e.target.value)}
                      // Not normalised while typing: deleting the hyphen out
                      // of "SOE-" as it is typed fights the user. The line
                      // below shows where it will land.
                      style={{ width: 110, flex: 'none' }}
                    />
                  </>
                )}

                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={batch.length ? addBatch : addVariable}
                  disabled={!canAdd || adding}
                  style={{ flex: 'none' }}
                >
                  {adding
                    ? 'Copying…'
                    : batch.length
                      ? `Add ${batchWanted.length}`
                      : 'Add'}
                </button>
              </div>

              {/* Where these land, said in a sentence rather than left to a
                  select that looks the same whichever dimension it holds.
                  The folder's own name is checked against it: the usual
                  mistake is a `social/` folder filed under the dimension
                  that happened to be selected. */}
              {chosenDimension && (() => {
                const target = canonicalDimension(chosenDimension);
                const isNew = !dimensions.some((d) => canonicalDimension(d) === target);
                const already = variables.filter(
                  (v) => canonicalDimension(v.dimension) === target,
                ).length;
                const segments = (plan?.source ?? draftPath).split(/[\\/]+/).filter(Boolean);
                const named = batch.length ? segments.at(-1) : segments.at(-2);
                const folderDim = named ? canonicalDimension(named) : '';
                const mismatch =
                  !isNew &&
                  folderDim.length >= 3 &&
                  folderDim !== target &&
                  !/^[A-Z]{3}_[0-9]{3}/.test(folderDim) &&
                  !['data', 'datos', 'in', 'out', 'variables', 'inputs', 'input'].includes(folderDim);
                const count = batch.length ? batchWanted.length : 1;
                const what = count === 1 ? 'This variable goes' : `These ${count} variables go`;
                return (
                  <div className={`dimension-target${mismatch ? ' is-warning' : isNew ? ' is-new' : ''}`}>
                    <Icon name="folder" size={15} />
                    <span>
                      {what} into{' '}
                      {isNew ? 'a new dimension' : 'the existing dimension'}{' '}
                      <strong>{target}</strong>
                      {isNew
                        ? '.'
                        : ` (${already} variable${already === 1 ? '' : 's'} there now).`}
                      {mismatch && (
                        <>
                          {' '}The folder is called <strong>{named}</strong>: if they belong to
                          another dimension, choose it above, or <em>New dimension…</em>.
                        </>
                      )}
                    </span>
                  </div>
                );
              })()}
              {/* A single variable: its fill, suggested for its
                  kind of file and editable before it is added. */}
              {batch.length === 0 && plan && !plan.problem && (
                <VariableSettingsFields
                  hasSea={project?.meshHasSea ?? true}
                  idPrefix="single"
                  value={singleSettings ?? settingsOf(plan)}
                  onChange={setSingleSettings}
                />
              )}

              {/* One row per variable: what it came from, what it will be
                  called, and a tick to leave it out. The codes are suggested
                  across the whole batch at once, so they miss both what is
                  on disk and each other. */}
              {batch.length > 0 && (
                <div className="batch-list">
                  {batch.map((candidate) => {
                    const key = rowKey(candidate);
                    const value = batchCodes[key] ?? candidate.code;
                    const skipped = Boolean(batchSkipped[key]);
                    const clashes =
                      !candidate.problem &&
                      !skipped &&
                      batchDuplicates.has(canonicalCode(value));
                    return (
                      <div
                        key={key}
                        className={`batch-row${candidate.problem ? ' is-blocked' : ''}${
                          skipped ? ' is-skipped' : ''
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={!skipped && !candidate.problem}
                          disabled={Boolean(candidate.problem)}
                          aria-label={`Include ${candidate.label}`}
                          onChange={(e) =>
                            setBatchSkipped((current) => ({
                              ...current,
                              [key]: !e.target.checked,
                            }))
                          }
                        />
                        <span className="batch-label mono" title={candidate.source}>
                          {candidate.label}
                        </span>
                        {candidate.problem ? (
                          <span className="batch-problem">{candidate.problem}</span>
                        ) : (
                          <>
                            <span className="tag tag-accent-2">{candidate.format}</span>
                            <span className="muted-55 batch-size">
                              {formatSize(candidate.sizeBytes)}
                            </span>
                            {candidate.files.length > 1 && (
                              <span className="muted-55" title={candidate.files.join(', ')}>
                                +{candidate.files.length - 1}
                              </span>
                            )}
                            {candidate.group && (
                              <span
                                className="mono muted-55 batch-group"
                                title={`Filed under in/${canonicalDimension(chosenDimension)}/${landing(candidate.group, value)}/`}
                              >
                                {candidate.group}/
                              </span>
                            )}
                            <input
                              className={`input mono batch-code${clashes ? ' is-invalid' : ''}`}
                              value={value}
                              aria-label={`Code for ${candidate.label}`}
                              aria-invalid={clashes}
                              disabled={skipped}
                              onChange={(e) =>
                                setBatchCodes((current) => ({
                                  ...current,
                                  [key]: e.target.value,
                                }))
                              }
                            />
                          </>
                        )}
                        {!candidate.problem && (
                          <VariableSettingsFields
                            compact
                            hasSea={project?.meshHasSea ?? true}
                            idPrefix={`batch-${key.replace(/[^A-Za-z0-9]/g, '-')}`}
                            value={batchSettings[key] ?? settingsOf(candidate)}
                            disabled={skipped}
                            onChange={(next) =>
                              setBatchSettings((current) => ({ ...current, [key]: next }))
                            }
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* A disabled button with no reason is the worst case here:
                  everything looks filled in and nothing happens. */}
              {batch.length > 0 ? (
                <div className="muted-55" style={{ fontSize: 11.5 }}>
                  {!chosenDimension
                    ? 'Name the dimension these belong to — the engine reads it from the folder path.'
                    : batchDuplicates.size > 0
                      ? 'Two of them have the same code. Each variable needs its own.'
                      : batchWanted.length === 0
                        ? 'Nothing ticked, so there is nothing to add.'
                        : batch.some((candidate) => candidate.group)
                          ? `Copied to in/${canonicalDimension(chosenDimension)}/, one folder per ` +
                            'code, inside the group it came in (TEC_001_t/...) as the engine ' +
                            'keeps its own. The column is the code either way.'
                          : `Copied to in/${canonicalDimension(chosenDimension)}/, one folder per code.`}
                </div>
              ) : !chosenDimension || !code ? (
                <div className="muted-55" style={{ fontSize: 11.5 }}>
                  {!chosenDimension
                    ? 'Name the dimension this variable belongs to — the engine reads it from the folder path.'
                    : 'Give it a code: three letters and three digits, like SOE_001.'}
                </div>
              ) : (
                <div className="muted-55" style={{ fontSize: 11.5 }}>
                  Copied to{' '}
                  <span className="mono">
                    in/{canonicalDimension(chosenDimension)}/{canonicalCode(code)}/
                  </span>{' '}
                  — the engine reads a variable's dimension and code from that path.
                </div>
              )}
            </div>
          )}

          <div className="path-add-status">
            {locked && (
              <span className="muted-55">
                {modelRunning && !running
                  ? 'The model is being applied. One engine, so one run at a time.'
                  : 'Data is locked while a run is going.'}
              </span>
            )}
            {!locked && checking && <span className="muted-55">Checking…</span>}
            {!locked && !checking && plan?.problem && (
              <span className="path-add-problem">{plan.problem}</span>
            )}
            {/* Its own block, not a span: the server's refusals can carry a
                command to run, and a command folded into a paragraph is one
                nobody can copy. */}
            {addError && <div className="path-add-error">{addError}</div>}
            {browsing && <span className="muted-55">Waiting for the folder chooser…</span>}
            {!browsing && !locked && !checking && !plan && !addError && showHints && (
              <span className="muted-55">
                Browse for a folder, or paste a path — <span className="mono">~</span> and
                environment variables work.
              </span>
            )}
          </div>
        </div>

        {variables.length > 0 && (
          <div className="folders">
            <div className="folders-head">
              <h4>In this project</h4>
              <span className="muted-55" style={{ fontSize: 12 }}>
                {variables.length} variable{variables.length === 1 ? '' : 's'}
              </span>
            </div>
            {dimensionGroups.map(([name, inside]) => (
              <div key={name} className="dimension-group">
                {/* The dimension is a folder here too, for the same reason it
                    is one on the map: sixty variables in a flat list is a
                    list nobody reads, and this is the screen where you go
                    looking for one to remove. */}
                <button
                  type="button"
                  className="dimension-row"
                  onClick={() => toggleDimension(name)}
                  aria-expanded={isDimensionOpen(name)}
                >
                  <span className={`layer-caret${isDimensionOpen(name) ? ' is-open' : ''}`}>
                    <Icon name="chevronRight" size={12} strokeWidth={3} />
                  </span>
                  <span className="dimension-name mono">{name}</span>
                  {inside.some(
                    (variable) =>
                      variable.problem || variable.processedOnly || needsColumn(variable.id),
                  ) && (
                    <span className="tag folder-missing-tag">needs a look</span>
                  )}
                  <span className="layer-count">{inside.length}</span>
                </button>

                {isDimensionOpen(name) && (
                  <div className="folders-list">{inside.map(variableRow)}</div>
                )}
              </div>
            ))}
          </div>
        )}

        {blocked.length > 0 && (
          <div className="folder-alert">
            <div className="folder-alert-body">
              <strong>The engine could not be started</strong>
              {blocked.map((problem) => (
                <span key={problem} className="muted-55">
                  {problem}
                </span>
              ))}
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => setBlocked([])}>
              Dismiss
            </button>
          </div>
        )}

        {run && (
          <div className="card elev-sm process-card">
            <div className="process-head">
              {running ? (
                <Icon name="spinner" size={20} color="var(--color-accent)" className="spin" />
              ) : (
                <Icon
                  name={run.status === 'done' ? 'check' : 'close'}
                  size={18}
                  color={
                    run.status === 'done'
                      ? 'var(--color-accent-2-800)'
                      : 'var(--color-accent-700)'
                  }
                  strokeWidth={3}
                />
              )}
              <div className="process-status">{run.statusText}</div>
              <div className="muted-55" style={{ fontSize: 13 }}>
                {run.percent}%
              </div>
              {running ? (
                <button
                  type="button"
                  className="btn btn-secondary process-abort"
                  onClick={abort}
                  disabled={aborting}
                >
                  <Icon name="close" size={13} />
                  {aborting ? 'Stopping…' : 'Abort'}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary process-abort"
                  onClick={() => setRun(null)}
                >
                  Dismiss
                </button>
              )}
            </div>
            <div
              className="progress-track"
              role="progressbar"
              aria-valuenow={run.percent}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="progress-bar" style={{ width: `${run.percent}%` }} />
            </div>

            <div className="process-meta">
              <span className="muted-55">
                {running
                  ? runNote(run)
                  : `Finished in ${formatDuration(run)}.`}
              </span>
              {run.executionId && (
                <span className="muted-55 mono" title="The engine's own id for this run">
                  {run.executionId}
                </span>
              )}
            </div>

            {/* The engine does not stop for one damaged file — it logs it and
                carries on, so a run can succeed with variables missing. That
                has to be said out loud or the "all done" dialog is a lie. */}
            {(run.erroredFiles > 0 || run.skippedFiles > 0) && (
              <div className={run.erroredFiles > 0 ? 'process-warn' : 'muted-55'}>
                {run.erroredFiles > 0 && (
                  <>
                    {run.erroredFiles} {run.erroredFiles === 1 ? 'file' : 'files'} could not be
                    read; the engine carried on without{' '}
                    {run.erroredFiles === 1 ? 'it' : 'them'}
                    {shownProblems.length > 0
                      ? `. ${shownProblems.length} ${shownProblems.length === 1 ? 'variable is' : 'variables are'} left without results, listed above.`
                      : '.'}{' '}
                  </>
                )}
                {run.skippedFiles > 0 && (
                  <>
                    {run.skippedFiles} already up to date, so{' '}
                    {run.skippedFiles === 1 ? 'it was' : 'they were'} left alone.
                  </>
                )}
              </div>
            )}

            {run.error && <pre className="process-error">{run.error}</pre>}
            {!running && <RunReportLine run={run} />}

            <button
              type="button"
              className={`process-stages-toggle${showStages ? ' is-open' : ''}`}
              onClick={() => setShowStages((open) => !open)}
            >
              <Icon name="chevronRight" size={13} strokeWidth={3} />
              {showStages ? 'Hide steps' : `Show all ${run.stages.length} steps`}
            </button>

            {showStages && (
              <ol className="process-stages">
                {run.stages.map((stage) => (
                  <StageRow key={stage.key} stage={stage} />
                ))}
              </ol>
            )}
          </div>
        )}

        {/* What the engine could not finish, and why it said so. Down here
            rather than over the dropzone: it is the result of a run, and it
            belongs where you look after starting one — with the button that
            starts the next one directly beneath it. The run only ever
            reported a count, which named nothing and was gone by the next
            run; the reason has been sitting in the output folder all along. */}
        {/* Not an empty panel: nothing listed would read as nothing wrong. */}
        {problemsUnknown && !running && (
          <p className="muted-55" role="status">
            Could not check which variables did not make it through. Reload the page to try
            again.
          </p>
        )}
        {shownProblems.length > 0 && (
          <div className="problem-panel">
          <div className="folder-alert is-problem">
            <div className="folder-alert-body">
              <strong>
                {shownProblems.length === 1
                  ? 'One variable did not make it through'
                  : `${shownProblems.length} variables did not make it through`}
              </strong>
              <ul className="problem-list">
                {shownProblems.map((problem) => (
                  <li key={problem.id}>
                    <span className="problem-code mono">{problem.code}</span>
                    {problem.status === 'missing' ? (
                      <span className="problem-why">
                        {problem.cause === 'memory'
                          ? 'produced nothing: the engine ran out of memory before it got to it.'
                          : 'produced nothing in the last run, and the engine did not say why. ' +
                            'Processing again is the thing to try.'}
                      </span>
                    ) : problem.status === 'notBuilt' ? (
                      <span className="problem-why">
                        is built by the engine&apos;s per-variable corrections step, which did
                        not build it in the last run. Process again; if the step fails on it,
                        its reason shows here.
                      </span>
                    ) : problem.status === 'unfinished' ? (
                      <span className="problem-why">
                        {problem.cause === 'memory'
                          ? 'stopped partway through: the engine ran out of memory.'
                          : 'stopped partway through, with nothing saying why: the run may ' +
                            'have been interrupted. Processing again is the thing to try.'}
                      </span>
                    ) : problem.cause === 'memory' ? (
                      <span className="problem-why">
                        could not be read while {problem.stageLabel}: the system stopped the
                        engine&apos;s process for it even when it read this file alone, almost
                        always for want of memory.{' '}
                        <span className="problem-reason">{problem.reason}</span>
                      </span>
                    ) : (
                      <span className="problem-why">
                        failed while {problem.stageLabel}
                        {problem.reason && (
                          <>
                            {': '}
                            <span className="problem-reason">{problem.reason}</span>
                          </>
                        )}
                      </span>
                    )}
                    {problem.source && (
                      <span className="problem-source mono muted-55">{problem.source}</span>
                    )}
                    {/* The engine left it out for having several value
                        columns: the fix is a choice, so offer it here. */}
                    {(needsColumn(problem.id) || /value_columns/.test(problem.reason)) &&
                      !locked &&
                      variables.some((v) => v.id === problem.id) && (
                        <button
                          type="button"
                          className="btn btn-secondary problem-fix"
                          onClick={() => openColumnFix(problem.id)}
                        >
                          Choose the value column
                        </button>
                      )}
                  </li>
                ))}
              </ul>
              <span className="muted-55">
                The engine carries on past a variable it cannot read, so the rest of the run
                is fine. Fix or remove {shownProblems.length === 1 ? 'it' : 'these'} and process
                again.
              </span>
            </div>
          </div>
          {showMemory && (
            <div className="folder-alert is-problem memory-alert">
              <div className="folder-alert-body">
                <strong>
                  {shownCrash
                    ? 'The engine ran out of memory in the last run'
                    : 'The engine ran out of memory'}
                </strong>
                {shownCrash?.stages.map((stage) => (
                  <span key={stage.script}>
                    While “{stage.label}”, the system stopped the engine&apos;s worker processes
                    and {stage.failed} {stage.failed === 1 ? 'file' : 'files'} could not be read
                    {stage.workers !== null && (
                      <>
                        {' '}
                        (it was reading {stage.workers} at a time with {shownCrash.memoryLimit} of
                        memory)
                      </>
                    )}
                    .{' '}
                    {namedMemory.length > 0
                      ? 'They are listed above.'
                      : 'The engine does not say which. Those with results from an earlier run ' +
                        'keep them; the ones listed above as having produced nothing never had any.'}
                  </span>
                ))}
                {crashVictims.length > 0 && (
                  <span>
                    The largest files are the usual cause:{' '}
                    {crashVictims.slice(0, 4).map(({ problem, size }, index) => (
                      <span key={problem.id}>
                        {index > 0 && ', '}
                        <span className="mono">{problem.code}</span>
                        {size > 0 && ` (${formatSize(size)})`}
                      </span>
                    ))}
                    .
                  </span>
                )}
                <span className="muted-55">
                  Give the engine more memory, or have it read fewer files at once (1 reads one
                  file at a time), then process again.
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary problem-fix"
                onClick={() => setEngineSettingsOpen(true)}
              >
                Open engine settings
              </button>
            </div>
          )}
          </div>
        )}
        {engineSettingsOpen && (
          <EngineSettingsDialog
            onClose={() => setEngineSettingsOpen(false)}
            focus={
              showMemory
                ? {
                    keys: memorySettings,
                    reason:
                      'The settings that decide how much memory a run has and how much it ' +
                      'uses at once.',
                  }
                : undefined
            }
          />
        )}

        <div className="process-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={variables.length === 0 || locked || checkingColumns}
            onClick={startProcessing}
            style={{ height: 44, paddingInline: 26, fontSize: 15 }}
          >
            {checkingColumns
              ? 'Checking files…'
              : starting
                ? 'Starting…'
                : phase === 'done'
                  ? 'Process again'
                  : running
                    ? 'Processing…'
                    : 'Process'}
          </button>
          {/* Beside the button that starts the run, because the resolution
              is a property of the run and this is the last moment it can be
              chosen without reprocessing everything. */}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setShowSettings(true)}
            disabled={locked}
            style={{ height: 44, paddingInline: 18, gap: 8, flex: 'none' }}
          >
            <Icon name="sliders" />
            Resolution
          </button>
          {showHints && (
            <span className="muted-55" style={{ fontSize: 12.5 }}>
              {processHint}
            </span>
          )}
        </div>

      </div>

      {showComplete && (
        <Dialog
          onClose={() => setShowComplete(false)}
          width="min(430px, 100%)"
          style={{ alignItems: 'flex-start' }}
          labelledBy="complete-title"
        >
          {/* A run that lost variables is not "all done", and dressing it
              the same as one that did not is how four failures go unread.
              The engine carries on past a bad file, so this is the only
              moment anything says so. */}
          <div className={`complete-icon${someFailed ? ' is-warning' : ''}`}>
            {outcome.state === 'checking' ? (
              <Icon name="spinner" size={22} color="var(--color-accent)" className="spin" />
            ) : (
              <Icon
                name={someFailed ? 'close' : 'check'}
                size={26}
                color={someFailed ? 'var(--color-accent-800)' : 'var(--color-accent-2-800)'}
                strokeWidth={3}
              />
            )}
          </div>
          <div className="dialog-title" id="complete-title">
            {outcome.title}
          </div>
          {/* Deliberately not "N folders converted": the folder count is our
              own record, not what the engine did with it — one folder can
              hold a dozen variables, and the engine reads its whole input
              tree regardless of what we listed. The hexagon count comes from
              the stage that built the table, so it is the engine's own. */}
          <p className="dialog-body" style={{ margin: 0 }}>
            {run?.hexagonCount
              ? `Your data is on ${run.hexagonCount.toLocaleString()} hexagons. `
              : 'Your data has been converted. '}
            {outcome.state !== 'known'
              ? ''
              : someFailed
                ? 'The rest is ready to explore on the map.'
                : 'Every variable is ready to explore on the map.'}
          </p>
          {failedVariables > 0 && (
            <p className="complete-failed">
              <strong>
                {failedVariables} {failedVariables === 1 ? 'variable' : 'variables'} could not
                be processed.
              </strong>{' '}
              {memoryVictims > 0 &&
                (memoryVictims === failedVariables
                  ? 'The engine ran out of memory. '
                  : `${memoryVictims} of them because the engine ran out of memory. `)}
              Which {failedVariables === 1 ? 'one' : 'ones'}, and what the engine said about{' '}
              {failedVariables === 1 ? 'it' : 'them'}, is on the page behind this.
            </p>
          )}
          {outcome.state === 'checking' && (
            <p className="muted-55" style={{ margin: 0 }}>
              Checking which variables were left out…
            </p>
          )}
          {outcome.state === 'unknown' && (
            <p className="complete-failed">
              Could not check which variables were left out.
              {(run?.erroredFiles ?? 0) > 0 &&
                ` The engine could not process ${run?.erroredFiles} ${
                  run?.erroredFiles === 1 ? 'file' : 'files'
                }.`}
            </p>
          )}
          <div className="dialog-actions" style={{ alignSelf: 'stretch' }}>
            <button type="button" className="btn btn-secondary" onClick={() => setShowComplete(false)}>
              Stay here
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setShowComplete(false);
                goTo('map');
              }}
            >
              View Map
            </button>
          </div>
        </Dialog>
      )}

      {columnPrompt && (
        <Dialog
          onClose={() => {
            if (!columnPrompt.saving) setColumnPrompt(null);
          }}
          width="min(640px, 100%)"
          style={{ alignItems: 'stretch' }}
          labelledBy="value-columns-title"
          className="value-columns-dialog"
        >
          <div className="dialog-title" id="value-columns-title">
            {columnPrompt.sources.length === 1
              ? 'A file needs its value column'
              : `${columnPrompt.sources.length} files need their value column`}
          </div>
          <p className="dialog-body" style={{ margin: 0 }}>
            {columnPrompt.sources.length === 1 ? 'It has' : 'Each has'} more than one column that
            could be the value, and the engine makes one value per hexagon. Choose the column, or
            leave it for later: a file left without one is not transformed until a value column is
            chosen. The other variables are processed as usual.
          </p>
          <ul className="value-column-list">
            {columnPrompt.sources.map((source) => (
              <li key={sourceKey(source)}>
                <div className="value-column-where">
                  <span className="problem-code mono">{source.code}</span>
                  <span className="mono muted-55" title={source.path}>
                    {sourceLabel(source)}
                  </span>
                </div>
                <ValueColumnSelect
                  source={source}
                  value={columnPrompt.picks[sourceKey(source)] ?? ''}
                  emptyLabel="Leave for later"
                  disabled={columnPrompt.saving}
                  onChange={(column) =>
                    setColumnPrompt(
                      (current) =>
                        current && {
                          ...current,
                          picks: { ...current.picks, [sourceKey(source)]: column },
                        },
                    )
                  }
                />
              </li>
            ))}
          </ul>
          {(() => {
            const later = columnPrompt.sources.filter(
              (source) => !columnPrompt.picks[sourceKey(source)],
            ).length;
            return later > 0 ? (
              <div className="muted-55 value-column-later">
                {later === columnPrompt.sources.length
                  ? later === 1
                    ? 'Left for later, it is not transformed until a value column is chosen.'
                    : 'Left for later, they are not transformed until a value column is chosen.'
                  : `${later} left for later: not transformed until a value column is chosen.`}
              </div>
            ) : null;
          })()}
          {columnPrompt.error && <div className="path-add-error">{columnPrompt.error}</div>}
          <div className="dialog-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={columnPrompt.saving}
              onClick={() => setColumnPrompt(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={columnPrompt.saving}
              onClick={processWithColumns}
            >
              {columnPrompt.saving
                ? 'Saving…'
                : Object.values(columnPrompt.picks).some(Boolean)
                  ? 'Save and process'
                  : 'Process without them'}
            </button>
          </div>
        </Dialog>
      )}

      {showSettings && project && (
        <SettingsDialog projectId={project.id} onClose={() => setShowSettings(false)} />
      )}
      {folderBrowserOpen && (
        <FolderBrowser
          startAt={draftPath}
          onPick={(path) => {
            setDraftPath(path);
            setFolderBrowserOpen(false);
          }}
          onClose={() => setFolderBrowserOpen(false)}
        />
      )}
    </div>
  );
}
