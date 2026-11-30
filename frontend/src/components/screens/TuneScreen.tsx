import { useCallback, useEffect, useMemo, useState } from 'react';
import * as api from '../../api';
import { useApp } from '../../state/app-context';
import { modelFromParsed, modelNames, weightSum } from '../../lib/model';
import {
  forgetDraft,
  recallDraft,
  recallShownModel,
  rememberDraft,
  rememberShownModel,
  takeExample,
} from '../../lib/model-draft';
import * as modelRun from '../../lib/model-run';
import { lintYaml, parseYaml } from '../../lib/yaml-lint';
import type { ModelExample, ModelFile, ModelIssue, ModelRun } from '../../types';
import { formatSize } from '../../lib/format';
import { ModelRunsDialog } from '../tune/ModelRunsDialog';
import { ModelDiagram } from '../tune/ModelDiagram';
import { ModelStatusNotice } from '../ModelStatusNotice';
import { YamlCodeEditor } from '../tune/YamlCodeEditor';
import { Icon } from '../ui/Icon';

/**
 * Paste a snippet where it would actually parse.
 *
 * A criterion is a list item, so it goes at the end of `criteria:` — appending
 * it to the file would leave a stray `- key:` after the last top-level key and
 * nothing would load. A top-level block goes at the end, where it belongs.
 *
 * The end of the `criteria:` list is the last line below it that is indented
 * or blank: a key in column one is the next thing in the document, and the
 * generated file has exactly that — a comment and the zoning keys underneath.
 */
function insertSnippet(text: string, example: ModelExample, model: string | null): string {
  const block = example.yaml.replace(/\s+$/, '');
  const lines = text.split('\n');

  // A project file keeps its models under `models:`, so the snippet goes into
  // the one on screen, indented to sit inside it.
  const modelsAt = lines.findIndex((line) => /^models\s*:/.test(line));
  if (modelsAt !== -1) return insertIntoModel(lines, modelsAt, block, example, model);

  if (example.scope === 'top') return `${text.trimEnd()}\n\n${block}\n`;

  const start = lines.findIndex((line) => /^criteria\s*:/.test(line));
  if (start === -1) return `${text.trimEnd()}\n\ncriteria:\n${block}\n`;

  let last = start;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === '') continue;
    if (!/^\s/.test(line)) break;
    last = index;
  }

  // An empty `criteria: []` has nothing to append to — the list has to stop
  // being inline before an item can go under it.
  if (last === start && /^criteria\s*:\s*\[\s*\]\s*$/.test(lines[start])) {
    lines[start] = 'criteria:';
  }

  return [...lines.slice(0, last + 1), block, ...lines.slice(last + 1)].join('\n');
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * The last line of the block that starts at `start`: everything below it that
 * is blank or indented deeper than it. Trailing blanks are not the block's.
 */
function blockEnd(lines: string[], start: number): number {
  const indent = indentOf(lines[start]);
  let last = start;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === '') continue;
    if (indentOf(line) <= indent) break;
    last = index;
  }
  return last;
}

/** `insertSnippet` for a project file: into `models.<model>` (the first when unnamed). */
function insertIntoModel(
  lines: string[],
  modelsAt: number,
  block: string,
  example: ModelExample,
  model: string | null,
): string {
  const modelsEnd = blockEnd(lines, modelsAt);
  const entries: number[] = [];
  let entryIndent = -1;
  for (let index = modelsAt + 1; index <= modelsEnd; index += 1) {
    const line = lines[index];
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (entryIndent === -1) entryIndent = indentOf(line);
    if (indentOf(line) === entryIndent && /^\s*[\w-]+\s*:/.test(line)) entries.push(index);
  }
  const named = entries.find((index) => lines[index].trim().split(':')[0].trim() === model);
  const at = named ?? entries[0];
  // Nothing to put it in: leave the file alone and add at the end, where the
  // problems list will say what is wrong with it.
  if (at === undefined) return `${lines.join('\n').trimEnd()}\n\n${block}\n`;

  const modelEnd = blockEnd(lines, at);
  const keyIndent = ' '.repeat(indentOf(lines[at]) + 2);
  const shift = (prefix: string) =>
    block.split('\n').map((line) => (line.trim() ? prefix + line : line));

  if (example.scope === 'criterion') {
    const criteriaAt = lines.findIndex(
      (line, index) => index > at && index <= modelEnd && /^\s*criteria\s*:/.test(line),
    );
    if (criteriaAt !== -1) {
      const prefix = ' '.repeat(indentOf(lines[criteriaAt]));
      if (/:\s*\[\s*\]\s*$/.test(lines[criteriaAt])) {
        lines[criteriaAt] = lines[criteriaAt].replace(/\s*\[\s*\]\s*$/, '');
      }
      const end = blockEnd(lines, criteriaAt);
      return [...lines.slice(0, end + 1), ...shift(prefix), ...lines.slice(end + 1)].join('\n');
    }
    const criteria = [`${keyIndent}criteria:`, ...shift(keyIndent)];
    return [...lines.slice(0, modelEnd + 1), ...criteria, ...lines.slice(modelEnd + 1)].join('\n');
  }
  return [...lines.slice(0, modelEnd + 1), '', ...shift(keyIndent), ...lines.slice(modelEnd + 1)].join(
    '\n',
  );
}

