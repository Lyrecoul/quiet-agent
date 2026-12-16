import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WIDGET_HEIGHT,
  evaluateToolPermission,
  formatQuestionResolutionForModel,
  INTERACTIVE_TOOLS,
  MAX_WIDGET_HEIGHT,
  MAX_WIDGET_HTML_CHARS,
  MIN_WIDGET_HEIGHT,
  normalizeAskQuestionSpec,
  normalizeChartSpec,
  normalizeFocusUpdate,
  normalizeTodoListSpec,
  normalizeWidgetSpec,
  parseQuestionResolutionFromToolOutput,
  type PermissionPresetId,
  type ToolJsonSchemaProperty,
} from '../index.js';

const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'description',
  'enum',
  'items',
  'properties',
  'required',
]);

function assertProviderUniversalSchema(node: ToolJsonSchemaProperty | Record<string, unknown>, path: string) {
  for (const key of Object.keys(node)) {
    expect(ALLOWED_SCHEMA_KEYS.has(key), `Unexpected schema key "${key}" at ${path}`).toBe(true);
  }
  const prop = node as ToolJsonSchemaProperty;
  if (prop.items) {
    assertProviderUniversalSchema(prop.items, `${path}.items`);
  }
  if (prop.properties) {
    for (const [childKey, childProp] of Object.entries(prop.properties)) {
      assertProviderUniversalSchema(childProp, `${path}.properties.${childKey}`);
    }
  }
}

