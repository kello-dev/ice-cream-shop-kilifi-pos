const fs = require('node:fs');
const path = require('node:path');
const { createVerifiedSqliteBackup } = require('./backupManager.cjs');
const {
  discoverExistingSqliteProfiles,
  extractCliUserDataDir,
  readExistingProfilePointer,
} = require('./profileResolver.cjs');

function parseShortcutArgs(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const tokens = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = regex.exec(raw)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function getArgValue(argv, prefix) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length).trim().replace(/^"(.*)"$/, '$1');
    }
  }
  return '';
}

function resolveTargetProfileForInstaller({
  env = process.env,
  argv = process.argv.slice(2),
  savedShortcutArgs = '',
  appDataDir = env.APPDATA || '',
  localAppDataDir = env.LOCALAPPDATA || '',
} = {}) {
  const shortcutTokens = parseShortcutArgs(savedShortcutArgs);
  const combinedArgv = [...argv, ...shortcutTokens];

  if (env.KILIFI_USER_DATA_DIR && env.KILIFI_USER_DATA_DIR.trim()) {
    return {
      profileDir: path.resolve(env.KILIFI_USER_DATA_DIR.trim()),
      source: 'env',
    };
  }

  const cliDir = extractCliUserDataDir(combinedArgv);
  if (cliDir) {
    return {
      profileDir: cliDir,
      source: 'cli',
    };
  }

  const primaryDefault = appDataDir ? path.join(appDataDir, 'kilifi-pos-desktop') : '';
  const pointer = primaryDefault
    ? readExistingProfilePointer(primaryDefault)
    : { userDataDir: null, status: 'none' };

  if (pointer.userDataDir) {
    return {
      profileDir: pointer.userDataDir,
      source: 'profile-pointer',
    };
  }

  if (pointer.status === 'malformed' || pointer.status === 'missing-target') {
    throw new Error(
      `AMBIGUOUS_PROFILE: Found ${pointer.status} active-profile.json in ${primaryDefault} without a valid target database or --user-data-dir shortcut. Refusing to guess which profile to back up.`
    );
  }

  const candidates = discoverExistingSqliteProfiles({
    appDataDir,
    localAppDataDir,
  });

  if (candidates.length === 0) {
    return {
      profileDir: primaryDefault,
      source: primaryDefault ? 'default' : 'none',
    };
  }

  if (candidates.length === 1) {
    return {
      profileDir: candidates[0].profileDir,
      source: candidates[0].kind,
    };
  }

  const listed = candidates.map((c) => c.dbPath).join('; ');
  throw new Error(
    `AMBIGUOUS_PROFILE: Multiple existing SQLite databases were found without a --user-data-dir shortcut or active-profile.json (${listed}). Set KILIFI_USER_DATA_DIR or restore the profile shortcut before upgrading.`
  );
}

function runNsisPreUpgradeBackup({
  env = process.env,
  argv = process.argv.slice(2),
} = {}) {
  const savedShortcutArgsFile = getArgValue(argv, '--saved-shortcut-args-file=');
  const appDataDirArg = getArgValue(argv, '--app-data-dir=');
  const localAppDataDirArg = getArgValue(argv, '--local-app-data-dir=');
  const label = getArgValue(argv, '--label=') || 'pre-upgrade-nsis';
  const flagFile = getArgValue(argv, '--flag-file=');

  let savedShortcutArgs = '';
  if (savedShortcutArgsFile && fs.existsSync(savedShortcutArgsFile)) {
    savedShortcutArgs = fs.readFileSync(savedShortcutArgsFile, 'utf8');
  }

  const resolved = resolveTargetProfileForInstaller({
    env,
    argv,
    savedShortcutArgs,
    appDataDir: appDataDirArg || env.APPDATA || '',
    localAppDataDir: localAppDataDirArg || env.LOCALAPPDATA || '',
  });

  const dbPath = resolved.profileDir
    ? path.join(resolved.profileDir, 'kilifi-pos.sqlite')
    : '';

  if (!dbPath || !fs.existsSync(dbPath)) {
    if (flagFile) {
      fs.writeFileSync(flagFile, 'NO_EXISTING_DB\n', 'utf8');
    }
    return {
      status: 'NO_EXISTING_DB',
      source: resolved.source,
      profileDir: resolved.profileDir || null,
      dbPath: dbPath || null,
    };
  }

  const backupDir = path.join(resolved.profileDir, 'backups');
  const backup = createVerifiedSqliteBackup({
    dbPath,
    backupDir,
    label,
  });

  if (flagFile) {
    fs.writeFileSync(flagFile, `BACKUP_OK:${backup.backupPath}\n`, 'utf8');
  }

  return {
    status: 'BACKUP_OK',
    source: resolved.source,
    profileDir: resolved.profileDir,
    dbPath,
    ...backup,
  };
}

if (require.main === module) {
  try {
    const result = runNsisPreUpgradeBackup();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(0);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    process.stderr.write(`BACKUP_FAILED: ${msg}\n`);
    process.exit(1);
  }
}

module.exports = {
  parseShortcutArgs,
  resolveTargetProfileForInstaller,
  runNsisPreUpgradeBackup,
};
