import { conversationItemsToTurns, type ChatTurn } from '../data/seedData';
import { useAppStore } from '../store/useAppStore';

function formatExportTimestamp(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function formatTableAsMarkdown(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${row.join(' | ')} |`).join('\n');
  return [head, sep, body].join('\n');
}

function extractTurnAssistantMarkdown(turn: ChatTurn): string {
  const sections: string[] = [];

  if (turn.blocks) {
    for (const block of turn.blocks) {
      if (block.kind === 'prose' && block.text.trim()) {
        sections.push(block.text.trim());
      } else if (block.kind === 'surface') {
        const idSet = new Set(block.surfaceIds);
        for (const surface of turn.interactiveSurfaces ?? []) {
          if (!idSet.has(surface.id)) continue;
          const title =
            surface.kind === 'chart'
              ? surface.chartSpec?.title || '交互图表'
              : surface.widgetSpec?.title || '交互微件';
          const kindLabel = surface.kind === 'chart' ? '图表' : '微件';
          sections.push(`> [${kindLabel}] ${title}`);
        }
      }
    }
  } else {
    if (turn.proseParagraphs?.length) sections.push(...turn.proseParagraphs);
    if (turn.proseHeading) sections.push(`#### ${turn.proseHeading}`);
    if (turn.proseBullets?.length) {
      sections.push(turn.proseBullets.map((b) => `- **${b.bold}**：${b.body}`).join('\n'));
    }
    if (turn.table) {
      sections.push(formatTableAsMarkdown(turn.table.headers, turn.table.rows));
    }
    if (turn.codeBlock) {
      sections.push(`\`\`\`${turn.codeBlock.language}\n${turn.codeBlock.code}\n\`\`\``);
    }
    if (turn.streamChunks?.length) {
      const joined = turn.streamChunks.join('').trim();
      if (joined) sections.push(joined);
    }
    if (turn.interactiveSurfaces?.length) {
      for (const surface of turn.interactiveSurfaces) {
        const title =
          surface.kind === 'chart'
            ? surface.chartSpec?.title || '交互图表'
            : surface.widgetSpec?.title || '交互微件';
        const kindLabel = surface.kind === 'chart' ? '图表' : '微件';
        sections.push(`> [${kindLabel}] ${title}`);
      }
    }
    if (turn.questions?.length) {
      const qaLines: string[] = [];
      for (const q of turn.questions) {
        if (q.resolution?.status === 'submitted' && q.resolution.answers.length > 0) {
          const answerSummary = q.resolution.answers
            .map((a) => {
              const vals = [...a.selectedOptions, ...(a.customText ? [a.customText] : [])].join('、');
              return `${a.question}: ${vals}`;
            })
            .join('；');
          qaLines.push(`- **${q.spec.title || '确认问题'}**：${answerSummary}`);
        }
      }
      if (qaLines.length > 0) {
        sections.push(`> **已确认问答**\n${qaLines.join('\n')}`);
      }
    }
    if (turn.todoList?.items?.length) {
      const todoLines = turn.todoList.items.map((item) => {
        const mark = item.status === 'done' ? 'x' : item.status === 'skipped' ? '-' : ' ';
        return `- [${mark}] ${item.title}`;
      });
      sections.push(todoLines.join('\n'));
    }
  }

  return sections.join('\n\n').trim();
}

export function formatConversationAsMarkdown(options: {
  title: string;
  projectName?: string;
  turns: readonly ChatTurn[];
}): string {
  const cleanTitle = options.title.trim() || '未命名对话';
  const metaParts: string[] = [];
  if (options.projectName?.trim()) {
    metaParts.push(`工作区：${options.projectName.trim()}`);
  }
  metaParts.push(`导出时间：${formatExportTimestamp()}`);

  const header = [`# ${cleanTitle}`, `> ${metaParts.join(' · ')}`].join('\n\n');

  const body = options.turns.map((turn, idx) => {
    const turnParts: string[] = [`## 第 ${idx + 1} 轮 · 提问`];
    if (turn.attachments && turn.attachments.length > 0) {
      const names = turn.attachments.map((a) => a.name).join('、');
      turnParts.push(`> 附件：${names}`);
    }
    if (turn.userText.trim()) {
      turnParts.push(turn.userText.trim());
    }
    const assistantMd = extractTurnAssistantMarkdown(turn);
    if (assistantMd) {
      turnParts.push('### 回复', assistantMd);
    }
    return turnParts.join('\n\n');
  });

  if (body.length === 0) return header;
  return `${header}\n\n---\n\n${body.join('\n\n---\n\n')}`;
}

export function downloadMarkdownFile(title: string, markdown: string): string {
  const baseName = title.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'conversation';
  const fileName = baseName.toLowerCase().endsWith('.md') ? baseName : `${baseName}.md`;
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
  return fileName;
}

export async function loadConversationTurnsForExport(convId: string): Promise<ChatTurn[]> {
  const cached = useAppStore.getState().turnsByConv[convId];
  if (cached && cached.length > 0) {
    return cached;
  }
  if (window.quietAgent?.getConversationItems) {
    const items = await window.quietAgent.getConversationItems(convId);
    return conversationItemsToTurns(items);
  }
  return cached ?? [];
}
