// Local integration of the two actual clients; all state/credentials are disposable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron, chromium } from 'playwright';
import electron from 'electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && !['--local', '--presentation'].includes(args[0]))) {
  throw new Error('Usage: adaptive-core.mjs [--local | --presentation]');
}
const local = args[0] === '--local';
const presentationOnly = args[0] === '--presentation';
const coreProvider = local ? 'ollama' : 'mock';
const localModel = 'qwen3.5:2b';
const ollamaPort = process.env.ADAPTIVE_TEST_OLLAMA_PORT ?? '11434';
if (local && (!/^[1-9][0-9]{0,4}$/u.test(ollamaPort) || Number(ollamaPort) > 65535)) throw new Error('Invalid ADAPTIVE_TEST_OLLAMA_PORT');
const replyTimeoutMs = local ? 68_000 : 7_000;
if (!process.env.ADAPTIVE_TEST_ROOT) throw new Error('Set ADAPTIVE_TEST_ROOT to the Adaptive private worktree.');
const adaptive = path.resolve(process.env.ADAPTIVE_TEST_ROOT);
const frontend = path.join(adaptive, 'frontend');
const backendUrl = 'http://127.0.0.1:18234';
const webUrl = 'http://127.0.0.1:15234';
const deskToken = randomBytes(32).toString('hex');
const webToken = randomBytes(32).toString('hex');
const sampleVrm = process.env.ADAPTIVE_TEST_VRM_FILE ? path.resolve(process.env.ADAPTIVE_TEST_VRM_FILE) : null;
if (sampleVrm && (!sampleVrm.toLowerCase().endsWith('.vrm') || !(await stat(sampleVrm)).isFile())) {
  throw new Error('ADAPTIVE_TEST_VRM_FILE must point to a permitted local VRM test asset.');
}
if (presentationOnly && !sampleVrm) throw new Error('--presentation requires an explicit permitted ADAPTIVE_TEST_VRM_FILE.');
const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:OPENAI|AZURE_OPENAI|ADAPTIVE_|APP_ENABLE_|SHIZUKU_|OLLAMA_|VOICEVOX|REFLECTION_|EXPERIENCE_|VISION_|MEMORY_|DIALOGUE_)/iu.test(name)));
const env = { ...isolatedEnv, DIALOGUE_PROVIDER: coreProvider, MEMORY_DB_PATH: ':memory:', ADAPTIVE_OPENAI_PERSONAL: '0',
  ...(local && { OLLAMA_DIALOGUE_BASE_URL: `http://127.0.0.1:${ollamaPort}`, OLLAMA_DIALOGUE_MODEL: localModel,
    OLLAMA_DIALOGUE_TIMEOUT_SECONDS: '60' }),
  ADAPTIVE_CORE_WEB_TOKEN: webToken, ADAPTIVE_CORE_DESKTOP_TOKEN: deskToken, VOICEVOX_BASE_URL: 'http://127.0.0.1:1' };
const python = process.env.ADAPTIVE_TEST_PYTHON || path.join(adaptive, '.venv', 'Scripts', 'python.exe');
const startBackend = () => spawn(python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '18234', '--no-proxy-headers'], {
  cwd: path.join(adaptive, 'backend'), env, stdio: 'ignore', windowsHide: true,
});
let proc, browser, vite, desktop;
async function waitFor(condition, message) {
  for (let i = 0; i < 240; i++) { if (await condition()) return; await delay(200); }
  throw new Error(message);
}
async function stopBackend() {
  if (proc && proc.exitCode === null && proc.signalCode === null) {
    const stopped = new Promise(resolve => proc.once('exit', resolve));
    proc.kill(); await stopped;
  }
}
const request = (route, extra) => fetch(`${backendUrl}${route}`, {
  ...extra, headers: { authorization: `Bearer ${webToken}`, 'content-type': 'application/json', ...extra?.headers },
});

