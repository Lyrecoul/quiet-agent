import type { LocalToolDefinition } from '../tools/types.js';

export const INTERACTIVE_TOOLS: LocalToolDefinition[] = [
  {
    name: 'ask_user_question',
    description:
      'Ask the user 1 to 6 structured clarifying or decision questions (single-select, multi-select, or free-text) with an inline paper card, pausing the agent run until the user submits or skips. Use when requirements are ambiguous, design/implementation choices need user confirmation, or interactive Q&A improves the outcome.',
    defaultRisk: 'interactive',
    concurrency: 'exclusive',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Optional concise card header summarizing the decision or topic.',
        },
        description: {
          type: 'string',
          description: 'Optional short context note explaining why these questions matter.',
        },
        questions: {
          type: 'array',
          description: 'Ordered list of 1 to 6 questions to present to the user.',
          items: {
            type: 'object',
            description: 'A single question definition.',
            properties: {
              id: {
                type: 'string',
                description: 'Short unique identifier (e.g. "scope", "style", "q1").',
              },
              question: {
                type: 'string',
                description: 'Clear question prompt displayed to the user.',
              },
              selectionMode: {
                type: 'string',
                description:
                  'Interaction type: "single" (choose one option), "multiple" (choose one or more options), or "text" (open-ended text answer).',
                enum: ['single', 'multiple', 'text'],
              },
              options: {
                type: 'array',
                description:
                  'Candidate options for "single" or "multiple" questions (omit or leave empty for "text").',
                items: {
                  type: 'object',
                  description: 'A selectable option.',
                  properties: {
                    label: {
                      type: 'string',
                      description: 'Short option label.',
                    },
                    description: {
                      type: 'string',
                      description: 'Optional concise explanation of trade-offs or details.',
                    },
                    recommended: {
                      type: 'boolean',
                      description: 'Set true on the recommended default option if applicable.',
                    },
                  },
                  required: ['label'],
                },
              },
              allowCustomInput: {
                type: 'boolean',
                description:
                  'Whether the user can also type a custom "Other" answer alongside options (defaults to true).',
              },
              placeholder: {
                type: 'string',
                description: 'Optional placeholder text for custom/free-text input.',
              },
              required: {
                type: 'boolean',
                description: 'Whether this question should be answered before submitting (defaults to true).',
              },
            },
            required: ['question'],
          },
        },
      },
      required: ['questions'],
    },
  },
  {
    name: 'render_chart',
    description:
      'Render a rich interactive SVG data chart inline in the conversation (and expandable to the split pane) with hover tooltips, legend series toggling, chart-type switching, data table view, CSV copy, and SVG export. Use whenever structured numerical trends, comparisons, distributions, correlations, or multi-axis metrics are clearer visually than plain Markdown tables.',
    defaultRisk: 'interactive',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Concise chart title.',
        },
        subtitle: {
          type: 'string',
          description: 'Optional subtitle describing timeframe, scope, or metric definition.',
        },
        chartType: {
          type: 'string',
          description: 'Visualization type.',
          enum: ['line', 'bar', 'area', 'pie', 'donut', 'scatter', 'radar'],
        },
        categories: {
          type: 'array',
          description:
            'X-axis labels, slice names (pie/donut), or spoke names (radar). Not required for scatter charts.',
          items: {
            type: 'string',
            description: 'Category label.',
          },
        },
        series: {
          type: 'array',
          description: 'One or more data series.',
          items: {
            type: 'object',
            description: 'A single data series.',
            properties: {
              name: {
                type: 'string',
                description: 'Series name shown in legend and tooltips.',
              },
              values: {
                type: 'array',
                description:
                  'Numeric values aligned with categories (use for line, bar, area, pie, donut, radar).',
                items: {
                  type: 'number',
                  description: 'Numeric value.',
                },
              },
              points: {
                type: 'array',
                description: 'Coordinate points (use only when chartType is "scatter").',
                items: {
                  type: 'object',
                  description: 'Scatter point.',
                  properties: {
                    x: { type: 'number', description: 'X coordinate value.' },
                    y: { type: 'number', description: 'Y coordinate value.' },
                    label: { type: 'string', description: 'Optional point label.' },
                    size: { type: 'number', description: 'Optional positive bubble size.' },
                  },
                  required: ['x', 'y'],
                },
              },
            },
            required: ['name'],
          },
        },
        xAxisLabel: {
          type: 'string',
          description: 'Optional X-axis title.',
        },
        yAxisLabel: {
          type: 'string',
          description: 'Optional Y-axis title.',
        },
        unit: {
          type: 'string',
          description: 'Optional value unit suffix (e.g. "%", "ms", "元", "MB").',
        },
        stacked: {
          type: 'boolean',
          description: 'Stack series for bar or area charts.',
        },
        horizontal: {
          type: 'boolean',
          description: 'Render horizontal bars when chartType is "bar".',
        },
        smooth: {
          type: 'boolean',
          description: 'Use smooth monotone curves for line/area charts (defaults to true).',
        },
        showValues: {
          type: 'boolean',
          description: 'Display numeric value labels directly on bars or points.',
        },
      },
      required: ['title', 'chartType', 'series'],
    },
  },
  {
    name: 'render_widget',
    description:
      'Render a self-contained interactive HTML/CSS/SVG/JS widget inside a sandboxed inline canvas (calculators, parameter sliders, algorithm/physics simulations, interactive checklists, or custom visual explainers). The host automatically injects Quiet Agent theme CSS variables into :root and syncs theme changes live.',
    defaultRisk: 'interactive',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Concise widget title.',
        },
        description: {
          type: 'string',
          description: 'Optional short description of what the user can interact with.',
        },
        html: {
          type: 'string',
          description:
            'Self-contained HTML snippet or full HTML document (inline <style>, <svg>, <script> allowed). MUST NOT rely on external CDNs, network requests, or window.alert/prompt/confirm. Use CSS variables var(--bg-canvas), var(--bg-surface), var(--text-primary), var(--text-secondary), var(--text-muted), var(--border-default), var(--accent), var(--accent-fg), var(--accent-soft), var(--chart-1)..var(--chart-6) for seamless theme matching.',
        },
        height: {
          type: 'number',
          description:
            'Initial preferred height in pixels (160 to 720, defaults to 360; auto-resizes to fit content).',
        },
      },
      required: ['title', 'html'],
    },
  },
  {
    name: 'update_focus',
    description:
      'Update the concise live status headline shown above running tool calls (3-8 words describing your high-level goal for the current phase, e.g. "排查路由拦截与状态同步" or "Inspecting auth token refresh flow"). Call in parallel with the first tool call of a new phase on multi-step tasks (3+ tool calls); skip for trivial single-step lookups.',
    defaultRisk: 'interactive',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        focus: {
          type: 'string',
          description:
            'Concise high-level phase summary in the user conversation language (max 120 chars).',
        },
      },
      required: ['focus'],
    },
  },
  {
    name: 'update_todos',
    description:
      'Display and update a live structured To-Do / steps checklist card inline in the conversation for structured multi-step tasks (3-12 ordered steps). Always pass the full ordered list on each call, marking active step(s) as "in_progress" and finished steps as "done". Call in parallel with the first tool call of a step; skip for trivial Q&A or 1-2 step lookups.',
    defaultRisk: 'interactive',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Optional concise checklist heading (defaults to "任务清单").',
        },
        items: {
          type: 'array',
          description: 'Ordered checklist items (1 to 15). Always send the full updated list.',
          items: {
            type: 'object',
            description: 'A single checklist step.',
            properties: {
              id: {
                type: 'string',
                description: 'Optional stable identifier for the step.',
              },
              title: {
                type: 'string',
                description: 'Short imperative step title (2-8 words in plain language).',
              },
              status: {
                type: 'string',
                description: 'Current status of this step.',
                enum: ['pending', 'in_progress', 'done', 'skipped', 'failed'],
              },
              note: {
                type: 'string',
                description: 'Optional short progress note or result.',
              },
            },
            required: ['title', 'status'],
          },
        },
      },
      required: ['items'],
    },
  },
];

