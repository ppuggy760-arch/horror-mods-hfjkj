// Numeric test of src/audio.js (we cannot listen, so we measure; --spectro lets you LOOK at the sounds).
// Serves the project with http-server on a random port, opens tools/dev/audio.html in headless Chromium and
// renders scripted scenes through an OfflineAudioContext (the engine runs on it via init({context})), then
// checks: no NaN, peak < 0.95, no hard clipping, no DC, no clicks (4th-difference step detector, validated
// against a negative control), sensible relative loudness, rate limits, voice/node caps, the deferred
// note queue, audio-thread CPU and main-thread µs per call.
// Finally runs the real (non-offline) AudioContext path once and hammers every method, incl. junk input.
//
// Usage: node tools/dev/audio-test.cjs [--spectro] [--wav] [--only scene,scene]
//   --spectro  save spectrogram PNGs to test-output/audio/ (look at them)
//   --wav      save the rendered scenes as WAV files to test-output/audio/ (listen to them)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const outDir = path.join(root, 'test-output', 'audio');
const args = process.argv.slice(2);
const SPECTRO = args.includes('--spectro'), WAV = args.includes('--wav');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
const port = 8100 + Math.floor(Math.random() * 900);

let fails = 0;
const results = [];
const check = (name, ok, info = '') => { if (!ok) fails++; results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? '  — ' + info : ''}`); };
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

function waitHttp(url, ms) {
  const t0 = Date.now();
  return new Promise((res, rej) => {
    const go = () => http.get(url, (r) => { r.resume(); res(); }).on('error', () => (Date.now() - t0 > ms ? rej(new Error('server did not start')) : setTimeout(go, 100)));
    go();
  });
}

(async () => {
  const server = spawn('http-server', ['-c-1', '-s', '-p', String(port), root], { stdio: 'ignore' });
  let browser;
  try {
    await waitHttp(`http://localhost:${port}/tools/dev/audio.html`, 8000);
    browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') pageErrors.push(m.text()); });
    await page.goto(`http://localhost:${port}/tools/dev/audio.html`);
    await page.waitForFunction(() => window.AT && window.AT.ready);
    if (SPECTRO || WAV) fs.mkdirSync(outDir, { recursive: true });

    // ---- baked banks: every buffer starts/ends on zero
    const bk = await page.evaluate(() => AT.banks());
    check('baked banks: start and end on exactly zero, no NaN', bk.worstEdge < 1e-6 && bk.nan === 0 && bk.worstFirst < 0.05,
      `${bk.count} buffers, ${bk.seconds} s, edge ${bk.worstEdge}, 2nd/3rd sample ≤ ${bk.worstFirst}`);
    check('init cost: bake + graph build', bk.buildMs < 250, `bake ${bk.bakeMs} ms, whole build ${bk.buildMs} ms, ${bk.persistentNodes} persistent nodes, ${bk.panners} HRTF panners`);
    // ---- idle-time prebake: identical sounds, and the first gesture's init() no longer bakes
    const pb = await page.evaluate(() => AT.prebake());
    check('prebake: same buffers + PRNG state as an init-time bake; init then bakes nothing', pb.okPre && pb.prebaked && pb.diff === 0 && pb.noise && pb.ir && pb.rng && pb.bakeMs < 2 && pb.halfOk && pb.otherOk,
      `${pb.count} bank buffers, ${pb.diff} differ, noise ${pb.noise}, IR ${pb.ir}, rng ${pb.rng}; idle bake ${pb.prebakeMs} ms (wall ${pb.wallMs}), init bake ${pb.bakeMs} ms vs ${pb.refBakeMs} ms, build ${pb.buildMs} ms; unfinished ${pb.halfOk}, 44.1 kHz ${pb.otherOk}`);
    // ---- clinks / ticks step back right after a boom
    const dk = await page.evaluate(() => AT.duck());
    check('post-boom duck: glass + ticks -6 dB at first, recovering (-1.8 dB at 0.7 s, none at 5 s)',
      Math.abs(dk.glassDb + 6) < 0.3 && Math.abs(dk.clickDb + 6) < 0.3 && dk.after07Db > -2.5 && dk.after07Db < -1 && Math.abs(dk.after5Db) < 0.1, JSON.stringify(dk));

    // ---- click detector negative control
    const ctl = await page.evaluate(() => AT.control());
    check('click detector catches a deliberate 0.05 step and a hard-cut sine', ctl.worstStep > 0.03 && ctl.steps >= 2 && ctl.worstRel > 0.3, `worst step ${ctl.worstStep} at ${ctl.worstStepAt}s (relative ${ctl.worstRel}), ${ctl.steps} flagged samples`);

    // ---- scenes
    const names = (await page.evaluate(() => AT.scenes)).filter((n) => !only || only.includes(n));
    const R = {};
    for (const name of names) {
      const r = await page.evaluate(([n, o]) => AT.run(n, o), [name, { spectro: SPECTRO, wav: WAV }]);
      R[name] = r;
      if (r.spectro) fs.writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(r.spectro.split(',')[1], 'base64'));
      if (r.wav) fs.writeFileSync(path.join(outDir, `${name}.wav`), Buffer.from(r.wav, 'base64'));
      delete r.spectro; delete r.wav;
    }

    // ---- table
    console.log('\nscene       peak dBFS  RMS dBFS  |DC|      NaN clip flat  worst step    audio CPU  JS/frame  peak voices(cap) nodes  played dropped limited stolen');
    for (const [n, r] of Object.entries(R)) {
      const s = r.stats;
      console.log(`${pad(n, 11)} ${lpad(r.peakDb, 8)} ${lpad(r.rmsDb, 9)}  ${pad(Math.max(Math.abs(r.dc[0]), Math.abs(r.dc[1])).toExponential(1), 8)} ${lpad(r.nan, 3)} ${lpad(r.clip, 4)} ${lpad(r.flat, 4)}  ${pad(r.worstStep.toFixed(5) + '@' + r.worstStepAt, 13)} ${lpad(r.audioPct + '%', 7)}  ${lpad(r.jsUsPerFrame + 'us', 7)}     ${lpad(s.peakVoices, 4)}(${lpad(s.peakCapVoices, 2)})     ${lpad(s.peakLiveNodes, 5)}  ${lpad(s.played, 6)} ${lpad(s.dropped, 7)} ${lpad(s.limited, 7)} ${lpad(s.stolen, 6)}`);
    }
    console.log('(audio CPU = offline render time minus JS time, as % of one desktop core; Quest 2 is roughly 2-3x slower per core)');
    console.log('\nwindow                       RMS dBFS  momentary(50ms) dBFS  peak dBFS');
    for (const [n, r] of Object.entries(R)) for (const [w, m] of Object.entries(r.windows)) {
      console.log(`${pad(n + ' / ' + w, 28)} ${lpad(m.rmsDb, 8)}  ${lpad(m.momDb, 12)}          ${lpad(m.peakDb, 8)}`);
    }

    // ---- universal checks
    for (const [n, r] of Object.entries(R)) {
      const dc = Math.max(Math.abs(r.dc[0]), Math.abs(r.dc[1]));
      check(`${n}: no NaN, peak < 0.95, no clipping, no DC`, r.nan === 0 && r.peak < 0.95 && r.clip === 0 && r.flat === 0 && dc < 2e-4,
        `peak ${r.peak} (${r.peakDb} dBFS), DC ${dc.toExponential(1)}`);
      check(`${n}: no clicks (no unexplained step > 0.0015 and > 6% of the local peak)`, r.steps === 0, `worst step ${r.worstStep} at ${r.worstStepAt}s, worst relative ${r.worstRel}`);
      check(`${n}: no errors`, r.errors.length === 0, r.errors.slice(0, 2).join(' | '));
    }
    const W = (s, w) => R[s] && R[s].windows[w];
    const has = (...s) => s.every((k) => R[k]);
    // ---- loudness relations
    if (has('singles')) {
      const S = R.singles.windows, mom = (k) => S[k].momDb;
      const others = Object.keys(S).filter((k) => !k.startsWith('boom'));
      const loudestOther = Math.max(...others.map(mom));
      check('max boom is the loudest event (≥ 4 dB over any non-boom)', mom('boom max') >= loudestOther + 4, `boom ${mom('boom max')} vs loudest other ${loudestOther}`);
      check('booms scale with power/size (max ≥ small + 4 dB)', mom('boom max') >= mom('boom small') + 4, `${mom('boom max')} vs ${mom('boom small')}`);
      check('max boom momentary level in [-14, -3] dBFS', mom('boom max') >= -14 && mom('boom max') <= -3, `${mom('boom max')}`);
      check('ticks are quiet: hard click below glass, pop and touch', mom('click hard') < mom('glass hard') && mom('click hard') < mom('pop') && mom('click hard') < mom('touch'),
        `click ${mom('click hard')}, glass ${mom('glass hard')}, pop ${mom('pop')}, touch ${mom('touch')}`);
      check('soft hits quieter than hard hits (≥ 6 dB)', mom('click hard') - mom('click soft') >= 6 && mom('glass hard') - mom('glass soft') >= 6,
        `click ${mom('click soft')}→${mom('click hard')}, glass ${mom('glass soft')}→${mom('glass hard')}`);
      check('special (accent) pop at least as loud as a normal pop', mom('pop special') >= mom('pop') - 0.5, `${mom('pop special')} vs ${mom('pop')}`);
      check('held hum sits under the pops (momentary, full ball)', !R.humBH || W('humBH', 'held300').momDb < mom('pop'), `${R.humBH && W('humBH', 'held300').momDb} vs ${mom('pop')}`);
      check('inhale (hand closes) is a clear but soft cue: momentary in [-26, -18] dBFS', mom('inhale') >= -26 && mom('inhale') <= -18, `${mom('inhale')}`);
      check('charge chime sits under the boom and near the pops: momentary in [-30, -18] dBFS', mom('charged') >= -30 && mom('charged') <= -18, `${mom('charged')}`);
      check('a small snap still reads as a blast: small boom ≥ -18 dBFS momentary', mom('boom small') >= -18.5, `${mom('boom small')}`);
      check('a single max boom stays below the soft-clip knee (peak < 0.75)', mom('boom max') > -14 && S['boom max'].peakDb < -2.5, `peak ${S['boom max'].peakDb} dBFS`);
      check('spawn blip and UI hover are the quietest one-shots', mom('spawn') < mom('click hard') && mom('ui hover') < mom('ui press'), `spawn ${mom('spawn')}, hover ${mom('ui hover')}, press ${mom('ui press')}`);
      check('every single event audible (> -50 dBFS momentary) and none louder than -8', others.every((k) => mom(k) > -50 && mom(k) < -8),
        others.map((k) => `${k} ${mom(k)}`).join(', '));
    }
    if (has('pad')) check('ambient pad very quiet: steady RMS in [-50, -33] dBFS', W('pad', 'steady').rmsDb >= -50 && W('pad', 'steady').rmsDb <= -33, `${W('pad', 'steady').rmsDb}`);
    if (has('pad', 'clicks40')) check('pad below a 40/s tick texture', W('pad', 'steady').rmsDb < W('clicks40', 'dense').rmsDb, `${W('pad', 'steady').rmsDb} vs ${W('clicks40', 'dense').rmsDb}`);
    if (has('humBH')) {
      const a = W('humBH', 'held30').rmsDb, b = W('humBH', 'held300').rmsDb;
      check('black-hole hum grows with the ball (held 300 ≥ held 30 + 3 dB)', b >= a + 3, `${a} → ${b}`);
      check('hum at full ball in [-32, -14] dBFS', b >= -32 && b <= -14, `${b}`);
      check('hum releases smoothly to the ambient bed', W('humBH', 'after').rmsDb < b - 10, `after ${W('humBH', 'after').rmsDb}`);
    }
    if (has('humVac')) check('vacuum whoosh in [-34, -14] dBFS', W('humVac', 'steady').rmsDb >= -34 && W('humVac', 'steady').rmsDb <= -14, `${W('humVac', 'steady').rmsDb}`);
    if (has('clicks40')) {
      const r = R.clicks40;
      check('click rate limit ≤ 30/s (+ burst)', r.stats.played <= 30 * 4.6 + 6 && r.stats.limited > 0, `${r.stats.played} played of ~184 requested, ${r.stats.limited} limited`);
      check('40/s tick texture stays quiet: RMS in [-42, -22] dBFS', W('clicks40', 'dense').rmsDb >= -42 && W('clicks40', 'dense').rmsDb <= -22, `${W('clicks40', 'dense').rmsDb}`);
    }
    if (has('glass40')) {
      const r = R.glass40;
      check('glass rate limit ≤ 20/s (+ burst)', r.stats.played <= 20 * 4.6 + 5 && r.stats.limited > 0, `${r.stats.played} played, ${r.stats.limited} limited`);
      check('40/s glass texture: RMS in [-38, -18] dBFS', W('glass40', 'dense').rmsDb >= -38 && W('glass40', 'dense').rmsDb <= -18, `${W('glass40', 'dense').rmsDb}`);
    }
    if (has('combo')) check('30-pop combo: RMS in [-34, -14] dBFS', W('combo', 'combo').rmsDb >= -34 && W('combo', 'combo').rmsDb <= -14, `${W('combo', 'combo').rmsDb}`);
    if (has('storm')) {
      const s = R.storm.stats;
      check('storm (everything at once, 3 max booms): never clips', R.storm.peak < 0.95 && R.storm.clip === 0, `peak ${R.storm.peakDb} dBFS`);
      check('storm: one-shot cap respected (≤ 28 counted voices)', s.peakCapVoices <= 28, `peak counted ${s.peakCapVoices}, records ${s.peakVoices}, dropped ${s.dropped}, stolen ${s.stolen}`);
      check('storm: CPU-safe node count (≤ 520 live nodes; 48 HRTF panners = 46 head-locked speakers + 2 hands, idle ones cost nothing)', s.peakLiveNodes <= 520 && s.panners === 48, `peak ${s.peakLiveNodes} nodes, ${s.panners} panners`);
      check('storm: audio thread under 30% of one desktop core (offline estimate)', R.storm.audioPct < 30, `${R.storm.audioPct}% (JS ${R.storm.jsUsPerFrame} us/frame)`);
      if (R.pad) check('idle (pad + reverb, hands gated off): audio thread under 8% of one desktop core', R.pad.audioPct < 8, `${R.pad.audioPct}%`);
    }
    if (has('queue')) {
      const q = R.queue.stats;
      check('deferred notes: boom shimmer + chime tails all built on time (none dropped)', q.queued >= 20 && q.queueBuilt === q.queued && q.queueDropped === 0,
        `${q.queued} queued, ${q.queueBuilt} built, ${q.queueDropped} dropped`);
    }
    if (has('theme')) check('theme crossfade leaves 1 pad layer and stays in the pad range', R.theme.stats.padLayers === 1 && W('theme', 'steady').rmsDb < -33, `${R.theme.stats.padLayers} layers, ${W('theme', 'steady').rmsDb} dBFS`);

    // ---- main-thread cost per call
    if (!only) {
      const c = await page.evaluate(() => AT.costs());
      console.log('\nmain-thread µs per call (desktop, headless):', Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', '));
      check('cheap calls: hits/pops ≤ 250 µs, boom ≤ 800 µs, a frame of update+setHand×2 ≤ 100 µs',
        c.click <= 250 && c.glass <= 250 && c.touch <= 250 && c.pop <= 250 && c.popSpecial <= 350 && c.boom <= 800 && c.inhale <= 250 && c.frame <= 100,
        Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', '));
    }
    // ---- real AudioContext path
    if (!only) {
      const rt = await page.evaluate(() => AT.realtime());
      check('real AudioContext: init() resolves, context running and advancing', rt.ok && rt.ready && rt.state === 'running' && rt.advanced > 0.5,
        `state ${rt.state0}→${rt.state}, ${rt.sampleRate} Hz, baseLatency ${rt.baseLatency}, advanced ${rt.advanced}s`);
      check('real AudioContext: junk input, pre-init and disabled calls never throw or play', rt.errors.length === 0, rt.errors.slice(0, 3).join(' | ') || `${rt.stats.played} played, ${rt.stats.limited} limited, peak ${rt.stats.peakLiveNodes} nodes`);
      check('real AudioContext: setSuspended(true) silences and suspends the context, false resumes it', rt.susState === 'suspended' && rt.state === 'running', `while suspended ${rt.susState}, after ${rt.state}`);
    }
    check('no page errors or console warnings', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  } catch (e) {
    fails++;
    results.push('FAIL  harness: ' + (e && e.stack || e));
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  console.log('\n' + results.join('\n'));
  console.log(`\n${fails ? fails + ' FAILED' : 'ALL PASS'} (${results.length} checks)`);
  process.exit(fails ? 1 : 0);
})();
