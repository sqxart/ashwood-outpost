import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  extractSpellFeedbackCodes,
  getFeedbackTagMeta,
  normalizeFeedbackPayload,
  redactFeedbackData,
} from '../src/spell-feedback.mjs';
import { sanitize } from '../src/review-export.mjs';

function readJsonlFile(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') rows.push(sanitize(redactFeedbackData(parsed)));
    } catch { /* 跳过损坏行 */ }
  }
  return rows;
}

function writeJsonl(filePath, rows) {
  const content = rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
  writeFileSync(filePath, content, 'utf8');
}

function readDecodeInput(spec) {
  if (!spec) return '';
  if (spec === '-' || spec === 'stdin') return readFileSync(0, 'utf8');
  if (existsSync(spec)) return readFileSync(spec, 'utf8');
  return spec;
}

function dedupeKey(item) {
  const p = String(item.prompt || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `${p}|${item.tier ?? 2}|${item.forbidden ? 1 : 0}`;
}

/** 聚合解码诊断码、反馈 JSONL 与静默遥测 JSONL，输出分类工单、回归评测集与 SFT/DPO 训练对。 */
export async function processFeedbackBatch({
  decodeText = '',
  feedbackPath = '',
  telemetryPath = '',
  outDir = './feedback-export',
} = {}) {
  const decodedBatch = decodeText ? await extractSpellFeedbackCodes(decodeText) : { decoded: [], errors: [] };
  const feedbackRows = [];
  for (const { payload } of decodedBatch.decoded) {
    feedbackRows.push({ ...payload, from: 'awfb1' });
  }
  for (const row of readJsonlFile(feedbackPath)) {
    try {
      const normalized = normalizeFeedbackPayload(row);
      feedbackRows.push({ ...normalized, id: row.id || '', from: 'feedback-jsonl' });
    } catch { /* 忽略不符合格式的旧行 */ }
  }

  const telemetryRaw = readJsonlFile(telemetryPath);
  const retentionEvents = telemetryRaw.filter(r => r.event === 'playable_verified' && r.spellId);
  const telemetryRuns = telemetryRaw.filter(r => r.event !== 'playable_verified');

  const verifiedSpellIds = new Set(retentionEvents.map(e => e.spellId));
  const verifiedReasons = new Map();
  for (const ev of retentionEvents) {
    const arr = verifiedReasons.get(ev.spellId) ?? [];
    arr.push(ev.reason || 'verified');
    verifiedReasons.set(ev.spellId, [...new Set(arr)]);
  }

  // 1. Triage Bugs (feedback items + failed telemetry runs)
  const triageBugs = [];
  for (const item of feedbackRows) {
    const tagMeta = getFeedbackTagMeta(item.tag);
    triageBugs.push({
      kind: 'player_feedback',
      id: item.id || '',
      tag: item.tag,
      tagLabel: tagMeta.label,
      prompt: item.prompt,
      note: item.note,
      spellId: item.spellId,
      spellName: item.spellName,
      tier: item.tier,
      forbidden: item.forbidden,
      mode: item.mode,
      channel: item.channel,
      healKind: item.healKind || null,
      error: item.roundErrors?.map(e => e.error).filter(Boolean).join('；') || item.errorCode || '',
      from: item.from,
      ts: item.ts,
    });
  }
  for (const run of telemetryRuns) {
    if (run.passed === true) continue;
    triageBugs.push({
      kind: 'telemetry_failure',
      id: run.id || '',
      tag: 'forge_failed',
      tagLabel: getFeedbackTagMeta('forge_failed').label,
      prompt: run.prompt || '',
      note: '',
      spellId: run.spellId || '',
      spellName: '',
      tier: run.tier ?? 2,
      forbidden: run.forbidden === true,
      mode: run.mode || 'create',
      channel: run.provider || 'server',
      healKind: run.healKind || null,
      error: run.round1Error || '',
      from: 'telemetry-jsonl',
      ts: run.ts || '',
    });
  }

  // 2. Regression Eval Set
  const evalMap = new Map();
  const upsertEval = entry => {
    if (!entry.prompt) return;
    const key = dedupeKey(entry);
    const existing = evalMap.get(key);
    if (!existing) {
      evalMap.set(key, {
        id: entry.id || `eval-${evalMap.size + 1}`,
        prompt: entry.prompt,
        mode: entry.mode || 'create',
        tier: entry.tier ?? 2,
        forbidden: entry.forbidden === true,
        expectedTags: entry.expectedTags ? [...new Set(entry.expectedTags)] : [],
        expectedPass: entry.expectedPass !== false,
        source: entry.source || '',
        from: [entry.from].filter(Boolean),
        playableVerified: Boolean(entry.playableVerified),
      });
    } else {
      existing.expectedTags = [...new Set([...existing.expectedTags, ...(entry.expectedTags || [])])];
      if (!existing.source && entry.source) existing.source = entry.source;
      if (entry.from && !existing.from.includes(entry.from)) existing.from.push(entry.from);
      if (entry.playableVerified) existing.playableVerified = true;
      if (entry.expectedPass === false) existing.expectedPass = false;
    }
  };
  for (const item of feedbackRows) {
    upsertEval({
      id: item.id,
      prompt: item.prompt,
      mode: item.mode,
      tier: item.tier,
      forbidden: item.forbidden,
      expectedTags: [item.tag],
      expectedPass: item.tag !== 'unsupported_mechanic',
      source: item.finalSource || item.rawSource || '',
      from: item.from,
      playableVerified: Boolean(item.spellId && verifiedSpellIds.has(item.spellId)),
    });
  }
  for (const run of telemetryRuns) {
    upsertEval({
      id: run.id,
      prompt: run.prompt || '',
      mode: run.mode || 'create',
      tier: run.tier ?? 2,
      forbidden: run.forbidden === true,
      expectedTags: run.passed ? [] : ['forge_failed'],
      expectedPass: true,
      source: run.finalSource || '',
      from: 'telemetry-jsonl',
      playableVerified: Boolean(run.spellId && verifiedSpellIds.has(run.spellId)),
    });
  }
  const regressionEval = [...evalMap.values()];

  // 3. SFT / DPO Training Pairs
  const dpoPairs = [];
  const sftPositives = [];
  const seenPairs = new Set();
  const seenSft = new Set();

  for (const run of telemetryRuns) {
    const prompt = String(run.prompt || '').trim();
    if (!prompt) continue;
    const chosen = String(run.finalSource || run.round2Raw || '').trim();
    const rejected = String(run.round1Raw || '').trim();
    const isVerified = Boolean(run.spellId && verifiedSpellIds.has(run.spellId));
    if (run.passed === true && rejected && chosen && rejected !== chosen && (run.round1Error || run.healKind)) {
      const k = `${prompt}|${rejected}|${chosen}`;
      if (!seenPairs.has(k)) {
        seenPairs.add(k);
        dpoPairs.push({
          kind: 'dpo',
          prompt,
          tier: run.tier ?? 2,
          forbidden: run.forbidden === true,
          rejected,
          chosen,
          error: run.round1Error || '',
          healKind: run.healKind || null,
          playableVerified: isVerified,
          from: 'telemetry-jsonl',
        });
      }
    }
    if (run.passed === true && chosen) {
      const k = `${prompt}|${chosen}`;
      if (!seenSft.has(k)) {
        seenSft.add(k);
        sftPositives.push({
          kind: 'sft',
          prompt,
          tier: run.tier ?? 2,
          forbidden: run.forbidden === true,
          source: chosen,
          spellId: run.spellId || '',
          playableVerified: isVerified,
          verifiedReasons: isVerified ? (verifiedReasons.get(run.spellId) || []) : [],
          priority: isVerified ? 'high' : 'normal',
          from: 'telemetry-jsonl',
        });
      }
    }
  }
  for (const item of feedbackRows) {
    const prompt = String(item.prompt || '').trim();
    if (!prompt) continue;
    const rawSrc = String(item.rawSource || '').trim();
    const finalSrc = String(item.finalSource || '').trim();
    const isVerified = Boolean(item.spellId && verifiedSpellIds.has(item.spellId));
    if (rawSrc && finalSrc && rawSrc !== finalSrc && item.tag !== 'forge_failed') {
      const k = `${prompt}|${rawSrc}|${finalSrc}`;
      if (!seenPairs.has(k)) {
        seenPairs.add(k);
        dpoPairs.push({
          kind: 'dpo',
          prompt,
          tier: item.tier,
          forbidden: item.forbidden,
          rejected: rawSrc,
          chosen: finalSrc,
          error: item.roundErrors?.[0]?.error || '',
          healKind: item.healKind || null,
          playableVerified: isVerified,
          from: item.from,
        });
      }
    }
    if (isVerified && (finalSrc || rawSrc)) {
      const src = finalSrc || rawSrc;
      const k = `${prompt}|${src}`;
      if (!seenSft.has(k)) {
        seenSft.add(k);
        sftPositives.push({
          kind: 'sft',
          prompt,
          tier: item.tier,
          forbidden: item.forbidden,
          source: src,
          spellId: item.spellId || '',
          playableVerified: true,
          verifiedReasons: verifiedReasons.get(item.spellId) || [],
          priority: 'high',
          from: item.from,
        });
      }
    }
  }

  sftPositives.sort((a, b) => Number(b.playableVerified) - Number(a.playableVerified));
  const sftDpoPairs = [...dpoPairs, ...sftPositives];

  // Build Markdown summary
  const tagCounts = {};
  for (const bug of triageBugs) tagCounts[bug.tag] = (tagCounts[bug.tag] || 0) + 1;
  const mdLines = [
    '# 灰林前哨 · 造法反馈分诊汇总',
    '',
    `- 总问题数：${triageBugs.length}（玩家反馈 ${feedbackRows.length} · 遥测失败 ${triageBugs.length - feedbackRows.length}）`,
    `- 解码诊断码：${decodedBatch.decoded.length} 成功 / ${decodedBatch.errors.length} 无效`,
    `- 回归评测集：${regressionEval.length} 条`,
    `- SFT/DPO 训练对：${sftDpoPairs.length} 条（DPO ${dpoPairs.length} · SFT ${sftPositives.length} · 实战验证 ${sftPositives.filter(x => x.playableVerified).length}）`,
    '',
    '## 标签分布',
    '',
    ...Object.entries(tagCounts).map(([tag, count]) => `- ${getFeedbackTagMeta(tag).label} (\`${tag}\`)：${count}`),
    '',
    '## 明细清单',
    '',
    '| 来源 | 分类 | 阶级 | 描述 | 补充 / 报错 |',
    '| --- | --- | --- | --- | --- |',
    ...triageBugs.slice(0, 200).map(b => {
      const cell = v => String(v || '—').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').slice(0, 80);
      return `| ${cell(b.from)} | ${cell(b.tagLabel)} | T${b.tier}${b.forbidden ? '·禁' : ''} | ${cell(b.prompt)} | ${cell(b.note || b.error)} |`;
    }),
    '',
  ];

  const resolvedOut = resolve(outDir);
  mkdirSync(resolvedOut, { recursive: true });
  writeJsonl(join(resolvedOut, 'triage-bugs.jsonl'), triageBugs);
  writeFileSync(join(resolvedOut, 'triage-bugs.md'), mdLines.join('\n'), 'utf8');
  writeJsonl(join(resolvedOut, 'regression-eval.jsonl'), regressionEval);
  writeJsonl(join(resolvedOut, 'sft-dpo-pairs.jsonl'), sftDpoPairs);

  return {
    outDir: resolvedOut,
    decodedCount: decodedBatch.decoded.length,
    decodeErrors: decodedBatch.errors.length,
    triageCount: triageBugs.length,
    evalCount: regressionEval.length,
    dpoCount: dpoPairs.length,
    sftCount: sftPositives.length,
    verifiedCount: sftPositives.filter(x => x.playableVerified).length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      decode: { type: 'string' },
      feedback: { type: 'string' },
      telemetry: { type: 'string' },
      'out-dir': { type: 'string' },
    },
  });
  const decodeText = values.decode ? readDecodeInput(values.decode) : '';
  const summary = await processFeedbackBatch({
    decodeText,
    feedbackPath: values.feedback || '',
    telemetryPath: values.telemetry || '',
    outDir: values['out-dir'] || './feedback-export',
  });
  console.log(JSON.stringify(summary, null, 2));
}