export function buildInteractiveToolsPromptSection(): string {
  return `<interactive_ui_tools>
Quiet Agent provides five safe, zero-approval interactive UI tools available in both Chat and Task modes:
1. \`ask_user_question\`: Present structured single-select, multi-select, or open text questions when requirements are ambiguous, design trade-offs need confirmation, or interactive clarification saves back-and-forth turns. Keep questions concise and mark the best default option with \`recommended: true\` when helpful.
2. \`render_chart\`: Render interactive SVG charts (\`line\`, \`bar\`, \`area\`, \`pie\`, \`donut\`, \`scatter\`, \`radar\`) inline with hover readouts, legend filtering, data table view, CSV copy, and SVG export. Prefer \`render_chart\` over static ASCII charts whenever presenting quantitative comparisons, trends, or distributions.
3. \`render_widget\`: Render self-contained interactive HTML/SVG/CSS/JS widgets (simulators, calculators, interactive explorers, visualizers) in a sandboxed iframe. Never load external scripts/fonts/CDNs (strict offline CSP is active) and never use \`alert()\`, \`confirm()\`, or \`prompt()\`. Style widgets cleanly with Quiet Agent's injected paper CSS variables (\`--bg-canvas\`, \`--bg-surface\`, \`--text-primary\`, \`--text-secondary\`, \`--text-muted\`, \`--border-subtle\`, \`--border-default\`, \`--accent\`, \`--accent-fg\`, \`--accent-soft\`, \`--font-sans\`, \`--font-mono\`, \`--chart-1\`..\`--chart-6\`).
4. \`update_focus\`: On multi-step tasks (3+ tool calls), call in parallel alongside the first tool call of a new phase to show a concise high-level working direction headline in the conversation's language (update when transitioning between phases such as investigating -> editing -> verifying; skip for trivial 1-step replies).
5. \`update_todos\`: When carrying out a structured multi-step task or plan (3-12 steps), call in parallel with the first tool call of a step to keep a live checklist card updated in the conversation. Always pass the full ordered list, marking active step(s) \`in_progress\` and completed steps \`done\` (then mark all \`done\` before your final reply; skip for simple Q&A).
</interactive_ui_tools>`;
}
