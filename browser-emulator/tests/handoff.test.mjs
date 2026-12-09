import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const app = await readFile(new URL('../app.mjs', import.meta.url), 'utf8');
const worker = await readFile(new URL('../worker.mjs', import.meta.url), 'utf8');

test('Reader handoff is limited to a loaded supported cartridge', () => {
  assert.match(app, /if\(!loaded\|\|isDiagnostic\)/);
  assert.match(app, /!\['CPUE','IPGE'\]\.includes\(gameCode\)/);
  assert.match(app, /send\('pause-for-reader'\)/);
});

test('Reader receives the active ROM hash only after cartridge and recovery saves commit', () => {
  const handoff = worker.match(/case 'pause-for-reader':[\s\S]*?break;/)?.[0];
  assert.ok(handoff, 'pause-for-reader worker command exists');
  const copy = handoff.indexOf('await copySave(true)');
  const flush = handoff.indexOf('await saveQueue.flush()');
  const checkpoint = handoff.indexOf("await saveCheckpoint('auto')");
  const ready = handoff.indexOf("send('reader-ready',{romHash:key})");
  assert.ok(copy >= 0 && flush > copy && checkpoint > flush && ready > checkpoint,
    'handoff must flush the cartridge save and automatic checkpoint before reporting ready');
});

test('Reader and Planner handoffs carry the ROM identity and game code to the selected destination', () => {
  assert.match(app, /new URLSearchParams\(\{source:'emulator',romHash:data\.romHash\|\|'',gameCode:gameCode\|\|''\}\)/);
  assert.match(app, /const destination=handoffTarget==='planner'/);
  assert.match(app, /pokemon-reader\/team-planner\//);
  assert.match(app, /pokemon-reader\/\'/);
  assert.match(app, /readerTab\.location\.href=\x60\$\{destination\}\?\$\{query\}\x60/);
});
