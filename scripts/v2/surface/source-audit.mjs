// Explicit opt-in, read-only comparison with public source files. No trace generation.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

if (process.platform !== 'darwin' || process.argv[2] !== '--public-source')
  throw Error('Requires macOS and --public-source');
const root = 'https://raw.githubusercontent.com/';
const electron = readFileSync('apps/desktop/node_modules/electron/dist/version', 'utf8').trim();
if (!/^\d+\.\d+\.\d+$/.test(electron)) throw Error('Unknown Electron version');
const files = [];
function check(file, needles) {
  const text = execFileSync(
    'curl',
    ['-fsS', '--proto', '=https', '--max-time', '20', '--max-filesize', '450000', root + file],
    { encoding: 'utf8', maxBuffer: 500000 }
  );
  const lines = text.split('\n');
  const hits = needles.map((needle) => {
    const n = lines.findIndex((line) => line.includes(needle));
    if (n < 0) throw Error('Review changed source: ' + file + ' ' + needle);
    return { line: n + 1, code: lines[n].trim() };
  });
  files.push({ url: root + file, sha256: createHash('sha256').update(text).digest('hex'), hits });
  return text;
}
const deps = check('electron/electron/v' + electron + '/DEPS', ["'chromium_version':"]);
const chrome = deps.match(/'chromium_version':\s*'(\d+\.\d+\.\d+\.\d+)'/)?.[1];
if (!chrome) throw Error('Unknown Chromium version');
const base = 'chromium/chromium/' + chrome + '/';
check(base + 'gpu/ipc/service/image_transport_surface_overlay_mac.mm', [
  'display_time = GetDisplaytime',
  'CommitPresentedFrameToCA(frame_interval',
  'kLatchBufferTime =',
  'return next_display_time_',
  'SnappedToNextTick',
  'return latch_time;',
]);
check(base + 'ui/accelerated_widget_mac/ca_layer_tree_coordinator.mm', [
  'feedback.timestamp = display_time;',
  'gfx::PresentationFeedback::kHWCompletion',
]);
check('WebKit/WebKit/main/Source/WebCore/html/canvas/GPUCanvasContextCocoa.mm', [
  'layer.setDelegatedContents({ MachSendRight',
  'frameCount + 1) %',
  'prepareForDisplay(frameIndex,',
  '->setDisplayBuffer(',
  'protectedThis->present(frameIndex);',
]);
const sdk = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim();
const headers = (framework) =>
  join(sdk, 'System/Library/Frameworks', framework + '.framework/Headers');
const wk = headers('WebKit');
const names = readdirSync(wk).filter((n) => n.endsWith('.h'));
const relevant = names.filter((n) =>
  /drawableID|presentedTime|addPresentedHandler|compositorFrame|surfaceID/i.test(
    readFileSync(join(wk, n), 'utf8')
  )
);
const metal = readFileSync(join(headers('Metal'), 'MTLDrawable.h'), 'utf8');
if (
  !names.length ||
  !['drawableID', 'addPresentedHandler', 'presentedTime', 'Returns 0'].every((k) =>
    metal.includes(k)
  )
)
  throw Error('Review SDK');
console.log(
  JSON.stringify(
    {
      electron,
      chrome,
      files,
      webKitReference: 'upstream main, not installed binary',
      sdkHeaders: names.length,
      relevant,
      actualPresent: 'unverified',
      allowsCapture: false,
    },
    null,
    2
  )
);
