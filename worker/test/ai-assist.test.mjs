// Your own AI (frontend/ai-assist.js): which provider a key is from, which models to offer, the
// requests each provider gets (with a fake fetch: no key, no network), and how an AI's answer is
// checked before the AI DJ or JAM uses it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
globalThis.window = globalThis.window || {};
req('../../frontend/jam-engine.js');
const J = globalThis.window.JamEngine;
const AI = req('../../frontend/ai-assist.js');

// a fetch that records what it was sent and answers from a list
function fakeFetch(answers) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)];
    return { status: a.status || 200, ok: (a.status || 200) < 400, headers: { get: () => null }, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) };
  };
  f.calls = calls;
  return f;
}

test('a key says which AI it is from', () => {
  assert.equal(AI.detect('sk-ant-api03-xyz'), 'anthropic');
  assert.equal(AI.detect('gsk_abc'), 'groq');
  assert.equal(AI.detect('AIzaSyabc'), 'gemini');
  assert.equal(AI.detect('sk-or-v1-abc'), 'openrouter');
  assert.equal(AI.detect('xai-abc'), 'xai');
  assert.equal(AI.detect('sk-proj-abc'), 'openai');
  assert.equal(AI.detect('  plainkey  '), '');
  assert.equal(AI.mask('gsk_1234567890abcd'), 'gsk_…abcd');
  assert.ok(!AI.mask('gsk_1234567890abcd').includes('567890'), 'the middle of a key is never shown');
});

