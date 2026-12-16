import type {
  AskUserQuestionSpec,
  ChartScatterPoint,
  ChartSeries,
  ChartSpec,
  ChartType,
  FocusUpdateSpec,
  QuestionOption,
  QuestionSelectionMode,
  TodoItemStatus,
  TodoListSpec,
  TodoStepItem,
  UserQuestionAnswer,
  UserQuestionItem,
  UserQuestionResolution,
  WidgetSpec,
} from './types.js';

export type NormalizeResult<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_QUESTIONS = 6;
const MAX_OPTIONS_PER_QUESTION = 10;
const MAX_CHART_SERIES = 16;
const MAX_POINTS_PER_SERIES = 300;
export const MAX_WIDGET_HTML_CHARS = 180_000;
export const MIN_WIDGET_HEIGHT = 160;
export const MAX_WIDGET_HEIGHT = 720;
export const DEFAULT_WIDGET_HEIGHT = 360;

const VALID_CHART_TYPES = new Set<ChartType>([
  'line',
  'bar',
  'area',
  'pie',
  'donut',
  'scatter',
  'radar',
]);

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function cleanOptionalString(val: unknown, maxLen = 400): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeQuestionOption(raw: unknown): QuestionOption | null {
  if (typeof raw === 'string') {
    const label = raw.trim();
    return label ? { label } : null;
  }
  const obj = asRecord(raw);
  if (!obj) return null;
  const rawLabel = obj.label ?? obj.title ?? obj.name ?? obj.value ?? obj.text;
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (!label) return null;
  const description = cleanOptionalString(obj.description ?? obj.desc ?? obj.hint, 240);
  const recommended = obj.recommended === true;
  return {
    label,
    ...(description ? { description } : {}),
    ...(recommended ? { recommended: true } : {}),
  };
}

export function normalizeAskQuestionSpec(
  rawArgs: Record<string, unknown>
): NormalizeResult<AskUserQuestionSpec> {
  const title = cleanOptionalString(rawArgs.title, 160);
  const description = cleanOptionalString(rawArgs.description ?? rawArgs.subtitle, 500);

  let rawQuestions = Array.isArray(rawArgs.questions) ? rawArgs.questions : null;
  if (!rawQuestions && typeof rawArgs.question === 'string' && rawArgs.question.trim()) {
    // Graceful fallback if model passes a flat single-question object
    rawQuestions = [rawArgs];
  }

  if (!rawQuestions || rawQuestions.length === 0) {
    return {
      ok: false,
      error: 'ask_user_question 需要提供非空的 questions 数组，至少包含 1 个有效问题。',
    };
  }

  const questions: UserQuestionItem[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < rawQuestions.length && questions.length < MAX_QUESTIONS; i++) {
    const qRaw = asRecord(rawQuestions[i]);
    if (!qRaw) continue;

    const questionText = cleanOptionalString(qRaw.question ?? qRaw.prompt ?? qRaw.title, 500);
    if (!questionText) continue;

    const rawOptions = Array.isArray(qRaw.options) ? qRaw.options : [];
    const options: QuestionOption[] = [];
    const seenLabels = new Set<string>();
    for (const optRaw of rawOptions) {
      if (options.length >= MAX_OPTIONS_PER_QUESTION) break;
      const opt = normalizeQuestionOption(optRaw);
      if (!opt || seenLabels.has(opt.label)) continue;
      seenLabels.add(opt.label);
      options.push(opt);
    }

    const rawMode = String(qRaw.selectionMode ?? qRaw.selection_mode ?? qRaw.mode ?? '')
      .trim()
      .toLowerCase();
    const isMultiAlias =
      qRaw.multiSelect === true ||
      qRaw.multi_select === true ||
      qRaw.isMultiSelect === true ||
      qRaw.is_multi_select === true;

    let selectionMode: QuestionSelectionMode;
    if (rawMode === 'text' || rawMode === 'input' || rawMode === 'free_text') {
      selectionMode = 'text';
    } else if (rawMode === 'multiple' || rawMode === 'multi' || isMultiAlias) {
      selectionMode = options.length > 0 ? 'multiple' : 'text';
    } else if (rawMode === 'single') {
      selectionMode = options.length > 0 ? 'single' : 'text';
    } else {
      selectionMode = options.length > 0 ? 'single' : 'text';
    }

    const allowCustomInput =
      selectionMode === 'text'
        ? true
        : typeof qRaw.allowCustomInput === 'boolean'
          ? qRaw.allowCustomInput
          : typeof qRaw.allow_custom_input === 'boolean'
            ? qRaw.allow_custom_input
            : true;

    const rawId = cleanOptionalString(qRaw.id, 48);
    let id = rawId && !usedIds.has(rawId) ? rawId : `q${questions.length + 1}`;
    while (usedIds.has(id)) {
      id = `${id}_${questions.length + 1}`;
    }
    usedIds.add(id);

    const placeholder = cleanOptionalString(qRaw.placeholder, 160);
    const required = qRaw.required === false ? false : true;

    questions.push({
      id,
      question: questionText,
      selectionMode,
      options: selectionMode === 'text' ? [] : options,
      allowCustomInput,
      ...(placeholder ? { placeholder } : {}),
      required,
    });
  }

  if (questions.length === 0) {
    return {
      ok: false,
      error: 'ask_user_question 的 questions 中没有包含有效题干（question 字段不能为空）。',
    };
  }

  return {
    ok: true,
    value: {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      questions,
    },
  };
}