async function openDesktop(folder) {
  desktop = await _electron.launch({ executablePath: electron, args: [root], cwd: root, env: { ...isolatedEnv,
    SHIZUKU_TEST: '1', SHIZUKU_TEST_CORE: local ? 'local-ollama' : '1', SHIZUKU_TEST_DATA: path.basename(folder),
    ADAPTIVE_CORE_URL: backendUrl, ADAPTIVE_CORE_WEB_URL: webUrl, ADAPTIVE_CORE_DESKTOP_TOKEN: deskToken } });
  await desktop.firstWindow();
  await waitFor(async () => desktop.evaluate(() => Boolean(globalThis.__shizuku)), 'Desktop test window did not start');
  let avatar;
  if (sampleVrm) {
    await waitFor(() => desktop.windows().some(window => window.url().endsWith('/index.html')), 'Avatar window did not start');
    avatar = desktop.windows().find(window => window.url().endsWith('/index.html'));
    await avatar.waitForFunction(() => window.__diagnostics?.loaded, undefined, { timeout: 45_000 });
    console.log('Desktop VRM renderer loaded the permitted test asset.');
  }
  await desktop.evaluate(() => globalThis.__shizuku.openDialogue());
  await waitFor(() => desktop.windows().some(window => window.url().endsWith('/dialogue.html')), 'Dialogue window did not start');
  const chat = desktop.windows().find(window => window.url().endsWith('/dialogue.html'));
  await chat.waitForSelector('#provider-status');
  await chat.locator('#options > summary').click();
  await chat.locator('#provider').selectOption('adaptive-core');
  await chat.getByText(local ? 'Adaptive・Ollama（端末内）' : 'Adaptive・定型文', { exact: true }).waitFor();
  assert.equal(await chat.locator('#transmission').isVisible(), false);
  return { chat, avatar };
}

