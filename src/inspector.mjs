/** 为预设、历史和新研发技能提供统一的透视镜信息，并始终展示当前源码。 */
export function withInspector(skill) {
  const inspector = skill.inspector || {};
  return {
    ...skill,
    description: skill.description?.replaceAll('灵力', '魔力'),
    ...(skill.runtimeNote ? { runtimeNote: skill.runtimeNote.replaceAll('灵力', '魔力') } : {}),
    inspector: {
      ...inspector,
      rounds: inspector.rounds ?? null,
      revisions: inspector.revisions ?? (skill.version || 1),
      elapsedMs: inspector.elapsedMs ?? null,
      budgetLimit: inspector.budgetLimit ?? ((skill.manaCost || 10) * 2),
      sandboxTimeoutMs: 15,
      passedTrials: inspector.passedTrials || [{ id: 'baseline', name: '多楼层沙箱基准套件', kind: 'suite', passed: true }],
      source: skill.source || '',
    },
  };
}
