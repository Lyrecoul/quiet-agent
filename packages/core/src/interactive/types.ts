export const INTERACTIVE_TOOL_NAMES = new Set<string>([
  'ask_user_question',
  'render_chart',
  'render_widget',
  'update_focus',
  'update_todos',
]);

export function isInteractiveToolName(toolName: string): boolean {
  return INTERACTIVE_TOOL_NAMES.has(toolName);
}

export type QuestionSelectionMode = 'single' | 'multiple' | 'text';

export interface QuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface UserQuestionItem {
  id: string;
  question: string;
  selectionMode: QuestionSelectionMode;
  options: QuestionOption[];
  allowCustomInput: boolean;
  placeholder?: string;
  required: boolean;
}

export interface AskUserQuestionSpec {
  title?: string;
  description?: string;
  questions: UserQuestionItem[];
}

export interface UserQuestionRequestPayload {
  questionId: string;
  runId: string;
  callId: string;
  spec: AskUserQuestionSpec;
}

export interface UserQuestionAnswer {
  questionId: string;
  question: string;
  selectedOptions: string[];
  customText?: string;
}

export interface UserQuestionResolution {
  status: 'submitted' | 'skipped' | 'cancelled';
  answers: UserQuestionAnswer[];
  note?: string;
}

export interface UserQuestionGate {
  waitForAnswer(questionId: string, signal: AbortSignal): Promise<UserQuestionResolution>;
}

export type ChartType = 'line' | 'bar' | 'area' | 'pie' | 'donut' | 'scatter' | 'radar';

export interface ChartScatterPoint {
  x: number;
  y: number;
  label?: string;
  size?: number;
}

export interface ChartSeries {
  name: string;
  values?: Array<number | null>;
  points?: ChartScatterPoint[];
}

export interface ChartSpec {
  title: string;
  subtitle?: string;
  chartType: ChartType;
  categories: string[];
  series: ChartSeries[];
  xAxisLabel?: string;
  yAxisLabel?: string;
  unit?: string;
  stacked?: boolean;
  horizontal?: boolean;
  smooth?: boolean;
  showValues?: boolean;
}

export interface WidgetSpec {
  title: string;
  description?: string;
  html: string;
  height: number;
}

export interface FocusUpdateSpec {
  focus: string;
}

export type TodoItemStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface TodoStepItem {
  id: string;
  title: string;
  status: TodoItemStatus;
  note?: string;
}

export interface TodoListSpec {
  title?: string;
  items: TodoStepItem[];
}
