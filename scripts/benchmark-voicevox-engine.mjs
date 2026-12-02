// Isolated local engine only. No application or provider access, no audio written.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const mode = process.argv[2];
assert.ok(['cpu', 'gpu'].includes(mode) && process.argv.length === 3);
const url = 'http://127.0.0.1:50021';
const sentences = [
  '昨日は読みやすさで、青い栞を選んだよ。',
  '今日の薄い紙には、角が丸い方が合いそうだね。',
  'それならページの端も折れにくいと思うよ。',
];
const status = async path => {
  const response = await fetch(url + path, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  assert.ok(response.ok);
  return response.json();
};
const card = () => (execFileSync('nvidia-smi', ['--query-gpu=memory.used,utilization.gpu', '--format=csv,noheader,nounits'],
  { encoding: 'utf8', timeout: 4000 }).trim().split(',').map(Number));
async function measure(text) {
  const start = performance.now();
  const queryResponse = await fetch(url + '/audio_query?' + new URLSearchParams({ speaker: '14', text }), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  assert.ok(queryResponse.ok);
  const query = await queryResponse.json();
  const queryMs = performance.now() - start;
  Object.assign(query, { speedScale: .96, pitchScale: -.01, intonationScale: .94, outputSamplingRate: 24000, outputStereo: false });
  const at = performance.now();
  const result = await fetch(url + '/synthesis?speaker=14', {
    method: 'POST', body: JSON.stringify(query), headers: { 'content-type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  assert.ok(result.ok);
  const headers = performance.now();
  const bytes = Buffer.from(await result.arrayBuffer());
  assert.ok(bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WAVE');
  const end = performance.now();
  return { queryMs: Math.round(queryMs), synthesisHeadersMs: Math.round(headers - at),
    transferMs: Math.round(end - headers), totalMs: Math.round(end - start), wavBytes: bytes.length };
}
const before = card();
const version = await status('/version');
const capabilities = await status('/supported_devices');
const first = await measure(sentences.join(''));
const warm = [];
for (let run = 0; run < 3; run++) {
  const result = {};
  for (const [name, prompt] of (run % 2 ? [['long', sentences.join('')], ['short', sentences[0]]]
    : [['short', sentences[0]], ['long', sentences.join('')]])) result[name] = await measure(prompt);
  warm.push(result);
}
console.log(JSON.stringify({ mode, version, capabilities, beforeMemoryMiBAndUtil: before, afterMemoryMiBAndUtil: card(), first, warm }));
