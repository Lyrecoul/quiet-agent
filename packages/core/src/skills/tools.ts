import type { LocalToolDefinition } from '../tools/types.js';

/**
 * Read-only tool allowing the Agent to load full `SKILL.md` instructions or companion
 * reference files for enabled Skills on demand (progressive disclosure).
 */
export const SKILL_TOOLS: LocalToolDefinition[] = [
  {
    name: 'use_skill',
    description:
      'Load the full instructions (SKILL.md) or a specific companion reference file for an enabled Agent Skill listed in <available_skills>.',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description: 'The skill slug from <available_skills> (e.g. "code-review").',
        },
        file: {
          type: 'string',
          description:
            'Optional relative path to a companion file inside the skill directory (e.g. "references/checklist.md"). Omit to load SKILL.md.',
        },
      },
      required: ['slug'],
    },
  },
];
