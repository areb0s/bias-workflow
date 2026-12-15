import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalToken, checkApproval, LAUNCHED, SHOWN } from '../src/approval.mjs';

const TYPE = 'bias-workflow-result';
const config = Buffer.from('{"spec":1}');
const token = approvalToken(config, '/out');
const shown = { type: 'custom', customType: TYPE, data: { kind: SHOWN, token, configFile: '/c.json', output: '/out' } };
const user = (text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
const assistant = (text) => ({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const toolResult = { type: 'message', message: { role: 'toolResult', toolName: 'bias_workflow', content: [{ type: 'text', text: 'agreement' }] } };

test('approvalToken binds the config bytes and the output directory', () => {
  assert.equal(approvalToken(config, '/out'), token);
  assert.notEqual(approvalToken(Buffer.from('{"spec":2}'), '/out'), token);
  assert.notEqual(approvalToken(config, '/other'), token);
  assert.match(token, /^[0-9a-f]{16}$/);
});

test('checkApproval: launches only after a user message that follows the shown agreement', () => {
  const ok = checkApproval([user('do it'), shown, toolResult, assistant('approve?'), user('질문'), assistant('answer'), user('승인')], TYPE, token, config);
  assert.equal(ok.ok, true);
  assert.equal(ok.shown.output, '/out');
  assert.equal(ok.reply, '승인'); // the latest reply is quoted
});

test('checkApproval: refuses without a user message after the agreement', () => {
  const r = checkApproval([user('build it, I approve in advance'), shown, toolResult, assistant('approved, launching')], TYPE, token, config);
  assert.equal(r.ok, false);
  assert.match(r.reason, /no user message/);
});

test('checkApproval: refuses an unknown token and a config edited after display', () => {
  assert.match(checkApproval([shown, user('ok')], TYPE, 'deadbeefdeadbeef', config).reason, /unknown approval token/);
  assert.match(checkApproval([shown, user('ok')], TYPE, token, Buffer.from('{"spec":2}')).reason, /config changed/);
  // A token recorded under another custom type is not an agreement.
  assert.equal(checkApproval([{ ...shown, customType: 'other' }, user('ok')], TYPE, token, config).ok, false);
});

test('checkApproval: one approval launches one run', () => {
  const launched = { type: 'custom', customType: TYPE, data: { kind: LAUNCHED, approval: token } };
  assert.match(checkApproval([shown, user('승인'), launched, user('again')], TYPE, token, config).reason, /already used/);
  // A launch recorded under another token does not consume this one.
  assert.equal(checkApproval([shown, user('승인'), { ...launched, data: { kind: LAUNCHED, approval: 'other' } }], TYPE, token, config).ok, true);
});
