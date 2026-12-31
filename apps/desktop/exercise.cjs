const { writeFileSync } = require('node:fs');
module.exports = async (wc, dir, feed) => {
  let seq = 0;
  const evaluate = (code) => wc.executeJavaScript(code);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const path = await evaluate(
    "(async()=>{window.work=await import('/scripts/v2/workload.mjs');return work.prepare()})()"
  );
  const win = wc.getOwnerBrowserWindow();
  const [x, y] = win.getPosition();
  const generation = await evaluate('sutuDesktop.identity().generation');
  win.setPosition(x > 30 ? x - 10 : x + 10, y);
  for (
    let i = 0;
    i < 100 && (await evaluate('sutuDesktop.identity().generation')) === generation;
    i++
  )
    await wait(20);
  if ((await evaluate('sutuDesktop.identity().generation')) <= generation)
    throw Error('Missing movement fence');
  const box = await evaluate(
    "document.querySelector('[data-testid=main-canvas]').getBoundingClientRect().toJSON()"
  );
  console.log(dir, box);
  const png = () => evaluate('work.imageHash()');
  const before = await png();
  await evaluate(
    "__v2Run.automatic=true;window.dispatchEvent(new KeyboardEvent('keydown',{code:'F8',shiftKey:true}))"
  );
  const commits = [];
  for (const [i, points] of path.entries()) {
    await evaluate('work.checkpoint()');
    const loc = ([x, y]) => ({
      x: Math.round(box.x + x * box.width),
      y: Math.round(box.y + y * box.height),
    });
    const pen = (p, k) => {
      const { x, y } = loc(p);
      const time = Date.now() * 1000;
      feed(
        new Float64Array([
          ++seq,
          i + 1,
          123,
          k,
          x,
          y,
          k === 3 ? 0 : k === 1 ? 0.1 : 0.7,
          0,
          0,
          0,
          time,
          time,
          0,
        ])
      );
    };
    pen(points[0], 1);
    if (i === 0) {
      for (let n = 0; n < 100 && !(await evaluate('__v2Run.report.engine.length')); n++)
        await wait(5);
      await evaluate('work.mirrorDown(' + JSON.stringify(loc(points[0])) + ')');
    }

    const step = process.env.SUTU_FIRST_TILE === '1' && process.env.SUTU_TILE_STEP === '1';
    const burst = process.env.SUTU_FIRST_TILE === '1' && process.env.SUTU_TILE_BURST === '1';
    if (step && burst) throw Error('Choose either --step or --burst');
    for (const p of points.slice(1)) {
      if (step) await evaluate('work.waitForBatch(' + seq + ')');
      if (!burst || p !== points[2]) await wait(18);
      pen(p, 2);
    }
    await wait(18);
    if (step) await evaluate('work.waitForBatch(' + seq + ')');
    pen(points.at(-1), 3);
    await wait(18);
    await wait(145);
    for (let attempt = 0; attempt < 20 && !(await evaluate('work.committed()')); attempt++)
      await wait(50);
    commits.push(await evaluate('work.committed()'));
    if (!commits.at(-1)) console.error('No history change', i + 1);
    if (i === 0) {
      await wait(600);
      const after = await png();
      if (process.env.SUTU_FIRST_TILE === '1') {
        const { operands, layerSamples } = await evaluate(
          '({operands:__v2Run.report.operands,layerSamples:__v2Run.report.layerSamples})'
        );
        writeFileSync(
          dir + '/tile.json',
          JSON.stringify({
            synthetic: true,
            firstTile: true,
            precisionProbe: process.env.SUTU_TILE_PRECISION || 'stock',
            firstImage: await evaluate('__v2Run.report.firstImage'),
            burst,
            step,
            batches: await evaluate('__v2Run.report.batches'),
            engineHash: await evaluate('work.digest(__v2Run.report.engine)'),
            operands,
            layerSamples,
            pixels: { before, after },
          }),
          { flag: 'wx' }
        );
        if (operands.length !== 2 || !operands.every((s) => s.half) || before === after)
          throw Error('Missing tile operands');
        return;
      }
      const click = async (name) => {
        await evaluate("document.querySelector('[data-testid=" + name + "-btn]').click()");
        await wait(600);
        return png();
      };
      const undo = await click('undo'),
        redo = await click('redo');
      console.log({ before, after, undo, redo, depth: await evaluate('work.depth()') });
      if (
        (await evaluate('work.depth()')) !== 1 ||
        !(await evaluate("__v2Run.report.points.some(p=>p.phase==='move')")) ||
        after === before ||
        undo !== before ||
        redo !== after
      )
        throw Error('Export/undo/redo mismatch');
      writeFileSync(dir + '/pixels.json', JSON.stringify({ before, after, undo, redo }));
    }
    if (i >= 19 && (i + 1) % 10 === 0) {
      console.log('stroke', i + 1);
      await wait(2100);
      await evaluate('__v2Run.background(' + (i - 9) + ')');
    }
  }
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{code:'F9',shiftKey:true}))");
  for (let i = 0; i < 200 && !(await evaluate("document.title.includes('Saved ')")); i++)
    await wait(50);
  if (!(await evaluate("document.title.includes('Saved 1100 samples')")))
    throw Error('Missing ingress samples ' + (await evaluate('document.title')));
  const report = await evaluate('__v2Run.finish()');
  writeFileSync(dir + '/workload.json', JSON.stringify({ synthetic: true, commits, report }));
  console.log(report.points.length, report.submits.length, report.jobs);
  const overlaps = report.jobs.filter(
    (j) => j.ok && report.points.some((p) => p.at > j.start && p.at < j.end)
  );
  console.log(
    'commits',
    commits.filter(Boolean).length,
    'overlap',
    overlaps.map((j) => j.kind)
  );
  if (
    !commits.every(Boolean) ||
    !overlaps.some((j) => j.kind === 'autoSave') ||
    !overlaps.some((j) => j.kind === 'export') ||
    !report.points.some((p) => p.phase === 'move') ||
    !report.submits.length ||
    report.overflow ||
    report.presetHash !== report.endPresetHash ||
    !report.jobs.some((j) => j.kind === 'autoSave' && j.ok) ||
    !report.jobs.some((j) => j.kind === 'export' && j.ok)
  )
    throw Error('Incomplete workload');
};