test('the recommended model comes first, tools that can\'t plan are left out', () => {
  assert.deepEqual(AI.rankModels('groq', ['whisper-large-v3', 'openai/gpt-oss-20b', 'llama-guard-4', 'openai/gpt-oss-120b'])[0], 'openai/gpt-oss-120b');
  assert.ok(!AI.rankModels('groq', ['whisper-large-v3', 'openai/gpt-oss-20b']).includes('whisper-large-v3'));
  assert.equal(AI.rankModels('gemini', ['gemini-3.6-flash', 'text-embedding-004', 'gemini-3.8-flash', 'gemini-3.8-flash-lite'])[0], 'gemini-3.8-flash');
  assert.equal(AI.rankModels('anthropic', ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-4-8-20260101'])[0], 'claude-opus-5-5');
  assert.ok(!AI.rankModels('anthropic', ['claude-opus-4-8-20260101']).length, 'dated snapshots are skipped');
});

test('each provider gets the request it expects', async () => {
  const sys = 'S', user = 'U';
  // Claude: the key in x-api-key, the browser header, effort for the 5.x models, text blocks only
  let f = fakeFetch([{ body: { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"a":1}' }] } }]);
  assert.equal(await AI.chat({ p: 'anthropic', key: 'sk-ant-k', model: 'claude-opus-5-5', fetch: f }, sys, user, { effort: 'medium' }), '{"a":1}');
  let c = f.calls[0];
  assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(c.init.headers['x-api-key'], 'sk-ant-k');
  assert.equal(c.init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.deepEqual(c.body.output_config, { effort: 'medium' });
  assert.equal(c.body.system, 'S'); assert.equal(c.body.thinking, undefined, 'no thinking setting: Opus 5.5 rejects "disabled"');
  // a refusal is said in words
  f = fakeFetch([{ body: { stop_reason: 'refusal', content: [] } }]);
  await assert.rejects(AI.chat({ p: 'anthropic', key: 'k', fetch: f }, sys, user), /declined/);
  // Gemini: the key in a header (never in the URL), JSON asked for, its thinking parts skipped
  f = fakeFetch([{ body: { candidates: [{ content: { parts: [{ text: 'hm', thought: true }, { text: '{"b":2}' }] } }] } }]);
  assert.equal(await AI.chat({ p: 'gemini', key: 'AIzaK', model: 'gemini-3.8-flash', fetch: f }, sys, user), '{"b":2}');
  c = f.calls[0];
  assert.match(c.url, /models\/gemini-3\.8-flash:generateContent$/); assert.ok(!c.url.includes('AIzaK'));
  assert.equal(c.init.headers['x-goog-api-key'], 'AIzaK');
  assert.equal(c.body.generationConfig.responseMimeType, 'application/json');
  // Groq: a bearer key, JSON mode, a cap on the answer (its free minute counts it) and reasoning effort
  f = fakeFetch([{ body: { choices: [{ message: { content: '{"c":3}' } }] } }]);
  assert.equal(await AI.chat({ p: 'groq', key: 'gsk_k', model: 'openai/gpt-oss-120b', fetch: f }, sys, user, { effort: 'medium' }), '{"c":3}');
  c = f.calls[0];
  assert.equal(c.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(c.init.headers.authorization, 'Bearer gsk_k');
  assert.deepEqual(c.body.response_format, { type: 'json_object' });
  assert.equal(c.body.max_completion_tokens, 5000); assert.equal(c.body.reasoning_effort, 'low', 'medium can think the whole answer away on a free key');
  // a model without JSON mode: asked again without it
  f = fakeFetch([{ status: 400, body: { error: { message: 'response_format is not supported' } } }, { body: { choices: [{ message: { content: '{}' } }] } }]);
  await AI.chat({ p: 'mistral', key: 'k', fetch: f }, sys, user);
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].body.response_format, undefined);
});

test('errors are said in plain words, a short rate limit is waited out once', async () => {
  let f = fakeFetch([{ status: 401, body: { error: { message: 'Invalid API Key' } } }]);
  await assert.rejects(AI.chat({ p: 'groq', key: 'k', fetch: f }, 's', 'u'), /key was refused/);
  f = fakeFetch([{ status: 404, body: {} }]);
  await assert.rejects(AI.chat({ p: 'openai', key: 'k', model: 'gpt-nope', fetch: f }, 's', 'u'), /gpt-nope isn't available/);
  f = fakeFetch([{ status: 429, body: { error: { message: 'Rate limit reached. Please try again in 0.1s.' } } }, { body: { choices: [{ message: { content: '{"ok":1}' } }] } }]);
  assert.equal(await AI.chat({ p: 'groq', key: 'k', fetch: f }, 's', 'u'), '{"ok":1}');
  assert.equal(f.calls.length, 2);
  f = fakeFetch([{ status: 429, body: { error: { message: 'Please try again in 40m' } } }]);
  await assert.rejects(AI.chat({ p: 'groq', key: 'k', fetch: f }, 's', 'u'), /hit its limit/);
  assert.equal(f.calls.length, 1, 'a long wait isn\'t waited');
});

test('an answer cut off is asked once more, thinking less', async () => {
  let f = fakeFetch([{ body: { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"a":' }] } }, { body: { stop_reason: 'end_turn', content: [{ type: 'text', text: '{"a":1}' }] } }]);
  assert.deepEqual(await AI.ask({ p: 'anthropic', key: 'k', model: 'claude-opus-5-5', fetch: f }, { system: 's', user: 'u' }, { effort: 'medium' }), { a: 1 });
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].body.output_config.effort, 'low');
  f = fakeFetch([{ body: { choices: [{ finish_reason: 'length', message: { content: '{"a":' } }] } }]);
  await assert.rejects(AI.ask({ p: 'openai', key: 'k', fetch: f }, { system: 's', user: 'u' }, { effort: 'low' }), /cut off/);
  assert.equal(f.calls.length, 1, 'already low: said in words, not asked again');
});

test('an answer is read with or without a code fence', () => {
  assert.deepEqual(AI.parseJSON('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(AI.parseJSON('Here you go: {"a":[1,2]} enjoy'), { a: [1, 2] });
  assert.throws(() => AI.parseJSON('no json here'), /couldn't be read/);
});

const songs = [
  { id: 'm1', t: 'One', mine: true }, { id: 'm2', t: 'Two', mine: true }, { id: 'm3', t: 'Three', mine: true },
  { id: 'f1', t: 'Lib A' }, { id: 'f2', t: 'Lib B' }, { id: 'f3', t: 'Lib C' }
];

test('a set from the AI is checked: every song of yours once, no made-up songs, fillers capped', () => {
  const r = { name: 'Rooftop', note: 'n', order: [
    { id: 'm2', section: 'Warm-up', mix: 'blend', beats: 16, play: 'auto', genre: 'Funk', why: 'w' },
    { id: 'zz9' }, { id: 'm2' }, { id: 'f1', mix: 'wobble' }, { id: 'f2' }, { id: 'm1', play: 'forever' }] };
  const out = AI.checkSet(r, { songs, fillers: true, keep: false });
  const ids = out.order.map(x => x.id);
  assert.deepEqual(ids, ['m2', 'f1', 'm1', 'm3'], 'one filler for three songs, the made-up one and the repeat are out, m3 put back');
  assert.equal(out.order[0].section, 'Warm-up'); assert.equal(out.order[0].mix, 'blend');
  assert.equal(out.order[1].mix, '', 'a mix type that doesn\'t exist is dropped');
  assert.equal(out.order[2].play, '', 'and so is a length that doesn\'t');
  assert.ok(out.order[3].missing);
  assert.equal(out.fixes.length, 2);
  // fillers off: none; keep my order: yours go back in your order
  const k = AI.checkSet({ order: [{ id: 'm3' }, { id: 'f1' }, { id: 'm1' }, { id: 'm2' }] }, { songs, fillers: false, keep: true });
  assert.deepEqual(k.order.map(x => x.id), ['m1', 'm2', 'm3']);
  assert.throws(() => AI.checkSet({ order: [] }, { songs: songs.filter(x => !x.mine) }), /didn't send a set/);
});

test('JAM takes only settings it can play', () => {
  const r = AI.checkJamSay({ genre: 'jazz', bpm: 400, meter: '5/4', key: 'D minor', chords: ['Dm7', 'G7', 'Cmaj7', 'Banana'], kit: 'acoustic', bass: 'upright', keys: 'kazoo', pads: 'strings', fx: { reverb: 150, filter: -30, space: 'hall', delayTime: '1/3' }, note: 'smoky' }, J);
  assert.equal(r.spec.genre, 'jazz'); assert.equal(r.spec.bpm, 200, 'tempo clamped');
  assert.equal(r.spec.meter, undefined, '5/4 isn\'t a JAM meter');
  assert.equal(r.spec.chords.length, 3, 'a chord name it can\'t read is left out');
  assert.equal(r.spec.keysTone, undefined); assert.equal(r.spec.padsTone, 'strings'); assert.equal(r.spec.bassTone, 'upright');
  assert.equal(r.fx.reverb, 100); assert.equal(r.fx.filter, -30); assert.equal(r.fx.space, 'hall'); assert.equal(r.fx.delayTime, undefined);
  assert.throws(() => AI.checkJamSay({ genre: 'polka' }, J), /didn't send settings/);
  const ideas = AI.checkIdeas({ ideas: [{ title: 'Lift', chords: ['F', 'G', 'Am'], genre: 'pop', bpm: 120 }, { title: 'Nothing', chords: ['X'] }] }, J, 'A minor');
  assert.equal(ideas.length, 1); assert.equal(ideas[0].chords.length, 3); assert.equal(ideas[0].genre, 'pop');
});