export function formatQuestionResolutionForModel(
  spec: AskUserQuestionSpec,
  resolution: UserQuestionResolution
): string {
  const answersById = new Map<string, UserQuestionAnswer>();
  for (const ans of resolution.answers) {
    answersById.set(ans.questionId, ans);
  }

  const normalizedAnswers: UserQuestionAnswer[] = spec.questions.map((q) => {
    const hit = answersById.get(q.id);
    return {
      questionId: q.id,
      question: q.question,
      selectedOptions: hit ? [...hit.selectedOptions] : [],
      ...(hit?.customText?.trim() ? { customText: hit.customText.trim() } : {}),
    };
  });

  return JSON.stringify(
    {
      status: resolution.status,
      answers: normalizedAnswers,
      ...(resolution.note?.trim() ? { note: resolution.note.trim() } : {}),
    },
    null,
    2
  );
}

export function parseQuestionResolutionFromToolOutput(
  outputText: string
): UserQuestionResolution | null {
  const trimmed = outputText.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = asRecord(JSON.parse(trimmed));
    if (!parsed) return null;
    const rawStatus = parsed.status;
    if (rawStatus !== 'submitted' && rawStatus !== 'skipped' && rawStatus !== 'cancelled') {
      return null;
    }
    const rawAnswers = Array.isArray(parsed.answers) ? parsed.answers : [];
    const answers: UserQuestionAnswer[] = [];
    for (const item of rawAnswers) {
      const rec = asRecord(item);
      if (!rec) continue;
      const questionId = typeof rec.questionId === 'string' ? rec.questionId : '';
      const question = typeof rec.question === 'string' ? rec.question : '';
      if (!questionId && !question) continue;
      const selectedOptions = Array.isArray(rec.selectedOptions)
        ? rec.selectedOptions.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];
      const customText = cleanOptionalString(rec.customText, 2000);
      answers.push({
        questionId: questionId || `q${answers.length + 1}`,
        question,
        selectedOptions,
        ...(customText ? { customText } : {}),
      });
    }
    const note = cleanOptionalString(parsed.note, 500);
    return {
      status: rawStatus,
      answers,
      ...(note ? { note } : {}),
    };
  } catch {
    return null;
  }
}

