/**
 * The right half of the tune screen: the model as a node graph.
 *
 * Read-only, and deliberately so. The editor beside it is a text editor, and
 * writing a change back into someone's YAML means rewriting their file —
 * their comments, their ordering, their formatting. A picture of what the
 * text currently says is worth more than a second way to edit it that would
 * damage the first.
 *
 * It is drawn from whatever the text parses to, so it follows along as the
 * file is typed, and goes quiet when the file stops making sense. Three
 * columns, because the engine's model is three levels: the criteria, their
 * subgroups, and the leaves that each score one column of the master table.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  buildDiagram,
  DIAGRAM_CANVAS_WIDTH,
  DIAGRAM_ROOT_WIDTH,
} from '../../lib/diagram';
import type { ModelConfig } from '../../types';
import { Icon } from '../ui/Icon';

/** Padding subtracted when fitting the diagram to the pane. */
const FIT_PADDING = 40;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 1.6;
/** Never shrink below this when auto-fitting; smaller is unreadable. */
const MIN_FIT_ZOOM = 0.62;

interface ModelDiagramProps {
  model: ModelConfig;
  weightSum: number;
  /** The names under `models:` in a project file; empty for a loose one. */
  models?: string[];
  /** The one drawn, which is also the one Apply runs. */
  shownModel?: string | null;
  onShowModel?: (name: string) => void;
}

export function ModelDiagram({
  model,
  weightSum,
  models = [],
  shownModel = null,
  onShowModel,
}: ModelDiagramProps) {
  const pane = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(0.86);

  const diagram = buildDiagram(model.criteria);
  const excluded = model.excludedColumns + model.excludedThresholds;
  // Read by `fit` without making it change on every keystroke in the editor.
  // Synced in an effect declared before the one that fits, so on mount the
  // fit already sees it.
  const criterionTop = diagram.nodes.find((node) => node.kind === 'criterion')?.top ?? 0;
  const firstCriterionTop = useRef(criterionTop);
  useEffect(() => {
    firstCriterionTop.current = criterionTop;
  }, [criterionTop]);

  const fit = useCallback(() => {
    const element = pane.current;
    if (!element) return;
    const scale = Math.min(1, (element.clientWidth - FIT_PADDING) / (DIAGRAM_CANVAS_WIDTH + 20));
    const next = Math.max(MIN_FIT_ZOOM, scale);
    setZoom(next);
    // Open on the first criterion rather than on the top of the canvas. A
    // criterion is centred on its leaves, so with a few dozen of them it sits
    // far below the top, and the top alone is a column of leaves with nothing
    // shown that they belong to.
    const canvas = element.querySelector<HTMLElement>('.diagram-canvas');
    const offset = canvas ? canvas.offsetTop : 0;
    element.scrollTo(0, Math.max(0, offset + firstCriterionTop.current * next - FIT_PADDING));
  }, []);

  // Fit once on mount, and again whenever the pane is resized.
  useEffect(() => {
    fit();
    const element = pane.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fit]);

  return (
    // The frame holds still and the canvas scrolls inside it, so the caption
    // and the zoom buttons stay put however far down the leaves go.
    <div className="diagram-pane diagram-frame">
      <div className="diagram-scroll" ref={pane}>
      <div
        className="diagram-canvas"
        style={{
          width: diagram.width,
          height: diagram.height,
          transform: `scale(${zoom})`,
        }}
      >
        <svg
          width={diagram.width}
          height={diagram.height}
          style={{ position: 'absolute', inset: 0, overflow: 'visible' }}
          aria-hidden="true"
        >
          {diagram.edges.map((edge) => (
            <path
              key={edge.id}
              d={edge.d}
              fill="none"
              strokeWidth={2}
              stroke={edge.kind === 'root' ? 'var(--color-accent-300)' : 'var(--color-accent-2-400)'}
            />
          ))}
        </svg>

        <div className="node-root" style={{ top: diagram.rootTop, width: DIAGRAM_ROOT_WIDTH }}>
          <div className="node-root-label">criteria</div>
          <div className="node-root-value">{model.criteria.length}</div>
        </div>

        {diagram.nodes.map((node) => (
          <div
            key={node.id}
            className={`node is-${node.kind}`}
            style={{ left: node.left, top: node.top, width: node.width }}
          >
            <div className="node-label">
              <span className="node-label-name" title={node.detail || node.label}>
                {node.label}
              </span>
            </div>

            {node.detail && (
              <div className={`node-detail${node.kind === 'leaf' ? ' mono' : ''}`}>
                {node.detail}
              </div>
            )}

            <div className="node-meta">
              {node.weight ? (
                <span className="node-readout">
                  <span className="node-readout-label">weight</span>
                  <span className="node-readout-value">{node.weight}</span>
                </span>
              ) : (
                node.kind !== 'leaf' && <span className="node-no-weight">no weight</span>
              )}
              {node.type && <span className="node-type">{node.type}</span>}
              {node.badges.map((badge) => (
                <span key={badge} className="node-badge-flat">
                  {badge}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
      </div>

      <div className="diagram-caption">
        {/* A project file holds several models; this picks the one drawn,
            and the one Apply runs, so it says so. */}
        {models.length > 0 ? (
          <div className="model-switch" role="group" aria-label="Model drawn and run by Apply">
            {models.map((name) => (
              <button
                key={name}
                type="button"
                className={`model-switch-btn${name === shownModel ? ' is-active' : ''}`}
                aria-pressed={name === shownModel}
                title={`Draw the ${name} model. Apply runs the one shown.`}
                onClick={() => onShowModel?.(name)}
              >
                {name}
              </button>
            ))}
          </div>
        ) : (
          <span className="diagram-caption-label muted-55">The file, as a diagram</span>
        )}
        <span className="tag tag-accent-2" style={{ gap: 5 }}>
          <span>criteria add to</span>
          <span>{weightSum.toFixed(2)}</span>
        </span>
        {/* Zoning scores nothing — it rules hexagons out — so it is counted
            here rather than drawn as part of the tree. */}
        {excluded > 0 && (
          <span className="tag" style={{ gap: 5 }}>
            <span>{excluded}</span>
            <span>excluding</span>
          </span>
        )}
      </div>

      <div className="map-controls is-horizontal">
        <button
          type="button"
          className="btn btn-icon map-btn"
          aria-label="Zoom diagram in"
          onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 0.1))}
        >
          <Icon name="plus" />
        </button>
        <button
          type="button"
          className="btn btn-icon map-btn"
          aria-label="Zoom diagram out"
          onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - 0.1))}
        >
          <Icon name="minus" />
        </button>
        <button type="button" className="btn btn-icon map-btn" aria-label="Fit diagram" onClick={fit}>
          <Icon name="fit" />
        </button>
      </div>
    </div>
  );
}