async function verifyPresentation(folder) {
  const { chat, avatar } = await openDesktop(folder);
  const reply = chat.locator('#messages p.assistant');
  await avatar.emulateMedia({ reducedMotion: 'no-preference' });
  const renderedBefore = await avatar.evaluate(() => window.__diagnostics.renderedFrames);
  await chat.locator('#options > summary').click();
  // Real authenticated Mock Backend and real Desktop VRM; no synthesized audio.
  await chat.getByLabel('話しかける').fill('架空の模型が完成したよ。やった！');
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  await avatar.waitForFunction((startFrames) => window.__diagnostics?.coreGesture === 'soft_bounce'
    && window.__diagnostics?.reactionProgress > .12 && window.__diagnostics.animating
    && window.__diagnostics.renderedFrames > startFrames, renderedBefore, { timeout: 12_000 });
  await reply.waitFor();
  await chat.locator('#options > summary').click();
  await chat.locator('#provider').selectOption('local-demo');
  await chat.getByText('お試し・AI未接続', { exact: true }).waitFor();
  await avatar.waitForFunction(() => window.__diagnostics?.coreGesture === null
    && window.__diagnostics?.reactionProgress === 0);
  await chat.locator('#provider').selectOption('adaptive-core');
  await chat.getByText('Adaptive・定型文', { exact: true }).waitFor();
  await chat.locator('#options > summary').click();
  await chat.getByLabel('話しかける').fill('相談：架空の展示について真剣に話したい。');
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  await reply.waitFor();
  assert.equal(await avatar.evaluate(() => window.__diagnostics?.coreGesture), null);
  await avatar.emulateMedia({ reducedMotion: 'reduce' });
  await avatar.waitForFunction(() => window.__diagnostics?.reducedMotion && !window.__diagnostics.animating);
  await chat.getByLabel('話しかける').fill('架空の話だけど、やった！');
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  await reply.nth(1).waitFor();
  await avatar.waitForFunction(() => window.__diagnostics?.coreGesture === 'soft_bounce' && !window.__diagnostics.animating);
  const stillStart = await avatar.evaluate(() => window.__diagnostics.renderedFrames);
  await avatar.waitForFunction(() => !window.__diagnostics?.reacting && window.__diagnostics?.reactionProgress === 1);
  const stillEnd = await avatar.evaluate(() => window.__diagnostics.renderedFrames);
  // A still face can be drawn and restored once, but may not restart the idle timer.
  assert.ok(stillEnd - stillStart <= 2);

  // Approve a synthetic policy through the Web-scoped Core contract. The
  // same process renders the new policy on Desktop without selecting again.
  const session_id = 'synthetic-web-presentation';
  const turn = await postJson('/api/dialogue', { session_id, message: '普段は動きの頻度を少なくしてほしい',
    reflect_after_turn: true, adaptive_context: true });
  assert.equal(turn.reflection_ready, true);
  const reviewPath = `/api/dialogue/sessions/${session_id}/reflection`;
  const request_id = turn.request_id;
  const review = await postJson(reviewPath, { request_id });
  assert.equal(review.candidates.length, 1);
  const approved = await postJson(`${reviewPath}/approve`, { request_id, index: 0 });
  assert.equal((await (await request('/api/adaptation/policies')).json()).general.frequency, 'less');
  await chat.getByLabel('話しかける').fill('架空の話だけど、やった！');
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  await reply.nth(2).waitFor();
  await avatar.waitForFunction(() => window.__diagnostics?.coreGesture === 'none' && window.__diagnostics?.reacting);
  await chat.locator('#options > summary').click();
  await chat.locator('#shared-memory > summary').click();
  await chat.locator('#shared-memory-load').click();
  await chat.getByText('読み込みました。', { exact: true }).waitFor();
  await chat.locator('#shared-memory-select').selectOption(approved.memory_id);
  await chat.getByRole('button', { name: '利用を止める', exact: true }).click();
  await chat.getByText('この記憶の利用を止めました。', { exact: true }).waitFor();
  assert.equal((await (await request('/api/adaptation/policies')).json()).general.frequency, 'normal');
  await chat.locator('#options > summary').click();
  await chat.getByLabel('話しかける').fill('架空の話だけど、やった！');
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  await reply.nth(3).waitFor();
  await avatar.waitForFunction(() => window.__diagnostics?.coreGesture === 'soft_bounce' && !window.__diagnostics.animating);
  console.log('Core presentation passed: real Electron+VRM rendered a joyful cue, canceled it on provider switch, and respected quiet consultation and reduced motion. Web-scoped policy approval removed the bounce; Desktop withdrawal restored it on the next turn.');
}

async function postJson(route, body) {
  const response = await request(route, { method: 'POST', body: JSON.stringify(body) });
  assert.equal(response.ok, true, `Core POST failed with ${response.status}`);
  return response.json();
}

