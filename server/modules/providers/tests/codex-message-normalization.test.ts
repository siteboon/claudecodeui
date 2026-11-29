import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';

const provider = new CodexSessionsProvider();
const SESSION_ID = 'codex-normalization-session';
const TIMESTAMP = '2026-11-29T10:00:00.000Z';

for (const messageFlags of [{ isReasoning: true }, {}]) {
  test(`实时 reasoning 按 itemType 识别为思考（嵌套标记：${Boolean(messageFlags.isReasoning)}）`, () => {
    const [message, ...rest] = provider.normalizeMessage({
      type: 'item',
      itemType: 'reasoning',
      itemId: 'reasoning-1',
      timestamp: TIMESTAMP,
      message: { role: 'assistant', content: '先核对消息分类，再检查历史回读。', ...messageFlags },
    }, SESSION_ID);

    assert.equal(rest.length, 0);
    assert.equal(message?.kind, 'thinking');
    assert.equal(message?.content, '先核对消息分类，再检查历史回读。');
    assert.equal(message?.id, 'reasoning-1');
    assert.equal(message?.sessionId, SESSION_ID);
    assert.equal(message?.timestamp, TIMESTAMP);
    assert.equal(message?.provider, 'codex');
  });
}

test('同一实时 item 的更新保持稳定 id，不因重复归一化而新增消息', () => {
  for (const itemType of ['reasoning', 'agent_message']) {
    const rows = ['第一段', '第一段，第二段'].map((content) => provider.normalizeMessage({
      type: 'item', itemType, itemId: `${itemType}-1`,
      message: { role: 'assistant', content },
    }, SESSION_ID)[0]);

    assert.equal(rows[0]?.id, `${itemType}-1`);
    assert.equal(rows[1]?.id, rows[0]?.id);
    assert.equal(rows[1]?.content, '第一段，第二段');
  }
});

for (const historyFlags of [{ type: 'thinking' }, { type: 'message', isReasoning: true }]) {
  test(`历史思考保持原分类（${JSON.stringify(historyFlags)}）`, () => {
    const [message] = provider.normalizeMessage({
      ...historyFlags, uuid: 'history-reasoning-1', timestamp: TIMESTAMP,
      message: { role: 'assistant', content: '先核对消息分类，再检查历史回读。' },
    }, SESSION_ID);

    assert.equal(message?.kind, 'thinking');
    assert.equal(message?.content, '先核对消息分类，再检查历史回读。');
    assert.equal(message?.id, 'history-reasoning-1');
  });
}

test('实时普通回复与历史普通回复均保持正文', () => {
  for (const envelope of [
    { type: 'item', itemType: 'agent_message', itemId: 'reply-1' },
    { type: 'message', uuid: 'reply-1' },
  ]) {
    const [message] = provider.normalizeMessage({
      ...envelope, message: { role: 'assistant', content: '分类检查完成。' },
    }, SESSION_ID);

    assert.equal(message?.kind, 'text');
    assert.equal(message?.role, 'assistant');
    assert.equal(message?.content, '分类检查完成。');
    assert.equal(message?.id, 'reply-1');
  }
});

test('带 message.role 的实时计划仍走计划分支，并剥离引用标记', () => {
  const [message] = provider.normalizeMessage({
    type: 'item', itemType: 'agent_message', itemId: 'plan-1',
    message: { role: 'assistant', content: '<proposed_plan>\n# 修复消息分类\n</proposed_plan>\n\n<oai-mem-citation>\n<citation_entries>\nnotes.md:1-2|note=[分类规则]\n</citation_entries>\n</oai-mem-citation>' },
  }, SESSION_ID);

  assert.equal(message?.kind, 'tool_use');
  assert.equal(message?.toolName, 'ExitPlanMode');
  assert.equal(message?.id, 'plan-1');
  assert.deepEqual(message?.toolInput, { plan: '# 修复消息分类' });
  assert.deepEqual(message?.memoryCitations, [{ source: 'notes.md:1-2', note: '分类规则' }]);
});

test('带 message.role 的实时错误仍归类为错误', () => {
  const [message] = provider.normalizeMessage({
    type: 'item', itemType: 'error', itemId: 'error-1',
    message: { role: 'error', content: '请求失败' },
  }, SESSION_ID);

  assert.equal(message?.kind, 'error');
  assert.equal(message?.content, '请求失败');
  assert.equal(message?.id, 'error-1');
});
