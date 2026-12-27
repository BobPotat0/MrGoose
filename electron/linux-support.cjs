'use strict';
// Start-up decisions that only matter on Linux: Chromium's sandbox and the password store. Nothing here needs Electron,
// so it can be tested on any system.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Turn Chromium's sandbox off only where it cannot work: the system blocks unprivileged user namespaces (Ubuntu 24.04)
 * and there is no setuid chrome-sandbox helper to use instead. MRGOOSE_NO_SANDBOX=1 forces it off. An AppImage gets no
 * exception: its own launcher already adds --no-sandbox where user namespaces are blocked.
 */
function shouldDisableLinuxSandbox({ platform = process.platform, env = process.env, execPath = process.execPath, read = file => fs.readFileSync(file, 'utf8'), stat = fs.statSync } = {}) {
  if (platform !== 'linux') return false;
  if (env.MRGOOSE_NO_SANDBOX === '1') return true;
  const line = file => { try { return read(file).trim(); } catch { return ''; } };
  // the .deb installs an AppArmor profile named after the program, which gives it user namespaces back
  const ownProfile = /^mrgoose \(/i.test(line('/proc/self/attr/current'));
  const restricted = line('/proc/sys/kernel/unprivileged_userns_clone') === '0' || (line('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' && !ownProfile);
  if (!restricted) return false;
  try {
    const helper = stat(path.join(path.dirname(execPath), 'chrome-sandbox'));
    return !(helper.uid === 0 && (helper.mode & 0o4000) !== 0);
  } catch { return true; }
}

/** KWallet switched off by the user while a GNOME Keyring runs: use the keyring, unless a password store was chosen explicitly. */
function shouldUseGnomeLibsecret({ platform = process.platform, env = process.env, argv = process.argv, hasSwitch = () => false } = {}) {
  if (platform !== 'linux') return false;
  if (env.CHROME_PASSWORD_STORE || env.ELECTRON_PASSWORD_STORE) return false;
  if (argv.some(arg => typeof arg === 'string' && (arg === '--password-store' || arg.startsWith('--password-store=')))) return false;
  if (hasSwitch('password-store')) return false;
  if (!env.XDG_RUNTIME_DIR || !fs.existsSync(path.join(env.XDG_RUNTIME_DIR, 'keyring', 'control'))) return false;
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  let content;
  try { content = fs.readFileSync(path.join(configHome, 'kwalletrc'), 'utf8'); } catch { return false; }
  let inWallet = false, enabled = null;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) { inWallet = line.slice(1, -1).trim().toLowerCase() === 'wallet'; continue; }
    const m = inWallet && /^Enabled\s*=\s*(true|false)$/i.exec(line);
    if (m) enabled = m[1].toLowerCase() === 'true';
  }
  return enabled === false;
}

module.exports = { shouldDisableLinuxSandbox, shouldUseGnomeLibsecret };