function toFiniteNumberOrNull(val: unknown): { ok: true; value: number | null } | { ok: false } {
  if (val === null || val === undefined) {
    return { ok: true, value: null };
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? { ok: true, value: val } : { ok: false };
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val.trim());
    return Number.isFinite(num) ? { ok: true, value: num } : { ok: false };
  }
  return { ok: false };
}

function normalizeChartType(raw: unknown): ChartType | null {
  const text = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (text === 'doughnut') return 'donut';
  if (text === 'column') return 'bar';
  if (VALID_CHART_TYPES.has(text as ChartType)) {
    return text as ChartType;
  }
  return null;
}

export function normalizeChartSpec(rawArgs: Record<string, unknown>): NormalizeResult<ChartSpec> {
  const title = cleanOptionalString(rawArgs.title, 140);
  if (!title) {
    return { ok: false, error: 'render_chart 缺少必填参数 title（图表标题）。' };
  }

  const chartType = normalizeChartType(rawArgs.chartType ?? rawArgs.chart_type ?? rawArgs.type);
  if (!chartType) {
    return {
      ok: false,
      error:
        'render_chart 的 chartType 无效，必须为 line、bar、area、pie、donut、scatter 或 radar 之一。',
    };
  }

  const subtitle = cleanOptionalString(rawArgs.subtitle ?? rawArgs.description, 240);
  const xAxisLabel = cleanOptionalString(rawArgs.xAxisLabel ?? rawArgs.x_axis_label ?? rawArgs.xLabel, 80);
  const yAxisLabel = cleanOptionalString(rawArgs.yAxisLabel ?? rawArgs.y_axis_label ?? rawArgs.yLabel, 80);
  const unit = cleanOptionalString(rawArgs.unit, 24);

  const rawCategoriesSrc = Array.isArray(rawArgs.categories)
    ? rawArgs.categories
    : Array.isArray(rawArgs.labels)
      ? rawArgs.labels
      : [];
  const categories = rawCategoriesSrc
    .slice(0, MAX_POINTS_PER_SERIES)
    .map((c) => String(c ?? '').trim());

  // Normalize series (supporting pie/donut shorthand `data: [{ name, value }]` or single `values`)
  let rawSeriesList = Array.isArray(rawArgs.series) ? rawArgs.series : null;
  if (!rawSeriesList && Array.isArray(rawArgs.data)) {
    const first = rawArgs.data[0];
    if (asRecord(first) && ('value' in (first as Record<string, unknown>) || 'y' in (first as Record<string, unknown>))) {
      // Pie/donut shorthand: [{ name, value }]
      if (chartType === 'pie' || chartType === 'donut') {
        const derivedCats: string[] = [];
        const derivedVals: Array<number | null> = [];
        for (const item of rawArgs.data.slice(0, MAX_POINTS_PER_SERIES)) {
          const rec = asRecord(item);
          if (!rec) continue;
          const cat = String(rec.name ?? rec.label ?? rec.category ?? '').trim() || `项 ${derivedCats.length + 1}`;
          const numRes = toFiniteNumberOrNull(rec.value ?? rec.y);
          if (!numRes.ok) {
            return { ok: false, error: `render_chart 数据项 "${cat}" 包含非法数值。` };
          }
          derivedCats.push(cat);
          derivedVals.push(numRes.value);
        }
        if (categories.length === 0) {
          categories.push(...derivedCats);
        }
        rawSeriesList = [{ name: title, values: derivedVals }];
      } else if (chartType === 'scatter') {
        rawSeriesList = [{ name: title, points: rawArgs.data }];
      }
    } else {
      rawSeriesList = [{ name: title, values: rawArgs.data }];
    }
  }

  if (!rawSeriesList || rawSeriesList.length === 0) {
    return {
      ok: false,
      error: 'render_chart 需要提供至少 1 个数据系列（series）。',
    };
  }

  if (rawSeriesList.length > MAX_CHART_SERIES) {
    return {
      ok: false,
      error: `render_chart 系列数量超过上限（最多支持 ${MAX_CHART_SERIES} 个系列）。`,
    };
  }

  const series: ChartSeries[] = [];

  if (chartType === 'scatter') {
    for (let i = 0; i < rawSeriesList.length; i++) {
      const sRec = asRecord(rawSeriesList[i]);
      if (!sRec) continue;
      const name = cleanOptionalString(sRec.name ?? sRec.label, 80) ?? `系列 ${i + 1}`;
      const rawPoints = Array.isArray(sRec.points)
        ? sRec.points
        : Array.isArray(sRec.data)
          ? sRec.data
          : null;
      if (!rawPoints || rawPoints.length === 0) {
        return {
          ok: false,
          error: `散点图系列 "${name}" 需要提供 points: [{ x, y, label?, size? }] 数组。`,
        };
      }
      if (rawPoints.length > MAX_POINTS_PER_SERIES) {
        return {
          ok: false,
          error: `散点图系列 "${name}" 数据点超过上限（最多 ${MAX_POINTS_PER_SERIES} 点）。`,
        };
      }
      const points: ChartScatterPoint[] = [];
      for (const ptRaw of rawPoints) {
        let ptRec = asRecord(ptRaw);
        if (!ptRec && Array.isArray(ptRaw) && ptRaw.length >= 2) {
          ptRec = { x: ptRaw[0], y: ptRaw[1] };
        }
        if (!ptRec) {
          return { ok: false, error: `散点图系列 "${name}" 中存在格式无效的点。` };
        }
        const xRes = toFiniteNumberOrNull(ptRec.x);
        const yRes = toFiniteNumberOrNull(ptRec.y);
        if (!xRes.ok || xRes.value === null || !yRes.ok || yRes.value === null) {
          return { ok: false, error: `散点图系列 "${name}" 的 x/y 必须为有限数字。` };
        }
        const sizeRes = ptRec.size !== undefined ? toFiniteNumberOrNull(ptRec.size) : null;
        if (sizeRes && (!sizeRes.ok || (sizeRes.value !== null && sizeRes.value <= 0))) {
          return { ok: false, error: `散点图系列 "${name}" 的 size 必须为正数。` };
        }
        const label = cleanOptionalString(ptRec.label ?? ptRec.name, 80);
        points.push({
          x: xRes.value,
          y: yRes.value,
          ...(label ? { label } : {}),
          ...(sizeRes && sizeRes.ok && sizeRes.value !== null ? { size: sizeRes.value } : {}),
        });
      }
      series.push({ name, points });
    }
  } else {
    for (let i = 0; i < rawSeriesList.length; i++) {
      const sRec = asRecord(rawSeriesList[i]);
      if (!sRec) continue;
      const name = cleanOptionalString(sRec.name ?? sRec.label, 80) ?? `系列 ${i + 1}`;
      const rawVals = Array.isArray(sRec.values)
        ? sRec.values
        : Array.isArray(sRec.data)
          ? sRec.data
          : null;
      if (!rawVals || rawVals.length === 0) {
        return {
          ok: false,
          error: `数据系列 "${name}" 需要提供非空的 values 数组。`,
        };
      }
      if (rawVals.length > MAX_POINTS_PER_SERIES) {
        return {
          ok: false,
          error: `数据系列 "${name}" 数据长度超过上限（最多 ${MAX_POINTS_PER_SERIES} 项）。`,
        };
      }
      const values: Array<number | null> = [];
      let hasFiniteValue = false;
      for (const rawV of rawVals) {
        // Support pie/donut object items inside series.values or series.data
        const objV = asRecord(rawV);
        const candidate = objV ? (objV.value ?? objV.y) : rawV;
        if (objV && categories.length < rawVals.length) {
          const itemLabel = cleanOptionalString(objV.name ?? objV.label, 80);
          if (itemLabel) categories.push(itemLabel);
        }
        const numRes = toFiniteNumberOrNull(candidate);
        if (!numRes.ok) {
          return {
            ok: false,
            error: `数据系列 "${name}" 包含非法数值（仅允许有限数字或 null）。`,
          };
        }
        if (numRes.value !== null) {
          if ((chartType === 'pie' || chartType === 'donut') && numRes.value < 0) {
            return {
              ok: false,
              error: `饼图/环形图系列 "${name}" 不支持负数（发现 ${numRes.value}）。`,
            };
          }
          hasFiniteValue = true;
        }
        values.push(numRes.value);
      }
      if (!hasFiniteValue) {
        return {
          ok: false,
          error: `数据系列 "${name}" 至少需要包含一个有效数字。`,
        };
      }
      series.push({ name, values });
    }
  }

  if (series.length === 0) {
    return { ok: false, error: 'render_chart 未能解析出有效的数据系列。' };
  }

  let finalCategories = categories;
  if (chartType !== 'scatter') {
    const maxLen = Math.max(...series.map((s) => s.values?.length ?? 0));
    if (finalCategories.length === 0) {
      finalCategories = Array.from({ length: maxLen }, (_, idx) => `#${idx + 1}`);
    } else if (finalCategories.length < maxLen) {
      const padded = [...finalCategories];
      for (let i = padded.length; i < maxLen; i++) {
        padded.push(`#${i + 1}`);
      }
      finalCategories = padded;
    } else if (finalCategories.length > maxLen) {
      finalCategories = finalCategories.slice(0, maxLen);
    }

    if ((chartType === 'pie' || chartType === 'donut') && series.length > 1) {
      // Keep first series for pie/donut clarity unless user toggles
      series.splice(1);
    }
    if (chartType === 'radar' && finalCategories.length < 3) {
      return {
        ok: false,
        error: '雷达图（radar）至少需要 3 个维度（categories 长度 >= 3）。',
      };
    }
  }

  const stacked = rawArgs.stacked === true && (chartType === 'bar' || chartType === 'area');
  const horizontal = rawArgs.horizontal === true && chartType === 'bar';
  const smooth = rawArgs.smooth === false ? false : chartType === 'line' || chartType === 'area';
  const showValues = rawArgs.showValues === true || rawArgs.show_values === true;

  return {
    ok: true,
    value: {
      title,
      ...(subtitle ? { subtitle } : {}),
      chartType,
      categories: finalCategories,
      series,
      ...(xAxisLabel ? { xAxisLabel } : {}),
      ...(yAxisLabel ? { yAxisLabel } : {}),
      ...(unit ? { unit } : {}),
      ...(stacked ? { stacked: true } : {}),
      ...(horizontal ? { horizontal: true } : {}),
      ...(smooth ? { smooth: true } : {}),
      ...(showValues ? { showValues: true } : {}),
    },
  };
}

