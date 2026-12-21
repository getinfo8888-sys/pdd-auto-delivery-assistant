'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Engine, defaults } = require('../src/core/engine.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdd-keyword-followup-'));
  t.after(() => {
    if (path.dirname(dir) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('pdd-keyword-followup-')) throw Error('Unsafe cleanup');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let now = 1800000000000, adapter = async () => ({ status: 'confirmed', messageId: 'receipt-' + calls.length });
  const calls = [], filePath = path.join(dir, 'state.json');
  const create = () => new Engine({ filePath, now: () => now, sendMessage: async job => { calls.push(job); return adapter(job); } });
  const engine = create();
  engine.updateConfig({ ...defaults, running: true, autoReplyEnabled: true, greetingEnabled: false, replyDelaySeconds: 20,
    cooldownSeconds: 30, fallback: '默认咨询说明', replyRules: [
      { id: 'demo', name: '体验内容', keywords: ['体验'], content: 'https://example.test/demo', enabled: true },
      { id: 'help', name: '安装帮助', keywords: ['安装'], content: '安装说明', enabled: true },
    ] });
  return { engine, create, calls, now: () => now, advance: ms => { now += ms; }, respond: fn => { adapter = fn; },
    message: (id, text = '体验', extra = {}) => ({ shopId: 'shop', buyerId: 'buyer', messageId: id, text, direction: 'incoming', sentAt: now, ...extra }) };
}

test('unmatched follow-ups retain the keyword task, links and original delay without another fallback', async t => {
  const f = fixture(t), first = f.engine.ingestMessage(f.message('request'));
  f.advance(5000);
  const retained = f.engine.ingestMessage(f.message('followup', '我需要怎么操作？'));
  assert.equal(retained.id, first.id);
  assert.equal(retained.content, 'https://example.test/demo');
  assert.equal(retained.messageId, 'followup');
  assert.equal(retained.sourceText, '我需要怎么操作？');
  assert.equal(retained.replyMatchSourceText, '体验');
  assert.equal(retained.notBefore, first.notBefore);
  assert.deepEqual(retained.messageParts, first.messageParts);
  f.advance(5000); f.engine.ingestMessage(f.message('followup2', '在吗'));
  assert.equal(f.engine.snapshot().jobs.length, 1);
  assert.equal(f.engine.nextJob(), null);
  f.advance(10000);
  assert.equal(f.engine.nextJob().messageId, 'followup2');
  assert.equal((await f.engine.dispatch(first.id)).status, 'sent');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].content, first.content);
});

test('retained keyword intent survives restart and applies edited rule contents using the original keyword', t => {
  const f = fixture(t), first = f.engine.ingestMessage(f.message('request'));
  f.advance(1000); f.engine.ingestMessage(f.message('followup', '怎么操作？'));
  const reopened = f.create(); reopened.setRunning(true);
  const config = reopened.snapshot().config; config.replyRules[0].content = 'https://example.test/new-demo'; reopened.updateConfig(config);
  const job = reopened.snapshot().jobs.find(j => j.id === first.id);
  assert.equal(job.content, 'https://example.test/new-demo');
  assert.equal(job.messageId, 'followup');
  assert.equal(job.strategy, 'contains');
  assert.equal(job.replyMatchSourceText, '体验');
});

test('manual intervention still cancels a retargeted keyword answer', t => {
  const f = fixture(t), first = f.engine.ingestMessage(f.message('request'));
  f.advance(1000); f.engine.ingestMessage(f.message('followup', '怎么操作？'));
  f.advance(1000); f.engine.ingestMessage(f.message('manual', '人工已处理', { direction: 'outgoing' }));
  assert.equal(f.engine.snapshot().jobs.find(j => j.id === first.id).reason, 'manual_intervention');
  f.advance(1000); assert.equal(f.engine.ingestMessage(f.message('after-manual', '你好')).strategy, 'fallback');
});

test('another keyword, another buyer and older history never inherit the pending answer', t => {
  const f = fixture(t); f.engine.ingestMessage(f.message('request'));
  f.advance(1000);
  assert.equal(f.engine.ingestMessage(f.message('other-rule', '安装')).replyRuleId, 'help');
  assert.equal(f.engine.ingestMessage(f.message('other-buyer', '你好', { buyerId: 'another-buyer' })).strategy, 'fallback');
  assert.equal(f.engine.ingestMessage(f.message('older', '你好', { sentAt: f.now() - 10000, history: true })).strategy, 'fallback');
});

test('a confirmed keyword answer is never replayed for an unmatched follow-up', async t => {
  const f = fixture(t), job = f.engine.ingestMessage(f.message('request'));
  f.advance(20000); await f.engine.dispatch(job.id); f.advance(1000);
  assert.equal(f.engine.ingestMessage(f.message('followup', '你好')).strategy, 'fallback');
});

test('a platform preflight can retarget an unsent keyword and cancel a queued default, then reverify before dispatch', async t => {
  const f = fixture(t), job = f.engine.ingestMessage(f.message('request'));
  let latest;
  f.respond(async () => {
    latest = f.message('latest', '怎么操作？', { pending: true });
    assert.equal(f.engine.ingestMessage(latest).strategy, 'fallback', 'a sending task cannot be retargeted by the event stream');
    assert.ok(f.engine.retargetPendingKeywordReply(job.id, latest));
    return { status: 'deferred', reason: 'reverify latest message' };
  });
  f.advance(20000);
  assert.equal((await f.engine.dispatch(job.id)).status, 'queued');
  assert.equal(f.engine.snapshot().jobs.find(j => j.id !== job.id).status, 'cancelled');
  const retained = f.engine.snapshot().jobs.find(j => j.id === job.id);
  assert.equal(retained.messageId, 'latest');
  assert.equal(retained.replyMatchSourceText, '体验');
  assert.equal(retained.needsReplyVerification, true);
  f.respond(async task => { assert.equal(task.messageId, latest.messageId); return { status: 'confirmed', messageId: 'verified-latest' }; });
  f.advance(60000); assert.equal((await f.engine.dispatch(job.id)).status, 'sent');
  assert.equal(f.calls.length, 2);
});

test('preflight never retargets to an answered, different-rule or different-shop conversation', async t => {
  const f = fixture(t), job = f.engine.ingestMessage(f.message('request'));
  f.respond(async () => {
    assert.equal(f.engine.retargetPendingKeywordReply(job.id, f.message('answered', '你好')), null);
    assert.equal(f.engine.retargetPendingKeywordReply(job.id, f.message('another-rule', '安装', { pending: true })), null);
    assert.equal(f.engine.retargetPendingKeywordReply(job.id, f.message('another-shop', '你好', { pending: true, shopId: 'other' })), null);
    return { status: 'skipped', reason: 'manual reply already received' };
  });
  f.advance(20000); assert.equal((await f.engine.dispatch(job.id)).status, 'cancelled');
});

test('uncertain attempts remain untouched when the buyer sends a follow-up', async t => {
  const f = fixture(t), job = f.engine.ingestMessage(f.message('request'));
  f.respond(async () => { throw Error('receipt lost'); });
  f.advance(20000); assert.equal((await f.engine.dispatch(job.id)).status, 'uncertain');
  f.advance(1000); assert.equal(f.engine.ingestMessage(f.message('followup', '你好')).strategy, 'fallback');
  assert.equal(f.engine.snapshot().jobs.find(j => j.id === job.id).status, 'uncertain');
});