describe('interactive tools normalization & safety', () => {
  it('normalizes ask_user_question specs with aliases, string options, and validation', () => {
    const res = normalizeAskQuestionSpec({
      title: '方案确认',
      questions: [
        {
          question: '选择目标格式？',
          options: ['Markdown', { label: 'JSON', description: '结构化输出', recommended: true }],
        },
        {
          id: 'features',
          question: '需要哪些特性？',
          is_multi_select: true,
          options: ['图例筛选', 'CSV 导出'],
          allow_custom_input: false,
          required: false,
        },
        {
          question: '补充需求',
          selectionMode: 'text',
          placeholder: '输入补充说明…',
        },
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.title).toBe('方案确认');
    expect(res.value.questions).toHaveLength(3);
    expect(res.value.questions[0]).toMatchObject({
      id: 'q1',
      selectionMode: 'single',
      allowCustomInput: true,
      required: true,
    });
    expect(res.value.questions[0]?.options[1]).toEqual({
      label: 'JSON',
      description: '结构化输出',
      recommended: true,
    });
    expect(res.value.questions[1]).toMatchObject({
      id: 'features',
      selectionMode: 'multiple',
      allowCustomInput: false,
      required: false,
    });
    expect(res.value.questions[2]).toMatchObject({
      id: 'q3',
      selectionMode: 'text',
      options: [],
      allowCustomInput: true,
      placeholder: '输入补充说明…',
    });

    const invalid = normalizeAskQuestionSpec({ questions: [] });
    expect(invalid.ok).toBe(false);
  });

  it('roundtrips question resolutions between model JSON output and history parser', () => {
    const specRes = normalizeAskQuestionSpec({
      questions: [
        { id: 'scope', question: '范围？', options: ['仅前端', '全栈'] },
        { id: 'note', question: '备注？', selectionMode: 'text' },
      ],
    });
    expect(specRes.ok).toBe(true);
    if (!specRes.ok) return;

    const submittedText = formatQuestionResolutionForModel(specRes.value, {
      status: 'submitted',
      answers: [
        {
          questionId: 'scope',
          question: '范围？',
          selectedOptions: ['全栈'],
          customText: '含单元测试',
        },
      ],
    });
    const parsedSubmitted = parseQuestionResolutionFromToolOutput(submittedText);
    expect(parsedSubmitted).toEqual({
      status: 'submitted',
      answers: [
        {
          questionId: 'scope',
          question: '范围？',
          selectedOptions: ['全栈'],
          customText: '含单元测试',
        },
        {
          questionId: 'note',
          question: '备注？',
          selectedOptions: [],
        },
      ],
    });

    const skippedText = formatQuestionResolutionForModel(specRes.value, {
      status: 'skipped',
      answers: [],
    });
    expect(parseQuestionResolutionFromToolOutput(skippedText)?.status).toBe('skipped');
  });

  it('normalizes all 7 chart types and rejects malformed inputs', () => {
    const lineRes = normalizeChartSpec({
      title: '延迟趋势',
      type: 'line',
      labels: ['Mon', 'Tue', 'Wed'],
      series: [{ name: 'P95', values: [120, -10, null] }],
      unit: 'ms',
    });
    expect(lineRes.ok).toBe(true);
    if (lineRes.ok) {
      expect(lineRes.value.chartType).toBe('line');
      expect(lineRes.value.categories).toEqual(['Mon', 'Tue', 'Wed']);
      expect(lineRes.value.series[0]?.values).toEqual([120, -10, null]);
      expect(lineRes.value.smooth).toBe(true);
    }

    const barRes = normalizeChartSpec({
      title: '季度营收',
      chartType: 'bar',
      categories: ['Q1', 'Q2'],
      series: [{ name: 'A', data: [10, 20] }],
      stacked: true,
      horizontal: true,
    });
    expect(barRes.ok).toBe(true);
    if (barRes.ok) {
      expect(barRes.value.stacked).toBe(true);
      expect(barRes.value.horizontal).toBe(true);
    }

    const areaRes = normalizeChartSpec({
      title: '流量面积',
      chartType: 'area',
      categories: ['00:00', '12:00'],
      series: [{ name: 'PV', values: [100, 320] }],
      stacked: true,
    });
    expect(areaRes.ok).toBe(true);

    const pieShorthand = normalizeChartSpec({
      title: '市场占比',
      chartType: 'pie',
      data: [
        { name: 'Chrome', value: 65 },
        { name: 'Safari', value: 20 },
      ],
    });
    expect(pieShorthand.ok).toBe(true);
    if (pieShorthand.ok) {
      expect(pieShorthand.value.categories).toEqual(['Chrome', 'Safari']);
      expect(pieShorthand.value.series[0]?.values).toEqual([65, 20]);
    }

    const donutRes = normalizeChartSpec({
      title: '开销分布',
      chartType: 'donut',
      categories: ['研发', '运维'],
      series: [{ name: '占比', values: [70, 30] }],
    });
    expect(donutRes.ok).toBe(true);

    const scatterRes = normalizeChartSpec({
      title: '相关性',
      chartType: 'scatter',
      series: [
        {
          name: '样本',
          points: [
            { x: 1, y: 2.5, label: 'A', size: 12 },
            { x: -3, y: 4 },
          ],
        },
      ],
    });
    expect(scatterRes.ok).toBe(true);

    const radarRes = normalizeChartSpec({
      title: '能力雷达',
      chartType: 'radar',
      categories: ['速度', '准确度', '成本'],
      series: [{ name: '模型 A', values: [90, 88, 76] }],
    });
    expect(radarRes.ok).toBe(true);

    // Rejections
    expect(
      normalizeChartSpec({
        title: '负值饼图',
        chartType: 'pie',
        categories: ['A', 'B'],
        series: [{ name: 'S', values: [10, -5] }],
      }).ok
    ).toBe(false);

    expect(
      normalizeChartSpec({
        title: '少维度雷达',
        chartType: 'radar',
        categories: ['A', 'B'],
        series: [{ name: 'S', values: [10, 20] }],
      }).ok
    ).toBe(false);

    expect(
      normalizeChartSpec({
        title: '非法数值',
        chartType: 'line',
        categories: ['A'],
        series: [{ name: 'S', values: ['abc' as unknown as number] }],
      }).ok
    ).toBe(false);
  });

  it('normalizes widget specs with height clamping and html size bounds', () => {
    const def = normalizeWidgetSpec({ title: '计算器', html: '<div>Hi</div>' });
    expect(def.ok).toBe(true);
    if (def.ok) expect(def.value.height).toBe(DEFAULT_WIDGET_HEIGHT);

    const low = normalizeWidgetSpec({ title: 'Low', html: '<p>x</p>', height: 20 });
    expect(low.ok && low.value.height).toBe(MIN_WIDGET_HEIGHT);

    const high = normalizeWidgetSpec({ title: 'High', html: '<p>x</p>', height: 9999 });
    expect(high.ok && high.value.height).toBe(MAX_WIDGET_HEIGHT);

    expect(normalizeWidgetSpec({ title: '', html: '<p>x</p>' }).ok).toBe(false);
    expect(normalizeWidgetSpec({ title: 'Empty', html: '   ' }).ok).toBe(false);
    expect(
      normalizeWidgetSpec({
        title: 'Huge',
        html: 'x'.repeat(MAX_WIDGET_HTML_CHARS + 1),
      }).ok
    ).toBe(false);
  });

  it('auto-allows interactive tools across all permission presets unless explicitly denied', () => {
    const presets: PermissionPresetId[] = ['review', 'default', 'auto', 'turbo'];
    for (const tool of INTERACTIVE_TOOLS) {
      for (const preset of presets) {
        const res = evaluateToolPermission({
          preset,
          toolName: tool.name,
          riskLevel: tool.defaultRisk,
        });
        expect(res.action).toBe('allow');
        expect(res.riskLevel).toBe('interactive');
      }
      const denied = evaluateToolPermission({
        preset: 'turbo',
        toolName: tool.name,
        riskLevel: tool.defaultRisk,
        persistentRules: [
          {
            id: 'deny_interactive',
            action: 'deny',
            toolName: tool.name,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      });
      expect(denied.action).toBe('deny');
    }
  });

  it('normalizes update_focus and update_todos specs with status aliases and validation', () => {
    const focusOk = normalizeFocusUpdate({ focus: '  Inspecting\n  auth flow  ' });
    expect(focusOk).toEqual({ ok: true, value: { focus: 'Inspecting auth flow' } });
    expect(normalizeFocusUpdate({ focus: '   ' }).ok).toBe(false);

    const todoOk = normalizeTodoListSpec({
      title: '重构计划',
      items: [
        { id: 's1', title: '阅读核心逻辑', status: 'completed', note: '已确认入口' },
        { title: '实现 diff 计算', status: 'working' },
        { label: '补充单元测试', status: 'todo' },
        { task: '跳过旧脚本', status: 'canceled' },
        '字符串步骤默认 pending',
      ],
    });
    expect(todoOk.ok).toBe(true);
    if (!todoOk.ok) return;
    expect(todoOk.value.title).toBe('重构计划');
    expect(todoOk.value.items).toEqual([
      { id: 's1', title: '阅读核心逻辑', status: 'done', note: '已确认入口' },
      { id: 'todo_2', title: '实现 diff 计算', status: 'in_progress' },
      { id: 'todo_3', title: '补充单元测试', status: 'pending' },
      { id: 'todo_4', title: '跳过旧脚本', status: 'skipped' },
      { id: 'todo_5', title: '字符串步骤默认 pending', status: 'pending' },
    ]);
    expect(normalizeTodoListSpec({ items: [] }).ok).toBe(false);
  });

  it('keeps INTERACTIVE_TOOLS schemas strictly provider-universal', () => {
    expect(INTERACTIVE_TOOLS.map((t) => t.name)).toEqual([
      'ask_user_question',
      'render_chart',
      'render_widget',
      'update_focus',
      'update_todos',
    ]);
    for (const tool of INTERACTIVE_TOOLS) {
      assertProviderUniversalSchema(tool.parameters, tool.name);
    }
  });
});