async function verifySharedMemory(folder, health) {
  process.env.ADAPTIVE_CORE_WEB_TOKEN = webToken;
  process.env.BACKEND_PROXY_TARGET = backendUrl;
  const { createServer } = await import(pathToFileURL(path.join(frontend, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href);
  vite = await createServer({
    root: frontend, cacheDir: path.join(folder, 'vite-cache'), configFile: path.join(frontend, 'vite.config.ts'),
    server: { host: '127.0.0.1', port: 15234, strictPort: true },
  });
  await vite.listen();
  browser = await chromium.launch({ args: ['--use-gl=swiftshader'] });
  const web = await browser.newPage();
  assert.equal((await web.request.get(`${webUrl}/api/health`)).status(), 200, 'Vite must authenticate to the isolated Core');
  await web.route('**/models/private/character.vrm', route => sampleVrm
    ? route.fulfill({ path: sampleVrm, contentType: 'model/gltf-binary' })
    : route.fulfill({ status: 404 }));
  // Register before DialogueClient captures fetch. Clone the single test turn
  // without replaying generation; DevTools can discard the streamed body.
  await web.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (response.url === location.origin + '/api/dialogue/stream' && !window.__coreTestResponse) {
        window.__coreTestResponse = response.clone().text();
      }
      return response;
    };
  });
  const startupFailures = [];
  web.on('pageerror', error => startupFailures.push(error.name));
  web.on('response', response => {
    const url = new URL(response.url());
    if (response.status() >= 400 && url.origin === webUrl && !url.pathname.endsWith('.vrm')) {
      startupFailures.push(`${response.status()} ${url.pathname}`);
    }
  });
  const { chat } = await openDesktop(folder);
  await chat.locator('#shared-memory > summary').click();
  assert.equal(await desktop.evaluate(() => globalThis.__shizuku.coreManagementTarget()), null, 'Desktop must not open Web at startup');
  await chat.locator('#shared-memory-manage').click();
  await waitFor(async () => Boolean(await desktop.evaluate(() => globalThis.__shizuku.coreManagementTarget())), 'Desktop did not validate the matching Web Core');
  const target = await desktop.evaluate(() => globalThis.__shizuku.coreManagementTarget());
  assert.equal(target, `${webUrl}/#shared-memory`, 'the fixed link may not contain credentials or transcript data');
  try {
    const [webHealth] = await Promise.all([
      web.waitForResponse(response => response.url() === `${webUrl}/api/health`, { timeout: 45_000 }),
      web.goto(target),
    ]);
    assert.equal(webHealth.status(), 200, 'The browser must reach the same Core');
  } catch (error) {
    throw new Error(`Browser Core startup failed: ${startupFailures.slice(0, 10).join(', ') || 'no request errors'}`, { cause: error });
  }
  const memoryTab = web.getByRole('tab', { name: '記憶', exact: true });
  await memoryTab.waitFor();
  assert.equal(await memoryTab.getAttribute('aria-selected'), 'true');
  assert.equal(await web.evaluate(() => document.activeElement?.getAttribute('data-settings-tab')), 'memory');
  assert.equal(new URL(web.url()).hash, '');
  if (sampleVrm) {
    await web.locator('#model-status[data-status="ready"]').waitFor({ state: 'attached', timeout: 45_000 });
    console.log('Web VRM renderer loaded the permitted test asset.');
  }
  const first = '架空の月見会では琥珀の栞を選んだ';
  await web.getByLabel('記憶へ追加する内容').fill(first);
  await web.getByRole('button', { name: '追加', exact: true }).click();
  await web.waitForFunction(text => [...document.querySelectorAll('.persistent-memory-item textarea')].some(el => el.value === text), first);

  await chat.locator('#shared-memory-load').click();
  await chat.getByText('読み込みました。', { exact: true }).waitFor();
  await chat.locator('#shared-memory-select').selectOption({ label: first });
  assert.equal(await chat.locator('#shared-memory-text').inputValue(), first);
  const saved = '架空の月見会では銀の栞を選んだ';
  await chat.locator('#shared-memory-text').fill(saved);
  await chat.locator('#shared-memory-save').click();
  await chat.getByText('共有記憶に保存しました。', { exact: true }).waitFor();
  await web.locator('#persistent-memory-refresh').click();
  await web.waitForFunction(text => [...document.querySelectorAll('.persistent-memory-item textarea')].some(el => el.value === text), saved);

  await chat.locator('#shared-memory-load').click();
  await chat.getByText('読み込みました。', { exact: true }).waitFor();
  await chat.locator('#shared-memory-select').selectOption({ label: saved });
  const edited = '架空の月見会では青い栞を選んだ';
  const webRow = web.locator('.persistent-memory-item').first();
  await webRow.locator('textarea').fill(edited);
  await webRow.getByRole('button', { name: '保存', exact: true }).click();
  await waitFor(async () => (await (await request('/api/memories')).json()).items.some(item => item.content === edited), 'Web edit was not stored');
  await chat.locator('#shared-memory-text').fill('古い版からの上書きはできない');
  await chat.locator('#shared-memory-save').click();
  await chat.getByText('別の場所で更新されています。記憶を読み込み直してね。', { exact: true }).waitFor();
  const reviewed = (await (await request('/api/memories')).json()).items[0];
  assert.equal(reviewed.content, edited);
  assert.equal(reviewed.revision, 3);
  assert.equal(await chat.locator('#shared-memory-save').isDisabled(), true);
  await chat.locator('#shared-memory-load').click();
  await chat.getByText('読み込みました。', { exact: true }).waitFor();
  assert.equal(await chat.locator('#shared-memory-select').inputValue(), reviewed.id);
  assert.equal(await chat.locator('#shared-memory-text').inputValue(), edited);

  await chat.locator('#shared-memory-select').selectOption('');
  const episode = '架空の星図を机に広げ、南の星を一緒に観察した';
  await chat.locator('#shared-memory-text').fill(episode);
  await chat.locator('#shared-memory-save').click();
  await chat.getByText('共有記憶に保存しました。', { exact: true }).waitFor();
  await web.locator('#persistent-memory-refresh').click();
  await web.waitForFunction(text => [...document.querySelectorAll('.persistent-memory-item textarea')].some(el => el.value === text), episode);

  await chat.locator('#options > summary').click();
  await chat.getByLabel('話しかける').fill('架空の月見会で選んだ栞、覚えている？');
  const desktopSentAt = performance.now();
  console.log(`Core ${coreProvider}: validating Desktop recall, then Web recall.`);
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  const desktopReply = chat.locator('#messages p.assistant');
  await desktopReply.waitFor({ timeout: replyTimeoutMs });
  const desktopReplyMs = Math.round(performance.now() - desktopSentAt);
  const desktopAnswer = await desktopReply.textContent();
  assert.match(desktopAnswer, /青(?:い|色の)?栞/u, 'Desktop must recall the approved updated memory');
  assert.doesNotMatch(desktopAnswer, /琥珀|銀/u);
  assert.equal(await web.locator('#dialogue-log .is-assistant').count(), 0);
  await web.getByRole('button', { name: '設定を閉じる' }).click();
  await web.getByRole('textbox', { name: 'メッセージ', exact: true }).fill('架空の星図を机に広げたときは、どの星を観察したか覚えている？');
  await web.getByRole('button', { name: '送信', exact: true }).click();
  const webReply = web.locator('#dialogue-log .is-assistant:not(.is-streaming)');
  await webReply.waitFor({ state: 'attached', timeout: replyTimeoutMs });
  assert.match(await webReply.textContent(), /南の星/u, 'Web must recall the memory approved in Desktop');
  const body = await web.evaluate(() => window.__coreTestResponse);
  assert.equal(typeof body, 'string');
  const events = body.trim().split('\n').map(line => JSON.parse(line));
  const completed = events.at(-1);
  assert.equal(completed.type, 'complete');
  assert.equal(completed.response.provider, coreProvider);
  assert.equal(completed.response.memory_turns, 1, 'The Desktop turn must not be in the Web backend session');
  assert.ok(completed.response.relevant_memory_count >= 1);
  assert.equal(await desktopReply.count(), 1);

  await chat.locator('#options > summary').click();
  await chat.locator('#shared-memory-load').click();
  await chat.getByText('読み込みました。', { exact: true }).waitFor();
  await chat.locator('#shared-memory-select').selectOption(reviewed.id);
  await chat.getByRole('button', { name: '利用を止める', exact: true }).click();
  await chat.getByText('この記憶の利用を止めました。', { exact: true }).waitFor();
  const listAfterPause = (await (await request('/api/memories')).json()).items;
  assert.equal(listAfterPause.length, 2, 'stale edit may not duplicate or delete a memory');
  const paused = listAfterPause.find(item => item.id === reviewed.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.revision, 4);
  await web.getByRole('button', { name: '設定', exact: true }).click();
  await memoryTab.click();
  await web.locator('#persistent-memory-refresh').click();
  const pausedRow = web.locator(`.persistent-memory-item[data-memory-id="${reviewed.id}"]`);
  await pausedRow.getByRole('button', { name: '利用を再開', exact: true }).waitFor();
  await pausedRow.getByRole('button', { name: '利用を再開', exact: true }).click();
  await pausedRow.getByRole('button', { name: '利用停止', exact: true }).waitFor();
  await chat.getByRole('button', { name: '利用を再開', exact: true }).click();
  await chat.getByText('別の場所で更新されています。記憶を読み込み直してね。', { exact: true }).waitFor();
  await chat.locator('#shared-memory-load').click();
  await chat.getByText('読み込みました。', { exact: true }).waitFor();
  await chat.getByRole('button', { name: '利用を止める', exact: true }).waitFor();
  await chat.locator('#options > summary').click();
  await web.close();
  const beforeRestart = (await (await request('/api/core/status')).json()).instance;
  await stopBackend();
  const draft = '停止後の架空の発言';
  await chat.getByLabel('話しかける').fill(draft);
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  await chat.locator('#core-reconnect').waitFor();
  assert.equal(await chat.getByLabel('話しかける').inputValue(), draft);
  proc = startBackend();
  await waitFor(async () => request('/api/core/status').then(r => r.ok, () => false), 'Isolated Core did not restart');
  assert.notEqual((await (await request('/api/core/status')).json()).instance, beforeRestart);
  await chat.locator('#core-reconnect').click();
  await chat.getByText(local ? 'Adaptive・Ollama（端末内）' : 'Adaptive・定型文', { exact: true }).waitFor();
  assert.equal(await chat.getByLabel('話しかける').inputValue(), draft);
  assert.equal(await desktopReply.count(), 0, 'reconnect may not replay previous or pending turns');
  assert.equal(await chat.locator('#partial').isHidden(), true);
  await chat.locator('#options > summary').click();
  await chat.locator('#provider').selectOption('local-demo');
  await chat.getByText('お試し・AI未接続', { exact: true }).waitFor();
  await chat.getByLabel('話しかける').fill('こんにちは');
  await chat.getByRole('button', { name: '送る', exact: true }).click();
  await desktopReply.waitFor();
  console.log('Core integration passed:', JSON.stringify({
    provider: coreProvider, model: health.model, desktopReplyMs,
    webFirstTextMs: completed.response.first_text_ms, webReplyMs: completed.response.latency_ms,
    memoryRevision: reviewed.revision, webMemoryTurns: completed.response.memory_turns,
    checks: ['click-only handoff to verified Web settings', 'bidirectional approval and recall', 'stale-write denial',
      'Desktop stop + Web resume', 'history isolation', 'outage preserves draft', 'restart reconnect does not resend', 'explicit demo fallback'],
  }));
}

try {
  assert.equal(await request('/api/core/status').then(() => 'in use', () => 'free'), 'free');
  await mkdir(path.join(root, 'work'), { recursive: true });
  const folder = await mkdtemp(path.join(root, 'work', 'adaptive-core-test-'));
  await writeFile(path.join(folder, 'local.config.json'), JSON.stringify({
    quiet: !presentationOnly, ...(sampleVrm && { modelPath: sampleVrm }),
  }));
  proc = startBackend();
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`Isolated Core exited during startup (${proc.exitCode})`);
    return request('/api/core/status').then(r => r.ok, () => false);
  }, 'Isolated Core did not start');
  const health = await (await request('/api/health')).json();
  assert.equal(health.status, 'ready');
  assert.equal(health.provider, coreProvider);
  assert.equal(health.api_key_configured, false);
  if (local) assert.equal(health.model, localModel);
  if (presentationOnly) await verifyPresentation(folder);
  else await verifySharedMemory(folder, health);
} finally {
  await desktop?.close().catch(() => {});
  await browser?.close().catch(() => {});
  await vite?.close().catch(() => {});
  await stopBackend();
}