export function normalizeWidgetSpec(rawArgs: Record<string, unknown>): NormalizeResult<WidgetSpec> {
  const title = cleanOptionalString(rawArgs.title, 140);
  if (!title) {
    return { ok: false, error: 'render_widget 缺少必填参数 title（微件标题）。' };
  }

  const description = cleanOptionalString(rawArgs.description ?? rawArgs.subtitle, 300);
  const rawHtml = typeof rawArgs.html === 'string' ? rawArgs.html : '';
  const html = rawHtml.trim();
  if (!html) {
    return { ok: false, error: 'render_widget 缺少必填参数 html（非空 HTML/CSS/JS 内容）。' };
  }
  if (html.length > MAX_WIDGET_HTML_CHARS) {
    return {
      ok: false,
      error: `render_widget 的 html 内容过大（${html.length} 字符，上限 ${MAX_WIDGET_HTML_CHARS} 字符）。请精简代码结构。`,
    };
  }

  const rawHeight = Number(rawArgs.height);
  const height = Number.isFinite(rawHeight)
    ? Math.round(Math.min(MAX_WIDGET_HEIGHT, Math.max(MIN_WIDGET_HEIGHT, rawHeight)))
    : DEFAULT_WIDGET_HEIGHT;

  return {
    ok: true,
    value: {
      title,
      ...(description ? { description } : {}),
      html,
      height,
    },
  };
}