export function TuneScreen() {
  const { project, goTo, showHints, showToast } = useApp();
  const projectId = project?.id ?? '';

  const [file, setFile] = useState<ModelFile | null>(null);
  const [text, setText] = useState('');
  /** What is on disk, so "unsaved" is a fact rather than a guess. */
  const [savedText, setSavedText] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /**
   * The run lives above this screen now — see `lib/model-run`. Leaving the
   * Model screen used to lose track of one that was still going.
   */
  const applying = modelRun.useModelRun();
  const running =
    applying?.projectId === projectId &&
    (applying.run.status === 'starting' || applying.run.status === 'running');
  /** What past runs are costing. Nothing removes them on its own. */
  const [runs, setRuns] = useState<ModelRun[]>([]);
  const [showRuns, setShowRuns] = useState(false);

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    api
      .getModel(projectId)
      .then((loaded) => {
        if (!live) return;
        setFile(loaded);
        setSavedText(loaded.text);

        // What is on screen is the draft if there is one — the file is still
        // what the server holds, which is what `dirty` compares against.
        // Going off to read the examples should not throw away an edit.
        const draft = recallDraft(projectId);
        const current = draft ?? loaded.text;
        const chosen = takeExample();
        setText(chosen ? insertSnippet(current, chosen, recallShownModel()) : current);
        if (chosen) showToast(`${chosen.title} added to the editor`);
      })
      .catch((error: unknown) => {
        if (live) setLoadError(error instanceof Error ? error.message : 'Could not open the model file');
      });
    return () => {
      live = false;
    };
  }, [projectId, showToast]);

  /** Keep the draft current, so leaving the screen does not lose it. */
  useEffect(() => {
    if (file) rememberDraft(projectId, text);
  }, [projectId, text, file]);

  /** Counted on arrival and after each Apply — a run is how they appear. */
  const refreshRuns = useCallback(() => {
    if (!projectId) return;
    api.listModelRuns(projectId).then(setRuns).catch(() => setRuns([]));
  }, [projectId]);

  useEffect(refreshRuns, [refreshRuns]);

  /**
   * And again once a run ends — it has just written another one.
   *
   * Keyed on the status rather than done inside the watcher, because the
   * watcher is no longer this screen's: the run may well have finished
   * while the Map was open.
   */
  const applyStatus = applying?.run.status;
  useEffect(() => {
    if (applyStatus && applyStatus !== 'starting' && applyStatus !== 'running') refreshRuns();
  }, [applyStatus, refreshRuns]);

  /** Syntax problems, found here on every keystroke rather than on save. */
  const syntaxProblems = useMemo(() => lintYaml(text), [text]);

  /**
   * Structural problems from the last round trip.
   *
   * Cleared as soon as the text changes: they describe what was sent, and
   * leaving them up while someone fixes the file would be misleading.
   */
  const structureProblems: ModelIssue[] =
    file && text === file.text ? file.structureErrors : [];

  const parsed = useMemo(() => (syntaxProblems.length ? null : parseYaml(text)), [text, syntaxProblems]);
  /**
   * A project file holds several models (`models:`); the diagram draws one
   * and Apply runs that one. Kept by name, so editing that renames or reorders
   * them falls back to the first rather than to nothing.
   */
  const names = useMemo(() => modelNames(parsed), [parsed]);
  const [wantedModel, setWantedModel] = useState<string | null>(recallShownModel);
  const shownModel = names.length === 0 ? null : names.includes(wantedModel ?? '') ? wantedModel : names[0];
  useEffect(() => rememberShownModel(shownModel), [shownModel]);
  const diagramModel = useMemo(
    () => (parsed ? modelFromParsed(parsed, shownModel) : null),
    [parsed, shownModel],
  );

  const dirty = text !== savedText;

  const record = useCallback((saved: ModelFile) => {
    setFile(saved);
    setSavedText(saved.text);
    forgetDraft();
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      record(await api.saveModel(projectId, text));
      showToast('Saved');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not save the model file');
    } finally {
      setBusy(false);
    }
  };

  /**
   * Apply writes the file, then walks the variables.
   *
   * Only the write is real; running the model from the file comes next. The
   * walk is driven by the variables actually in the document, so it names what
   * is really there rather than a fixed list.
   */
  const apply = async () => {
    setBusy(true);
    let saved: ModelFile;
    try {
      saved = await api.applyModel(projectId, text);
      record(saved);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not write the model file');
      setBusy(false);
      return;
    }

    // Not gated on the diagram. The diagram is drawn from the shape this app
    // invented before we knew what the engine reads; the engine reads
    // criteria/subgroups/leaves. A file it understands may well draw nothing
    // here, and refusing to run it because of that would be this app
    // overruling the thing doing the work. If the engine dislikes the file it
    // says so, and that message is worth more than ours.

    // The file is written; now run it. Handed to the store, which keeps
    // watching whatever screen you move to.
    try {
      modelRun.started(
        projectId,
        await api.startModelRun(projectId, {
          useProjectModel: true,
          ...(shownModel ? { model: shownModel } : {}),
        }),
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not start the model');
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <div className="screen-loading" style={{ flexDirection: 'column', gap: 10 }}>
        <div style={{ fontFamily: 'var(--font-heading)', fontSize: 18 }}>
          Cannot open the model file
        </div>
        <div className="muted-55" style={{ fontSize: 12.5, maxWidth: 440, textAlign: 'center' }}>
          {loadError}
        </div>
      </div>
    );
  }

  if (!file) {
    return (
      <div className="screen-loading">
        <Icon name="spinner" size={22} color="var(--color-accent)" className="spin" />
      </div>
    );
  }

  const problems = [
    ...syntaxProblems.map((p) => ({
      message: p.message,
      line: p.line,
      kind: 'syntax' as const,
    })),
    // Errors first: one of them means the engine would not score this, where
    // a warning only means it would score it differently than it reads.
    ...[...structureProblems]
      .sort((a, b) => Number(a.severity === 'warning') - Number(b.severity === 'warning'))
      .map((p) => ({
        message: p.message,
        line: p.line,
        kind: p.severity === 'warning' ? ('warning' as const) : ('model' as const),
      })),
  ];

  const blocking = syntaxProblems.length + structureProblems.filter(
    (problem) => problem.severity !== 'warning',
  ).length;
  const warnings = structureProblems.filter(
    (problem) => problem.severity === 'warning',
  ).length;

  const statusLabel = syntaxProblems.length
    ? `${syntaxProblems.length} syntax ${syntaxProblems.length === 1 ? 'error' : 'errors'}`
    : blocking
      ? `${blocking} ${blocking === 1 ? 'problem' : 'problems'}`
      : warnings
        ? `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`
        : dirty
          ? 'Valid · unsaved'
          : 'Saved';

  // A warning is not invalid: the engine runs the file and so will we. It is
  // worth seeing, not worth going red over.
  const statusClass = blocking ? 'is-invalid' : warnings ? 'is-warning' : dirty ? '' : 'is-clean';

  return (
    <div className="tune-screen">
      <div className="tune-head">
        <div>
          <h1>Tune the model</h1>
          {showHints && (
            <p className="muted">
              This is the model file the engine reads: criteria, their subgroups, and a leaf per
              column of the master table, one set per model when the file keeps several under
              `models:`. Edit it however you like, comments and all — syntax is
              checked as you type, the structure when you save.
            </p>
          )}
          {/* Said here because this is the screen that makes them. Only once
              there is more than one: a single run is just the result. */}
          {runs.length > 1 && (
            <button type="button" className="runs-line" onClick={() => setShowRuns(true)}>
              <Icon name="folder" size={13} color="var(--color-accent-600)" />
              <span>
                {runs.length} model runs · {formatSize(runs.reduce((n, r) => n + r.sizeBytes, 0))}
              </span>
              <span className="muted-55">— only the newest is on the map</span>
            </button>
          )}
        </div>

        <div className="tune-actions">
          <span className={`status-chip ${statusClass}`}>
            {blocking ? (
              <Icon name="close" size={13} strokeWidth={3} />
            ) : warnings ? null : (
              <Icon name="check" size={13} strokeWidth={3} />
            )}
            {statusLabel}
          </span>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => goTo('examples')}
            style={{ height: 42, paddingInline: 16, fontSize: 14, gap: 8, whiteSpace: 'nowrap' }}
          >
            <Icon name="book" />
            Examples
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={save}
            disabled={busy || !dirty}
            style={{ height: 42, paddingInline: 20, fontSize: 14.5, whiteSpace: 'nowrap' }}
          >
            Save
          </button>
          {/* While one is going the button stops being "start a run" and
              becomes the way back to it: the dialog can be put away, and
              this is what reopens it. Starting a second is refused by the
              server anyway — one engine — so offering it would only be a
              way to get an error. */}
          <button
            type="button"
            className="btn btn-primary"
            onClick={running ? () => modelRun.setShowing(true) : apply}
            disabled={!running && (busy || syntaxProblems.length > 0)}
            style={{ height: 42, paddingInline: 22, fontSize: 14.5, whiteSpace: 'nowrap' }}
          >
            {running ? `Applying… ${applying?.run.percent ?? 0}%` : 'Apply'}
          </button>
        </div>
      </div>

      {/* Whether the last run still describes the data and this file. Asked
          again after each save, since saving is what makes the file differ
          from the one the last run used. */}
      <ModelStatusNotice projectId={projectId} onApply={apply} refreshKey={savedText} />

      <div className="tune-panes">
        <section className="yaml-pane" aria-label="Model file">
          <header className="yaml-head">
            <Icon name="file" size={15} color="var(--color-accent-600)" />
            {/* The real path, so it is clear which file is being written. */}
            <span className="yaml-filename mono" title={file.path}>
              {file.path.split('/').slice(-3).join('/')}
            </span>
            <span className="yaml-kind muted-50">{dirty ? 'unsaved' : 'saved'}</span>
          </header>

          <div className="yaml-body-editor">
            <YamlCodeEditor value={text} onChange={setText} readOnly={busy} />
          </div>

          {problems.length > 0 && (
            <div className="yaml-problems" role="alert">
              {problems.slice(0, 8).map((problem, index) => (
                <div key={`${problem.kind}-${index}`} className="yaml-problem">
                  <span className={`yaml-problem-kind is-${problem.kind}`}>
                    {problem.kind}
                  </span>
                  {problem.line !== null && (
                    <span className="yaml-problem-line mono">line {problem.line}</span>
                  )}
                  <span className="yaml-problem-text">{problem.message}</span>
                </div>
              ))}
              {problems.length > 8 && (
                <div className="yaml-problem muted-55">
                  …and {problems.length - 8} more
                </div>
              )}
            </div>
          )}
        </section>

        {diagramModel ? (
          <ModelDiagram
            model={diagramModel}
            weightSum={weightSum(diagramModel)}
            models={names}
            shownModel={shownModel}
            onShowModel={setWantedModel}
          />
        ) : (
          <div className="diagram-pane diagram-empty">
            <Icon name="hexagon" size={34} color="var(--color-accent-400)" />
            <div className="diagram-empty-title">
              {syntaxProblems.length ? 'Waiting for the file to parse' : 'Nothing to draw yet'}
            </div>
            <p className="muted-55">
              {syntaxProblems.length
                ? 'The diagram follows the text, so it comes back as soon as the YAML is valid.'
                : names.length
                  ? `Add a criterion under \`models.${shownModel}.criteria\` and the structure will appear here.`
                  : 'Add a criterion under `criteria:` and the structure will appear here. The Examples button has one ready to paste.'}
            </p>
          </div>
        )}
      </div>

      {showRuns && (
        <ModelRunsDialog
          projectId={projectId}
          runs={runs}
          onChanged={setRuns}
          onClose={() => setShowRuns(false)}
        />
      )}
    </div>
  );
}
