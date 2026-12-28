import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const label = 'io.github.allanlotta.earpiece.menu';

export function menuAgent(root, cfg, env = process.env) {
  // launchd doesn't read shell profiles. Carry explicit path overrides only,
  // never the shell's full environment (tokens, credentials, etc.).
  const vars = { PATH: [path.dirname(process.execPath), path.join(os.homedir(), '.local/bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') };
  for (const key of ['CONFIG', 'STATE_DIR', 'OUTPUT_DIR', 'REPLAY_OUTPUT_DIR', 'VOCAB', 'VOICES',
    'RECORD_DIR', 'CLAUDE_BIN', 'HTTP_PORT', 'INGEST_PORT', 'AUTO']) {
    const k = 'EARPIECE_' + key;
    if (env[k]) vars[k] = env[k];
  }
  return {
    Label: label, RunAtLoad: true, ProcessType: 'Interactive',
    WorkingDirectory: root, EnvironmentVariables: vars,
    ProgramArguments: [
      path.join(root, 'app/build/Earpiece.app/Contents/Helpers/EarpieceMenu.app/Contents/MacOS/EarpieceMenu'),
      process.execPath, path.join(root, 'bin/earpiece'), cfg.stateDir, cfg.outputDir, String(cfg.httpPort),
    ],
  };
}

export async function manageMenu(root, cfg, remove) {
  if (process.platform !== 'darwin') throw new Error('The menu requires macOS.');
  const dir = path.join(os.homedir(), 'Library/LaunchAgents');
  const file = path.join(dir, label + '.plist');
  const domain = 'gui/' + process.getuid();
  const target = domain + '/' + label;
  const ctl = '/bin/launchctl';
  const loaded = () => spawnSync(ctl, ['print', target], { stdio: 'ignore' }).status === 0;
  const unload = async () => {
    if (!loaded()) return;
    execFileSync(ctl, ['bootout', target]);
    // bootout can return before launchd releases the label. An immediate
    // bootstrap would then fail with EIO on updates or a second install.
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      if (!loaded()) return;
    }
    throw new Error('The previous menu is still exiting. Try again in a few seconds.');
  };
  if (remove) {
    await unload();
    fs.rmSync(file, { force: true });
    console.log('Menu disabled. Calls and transcripts are unchanged.');
    return;
  }
  const agent = menuAgent(root, cfg);
  if (!fs.existsSync(agent.ProgramArguments[0])) throw new Error('Build the menu first with ./install.sh.');
  const xml = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], { input: JSON.stringify(agent) });
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.' + process.pid;
  fs.writeFileSync(tmp, xml, { mode: 0o600, flag: 'wx' });
  await unload();
  fs.renameSync(tmp, file);
  execFileSync(ctl, ['bootstrap', domain, file]);
  console.log('Look for the headphones in your menu bar. It will also open at login.');
}