const MAX_TODO_ITEMS = 15;

export function normalizeFocusUpdate(
  rawArgs: Record<string, unknown>
): NormalizeResult<FocusUpdateSpec> {
  const rawFocus = rawArgs.focus ?? rawArgs.summary ?? rawArgs.status ?? rawArgs.label;
  if (typeof rawFocus !== 'string') {
    return {
      ok: false,
      error: 'update_focus 缺少必填参数 focus（当前工作方向概览短语）。',
    };
  }
  const collapsed = rawFocus.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return {
      ok: false,
      error: 'update_focus 的 focus 不能为空。',
    };
  }
  const focus = collapsed.length > 120 ? `${collapsed.slice(0, 119)}…` : collapsed;
  return { ok: true, value: { focus } };
}

function normalizeTodoStatus(raw: unknown): TodoItemStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'finished') return 'done';
  if (s === 'in_progress' || s === 'in-progress' || s === 'active' || s === 'running' || s === 'working' || s === 'doing') {
    return 'in_progress';
  }
  if (s === 'skipped' || s === 'cancelled' || s === 'canceled' || s === 'ignored') return 'skipped';
  if (s === 'failed' || s === 'error' || s === 'blocked') return 'failed';
  if (s === 'pending' || s === 'todo' || s === 'queued' || s === 'open') return 'pending';
  return 'pending';
}

export function normalizeTodoListSpec(
  rawArgs: Record<string, unknown>
): NormalizeResult<TodoListSpec> {
  const rawItems = Array.isArray(rawArgs.items)
    ? rawArgs.items
    : Array.isArray(rawArgs.steps)
      ? rawArgs.steps
      : Array.isArray(rawArgs.todos)
        ? rawArgs.todos
        : null;

  if (!rawItems || rawItems.length === 0) {
    return {
      ok: false,
      error: 'update_todos 需要提供非空的 items 数组，至少包含 1 个有效任务步骤。',
    };
  }

  const title = cleanOptionalString(rawArgs.title, 100);
  const items: TodoStepItem[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < rawItems.length && items.length < MAX_TODO_ITEMS; i++) {
    const rawItem = rawItems[i];
    if (typeof rawItem === 'string') {
      const clean = rawItem.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!clean) continue;
      let id = `todo_${items.length + 1}`;
      while (usedIds.has(id)) id = `${id}_`;
      usedIds.add(id);
      items.push({ id, title: clean, status: 'pending' });
      continue;
    }

    const obj = asRecord(rawItem);
    if (!obj) continue;
    const rawTitle = obj.title ?? obj.label ?? obj.content ?? obj.text ?? obj.task;
    const stepTitle = cleanOptionalString(
      typeof rawTitle === 'string' ? rawTitle.replace(/\s+/g, ' ') : rawTitle,
      200
    );
    if (!stepTitle) continue;

    let id = cleanOptionalString(obj.id, 48) ?? `todo_${items.length + 1}`;
    while (usedIds.has(id)) {
      id = `${id}_${items.length + 1}`;
    }
    usedIds.add(id);

    const status = normalizeTodoStatus(obj.status);
    const note = cleanOptionalString(obj.note ?? obj.detail, 160);
    items.push({
      id,
      title: stepTitle,
      status,
      ...(note ? { note } : {}),
    });
  }

  if (items.length === 0) {
    return {
      ok: false,
      error: 'update_todos 未能解析出任何有效的任务步骤（每个步骤需提供非空 title）。',
    };
  }

  return {
    ok: true,
    value: {
      ...(title ? { title } : {}),
      items,
    },
  };
}
